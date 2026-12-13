/**
 * Reading chats ahead: the open chat's neighbours once it is in, a row on
 * intent, never more than two reads at once, nothing while an agent answers,
 * and a list row says intent after the pointer rests 80ms or on focus.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  chatKey,
  HOVER_INTENT_MS,
  useChatPrefetch,
  useLateLearnings,
} from "./chat-prefetch";
import type { AgentThread, ThreadDetail } from "./model";
import { ThreadList } from "./thread-list";

const BASE = ["threads"] as const;

function thread(id: string): AgentThread {
  return {
    id,
    vendor: "claude",
    originUrl: null,
    repo: "shop",
    branch: "main",
    cwd: "/work/shop",
    at: "2026-12-10T11:00:00.000Z",
    prompts: [{ text: `Chat ${id}`, at: "2026-12-10T10:00:00.000Z" }],
    reply: null,
    delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
  };
}

const THREADS = ["a", "b", "c", "d", "e", "f"].map(thread);

function detail(id: string): ThreadDetail {
  return {
    id,
    vendor: "claude",
    source: "transcript",
    messages: [],
    truncated: false,
    events: [],
  } as unknown as ThreadDetail;
}

/** A read that waits until the test lets it finish. */
function slowReads(): {
  read: (id: string) => Promise<ThreadDetail>;
  asked: string[];
  finish: (id: string) => Promise<void>;
} {
  const asked: string[] = [];
  const done = new Map<string, () => void>();
  return {
    asked,
    read: (id) =>
      new Promise((resolve) => {
        asked.push(id);
        done.set(id, () => resolve(detail(id)));
      }),
    finish: async (id) => {
      await act(async () => {
        done.get(id)?.();
        await Promise.resolve();
      });
    },
  };
}

function setup(
  props: Partial<Parameters<typeof useChatPrefetch>[0]> & {
    read: (id: string) => Promise<ThreadDetail>;
  },
) {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook(
    (extra: Partial<Parameters<typeof useChatPrefetch>[0]>) =>
      useChatPrefetch({
        threads: THREADS,
        order: THREADS,
        openId: "c",
        openReady: true,
        base: BASE,
        enabled: true,
        paused: false,
        ...props,
        ...extra,
      }),
    { wrapper, initialProps: {} },
  );
  return { client, hook };
}

describe("useChatPrefetch", () => {
  it("reads the chats above and below the open one once it is in", () => {
    const reads = slowReads();
    const { hook } = setup({ read: reads.read, openReady: false });
    expect(reads.asked).toEqual([]);
    hook.rerender({ openReady: true });
    expect(reads.asked.sort()).toEqual(["b", "d"]);
  });

  it("runs at most two reads at once; the newest waiting one goes next", async () => {
    const reads = slowReads();
    const { hook } = setup({ read: reads.read });
    act(() => {
      hook.result.current.intent("e");
      hook.result.current.intent("a");
      hook.result.current.intent("f");
    });
    expect(reads.asked.sort()).toEqual(["b", "d"]);
    await reads.finish("b");
    expect(reads.asked).toHaveLength(3);
    expect(reads.asked[2]).toBe("f");
  });

  it("reads nothing while an agent answers, and nothing already read", async () => {
    const reads = slowReads();
    const { client, hook } = setup({ read: reads.read, paused: true });
    act(() => hook.result.current.intent("a"));
    expect(reads.asked).toEqual([]);
    client.setQueryData(chatKey(BASE, thread("b")), detail("b"));
    client.setQueryData(chatKey(BASE, thread("d")), detail("d"));
    hook.rerender({ paused: false });
    act(() => hook.result.current.intent("b"));
    expect(reads.asked).toEqual([]);
    act(() => hook.result.current.intent("a"));
    expect(reads.asked).toEqual(["a"]);
  });

  it("does nothing where the app cannot read a whole chat", () => {
    const reads = slowReads();
    const { hook } = setup({ read: reads.read, enabled: false });
    act(() => hook.result.current.intent("a"));
    expect(reads.asked).toEqual([]);
  });
});

describe("the list's intent", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function list(onIntent: (id: string) => void) {
    return render(
      <QueryClientProvider client={new QueryClient()}>
        <ThreadList
          threads={THREADS.slice(0, 3)}
          total={3}
          openId="a"
          onOpen={() => undefined}
          filter={{ query: "", repo: null, agent: null }}
          onFilter={() => undefined}
          repos={[]}
          agents={[]}
          now={new Date("2026-12-10T12:00:00.000Z")}
          onIntent={onIntent}
        />
      </QueryClientProvider>,
    );
  }

  it(`says a row is wanted once the pointer rests on it for ${HOVER_INTENT_MS}ms, not while it crosses`, () => {
    const onIntent = vi.fn();
    const { container } = list(onIntent);
    const row = (id: string) =>
      container.querySelector(`button[data-thread-id="${id}"]`)!;
    fireEvent.pointerOver(row("b"));
    act(() => vi.advanceTimersByTime(HOVER_INTENT_MS - 10));
    fireEvent.pointerOver(row("c"));
    act(() => vi.advanceTimersByTime(HOVER_INTENT_MS - 1));
    expect(onIntent).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onIntent).toHaveBeenCalledExactlyOnceWith("c");
  });

  it("says a row is wanted the moment it gets keyboard focus", () => {
    const onIntent = vi.fn();
    const { container } = list(onIntent);
    fireEvent.focus(container.querySelector('button[data-thread-id="b"]')!);
    expect(onIntent).toHaveBeenCalledWith("b");
  });
});

describe("learnings that come after the chat", () => {
  it("reads the chat once more, waiting, and fills its learnings in", async () => {
    const client = new QueryClient();
    const key = chatKey(BASE, { id: "a", at: "t1" });
    const late = { ...detail("a"), learned: null, learnedLate: true as const };
    client.setQueryData(key, late);
    const learned = [{ id: "l1", text: "Use pnpm." }];
    const readLearned = vi.fn(async (id: string) => ({
      ...detail(id),
      learned,
    })) as unknown as (id: string) => Promise<ThreadDetail>;
    const { rerender } = renderHook(
      ({ data }: { data: ThreadDetail | undefined }) =>
        useLateLearnings({ queryKey: key, detail: data, readLearned }),
      {
        initialProps: {
          data: late as unknown as ThreadDetail | undefined,
        },
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    await act(async () => {});
    expect(readLearned).toHaveBeenCalledTimes(1);
    expect(readLearned).toHaveBeenCalledWith("a");
    const filled = client.getQueryData<ThreadDetail>(key);
    expect(filled?.learned).toEqual(learned);
    expect(filled?.learnedLate).toBeUndefined();
    // A chat that is not late is never read again.
    rerender({ data: filled });
    await act(async () => {});
    expect(readLearned).toHaveBeenCalledTimes(1);
  });
});
