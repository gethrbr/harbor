import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { AgentThread } from "./model";
import {
  archiveThread,
  arrangeThreads,
  carryMarks,
  deleteThread,
  isArchived,
  isDeleted,
  isMarkedUnread,
  markUnread,
  MARKS_KEY,
  NAME_LIMIT,
  NO_MARKS,
  parseMarks,
  pinThread,
  renameThread,
  resetMarksForTests,
  titleOf,
  useThreadMarks,
} from "./thread-marks";

const NOW = new Date("2026-12-10T12:00:00.000Z");
const ALL = { query: "", repo: null, agent: null };

function thread(id: string, overrides: Partial<AgentThread> = {}): AgentThread {
  const made: AgentThread = {
    id,
    vendor: "claude",
    originUrl: null,
    repo: "harbor-cloud",
    branch: "main",
    cwd: "/Users/me/harbor",
    at: "2026-12-10T11:00:00.000Z",
    prompts: [{ text: `prompt ${id}`, at: "2026-12-10T11:00:00.000Z" }],
    reply: null,
    delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
    ...overrides,
  };
  // The CLI names a chat (`title`); here, by its first prompt, so these tests stay on the list.
  return { ...made, title: made.title ?? made.prompts[0]?.text };
}

afterEach(() => {
  window.localStorage.clear();
  resetMarksForTests();
});

describe("carryMarks", () => {
  it("moves a pin in place and copies the name to the chat's new session", () => {
    window.localStorage.setItem(
      MARKS_KEY,
      JSON.stringify({
        names: { "claude-1": "Cart fix" },
        pinned: ["other", "claude-1", "last"],
      }),
    );
    carryMarks("claude-1", "codex-9");
    const kept = parseMarks(window.localStorage.getItem(MARKS_KEY));
    expect(kept.pinned).toEqual(["other", "codex-9", "last"]);
    expect(kept.names["codex-9"]).toBe("Cart fix");
  });

  it("leaves the marks alone for a chat with neither", () => {
    window.localStorage.setItem(MARKS_KEY, JSON.stringify({ pinned: ["a"] }));
    carryMarks("b", "c");
    expect(parseMarks(window.localStorage.getItem(MARKS_KEY)).pinned).toEqual([
      "a",
    ]);
  });
});

describe("parseMarks", () => {
  it("starts empty from nothing or from broken storage", () => {
    expect(parseMarks(null)).toEqual(NO_MARKS);
    expect(parseMarks("{not json")).toEqual(NO_MARKS);
    expect(parseMarks("[1,2]")).toEqual(NO_MARKS);
  });

  it("keeps only well-formed names, pins and archive times", () => {
    const marks = parseMarks(
      JSON.stringify({
        names: { a: "  Login fix ", b: "", c: 4 },
        pinned: ["a", "a", 3, "b"],
        archived: { a: "2026-12-10T10:00:00.000Z", b: "yesterday", c: null },
      }),
    );
    expect(marks).toEqual({
      names: { a: "Login fix" },
      pinned: ["a", "b"],
      archived: { a: "2026-12-10T10:00:00.000Z" },
      unread: [],
      deleted: {},
    });
  });

  it("keeps well-formed unread ids and delete times", () => {
    const marks = parseMarks(
      JSON.stringify({
        unread: ["a", "a", 7, "b"],
        deleted: { a: "2026-12-10T10:00:00.000Z", b: "soon" },
      }),
    );
    expect(marks.unread).toEqual(["a", "b"]);
    expect(marks.deleted).toEqual({ a: "2026-12-10T10:00:00.000Z" });
  });
});

describe("mark unread", () => {
  it("marks and unmarks, and gives the same marks back when nothing changes", () => {
    const marked = markUnread(NO_MARKS, "a", true);
    expect(isMarkedUnread("a", marked)).toBe(true);
    expect(markUnread(marked, "a", true)).toBe(marked);
    const read = markUnread(marked, "a", false);
    expect(isMarkedUnread("a", read)).toBe(false);
    expect(markUnread(NO_MARKS, "a", false)).toBe(NO_MARKS);
  });
});

describe("delete from Harbor", () => {
  it("hides the thread from the list and the archive, for good", () => {
    const threads = [
      thread("old", { at: "2026-12-10T09:00:00.000Z" }),
      thread("gone", { at: "2026-12-10T10:00:00.000Z" }),
    ];
    let marks = archiveThread(NO_MARKS, "gone", true, NOW);
    marks = deleteThread(marks, "gone", true, NOW);
    expect(isDeleted("gone", marks)).toBe(true);
    expect(
      arrangeThreads(threads, ALL, marks, false).threads.map((t) => t.id),
    ).toEqual(["old"]);
    expect(arrangeThreads(threads, ALL, marks, true).archivedCount).toBe(0);
    // Even after the chat moves on (unlike archive).
    const later = [
      ...threads.slice(0, 1),
      thread("gone", { at: "2026-12-11T10:00:00.000Z" }),
    ];
    expect(
      arrangeThreads(later, ALL, marks, false).threads.map((t) => t.id),
    ).toEqual(["old"]);
  });

  it("drops its pin and unread mark, and Undo brings it back plain", () => {
    let marks = pinThread(NO_MARKS, "a", true);
    marks = markUnread(marks, "a", true);
    marks = deleteThread(marks, "a", true, NOW);
    expect(marks.pinned).toEqual([]);
    expect(marks.unread).toEqual([]);
    const back = deleteThread(marks, "a", false, NOW);
    expect(isDeleted("a", back)).toBe(false);
    expect(
      arrangeThreads([thread("a")], ALL, back, false).threads.map((t) => t.id),
    ).toEqual(["a"]);
  });
});

describe("renameThread", () => {
  it("names a thread, squashing spaces and cutting a long name", () => {
    const named = renameThread(NO_MARKS, "a", "  the   login\nbug ");
    expect(named.names.a).toBe("the login bug");
    const long = renameThread(NO_MARKS, "a", "x".repeat(500));
    expect(long.names.a).toHaveLength(NAME_LIMIT);
  });

  it("an empty name gives the thread back its own", () => {
    const named = renameThread(NO_MARKS, "a", "Mine");
    expect(titleOf(thread("a"), named)).toBe("Mine");
    const cleared = renameThread(named, "a", "   ");
    expect(cleared.names).toEqual({});
    expect(titleOf(thread("a"), cleared)).toBe("prompt a");
  });
});

describe("pin and archive", () => {
  it("pins in the order pinned, once each", () => {
    let marks = pinThread(NO_MARKS, "a", true);
    marks = pinThread(marks, "b", true);
    marks = pinThread(marks, "a", true);
    expect(marks.pinned).toEqual(["b", "a"]);
    expect(pinThread(marks, "b", false).pinned).toEqual(["a"]);
  });

  it("archiving unpins, and pinning brings an archived thread back", () => {
    const pinned = pinThread(NO_MARKS, "a", true);
    const archived = archiveThread(pinned, "a", true, NOW);
    expect(archived.pinned).toEqual([]);
    expect(isArchived(thread("a"), archived)).toBe(true);
    const back = pinThread(archived, "a", true);
    expect(isArchived(thread("a"), back)).toBe(false);
    expect(back.pinned).toEqual(["a"]);
  });

  it("an archived thread comes back when it moves on after", () => {
    const marks = archiveThread(NO_MARKS, "a", true, NOW);
    expect(isArchived(thread("a"), marks)).toBe(true);
    expect(
      isArchived(thread("a", { at: "2026-12-10T12:05:00.000Z" }), marks),
    ).toBe(false);
    expect(isArchived(thread("a"), archiveThread(marks, "a", false, NOW))).toBe(
      false,
    );
  });
});

describe("arrangeThreads", () => {
  const threads = [
    thread("new", { at: "2026-12-10T11:30:00.000Z" }),
    thread("mid", { at: "2026-12-10T11:20:00.000Z" }),
    thread("old", { at: "2026-12-10T11:10:00.000Z" }),
  ];

  it("puts pinned threads first and leaves archived ones out", () => {
    let marks = pinThread(NO_MARKS, "old", true);
    marks = archiveThread(marks, "mid", true, NOW);
    const { threads: shown, archivedCount } = arrangeThreads(
      threads,
      ALL,
      marks,
      false,
    );
    expect(shown.map((t) => t.id)).toEqual(["old", "new"]);
    expect(archivedCount).toBe(1);
  });

  it("shows only the archived ones when asked", () => {
    const marks = archiveThread(NO_MARKS, "mid", true, NOW);
    expect(
      arrangeThreads(threads, ALL, marks, true).threads.map((t) => t.id),
    ).toEqual(["mid"]);
  });

  it("finds a thread by the name you gave it, and still by its words", () => {
    const marks = renameThread(NO_MARKS, "mid", "Billing page");
    const byName = arrangeThreads(
      threads,
      { ...ALL, query: "billing" },
      marks,
      false,
    );
    expect(byName.threads.map((t) => t.id)).toEqual(["mid"]);
    const byWords = arrangeThreads(
      threads,
      { ...ALL, query: "prompt old" },
      marks,
      false,
    );
    expect(byWords.threads.map((t) => t.id)).toEqual(["old"]);
  });

  it("keeps the agent filter when searching by name", () => {
    const mixed = [...threads, thread("cx", { vendor: "codex" })];
    const marks = renameThread(
      renameThread(NO_MARKS, "cx", "Billing"),
      "new",
      "Billing too",
    );
    const shown = arrangeThreads(
      mixed,
      { query: "billing", repo: null, agent: "codex" },
      marks,
      false,
    );
    expect(shown.threads.map((t) => t.id)).toEqual(["cx"]);
  });
});

describe("useThreadMarks", () => {
  it("keeps marks on this computer and shares them between readers", () => {
    const first = renderHook(() => useThreadMarks());
    const second = renderHook(() => useThreadMarks());
    act(() => first.result.current.rename("a", "Login"));
    act(() => first.result.current.pin("b", true));
    expect(second.result.current.marks.names).toEqual({ a: "Login" });
    expect(second.result.current.marks.pinned).toEqual(["b"]);
    const kept = parseMarks(window.localStorage.getItem(MARKS_KEY));
    expect(kept.names).toEqual({ a: "Login" });
    expect(kept.pinned).toEqual(["b"]);
  });

  it("marks unread and deletes through the hook, and keeps both", () => {
    const { result } = renderHook(() => useThreadMarks());
    act(() => result.current.markUnread("a", true));
    act(() => result.current.remove("b", true));
    expect(result.current.marks.unread).toEqual(["a"]);
    const kept = parseMarks(window.localStorage.getItem(MARKS_KEY));
    expect(kept.unread).toEqual(["a"]);
    expect(Object.keys(kept.deleted)).toEqual(["b"]);
  });

  it("reads what an earlier visit kept", () => {
    window.localStorage.setItem(
      MARKS_KEY,
      JSON.stringify({ names: { a: "Kept" }, pinned: [], archived: {} }),
    );
    const { result } = renderHook(() => useThreadMarks());
    expect(result.current.marks.names).toEqual({ a: "Kept" });
  });
});
