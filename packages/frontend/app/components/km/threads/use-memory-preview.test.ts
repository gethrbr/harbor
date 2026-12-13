import { createElement, type ReactNode } from "react";

import {
  notifyManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { KnowledgeItem } from "@/lib/api/knowledge-contract";
import type { RecallPreview } from "@/lib/api/recall-preview";
import type { Workspace } from "@/lib/types/interfaces";
import { useWorkspaceStore } from "@/stores/workspaces";

import {
  matchRules,
  PREVIEW_MAX_RULES,
  PREVIEW_WAIT_MS,
  recalledRules,
  useMemoryPreview,
  wordCount,
} from "./use-memory-preview";

function item(
  id: string,
  text: string,
  repoId: string | null = "r1",
  kind: KnowledgeItem["source"]["kind"] = "harbor",
): KnowledgeItem {
  return {
    id,
    text,
    source: { kind, path: `harbor:${id}`, line: null },
    repoId,
    loadedBy: [],
    heading: null,
    writtenAt: null,
  };
}

const ITEMS: KnowledgeItem[] = [
  item("pnpm", "Use pnpm, never npm, to install packages"),
  item("tests", "Run the whole test suite before a push"),
  item("global", "Install nothing globally", null),
  item("file", "Install with npm ci in CI", "r1", "claude-md"),
  item("other", "npm is fine in this other repo", "r2"),
];

const summary = {
  data: { repos: [{ id: "r1", name: "harbor" }] },
};
const items: { data: KnowledgeItem[] | undefined } = { data: ITEMS };

vi.mock("@/components/km/api", () => ({
  useSummary: () => summary,
  useKnowledgeItems: () => items,
}));

/** The preview route: every call, with its body and its abort signal. */
const post = vi.fn();
vi.mock("@/lib/api/axios", () => ({
  default: { post: (...args: unknown[]) => post(...args) },
}));

function rule(
  id: string,
  text: string,
  scope: "workspace" | "project" = "project",
): RecallPreview["rules"][number] {
  return {
    id,
    title: text.slice(0, 80),
    text,
    kind: "CONVENTION",
    scope,
    alwaysOn: false,
  };
}

describe("wordCount", () => {
  it("counts runs of non-space", () => {
    expect(wordCount("")).toBe(0);
    expect(wordCount("   ")).toBe(0);
    expect(wordCount(" add  the npm\npackage ")).toBe(4);
  });
});

describe("matchRules", () => {
  it("keeps the folder's Harbor rules that share a word, most shared first", () => {
    const { rules, total } = matchRules(
      "install the date packages with npm",
      ITEMS,
      "r1",
      "harbor",
    );
    expect(rules.map((rule) => rule.id)).toEqual(["pnpm", "global"]);
    expect(total).toBe(2);
    expect(rules[0]).toEqual({
      id: "pnpm",
      itemId: "pnpm",
      text: "Use pnpm, never npm, to install packages",
      project: "harbor",
    });
    expect(rules[1]?.project).toBeNull();
  });

  it("leaves out rules files, other projects and rules with no shared word", () => {
    const { rules } = matchRules("npm install", ITEMS, "r1", "harbor");
    const ids = rules.map((rule) => rule.id);
    expect(ids).not.toContain("file");
    expect(ids).not.toContain("other");
    expect(ids).not.toContain("tests");
  });

  it("caps the list but counts every match", () => {
    const many = Array.from({ length: PREVIEW_MAX_RULES + 3 }, (_, at) =>
      item(`m${at}`, `deploy rule number ${at}`),
    );
    const { rules, total } = matchRules("how do we deploy", many, "r1", "x");
    expect(rules).toHaveLength(PREVIEW_MAX_RULES);
    expect(total).toBe(PREVIEW_MAX_RULES + 3);
  });

  it("finds nothing in words that carry no meaning", () => {
    expect(matchRules("and the for with", ITEMS, "r1", "harbor").total).toBe(0);
  });
});

describe("recalledRules", () => {
  it("links a rule to its item, names its reach and keeps the server's count", () => {
    const { rules, total } = recalledRules(
      {
        rules: [
          rule("pnpm", "## Use pnpm\nnever npm"),
          rule("unknown", "Write tests first", "workspace"),
        ],
        total: 5,
        lowSignal: false,
      },
      ITEMS,
      "harbor",
    );
    expect(rules).toEqual([
      { id: "pnpm", itemId: "pnpm", text: "Use pnpm", project: "harbor" },
      {
        id: "unknown",
        itemId: null,
        text: "Write tests first",
        project: null,
      },
    ]);
    expect(total).toBe(5);
  });
});

/** Answers the preview route by the words: a few known prompts. */
function answers(body: { taskContext: string }): RecallPreview {
  if (body.taskContext.includes("npm")) {
    return {
      rules: [rule("pnpm", "Use pnpm, never npm, to install packages")],
      total: 1,
      lowSignal: false,
    };
  }
  if (body.taskContext.includes("test")) {
    return {
      rules: [rule("tests", "Run the whole test suite before a push")],
      total: 1,
      lowSignal: false,
    };
  }
  return { rules: [], total: 0, lowSignal: false };
}

/** How long the fake route takes to answer: longer than a pause in typing. */
const ANSWER_MS = 1000;

describe("useMemoryPreview", () => {
  let client: QueryClient;
  /** Requests started and not yet answered or aborted. */
  let inFlight = 0;
  let mostInFlight = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    // React Query tells the page of an answer on a zero-delay timer; told at
    // once, an answer that lands at the very end of a `wait` shows in it.
    notifyManager.setScheduler((notify) => notify());
    items.data = ITEMS;
    client = new QueryClient();
    inFlight = 0;
    mostInFlight = 0;
    useWorkspaceStore.setState({
      activeWorkspace: { id: "ws1" } as Workspace,
    });
    post.mockReset();
    // Answers after `ANSWER_MS`, or rejects when the request is aborted first.
    post.mockImplementation(
      (
        _url: string,
        body: { taskContext: string },
        config?: { signal?: AbortSignal },
      ) =>
        new Promise((resolve, reject) => {
          inFlight += 1;
          mostInFlight = Math.max(mostInFlight, inFlight);
          const timer = setTimeout(() => {
            inFlight -= 1;
            resolve({ data: { success: true, data: answers(body) } });
          }, ANSWER_MS);
          config?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            inFlight -= 1;
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
  });
  afterEach(() => {
    client.clear();
    notifyManager.setScheduler((notify) => setTimeout(notify, 0));
    vi.useRealTimers();
    useWorkspaceStore.setState({ activeWorkspace: null });
  });

  function typing(text: string, cwd = "/Users/me/harbor", vendor = "codex") {
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    return renderHook(
      ({ words }: { words: string }) => useMemoryPreview(words, cwd, vendor),
      { initialProps: { words: text }, wrapper },
    );
  }

  /** Lets time pass, and the promises it settles land. */
  async function wait(ms: number): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  it("asks Harbor's recall once typing pauses, and says will", async () => {
    const { result } = typing("please add the npm package");
    await wait(PREVIEW_WAIT_MS - 1);
    expect(post).not.toHaveBeenCalled();
    await wait(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[0]).toBe(
      "/workspaces/ws1/context/recall-preview",
    );
    expect(post.mock.calls[0]?.[1]).toEqual({
      taskContext: "please add the npm package",
      agent: "codex",
      repoId: "r1",
    });
    expect(result.current).toBeNull();
    await wait(ANSWER_MS);
    expect(result.current).toEqual({
      certainty: "will",
      total: 1,
      rules: [
        {
          id: "pnpm",
          itemId: "pnpm",
          text: "Use pnpm, never npm, to install packages",
          project: "harbor",
        },
      ],
    });
  });

  it("asks nothing for keys typed before the pause", async () => {
    const { rerender } = typing("please add the npm package");
    await wait(PREVIEW_WAIT_MS - 100);
    rerender({ words: "please add the npm package now" });
    await wait(PREVIEW_WAIT_MS - 100);
    expect(post).not.toHaveBeenCalled();
    await wait(100);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[1]).toMatchObject({
      taskContext: "please add the npm package now",
    });
  });

  it("cancels the answer still on its way when a new pause asks again", async () => {
    const { result, rerender } = typing("please add the npm package");
    await wait(PREVIEW_WAIT_MS);
    expect(post).toHaveBeenCalledTimes(1);
    const first = post.mock.calls[0]?.[2] as { signal: AbortSignal };
    rerender({ words: "please run the test suite" });
    await wait(PREVIEW_WAIT_MS);
    expect(first.signal.aborted).toBe(true);
    expect(post).toHaveBeenCalledTimes(2);
    await wait(ANSWER_MS);
    expect(mostInFlight).toBe(1);
    expect(result.current?.rules.map((r) => r.id)).toEqual(["tests"]);
  });

  it("keeps the last answer up while the next is on its way", async () => {
    const { result, rerender } = typing("please add the npm package");
    await wait(PREVIEW_WAIT_MS);
    await wait(ANSWER_MS);
    expect(result.current?.rules[0]?.id).toBe("pnpm");
    rerender({ words: "please run the test suite" });
    await wait(PREVIEW_WAIT_MS);
    await wait(ANSWER_MS - 1);
    expect(result.current?.rules[0]?.id).toBe("pnpm");
    await wait(1);
    expect(result.current?.rules[0]?.id).toBe("tests");
  });

  it("falls back to the guess by shared words, and says may, when the route fails", async () => {
    post.mockRejectedValue(
      Object.assign(new Error("Request failed with status code 404"), {
        isAxiosError: true,
        response: { status: 404 },
      }),
    );
    const { result } = typing("please add the npm package");
    await wait(PREVIEW_WAIT_MS);
    expect(result.current?.certainty).toBe("may");
    expect(result.current?.rules[0]?.id).toBe("pnpm");
  });

  it("shows nothing when Harbor would send nothing", async () => {
    const { result } = typing("rename the header component today");
    await wait(PREVIEW_WAIT_MS);
    await wait(ANSWER_MS);
    expect(post).toHaveBeenCalledTimes(1);
    expect(result.current).toBeNull();
  });

  it("needs four words", async () => {
    const { result, rerender } = typing("npm package please");
    await wait(PREVIEW_WAIT_MS);
    await wait(ANSWER_MS);
    expect(post).not.toHaveBeenCalled();
    expect(result.current).toBeNull();
    rerender({ words: "npm package please now" });
    await wait(PREVIEW_WAIT_MS);
    await wait(ANSWER_MS);
    expect(result.current).not.toBeNull();
  });

  it("asks nothing for a Harbor command", async () => {
    const { result } = typing("/rule use pnpm never npm");
    await wait(PREVIEW_WAIT_MS + ANSWER_MS);
    expect(post).not.toHaveBeenCalled();
    expect(result.current).toBeNull();
  });

  it("asks nothing outside a Harbor project or for an unknown agent", async () => {
    const outside = typing("please add the npm package", "/Users/me/scratch");
    const stranger = typing("please add the npm package", undefined, "aider");
    await wait(PREVIEW_WAIT_MS + ANSWER_MS);
    expect(post).not.toHaveBeenCalled();
    expect(outside.result.current).toBeNull();
    expect(stranger.result.current).toBeNull();
  });

  it("guesses nothing while the rules are not loaded and the route fails", async () => {
    post.mockRejectedValue(new Error("Network Error"));
    items.data = undefined;
    const { result } = typing("please add the npm package");
    await wait(PREVIEW_WAIT_MS);
    expect(result.current).toBeNull();
  });
});
