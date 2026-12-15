import { beforeEach, describe, expect, it } from "vitest";

import { type ChangedFile, parsePatch } from "./changes-model";
import {
  addComment,
  changedComments,
  clearSent,
  commentPlace,
  COMMENTS_INTRO,
  deleteComment,
  type DiffComment,
  dropHeldComments,
  editComment,
  formatComments,
  lineWords,
  markSent,
  MAX_COMMENT,
  MAX_COMMENTS,
  newSideOf,
  placeComment,
  readComments,
  subscribeComments,
} from "./diff-comments";

const PATCH = [
  "@@ -1,4 +1,5 @@",
  " line 1",
  " line 2",
  "-line 3",
  "+line three",
  "+line 3b",
  " line 4",
  "",
].join("\n");

function comment(overrides: Partial<DiffComment> = {}): DiffComment {
  return {
    id: "c1",
    path: "src/app.ts",
    start: 3,
    end: 3,
    code: ["line three"],
    text: "Name it plainly.",
    at: "2026-12-15T10:00:00.000Z",
    sent: false,
    ...overrides,
  };
}

function file(overrides: Partial<ChangedFile> = {}): ChangedFile {
  return {
    path: "src/app.ts",
    oldPath: null,
    status: "modified",
    additions: 2,
    deletions: 1,
    patch: PATCH,
    skipped: null,
    cut: false,
    untracked: false,
    ...overrides,
  };
}

describe("words for a comment's place", () => {
  it("says one line or a range", () => {
    expect(commentPlace({ path: "a.ts", start: 4, end: 4 })).toBe("a.ts:4");
    expect(commentPlace({ path: "a.ts", start: 4, end: 7 })).toBe("a.ts:4-7");
    expect(lineWords(4, 4)).toBe("Line 4");
    expect(lineWords(4, 7)).toBe("Lines 4 to 7");
  });
});

describe("placing a comment in a diff", () => {
  const side = newSideOf(parsePatch(PATCH));

  it("reads the new side only: removed lines have no number there", () => {
    expect([...side.entries()]).toEqual([
      [1, "line 1"],
      [2, "line 2"],
      [3, "line three"],
      [4, "line 3b"],
      [5, "line 4"],
    ]);
  });

  it("stays on its lines while their code is the same", () => {
    expect(placeComment(comment(), side)).toEqual({
      kind: "here",
      start: 3,
      end: 3,
    });
    expect(
      placeComment(
        comment({ start: 3, end: 4, code: ["line three", "line 3b"] }),
        side,
      ),
    ).toEqual({ kind: "here", start: 3, end: 4 });
  });

  it("moves with its code when lines were added above it", () => {
    const moved = newSideOf(
      parsePatch("@@ -1,2 +1,4 @@\n+new a\n+new b\n line 1\n line three\n"),
    );
    expect(placeComment(comment(), moved)).toEqual({
      kind: "here",
      start: 4,
      end: 4,
    });
  });

  it("goes to the nearest copy when the same code is shown twice", () => {
    const twice = new Map([
      [1, "x"],
      [9, "x"],
      [12, "x"],
    ]);
    expect(
      placeComment(comment({ start: 10, end: 10, code: ["x"] }), twice),
    ).toEqual({ kind: "here", start: 9, end: 9 });
  });

  it("says changed when its line now holds other code", () => {
    const edited = newSideOf(parsePatch("@@ -3 +3 @@\n-line 3\n+line 3 now\n"));
    expect(placeComment(comment(), edited)).toEqual({ kind: "changed" });
  });

  it("says changed when only part of a range still matches", () => {
    expect(
      placeComment(
        comment({ start: 3, end: 4, code: ["line three", "gone"] }),
        side,
      ),
    ).toEqual({ kind: "changed" });
  });

  it("says absent when neither its lines nor its code are in the diff", () => {
    expect(
      placeComment(comment({ start: 90, end: 90, code: ["far"] }), side),
    ).toEqual({ kind: "absent" });
  });

  it("finds the comments whose code left the working diff", () => {
    const here = comment({ id: "here" });
    const changed = comment({ id: "changed", code: ["other"] });
    const elsewhere = comment({ id: "elsewhere", path: "gone.ts" });
    expect(
      changedComments([here, changed, elsewhere], [file()], parsePatch),
    ).toEqual(new Set(["changed", "elsewhere"]));
  });
});

describe("the message sent to the agent", () => {
  it("opens with the intro, then place, code and comment, by file and line", () => {
    const text = formatComments([
      comment({
        id: "b",
        path: "src/b.ts",
        start: 2,
        end: 3,
        code: ["one", "two"],
        text: "  Split these.  ",
      }),
      comment({ id: "a" }),
      comment({
        id: "c",
        path: "src/b.ts",
        start: 1,
        end: 1,
        code: ["zero"],
        text: "Keep.",
      }),
    ]);
    expect(text).toBe(
      [
        COMMENTS_INTRO,
        "",
        "src/app.ts:3",
        "```",
        "line three",
        "```",
        "Name it plainly.",
        "",
        "src/b.ts:1",
        "```",
        "zero",
        "```",
        "Keep.",
        "",
        "src/b.ts:2-3",
        "```",
        "one",
        "two",
        "```",
        "Split these.",
        "",
      ].join("\n"),
    );
  });

  it("fences code with a fence longer than its own backticks", () => {
    const text = formatComments([comment({ code: ["const a = ```x```;"] })]);
    expect(text).toContain("\n````\nconst a = ```x```;\n````\n");
  });

  it("says when a comment's code has changed since", () => {
    const text = formatComments([comment()], new Set(["c1"]));
    expect(text).toContain(
      "src/app.ts:3 (this code has changed since the comment)\n",
    );
  });

  it("never uses an em dash", () => {
    expect(formatComments([comment()], new Set(["c1"]))).not.toContain(
      String.fromCharCode(0x2014),
    );
  });
});

describe("keeping comments per chat", () => {
  beforeEach(() => {
    window.localStorage.clear();
    dropHeldComments();
  });

  it("keeps them across a reload, apart for each chat", () => {
    const kept = addComment("chat-a", {
      path: "src/app.ts",
      start: 3,
      end: 3,
      code: ["line three"],
      text: "  Rename.  ",
    });
    expect(kept).toMatchObject({ text: "Rename.", sent: false });
    dropHeldComments();
    expect(readComments("chat-a")).toEqual([kept]);
    expect(readComments("chat-b")).toEqual([]);
    expect(readComments(null)).toEqual([]);
  });

  it("returns the same array until something changes", () => {
    addComment("chat-a", {
      path: "a",
      start: 1,
      end: 1,
      code: ["x"],
      text: "y",
    });
    const first = readComments("chat-a");
    expect(readComments("chat-a")).toBe(first);
    markSent("chat-a", []);
    expect(readComments("chat-a")).not.toBe(first);
  });

  it("edits, marks sent, clears sent and deletes", () => {
    const one = addComment("c", {
      path: "a",
      start: 1,
      end: 1,
      code: ["x"],
      text: "first",
    });
    const two = addComment("c", {
      path: "a",
      start: 2,
      end: 2,
      code: ["y"],
      text: "second",
    });
    markSent("c", [one.id, two.id]);
    expect(readComments("c").every((saved) => saved.sent)).toBe(true);
    // An edit is new words the agent has not seen: unsent again.
    editComment("c", one.id, "first, again");
    expect(readComments("c")[0]).toMatchObject({
      text: "first, again",
      sent: false,
    });
    clearSent("c");
    expect(readComments("c").map((saved) => saved.id)).toEqual([one.id]);
    deleteComment("c", one.id);
    expect(readComments("c")).toEqual([]);
    expect(window.localStorage.getItem("harbor.threads.comments.c")).toBeNull();
  });

  it("tells listeners when comments change", () => {
    let calls = 0;
    const stop = subscribeComments(() => {
      calls += 1;
    });
    addComment("c", { path: "a", start: 1, end: 1, code: ["x"], text: "y" });
    stop();
    addComment("c", { path: "a", start: 1, end: 1, code: ["x"], text: "z" });
    expect(calls).toBe(1);
  });

  it("reads unreadable storage as none, and skips malformed entries", () => {
    window.localStorage.setItem("harbor.threads.comments.bad", "{not json");
    expect(readComments("bad")).toEqual([]);
    window.localStorage.setItem(
      "harbor.threads.comments.mixed",
      JSON.stringify([comment(), { id: 3 }, "x"]),
    );
    expect(readComments("mixed")).toEqual([comment()]);
  });

  it("cuts long words and keeps only the newest comments past the cap", () => {
    const long = addComment("c", {
      path: "a",
      start: 1,
      end: 1,
      code: ["x"],
      text: "w".repeat(MAX_COMMENT + 50),
    });
    expect(long.text).toHaveLength(MAX_COMMENT);
    for (let index = 0; index < MAX_COMMENTS; index += 1) {
      addComment("c", {
        path: "a",
        start: 1,
        end: 1,
        code: ["x"],
        text: `n${index}`,
      });
    }
    const kept = readComments("c");
    expect(kept).toHaveLength(MAX_COMMENTS);
    expect(kept.some((saved) => saved.id === long.id)).toBe(false);
  });
});
