import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ChangedFile } from "./changes-model";
import { ChangesPanel } from "./changes-panel";
import { CommentBox, CommentsBar } from "./diff-comment-parts";
import {
  addComment,
  COMMENTS_INTRO,
  dropHeldComments,
  readComments,
} from "./diff-comments";
import { DiffView } from "./diff-view";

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

const CHAT = "chat-1";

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

function seed(text = "Rename it.", line = 3, code = "line three"): string {
  return addComment(CHAT, {
    path: "src/app.ts",
    start: line,
    end: line,
    code: [code],
    text,
  }).id;
}

beforeEach(() => {
  window.localStorage.clear();
  dropHeldComments();
});

describe("the comment box", () => {
  it("takes focus, saves on Cmd+Enter and Ctrl+Enter, and not when empty", () => {
    const onSave = vi.fn();
    render(<CommentBox label="Line 3" onSave={onSave} onCancel={vi.fn()} />);
    const box = screen.getByRole("textbox", { name: "Comment on line 3" });
    expect(box).toHaveFocus();
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Comment" })).toBeDisabled();
    fireEvent.change(box, { target: { value: "Use a map." } });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave).toHaveBeenLastCalledWith("Use a map.");
  });

  it("does not save on a plain Enter: that is a new line", () => {
    const onSave = vi.fn();
    render(<CommentBox label="Line 3" onSave={onSave} onCancel={vi.fn()} />);
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "a" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onSave).not.toHaveBeenCalled();
  });

  it("closes on Escape and on Cancel", () => {
    const onCancel = vi.fn();
    render(<CommentBox label="Line 3" onSave={vi.fn()} onCancel={onCancel} />);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it("starts with the words being edited and says Save", () => {
    render(
      <CommentBox
        label="Line 3"
        initial="Old words"
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByRole("textbox")).toHaveValue("Old words");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });
});

describe("commenting in a diff", () => {
  it("shows no + without a chat, and none on removed lines", () => {
    const { unmount } = render(<DiffView patch={PATCH} cut={false} />);
    expect(screen.queryByRole("button", { name: /^Comment on line/ })).toBe(
      null,
    );
    unmount();
    render(
      <DiffView
        patch={PATCH}
        cut={false}
        comments={{ chatId: CHAT, path: "src/app.ts" }}
      />,
    );
    // Five lines on the new side; the removed "line 3" has none.
    expect(
      screen.getAllByRole("button", { name: /^Comment on line/ }),
    ).toHaveLength(5);
  });

  it("opens a box under a line, saves with Cmd+Enter, and shows the comment there", () => {
    render(
      <DiffView
        patch={PATCH}
        cut={false}
        comments={{ chatId: CHAT, path: "src/app.ts" }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Comment on line 3" }));
    const box = screen.getByRole("textbox", { name: "Comment on line 3" });
    fireEvent.change(box, { target: { value: "Name it plainly." } });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(readComments(CHAT)).toEqual([
      expect.objectContaining({
        path: "src/app.ts",
        start: 3,
        end: 3,
        code: ["line three"],
        text: "Name it plainly.",
      }),
    ]);
    const card = screen.getByText("Name it plainly.").closest("[data-comment]");
    // Drawn right under its line.
    expect(card?.previousElementSibling).toHaveTextContent("line three");
    expect(card).toHaveTextContent("Line 3");
  });

  it("picks a range by dragging across lines, within one hunk", () => {
    render(
      <DiffView
        patch={PATCH}
        cut={false}
        comments={{ chatId: CHAT, path: "src/app.ts" }}
      />,
    );
    const plus = screen.getByRole("button", { name: "Comment on line 2" });
    fireEvent.mouseDown(plus, { button: 0 });
    const lineFour = screen
      .getByRole("button", { name: "Comment on line 4" })
      .closest("[data-kind]");
    if (!lineFour) throw new Error("no row for line 4");
    fireEvent.mouseEnter(lineFour);
    // Lines 2, 3 and 4 of the new side; the removed line between is not picked.
    expect(document.querySelectorAll("[data-picked]")).toHaveLength(3);
    act(() => {
      window.dispatchEvent(new MouseEvent("mouseup"));
    });
    const box = screen.getByRole("textbox", {
      name: "Comment on lines 2 to 4",
    });
    fireEvent.change(box, { target: { value: "Fold these." } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    expect(readComments(CHAT)[0]).toMatchObject({
      start: 2,
      end: 4,
      code: ["line 2", "line three", "line 3b"],
    });
  });

  it("closes the box with Escape and keeps nothing", () => {
    render(
      <DiffView
        patch={PATCH}
        cut={false}
        comments={{ chatId: CHAT, path: "src/app.ts" }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Comment on line 1" }));
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "never mind" } });
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(readComments(CHAT)).toEqual([]);
  });

  it("edits and deletes a saved comment", () => {
    seed();
    render(
      <DiffView
        patch={PATCH}
        cut={false}
        comments={{ chatId: CHAT, path: "src/app.ts" }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const box = screen.getByRole("textbox");
    expect(box).toHaveValue("Rename it.");
    fireEvent.change(box, { target: { value: "Rename it to total." } });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    expect(screen.getByText("Rename it to total.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(screen.queryByText("Rename it to total.")).toBeNull();
    expect(readComments(CHAT)).toEqual([]);
  });

  it("follows its code when the file moved, and says Line changed when the code is gone", () => {
    seed("About line three.");
    const moved = "@@ -1,2 +1,4 @@\n+new a\n+new b\n line 1\n line three\n";
    const { rerender } = render(
      <DiffView
        patch={moved}
        cut={false}
        comments={{ chatId: CHAT, path: "src/app.ts", strays: true }}
      />,
    );
    const card = screen
      .getByText("About line three.")
      .closest("[data-comment]");
    expect(card).toHaveTextContent("Line 4");
    expect(card?.previousElementSibling).toHaveTextContent("line three");

    rerender(
      <DiffView
        patch={"@@ -3 +3 @@\n-line three\n+line 3 rewritten\n"}
        cut={false}
        comments={{ chatId: CHAT, path: "src/app.ts", strays: true }}
      />,
    );
    const stray = screen
      .getByText("About line three.")
      .closest("[data-comment]");
    expect(stray).toHaveTextContent("Line 3 changed");
    // The code as it was, so the comment still reads.
    expect(stray).toHaveTextContent("line three");
  });

  it("keeps an open box and its words under its line when lines are added above it", () => {
    const target = { chatId: CHAT, path: "src/app.ts", strays: true };
    const { rerender } = render(
      <DiffView patch={PATCH} cut={false} comments={target} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Comment on line 3" }));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Half typed" },
    });
    // The agent adds two lines at the top while the person types.
    const shifted = [
      "@@ -1,4 +1,7 @@",
      "+new a",
      "+new b",
      " line 1",
      " line 2",
      "-line 3",
      "+line three",
      "+line 3b",
      " line 4",
      "",
    ].join("\n");
    rerender(<DiffView patch={shifted} cut={false} comments={target} />);
    const box = screen.getByRole("textbox", { name: "Comment on line 5" });
    expect(box).toHaveValue("Half typed");
    expect(box).toHaveFocus();
    const boxRoot = box.closest("[data-comment-box]");
    // Still right under the line it was opened on, not under "line 2" now on row 3.
    expect(boxRoot?.previousElementSibling).toHaveTextContent("line three");
    expect(boxRoot).not.toHaveTextContent("changed");
    // Saved on the line as it is now.
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    expect(readComments(CHAT)[0]).toMatchObject({
      start: 5,
      end: 5,
      code: ["line three"],
      text: "Half typed",
    });
  });

  it("keeps an open box at the top, saying Line changed, when its line is gone", () => {
    const target = { chatId: CHAT, path: "src/app.ts", strays: true };
    const { rerender } = render(
      <DiffView patch={PATCH} cut={false} comments={target} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Comment on line 3" }));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Still mine" },
    });
    rerender(
      <DiffView
        patch={"@@ -3 +3 @@\n-line three\n+line 3 rewritten\n"}
        cut={false}
        comments={target}
      />,
    );
    const box = screen.getByRole("textbox", { name: "Comment on line 3" });
    expect(box).toHaveValue("Still mine");
    const boxRoot = box.closest("[data-comment-box]");
    expect(boxRoot).toHaveTextContent("Line 3 · Line changed");
    // The code as it was, so the person sees what they were writing about.
    expect(boxRoot).toHaveTextContent("line three");
    // At the top of the file's diff, before any row.
    expect(boxRoot?.previousElementSibling).toBeNull();
    // Saved as written, so it shows as a changed comment.
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    expect(readComments(CHAT)[0]).toMatchObject({
      start: 3,
      end: 3,
      code: ["line three"],
      text: "Still mine",
    });
    expect(
      screen.getByText("Still mine").closest("[data-comment]"),
    ).toHaveTextContent("Line 3 changed");
  });

  it("leaves a comment out of a turn's diff that does not show its code", () => {
    seed("About line three.");
    render(
      <DiffView
        patch={"@@ -3 +3 @@\n-line three\n+line 3 rewritten\n"}
        cut={false}
        comments={{ chatId: CHAT, path: "src/app.ts" }}
      />,
    );
    expect(screen.queryByText("About line three.")).toBeNull();
  });

  it("shows another file's comments only on that file", () => {
    seed();
    render(
      <DiffView
        patch={PATCH}
        cut={false}
        comments={{ chatId: CHAT, path: "src/other.ts", strays: true }}
      />,
    );
    expect(screen.queryByText("Rename it.")).toBeNull();
  });
});

describe("the comments bar", () => {
  it("shows nothing without comments", () => {
    const { container } = render(
      <CommentsBar
        chatId={CHAT}
        agent="Claude Code"
        files={[file()]}
        onSend={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("puts every unsent comment in the box as one message, then marks them sent", () => {
    seed("First.");
    seed("Second.", 4, "line 3b");
    const onSend = vi.fn(() => true);
    render(
      <CommentsBar
        chatId={CHAT}
        agent="Claude Code"
        files={[file()]}
        onSend={onSend}
      />,
    );
    expect(screen.getByText("2 comments")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Send to Claude Code" }),
    );
    expect(onSend).toHaveBeenCalledTimes(1);
    const text = String(onSend.mock.calls[0]?.at(0));
    expect(text.startsWith(COMMENTS_INTRO)).toBe(true);
    expect(text).toContain("src/app.ts:3\n```\nline three\n```\nFirst.");
    expect(text).toContain("src/app.ts:4\n```\nline 3b\n```\nSecond.");
    expect(text).not.toContain("changed since");
    expect(readComments(CHAT).every((saved) => saved.sent)).toBe(true);
    expect(screen.getByText("2 sent")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Send to/ })).toBeNull();
  });

  it("sends only the new ones next time, and clears the sent ones", () => {
    seed("Old.");
    const onSend = vi.fn(() => true);
    render(
      <CommentsBar
        chatId={CHAT}
        agent="Codex"
        files={[file()]}
        onSend={onSend}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send to Codex" }));
    act(() => {
      seed("New.", 4, "line 3b");
    });
    expect(screen.getByText("1 comment")).toBeInTheDocument();
    expect(screen.getByText("1 sent")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send to Codex" }));
    const second = String(onSend.mock.calls[1]?.at(0));
    expect(second).toContain("New.");
    expect(second).not.toContain("Old.");
    fireEvent.click(screen.getByRole("button", { name: "Clear sent" }));
    expect(readComments(CHAT)).toEqual([]);
  });

  it("says when the box is locked, and keeps the comments unsent", () => {
    seed();
    render(
      <CommentsBar
        chatId={CHAT}
        agent="Claude Code"
        files={[file()]}
        onSend={() => false}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Send to Claude Code" }),
    );
    expect(
      screen.getByText("The box is locked, so nothing was added."),
    ).toBeInTheDocument();
    expect(readComments(CHAT)[0]?.sent).toBe(false);
  });

  it("tells the agent when a comment's code has changed since", () => {
    seed("About old code.", 3, "line that is gone");
    const onSend = vi.fn(() => true);
    render(
      <CommentsBar
        chatId={CHAT}
        agent="Claude Code"
        files={[file()]}
        onSend={onSend}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Send to Claude Code" }),
    );
    expect(String(onSend.mock.calls[0]?.at(0))).toContain(
      "src/app.ts:3 (this code has changed since the comment)",
    );
  });
});

describe("comments in the Changes panel", () => {
  it("shows the bar and takes comments on an open diff", () => {
    seed();
    const onSend = vi.fn(() => true);
    render(
      <ChangesPanel
        blocked={null}
        view={{
          kind: "files",
          branch: "main",
          truncated: false,
          root: "/r",
          broken: new Map(),
          files: [file()],
        }}
        error={null}
        loading={false}
        onRetry={() => undefined}
        retrying={false}
        review={{ chatId: CHAT, agent: "Claude Code", onSend }}
      />,
    );
    // One file opens by itself, with its comment under line 3.
    expect(screen.getByText("Rename it.")).toBeInTheDocument();
    expect(
      screen.getByRole("group", { name: "Comments on the diff" }),
    ).toHaveTextContent("1 comment");
    fireEvent.click(
      screen.getByRole("button", { name: "Send to Claude Code" }),
    );
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(
      screen.getByText("Rename it.").closest("[data-comment]"),
    ).toHaveAttribute("data-sent");
  });

  it("keeps the bar when everything is committed", () => {
    seed();
    render(
      <ChangesPanel
        blocked={null}
        view={{ kind: "clean", branch: "main" }}
        error={null}
        loading={false}
        onRetry={() => undefined}
        retrying={false}
        review={{ chatId: CHAT, agent: "Claude Code", onSend: () => true }}
      />,
    );
    expect(
      screen.getByRole("group", { name: "Comments on the diff" }),
    ).toBeInTheDocument();
  });
});
