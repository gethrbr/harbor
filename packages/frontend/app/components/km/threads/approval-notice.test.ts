import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  approvalNotice,
  nextWaiting,
  onApprovalNoticeEvent,
  resetApprovalNoticesForTests,
  scrollToApprovals,
  type WaitingCards,
  waitingCount,
  watchApprovalNotices,
} from "./approval-notice";
import { writeChatPrefs } from "./chat-prefs";
import type { ApprovalAsk, ThreadRunEvent } from "./model";
import { OPEN_THREAD_EVENT } from "./run-notice";

function ask(approvalId: string, detail = "npm test"): ApprovalAsk {
  return {
    approvalId,
    tool: "Bash",
    action: "run",
    detail,
    note: null,
    body: null,
    diff: null,
    file: null,
    scope: "npm test",
    cwd: "/tmp/repo",
    expiresAt: "2026-12-11T12:10:00.000Z",
  } as ApprovalAsk;
}

function card(threadId: string, runId: string, id: string): ThreadRunEvent {
  return { threadId, runId, kind: "approval", approval: ask(id) };
}

describe("approvalNotice", () => {
  it("names the chat and says what the agent wants to do", () => {
    expect(
      approvalNotice({ title: "Fix the login", vendor: "claude" }, ask("a")),
    ).toEqual({
      title: "Fix the login",
      body: "Waiting for your OK to run: npm test",
    });
    expect(
      approvalNotice(
        { title: "Tidy the page", vendor: "codex" },
        { action: "fetch", detail: "https://example.com" },
      ).body,
    ).toBe("Waiting for your OK to open: https://example.com");
  });

  it("falls back to the agent, then to plain words, when the chat has no name", () => {
    expect(approvalNotice({ title: "", vendor: "codex" }, ask("a")).title).toBe(
      "Codex",
    );
    expect(approvalNotice(null, { action: "edit", detail: "" })).toEqual({
      title: "Your agent",
      body: "Waiting for your OK to edit",
    });
  });

  it("cuts a long command", () => {
    const body = approvalNotice(null, {
      action: "run",
      detail: "x ".repeat(200),
    }).body;
    expect(body.length).toBeLessThanOrEqual(
      "Waiting for your OK to run: ".length + 90,
    );
    expect(body.endsWith("...")).toBe(true);
  });
});

describe("nextWaiting", () => {
  it("adds cards, takes answered ones out, and a run's end takes the rest", () => {
    let waiting: WaitingCards = new Map();
    waiting = nextWaiting(waiting, card("t1", "r1", "a"));
    waiting = nextWaiting(waiting, card("t1", "r1", "b"));
    waiting = nextWaiting(waiting, card("t2", "r2", "c"));
    expect(waitingCount(waiting)).toBe(2);
    waiting = nextWaiting(waiting, {
      threadId: "t1",
      runId: "r1",
      kind: "approval-done",
      approvalId: "a",
      decision: "allow",
    });
    expect(waitingCount(waiting)).toBe(2);
    waiting = nextWaiting(waiting, {
      threadId: "t1",
      runId: "r1",
      kind: "done",
      ok: true,
    } as ThreadRunEvent);
    expect(waitingCount(waiting)).toBe(1);
    expect(waiting.has("t1")).toBe(false);
  });

  it("drops the last run's cards when a new run asks, and leaves other events alone", () => {
    let waiting: WaitingCards = nextWaiting(new Map(), card("t1", "r1", "a"));
    waiting = nextWaiting(waiting, card("t1", "r2", "b"));
    expect([...(waiting.get("t1")?.keys() ?? [])]).toEqual(["b"]);
    const same = nextWaiting(waiting, {
      threadId: "t9",
      runId: "r9",
      kind: "approval-done",
      approvalId: "z",
      decision: "deny",
    });
    expect(same).toBe(waiting);
  });
});

class FakeNotification {
  static permission: NotificationPermission = "granted";
  static requestPermission = vi.fn(
    async (): Promise<NotificationPermission> => "granted",
  );
  static shown: FakeNotification[] = [];
  onclick: (() => void) | null = null;
  close = vi.fn();
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    FakeNotification.shown.push(this);
  }
}

describe("onApprovalNoticeEvent", () => {
  const setBadgeCount = vi.fn();
  let listener: ((event: ThreadRunEvent) => void) | null = null;

  beforeEach(() => {
    FakeNotification.shown = [];
    vi.stubGlobal("Notification", FakeNotification);
    window.harbor = {
      setBadgeCount,
      onThreadEvent: (listen: (event: ThreadRunEvent) => void) => {
        listener = listen;
        return () => undefined;
      },
    } as unknown as typeof window.harbor;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setBadgeCount.mockReset();
    resetApprovalNoticesForTests();
    delete window.harbor;
    listener = null;
  });

  it("tells you in the background and counts the chats on the badge", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    watchApprovalNotices((id) =>
      id === "t1" ? { title: "Fix the login", vendor: "codex" } : null,
    );
    listener?.(card("t1", "r1", "a"));
    expect(FakeNotification.shown).toHaveLength(1);
    expect(FakeNotification.shown[0]?.title).toBe("Fix the login");
    expect(FakeNotification.shown[0]?.options.body).toBe(
      "Waiting for your OK to run: npm test",
    );
    expect(FakeNotification.shown[0]?.options.tag).toBe("harbor-approval-t1");
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
    listener?.(card("t2", "r2", "b"));
    expect(setBadgeCount).toHaveBeenLastCalledWith(2);
    listener?.({
      threadId: "t1",
      runId: "r1",
      kind: "done",
      ok: true,
    } as ThreadRunEvent);
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
  });

  it("stays quiet in front but still counts, and a click opens the chat", () => {
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    onApprovalNoticeEvent(card("t1", "r1", "a"));
    expect(FakeNotification.shown).toHaveLength(0);
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);

    focus.mockReturnValue(false);
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const opened = vi.fn();
    window.addEventListener(OPEN_THREAD_EVENT, (event) =>
      opened((event as CustomEvent<string>).detail),
    );
    vi.spyOn(window, "focus").mockImplementation(() => undefined);
    onApprovalNoticeEvent(card("t3", "r3", "c"));
    FakeNotification.shown[0]?.onclick?.();
    expect(opened).toHaveBeenCalledWith("t3");
  });
});

describe("telling about a card once", () => {
  beforeEach(() => {
    FakeNotification.shown = [];
    vi.stubGlobal("Notification", FakeNotification);
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetApprovalNoticesForTests();
    window.localStorage.clear();
  });

  it("never tells twice for a replayed card, even after it was answered", () => {
    onApprovalNoticeEvent(card("t1", "r1", "a"));
    onApprovalNoticeEvent(card("t1", "r1", "a"));
    onApprovalNoticeEvent({
      threadId: "t1",
      runId: "r1",
      kind: "approval-done",
      approvalId: "a",
      decision: "allow",
    });
    onApprovalNoticeEvent(card("t1", "r1", "a"));
    expect(FakeNotification.shown).toHaveLength(1);
    onApprovalNoticeEvent(card("t1", "r1", "b"));
    expect(FakeNotification.shown).toHaveLength(2);
  });

  it("says nothing for an ask Harbor answered from a remembered grant", () => {
    onApprovalNoticeEvent({
      threadId: "t1",
      runId: "r1",
      kind: "approval-auto",
      auto: { autoId: "x" },
    } as unknown as ThreadRunEvent);
    expect(FakeNotification.shown).toHaveLength(0);
  });

  it("stays quiet with its switch off, and follows the sound and when-to-show choice", () => {
    writeChatPrefs({ notifyOnApproval: false });
    onApprovalNoticeEvent(card("t1", "r1", "a"));
    expect(FakeNotification.shown).toHaveLength(0);
    writeChatPrefs({
      notifyOnApproval: true,
      notifySound: true,
      notifyWhen: "always",
    });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    onApprovalNoticeEvent(card("t1", "r1", "b"));
    expect(FakeNotification.shown).toHaveLength(1);
    expect(FakeNotification.shown[0]?.options.silent).toBe(false);
  });
});

describe("scrollToApprovals", () => {
  it("scrolls the chat's cards into view once they are drawn", () => {
    const box = document.createElement("div");
    box.setAttribute("data-approvals", "t1");
    box.appendChild(document.createElement("section"));
    document.body.appendChild(box);
    const scroll = vi.fn();
    box.scrollIntoView = scroll;
    scrollToApprovals("t1", 0);
    expect(scroll).toHaveBeenCalledWith({ block: "center" });
    box.remove();
  });
});
