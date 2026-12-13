// Settings, Chats: the stored prefs, and each place that reads them today
// (drafts, the two notifications, "Open folder in editor" in a chat's header).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  onApprovalNoticeEvent,
  resetApprovalNoticesForTests,
} from "./approval-notice";
import {
  DEFAULT_CHAT_PREFS,
  defaultAgent,
  defaultEffort,
  defaultMode,
  keepDrafts,
  notifyOnApproval,
  notifyOnFinish,
  readChatPrefs,
  useChatPrefs,
  worktreeByDefault,
  writeChatPrefs,
} from "./chat-prefs";
import { forgetKeptDrafts, readDraft, writeDraft } from "./drafts";
import type { ApprovalAsk, ThreadRunEvent } from "./model";
import { OpenFolderButton } from "./open-in-editor";
import { noticeRunEnd } from "./run-notice";

const KEY = "harbor.threads.prefs";

class FakeNotification {
  static permission: NotificationPermission = "granted";
  static requestPermission = vi.fn(
    async (): Promise<NotificationPermission> => "granted",
  );
  static shown: string[] = [];
  onclick: (() => void) | null = null;
  close = vi.fn();
  constructor(readonly title: string) {
    FakeNotification.shown.push(title);
  }
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete window.harbor;
});

describe("the stored prefs", () => {
  it("start on the defaults: Claude Code, last used, both notifications, drafts kept, no worktree", () => {
    expect(readChatPrefs()).toEqual(DEFAULT_CHAT_PREFS);
    expect(defaultAgent()).toBe("claude");
    expect(defaultMode("claude")).toBeNull();
    expect(defaultEffort("claude")).toBeNull();
    expect(notifyOnFinish()).toBe(true);
    expect(notifyOnApproval()).toBe(true);
    expect(keepDrafts()).toBe(true);
    expect(worktreeByDefault()).toBe(false);
  });

  it("keeps a change and answers every pref with it", () => {
    const next = writeChatPrefs({ defaultAgent: "codex", keepDrafts: false });
    expect(next.defaultAgent).toBe("codex");
    expect(next.notifyOnFinish).toBe(true);
    expect(readChatPrefs()).toEqual(next);
    expect(defaultAgent()).toBe("codex");
    expect(keepDrafts()).toBe(false);
  });

  it("drops a broken or hand-edited value for its default, field by field", () => {
    window.localStorage.setItem(
      KEY,
      JSON.stringify({
        defaultAgent: "vim",
        defaultMode: "yolo",
        defaultEffort: "turbo",
        notifyOnFinish: "no",
        worktreeByDefault: true,
      }),
    );
    expect(readChatPrefs()).toEqual({
      ...DEFAULT_CHAT_PREFS,
      worktreeByDefault: true,
    });
    window.localStorage.setItem(KEY, "{not json");
    expect(readChatPrefs()).toEqual(DEFAULT_CHAT_PREFS);
  });

  it("carries the old in-front switch over: on keeps showing them always", () => {
    window.localStorage.setItem(KEY, JSON.stringify({ notifyInFront: true }));
    expect(readChatPrefs().notifyWhen).toBe("always");
    window.localStorage.setItem(KEY, JSON.stringify({ notifyInFront: false }));
    expect(readChatPrefs().notifyWhen).toBe("hidden");
    window.localStorage.setItem(KEY, JSON.stringify({ notifyWhen: "bogus" }));
    expect(readChatPrefs().notifyWhen).toBe("hidden");
  });

  it("carries the old run switch over: off before keeps finish and errors off", () => {
    window.localStorage.setItem(KEY, JSON.stringify({ notifyOnFinish: false }));
    expect(readChatPrefs()).toMatchObject({
      notifyOnFinish: false,
      notifyOnError: false,
      notifyOnApproval: true,
      notifySound: false,
      notifyWhen: "hidden",
    });
    writeChatPrefs({ notifyOnError: true });
    expect(readChatPrefs()).toMatchObject({
      notifyOnFinish: false,
      notifyOnError: true,
    });
  });

  it("gives effort only to an agent whose CLI takes one", () => {
    writeChatPrefs({ defaultEffort: "high", defaultMode: "edits" });
    expect(defaultEffort("claude")).toBe("high");
    expect(defaultEffort("cursor")).toBeNull();
    expect(defaultMode("gemini")).toBe("edits");
  });

  it("starts Plan first in Look only on an agent Harbor cannot run in plan mode", () => {
    writeChatPrefs({ defaultMode: "plan" });
    expect(defaultMode("claude")).toBe("plan");
    expect(defaultMode("some-new-agent")).toBe("ask");
  });

  it("the hook sees a change made anywhere, and in another window", () => {
    const { result } = renderHook(() => useChatPrefs());
    expect(result.current.prefs.notifyOnFinish).toBe(true);
    act(() => result.current.set({ notifyOnFinish: false }));
    expect(result.current.prefs.notifyOnFinish).toBe(false);
    act(() => {
      window.localStorage.setItem(
        KEY,
        JSON.stringify({ notifyOnFinish: true, defaultAgent: "opencode" }),
      );
      window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    });
    expect(result.current.prefs.defaultAgent).toBe("opencode");
    expect(result.current.prefs.notifyOnFinish).toBe(true);
  });
});

describe("Keep chat drafts", () => {
  it("on: a draft is kept on this computer", () => {
    writeDraft("t1", "half a thought");
    expect(window.localStorage.getItem("harbor.threads.draft.t1")).toBe(
      "half a thought",
    );
    expect(readDraft("t1")).toBe("half a thought");
  });

  it("off: a draft lasts only while the app is open, and nothing is stored", () => {
    writeChatPrefs({ keepDrafts: false });
    writeDraft("t2", "not kept");
    expect(window.localStorage.getItem("harbor.threads.draft.t2")).toBeNull();
    expect(readDraft("t2")).toBe("not kept");
    writeDraft("t2", "  ");
    expect(readDraft("t2")).toBe("");
  });

  it("turning it off forgets the kept drafts, but an open box keeps its words", () => {
    writeDraft("t3", "kept before");
    writeChatPrefs({ keepDrafts: false });
    forgetKeptDrafts();
    expect(window.localStorage.getItem("harbor.threads.draft.t3")).toBeNull();
    expect(readDraft("t3")).toBe("kept before");
  });
});

describe("the notifications", () => {
  beforeEach(() => {
    FakeNotification.shown = [];
    vi.stubGlobal("Notification", FakeNotification);
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  });

  afterEach(() => {
    resetApprovalNoticesForTests();
  });

  const end = { vendor: "claude", prompt: "fix the login", error: null };
  const ask = {
    approvalId: "a",
    action: "run",
    detail: "npm test",
  } as ApprovalAsk;
  const card: ThreadRunEvent = {
    threadId: "t1",
    runId: "r1",
    kind: "approval",
    approval: ask,
  };

  it("when a run finishes: shown on, silent off", () => {
    noticeRunEnd("t1", end);
    expect(FakeNotification.shown).toEqual(["fix the login"]);
    writeChatPrefs({ notifyOnFinish: false });
    noticeRunEnd("t1", end);
    expect(FakeNotification.shown).toHaveLength(1);
  });

  it("when an approval waits: silent off, while the dock badge still counts", () => {
    const setBadgeCount = vi.fn();
    window.harbor = { setBadgeCount } as unknown as typeof window.harbor;
    writeChatPrefs({ notifyOnApproval: false });
    onApprovalNoticeEvent(card);
    expect(FakeNotification.shown).toHaveLength(0);
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
    resetApprovalNoticesForTests();
    writeChatPrefs({ notifyOnApproval: true });
    onApprovalNoticeEvent(card);
    expect(FakeNotification.shown).toEqual(["Your agent"]);
  });
});

describe("Open folder in editor", () => {
  function withQueries(node: React.ReactElement): React.ReactElement {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return <QueryClientProvider client={client}>{node}</QueryClientProvider>;
  }

  it("is not drawn in a browser, in an older app, or for a chat with no folder", () => {
    const { container, rerender } = render(
      <OpenFolderButton folder="/tmp/repo" />,
    );
    expect(container.innerHTML).toBe("");
    window.harbor = {
      openInEditor: vi.fn(),
    } as unknown as typeof window.harbor;
    rerender(<OpenFolderButton folder="/tmp/repo" />);
    expect(container.innerHTML).toBe("");
    window.harbor = {
      openFolderInEditor: vi.fn(),
    } as unknown as typeof window.harbor;
    rerender(<OpenFolderButton folder={null} />);
    expect(container.innerHTML).toBe("");
  });

  it("names the chosen editor and opens the chat's folder through the app", async () => {
    const openFolderInEditor = vi.fn(async () => ({
      ok: true,
      editor: "Zed",
    }));
    window.harbor = {
      openFolderInEditor,
      editors: async () => ({ found: ["Zed", "TextEdit"], chosen: "Zed" }),
    } as unknown as typeof window.harbor;
    render(withQueries(<OpenFolderButton folder="/Users/me/repo" />));
    const button = await screen.findByRole("button", {
      name: "Open folder in Zed",
    });
    fireEvent.click(button);
    await waitFor(() =>
      expect(openFolderInEditor).toHaveBeenCalledWith("/Users/me/repo"),
    );
  });
});
