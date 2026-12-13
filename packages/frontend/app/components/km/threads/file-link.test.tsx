import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatFolderContext, fileTarget } from "./file-link";
import { ReplyMarkdown } from "./reply-markdown";

describe("fileTarget", () => {
  it("reads a path relative to the chat's folder", () => {
    expect(
      fileTarget("reports/social-2026-12-12/POSTS.md", "/Users/me/sway"),
    ).toBe("/Users/me/sway/reports/social-2026-12-12/POSTS.md");
  });

  it("keeps a whole path and drops a line number", () => {
    expect(fileTarget("/Users/me/a/b.ts:42:7", null)).toBe("/Users/me/a/b.ts");
  });

  it("reads a bare file name and steps up with ..", () => {
    expect(fileTarget("README.md", "/r")).toBe("/r/README.md");
    expect(fileTarget("../x/y.ts", "/r/app")).toBe("/r/x/y.ts");
  });

  it("is null for links, flags, words and commands", () => {
    for (const text of [
      "https://a.com/b.md",
      "--force",
      "WINBACK_EMAILS=on",
      "git add -A src",
      "npm",
      "src/",
      "~/x.md",
    ]) {
      expect(fileTarget(text, "/r")).toBeNull();
    }
  });

  it("is null for a relative path with no folder to read it from", () => {
    expect(fileTarget("a/b.md", null)).toBeNull();
  });
});

describe("a path in a reply", () => {
  const open = vi.fn(async () => ({ ok: true as const, editor: "Cursor" }));

  beforeEach(() => {
    (window as unknown as { harbor: unknown }).harbor = {
      openInEditor: open,
    };
  });
  afterEach(() => {
    delete (window as unknown as { harbor?: unknown }).harbor;
    open.mockClear();
  });

  const draw = (): HTMLElement => {
    render(
      <ChatFolderContext.Provider value="/Users/me/sway">
        <ReplyMarkdown text="The draft is saved in `reports/POSTS.md`." />
      </ChatFolderContext.Provider>,
    );
    return screen.getByText("reports/POSTS.md");
  };

  it("opens on Cmd+click and not on a plain click", () => {
    const code = draw();
    fireEvent.click(code);
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(code, { metaKey: true, ctrlKey: true });
    expect(open).toHaveBeenCalledWith("/Users/me/sway/reports/POSTS.md");
  });
});
