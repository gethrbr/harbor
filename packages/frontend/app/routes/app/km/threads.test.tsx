// The Threads page's New chat draft: New chat waits until the draft's first
// message is out, then starts another draft; and a draft's run that ends
// opens its new chat only while the person is still on that draft.
//
// The page is rendered whole. Mocked at module boundaries: the server
// (axios, the house fake), the desktop bridge (`window.harbor`), the run
// hook (`useThreadRun`, driven by the test), and the heavy views the page
// draws (the list, the chat, the New chat page, the side panel and the
// terminal), each a stub that shows which chat or draft is on screen.
import { useSyncExternalStore } from "react";

import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fakeApi, renderAt } from "@/components/km/test-kit";
import {
  chatAccount,
  resetAccounts,
  setAccountsForTest,
} from "@/components/km/threads/agent-accounts";
import { HOLD_MS } from "@/components/km/threads/held-view";
import type {
  AgentThread,
  ThreadDetail,
  ThreadsBridge,
} from "@/components/km/threads/model";
import { resetSentChats } from "@/components/km/threads/sent-chats";
import {
  MARKS_KEY,
  pinThread,
  renameThread,
  resetMarksForTests,
  updateMarks,
} from "@/components/km/threads/thread-marks";
import type {
  LiveRun,
  RunTarget,
} from "@/components/km/threads/use-thread-run";

import ThreadsPage from "./threads";

type Api = ReturnType<typeof fakeApi>;
type OnDone = (sessionId: string | null, sentFrom: string) => void;

/** The runs the fake `useThreadRun` keeps, per chat or draft id, as the real store does. */
const hoisted = vi.hoisted(() => ({
  api: null as unknown,
  runs: new Map<string, unknown>(),
  doneFor: new Map<string, OnDone>(),
  listeners: new Set<() => void>(),
  version: 0,
  forgotten: [] as string[],
  /** Each draw of a chat: its id, and whether it showed the empty "reading" state. */
  drawn: [] as { id: string; reading: boolean; lines: number }[],
  /** Reads of "chat-late" that come back before its file has any messages. */
  emptyReads: 0,
  /** The effort each chat's run would go with, by chat id, as the page last gave it. */
  efforts: new Map<string, unknown>(),
  /** The model each chat's run would go with, by chat id, as the page last gave it. */
  models: new Map<string, unknown>(),
  /** The id each draft's agent named its chat, as the real store tells it (`useNewChatIds`). */
  named: new Map<string, string>(),
  /** Every id the page asked the app to read as a chat. */
  reads: [] as string[],
}));

const api = (): Api => hoisted.api as Api;

function bump(): void {
  hoisted.version += 1;
  for (const listener of hoisted.listeners) listener();
}

vi.mock("@/lib/api/axios", () => ({
  default: {
    get: (...args: Parameters<Api["get"]>) => api().get(...args),
    post: (...args: Parameters<Api["post"]>) => api().post(...args),
    patch: (...args: Parameters<Api["patch"]>) => api().patch(...args),
    delete: (...args: Parameters<Api["delete"]>) => api().delete(...args),
  },
}));

vi.mock("framer-motion", async (importOriginal) => ({
  ...(await importOriginal<typeof import("framer-motion")>()),
  useReducedMotion: () => true,
}));

// The run hook, as far as the page reads it: one run per target id, and the
// newest `onDone` each target was given, which the real store calls when
// that target's answer ends (`doneFor` in use-thread-run.ts).
vi.mock("@/components/km/threads/use-thread-run", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/components/km/threads/use-thread-run")
  >()),
  forgetDraft: (draftId: string) => {
    hoisted.forgotten.push(draftId);
  },
  useNewChatIds: () => {
    useSyncExternalStore(
      (listener) => {
        hoisted.listeners.add(listener);
        return () => hoisted.listeners.delete(listener);
      },
      () => hoisted.version,
    );
    return hoisted.named;
  },
  useThreadRun: (
    thread: RunTarget | null,
    _mode: unknown,
    model: unknown,
    onDone: OnDone,
    effort: unknown,
  ) => {
    if (thread) hoisted.efforts.set(thread.id, effort);
    if (thread) hoisted.models.set(thread.id, model);
    useSyncExternalStore(
      (listener) => {
        hoisted.listeners.add(listener);
        return () => hoisted.listeners.delete(listener);
      },
      () => hoisted.version,
    );
    if (thread) hoisted.doneFor.set(thread.id, onDone);
    const run = thread
      ? ((hoisted.runs.get(thread.id) as LiveRun) ?? null)
      : null;
    const send = async (text: string): Promise<boolean> => {
      if (!thread) return false;
      const started: LiveRun = {
        prompt: text,
        sentAt: new Date().toISOString(),
        parts: [],
        running: true,
        error: null,
      };
      hoisted.runs.set(thread.id, started);
      bump();
      return true;
    };
    return {
      run,
      send,
      steer: async () => false,
      stop: () => undefined,
      retry: () => undefined,
      clear: () => undefined,
      queue: null,
    };
  },
}));

// The views the page draws, each saying which chat or draft it shows.
vi.mock("@/components/km/threads/thread-list", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/components/km/threads/thread-list")
  >()),
  ThreadList: ({
    threads,
    onOpen,
    openId,
    rowKeys,
  }: {
    threads: readonly AgentThread[];
    onOpen: (id: string) => void;
    openId: string | null;
    rowKeys?: ReadonlyMap<string, string>;
  }) => (
    <ul>
      {threads.map((thread) => (
        <li
          key={thread.id}
          data-testid={`row ${thread.id}`}
          data-row-key={rowKeys?.get(thread.id) ?? thread.id}
          data-open={thread.id === openId}
        >
          <button type="button" onClick={() => onOpen(thread.id)}>
            Open {thread.id}
          </button>
        </li>
      ))}
    </ul>
  ),
}));

vi.mock("@/components/km/threads/thread-view", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/components/km/threads/thread-view")
  >()),
  ThreadView: ({
    thread,
    reading,
    lines,
    composer,
  }: {
    thread: AgentThread;
    reading?: unknown;
    lines?: readonly unknown[];
    composer?: {
      controls?: readonly { key: string; node: React.ReactNode }[];
    };
  }) => {
    hoisted.drawn.push({
      id: thread.id,
      reading: Boolean(reading),
      lines: lines?.length ?? 0,
    });
    // The box's effort control, as the chat's footer shows it.
    const effort = composer?.controls?.find((item) => item.key === "effort");
    return (
      <div>
        <p data-testid="shown">chat {thread.id}</p>
        {effort?.node}
      </div>
    );
  },
}));

vi.mock("@/components/km/threads/new-chat", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/components/km/threads/new-chat")
  >()),
  NewChatView: ({
    threadId,
    send,
    account,
    onAccount,
    choice,
    onChoice,
  }: {
    threadId: string;
    send: (text: string) => Promise<boolean>;
    account?: string;
    onAccount?: (account: string) => void;
    choice: { vendor: string; model: string | null };
    onChoice: (choice: { vendor: string; model: string | null }) => void;
  }) => (
    <div>
      <button
        type="button"
        onClick={() => onChoice({ ...choice, model: "fable" })}
      >
        Pick Fable
      </button>
      <p data-testid="shown">draft {threadId}</p>
      <p data-testid="new-account">{account}</p>
      <button type="button" onClick={() => onAccount?.("work")}>
        Run on Work
      </button>
      <button type="button" onClick={() => void send("Fix the login page")}>
        Send the first message
      </button>
    </div>
  ),
}));

vi.mock("@/components/km/threads/side-panel", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/components/km/threads/side-panel")
  >()),
  ThreadSidePanel: () => null,
}));

vi.mock("@/components/km/threads/terminal-drawer", () => ({
  TerminalButton: () => null,
  TerminalDrawer: () => null,
}));

function thread(id: string, at: string): AgentThread {
  return {
    id,
    vendor: "claude",
    originUrl: null,
    repo: "shop",
    branch: "main",
    cwd: "/Users/dev/shop",
    at,
    prompts: [{ at, text: `Work on ${id}` }],
    reply: null,
    delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
  };
}

function detailOf(id: string): ThreadDetail {
  return {
    id,
    vendor: "claude",
    source: "transcript",
    messages: [],
    events: [],
    truncated: false,
  };
}

/** The chats `harbor threads --json` lists; a test adds the new one when its run ends. */
let listed: AgentThread[] = [];

function installBridge(): void {
  const bridge: ThreadsBridge = {
    threads: async () => ({ ok: true, threads: [...listed] }),
    thread: async (id) => {
      hoisted.reads.push(id);
      // A new chat reads slower than the page holds the last view (HOLD_MS),
      // as a Copilot or Cursor chat can: the case that folded to empty.
      if (id === "chat-new") {
        await new Promise((done) => setTimeout(done, HOLD_MS + 300));
        // After its first answer, a chat holds at least the person's message.
        return {
          ok: true,
          thread: {
            ...detailOf(id),
            messages: [{ role: "user", text: "first", at: null }],
          },
        };
      }
      // Copilot and Cursor write a chat's file a moment after the answer
      // ends: the first reads of this one find no messages yet.
      if (id === "chat-late") {
        if (hoisted.emptyReads > 0) {
          hoisted.emptyReads -= 1;
          return { ok: true, thread: detailOf(id) };
        }
        return {
          ok: true,
          thread: {
            ...detailOf(id),
            messages: [
              { role: "user", text: "handoff pick", at: null },
              { role: "agent", text: "Picked it up.", at: null },
            ],
          },
        };
      }
      return { ok: true, thread: detailOf(id) };
    },
    sendToThread: async () => ({ ok: true, runId: "run-1" }),
  };
  window.harbor = bridge as typeof window.harbor;
}

function LocationProbe(): React.ReactElement {
  return <output data-testid="search">{useLocation().search}</output>;
}

function renderNewChat(): void {
  renderAt(
    "/threads?new",
    [{ path: "/threads", element: <ThreadsPage /> }],
    <LocationProbe />,
  );
}

function newChatButton(): HTMLElement {
  return screen.getByRole("button", { name: "New chat" });
}

function shownDraftId(): string {
  const text = screen.getByTestId("shown").textContent ?? "";
  expect(text).toMatch(/^draft /);
  return text.replace(/^draft /, "");
}

/** Sends the draft's first message and returns the draft id it went out on. */
async function sendFirstMessage(): Promise<string> {
  await screen.findByText("Send the first message");
  const draftId = shownDraftId();
  fireEvent.click(screen.getByText("Send the first message"));
  await waitFor(() => expect(hoisted.runs.has(draftId)).toBe(true));
  return draftId;
}

/** The draft's run ends with its new chat in the list, as the agent writes it. */
async function finishRun(draftId: string, sessionId: string): Promise<void> {
  listed = [thread(sessionId, "2026-12-13T10:00:00.000Z"), ...listed];
  const done = hoisted.doneFor.get(draftId);
  expect(done).toBeDefined();
  await act(async () => {
    done?.(sessionId, draftId);
  });
  await waitFor(() => expect(hoisted.forgotten).toContain(draftId), {
    timeout: 4000,
  });
}

beforeEach(() => {
  hoisted.api = fakeApi();
  hoisted.runs.clear();
  hoisted.doneFor.clear();
  hoisted.listeners.clear();
  hoisted.forgotten = [];
  resetSentChats();
  hoisted.drawn = [];
  hoisted.emptyReads = 0;
  hoisted.efforts.clear();
  hoisted.models.clear();
  hoisted.named = new Map();
  hoisted.reads = [];
  listed = [
    thread("chat-a", "2026-12-13T09:00:00.000Z"),
    thread("chat-b", "2026-12-13T08:00:00.000Z"),
  ];
  installBridge();
});

afterEach(() => {
  window.harbor = undefined;
  window.localStorage.clear();
  resetAccounts();
});

describe("New chat while a new chat draft is open", () => {
  it("is disabled on a fresh draft that has not been sent", async () => {
    renderNewChat();
    await screen.findByText("Send the first message");
    expect(newChatButton()).toBeDisabled();
  });

  it("becomes enabled once the first message is sent and opens a new empty draft", async () => {
    renderNewChat();
    const firstDraft = await sendFirstMessage();

    await waitFor(() => expect(newChatButton()).toBeEnabled());
    fireEvent.click(newChatButton());

    await waitFor(() => expect(shownDraftId()).not.toBe(firstDraft));
    expect(hoisted.runs.has(shownDraftId())).toBe(false);
    expect(newChatButton()).toBeDisabled();
  });
});

describe("A new chat's run ending", () => {
  it("leaves the person on the chat they moved to", async () => {
    renderNewChat();
    const draftId = await sendFirstMessage();

    fireEvent.click(screen.getByText("Open chat-a"));
    await waitFor(() =>
      expect(screen.getByTestId("shown")).toHaveTextContent("chat chat-a"),
    );

    await finishRun(draftId, "chat-new");

    expect(screen.getByTestId("shown")).toHaveTextContent("chat chat-a");
    expect(screen.getByTestId("search")).toHaveTextContent("thread=chat-a");
  });

  it("opens the new chat when the person is still on its draft", async () => {
    renderNewChat();
    const draftId = await sendFirstMessage();

    await finishRun(draftId, "chat-new");

    await waitFor(() =>
      expect(screen.getByTestId("shown")).toHaveTextContent("chat chat-new"),
    );
    expect(screen.getByTestId("search")).toHaveTextContent("thread=chat-new");
  });

  it("opens the new chat already read, never folding to the empty reading state first", async () => {
    renderNewChat();
    const draftId = await sendFirstMessage();

    await finishRun(draftId, "chat-new");

    await waitFor(
      () =>
        expect(screen.getByTestId("shown")).toHaveTextContent("chat chat-new"),
      { timeout: 4000 },
    );
    const draws = hoisted.drawn.filter((draw) => draw.id === "chat-new");
    expect(draws.length).toBeGreaterThan(0);
    expect(draws.filter((draw) => draw.reading)).toEqual([]);
  });

  it("opens a chat whose file comes late with its messages, never empty first", async () => {
    hoisted.emptyReads = 2;
    renderNewChat();
    const draftId = await sendFirstMessage();

    await finishRun(draftId, "chat-late");

    await waitFor(
      () =>
        expect(screen.getByTestId("shown")).toHaveTextContent("chat chat-late"),
      { timeout: 4000 },
    );
    const draws = hoisted.drawn.filter((draw) => draw.id === "chat-late");
    expect(draws.length).toBeGreaterThan(0);
    expect(draws.filter((draw) => draw.lines === 0)).toEqual([]);
    expect(hoisted.emptyReads).toBe(0);
  });
});

describe("A new chat whose agent names its own id (Antigravity, Codex)", () => {
  it("shows its stand-in without reading the draft id, then opens the chat its agent named", async () => {
    // The list already read the agent's chat while it answers.
    listed = [thread("agy-1", "2026-12-13T10:00:00.000Z"), ...listed];
    renderNewChat();
    const draftId = await sendFirstMessage();

    fireEvent.click(await screen.findByText(`Open ${draftId}`));
    await waitFor(() =>
      expect(screen.getByTestId("shown")).toHaveTextContent(`chat ${draftId}`),
    );
    // No "Harbor could not read this chat: No thread <draft id>".
    expect(hoisted.reads).not.toContain(draftId);
    expect(
      hoisted.drawn.filter((draw) => draw.id === draftId && draw.reading),
    ).toEqual([]);

    // The agent said its own id: one row, and the page on that chat.
    act(() => {
      hoisted.named = new Map([[draftId, "agy-1"]]);
      bump();
    });
    await waitFor(() =>
      expect(screen.getByTestId("search")).toHaveTextContent("thread=agy-1"),
    );
    expect(screen.getByTestId("shown")).toHaveTextContent("chat agy-1");
    expect(screen.queryByText(`Open ${draftId}`)).toBeNull();
    expect(screen.getAllByText("Open agy-1")).toHaveLength(1);
  });

  it("keeps its stand-in's row, open, named and pinned, when the list reads it under the named id, as a Claude Code chat's", async () => {
    listed = [thread("chat-late", "2026-12-13T10:00:00.000Z"), ...listed];
    renderNewChat();
    const draftId = await sendFirstMessage();
    const draftRow = await screen.findByTestId(`row ${draftId}`);
    expect(draftRow).toHaveAttribute("data-row-key", draftId);
    expect(draftRow).toHaveAttribute("data-open", "true");
    // Named and pinned from its row while it still answers.
    act(() => {
      updateMarks((marks) =>
        pinThread(renameThread(marks, draftId, "Cart fix"), draftId, true),
      );
    });

    act(() => {
      hoisted.named = new Map([[draftId, "chat-late"]]);
      bump();
    });
    await waitFor(() =>
      expect(screen.queryByTestId(`row ${draftId}`)).toBeNull(),
    );
    // One row, under the stand-in's key (no fade out and in), and still the open one.
    const row = screen.getByTestId("row chat-late");
    expect(row).toHaveAttribute("data-row-key", draftId);
    expect(row).toHaveAttribute("data-open", "true");
    expect(screen.getByTestId("search")).toHaveTextContent("new");
    const marks = JSON.parse(window.localStorage.getItem(MARKS_KEY) ?? "{}");
    expect(marks.names["chat-late"]).toBe("Cart fix");
    expect(marks.pinned).toEqual(["chat-late"]);

    // The run ends and the page opens the chat: the row keeps that key still.
    await act(async () => {
      hoisted.doneFor.get(draftId)?.("chat-late", draftId);
    });
    await waitFor(() =>
      expect(screen.getByTestId("search")).toHaveTextContent(
        "thread=chat-late",
      ),
    );
    expect(screen.getByTestId("row chat-late")).toHaveAttribute(
      "data-row-key",
      draftId,
    );
  });
});

describe("A new chat's account", () => {
  it("runs the first message on the account picked on New chat, and the chat keeps it", async () => {
    setAccountsForTest([
      { vendor: "claude", id: "default", name: "Default", isDefault: true },
      { vendor: "claude", id: "work", name: "Work", isDefault: false },
    ]);
    renderNewChat();
    await screen.findByText("Send the first message");
    expect(screen.getByTestId("new-account")).toHaveTextContent("default");
    fireEvent.click(screen.getByText("Run on Work"));
    await waitFor(() =>
      expect(screen.getByTestId("new-account")).toHaveTextContent("work"),
    );
    const draftId = await sendFirstMessage();
    // What the first message's send reads (accountForSend in use-thread-run.ts).
    expect(chatAccount(draftId, "claude")).toBe("work");

    await finishRun(draftId, "chat-new");
    expect(chatAccount("chat-new", "claude")).toBe("work");
  });
});

describe("A new chat's model", () => {
  it("goes on with the model picked on New chat once it becomes a chat", async () => {
    renderNewChat();
    await screen.findByText("Send the first message");
    fireEvent.click(screen.getByText("Pick Fable"));
    const draftId = await sendFirstMessage();
    expect(hoisted.models.get(draftId)).toBe("fable");

    await finishRun(draftId, "chat-new");
    await waitFor(() =>
      expect(screen.getByTestId("shown")).toHaveTextContent("chat chat-new"),
    );
    // Before, the chat forgot it: the box said the setting ("Opus") and the
    // next message went with no model, so on the setting.
    expect(hoisted.models.get("chat-new")).toBe("fable");
  });
});

describe("Each chat's effort", () => {
  function effortButton(): HTMLElement {
    return screen.getByRole("button", { name: /^How hard the agent thinks/ });
  }

  async function openChat(id: string): Promise<void> {
    fireEvent.click(screen.getByText(`Open ${id}`));
    await waitFor(() =>
      expect(screen.getByTestId("shown")).toHaveTextContent(`chat ${id}`),
    );
  }

  it("leaves a chat you marked unread unread when it shows only because the asked one is gone", async () => {
    window.localStorage.setItem(
      MARKS_KEY,
      JSON.stringify({ unread: ["chat-a", "chat-b"] }),
    );
    resetMarksForTests();
    renderAt("/threads?thread=chat-gone", [
      { path: "/threads", element: <ThreadsPage /> },
    ]);
    await waitFor(() =>
      expect(screen.getByTestId("shown")).toHaveTextContent(/chat chat-/),
    );
    const unread = (): unknown =>
      JSON.parse(window.localStorage.getItem(MARKS_KEY) ?? "{}").unread;
    expect(unread()).toEqual(["chat-a", "chat-b"]);
    await openChat("chat-b");
    await waitFor(() => expect(unread()).toEqual(["chat-a"]));
    window.localStorage.removeItem(MARKS_KEY);
  });

  it("stays with the chat it was picked in: Low in one chat leaves the next on the agent's own level", async () => {
    renderAt("/threads?thread=chat-a", [
      { path: "/threads", element: <ThreadsPage /> },
    ]);
    await waitFor(() =>
      expect(screen.getByTestId("shown")).toHaveTextContent("chat chat-a"),
    );
    // Never a bare "Effort" or "Default": the level that runs (Roei, 2026-12-14).
    expect(effortButton()).toHaveAccessibleName(
      "How hard the agent thinks: High",
    );
    fireEvent.click(effortButton());
    expect(screen.queryByRole("radio", { name: "Default" })).toBe(null);
    fireEvent.click(await screen.findByRole("radio", { name: "Low" }));
    await waitFor(() =>
      expect(effortButton()).toHaveAccessibleName(
        "How hard the agent thinks: Low",
      ),
    );
    expect(hoisted.efforts.get("chat-a")).toBe("low");

    await openChat("chat-b");
    // Before, the level was kept per agent: chat-b showed and sent Low too.
    // Now it shows, and sends, the level Claude Code runs at with no setting.
    expect(effortButton()).toHaveAccessibleName(
      "How hard the agent thinks: High",
    );
    expect(hoisted.efforts.get("chat-b")).toBe("high");

    await openChat("chat-a");
    expect(effortButton()).toHaveAccessibleName(
      "How hard the agent thinks: Low",
    );
  });
});
