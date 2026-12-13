import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { writeChatPrefs } from "./chat-prefs";
import {
  nameChatsInNotices,
  noticeRunEnd,
  OPEN_THREAD_EVENT,
  resetNoticeChatsForTests,
  runNotice,
} from "./run-notice";

describe("runNotice", () => {
  it("is titled with the chat's name and says it finished", () => {
    expect(
      runNotice(
        { vendor: "claude", prompt: "fix the login", error: null },
        "Login fixes",
      ),
    ).toEqual({ title: "Login fixes", body: "Finished" });
  });

  it("goes by the words it was asked when the chat has no name yet, cut short", () => {
    expect(
      runNotice({
        vendor: "claude",
        prompt: "[Image #1] fix   the\nlogin",
        error: null,
      })?.title,
    ).toBe("fix the login");
    const notice = runNotice({
      vendor: "codex",
      prompt: "word ".repeat(40),
      error: null,
    });
    expect(notice?.title.length).toBeLessThanOrEqual(82);
    expect(notice?.title.endsWith("...")).toBe(true);
    expect(
      runNotice({ vendor: "codex", prompt: " ", error: null })?.title,
    ).toBe("Codex");
  });

  it("says it stopped with an error, and nothing when you stopped it", () => {
    expect(
      runNotice(
        { vendor: "codex", prompt: "x", error: "Codex is not signed in." },
        "Login fixes",
      ),
    ).toEqual({ title: "Login fixes", body: "Stopped with an error" });
    expect(
      runNotice({ vendor: "codex", prompt: "x", error: "Stopped." }),
    ).toBeNull();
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

describe("noticeRunEnd", () => {
  const end = { vendor: "claude", prompt: "fix the login", error: null };

  beforeEach(() => {
    FakeNotification.shown = [];
    FakeNotification.permission = "granted";
    vi.stubGlobal("Notification", FakeNotification);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetNoticeChatsForTests();
    window.localStorage.clear();
  });

  it("gates a finished answer and an error each on its own switch", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const failed = { ...end, error: "The agent crashed." };
    writeChatPrefs({ notifyOnFinish: false });
    noticeRunEnd("t1", end);
    expect(FakeNotification.shown).toHaveLength(0);
    noticeRunEnd("t1", failed);
    expect(FakeNotification.shown.map((each) => each.options.body)).toEqual([
      "Stopped with an error",
    ]);
    writeChatPrefs({ notifyOnFinish: true, notifyOnError: false });
    noticeRunEnd("t1", failed);
    noticeRunEnd("t1", end);
    expect(FakeNotification.shown.map((each) => each.options.body)).toEqual([
      "Stopped with an error",
      "Finished",
    ]);
  });

  it("is silent unless the sound is on", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    noticeRunEnd("t1", end);
    expect(FakeNotification.shown[0]?.options.silent).toBe(true);
    writeChatPrefs({ notifySound: true });
    noticeRunEnd("t1", end);
    expect(FakeNotification.shown[1]?.options.silent).toBe(false);
  });

  it("shows while Harbor is in front only when asked to", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    noticeRunEnd("t1", end);
    expect(FakeNotification.shown).toHaveLength(0);
    writeChatPrefs({ notifyWhen: "always" });
    noticeRunEnd("t1", end);
    expect(FakeNotification.shown).toHaveLength(1);
  });

  it("stays quiet while Harbor is on screen, even from another app, unless asked", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    noticeRunEnd("t1", end);
    expect(FakeNotification.shown).toHaveLength(0);
    writeChatPrefs({ notifyWhen: "away" });
    noticeRunEnd("t1", end);
    expect(FakeNotification.shown).toHaveLength(1);
  });

  it("in another app only: stays quiet while Harbor has focus, even when covered", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    writeChatPrefs({ notifyWhen: "away" });
    noticeRunEnd("t1", end);
    expect(FakeNotification.shown).toHaveLength(0);
  });

  it("stays quiet while Harbor is the window in front", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    noticeRunEnd("t1", end);
    expect(FakeNotification.shown).toHaveLength(0);
  });

  it("tells you in the background, and a click opens the chat", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const focus = vi.spyOn(window, "focus").mockImplementation(() => {});
    const opened = vi.fn();
    window.addEventListener(OPEN_THREAD_EVENT, (event) =>
      opened((event as CustomEvent<string>).detail),
    );
    nameChatsInNotices((id) =>
      id === "t1" ? { title: "Login fixes", vendor: "claude" } : null,
    );
    noticeRunEnd("t1", end);
    expect(FakeNotification.shown).toHaveLength(1);
    const [shown] = FakeNotification.shown;
    expect(shown.title).toBe("Login fixes");
    expect(shown.options.body).toBe("Finished");
    shown.onclick?.();
    expect(focus).toHaveBeenCalled();
    expect(opened).toHaveBeenCalledWith("t1");
    expect(shown.close).toHaveBeenCalled();
  });

  it("asks once for permission, and never shows when it is refused", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    FakeNotification.permission = "denied";
    noticeRunEnd("t1", end);
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
    expect(FakeNotification.shown).toHaveLength(0);

    FakeNotification.permission = "default";
    noticeRunEnd("t1", end);
    expect(FakeNotification.requestPermission).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(FakeNotification.shown).toHaveLength(1));
  });
});
