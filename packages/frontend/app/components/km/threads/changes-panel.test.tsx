import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type ChangedFile,
  parsePatch,
  skipReason,
  splitPath,
  type ThreadChangesReply,
  totalsOf,
  viewOf,
} from "./changes-model";
import { ChangesPanel, type ChangesPanelProps } from "./changes-panel";
import { DIFF_PAGE, DiffView } from "./diff-view";
import type { AgentThread } from "./model";
import { ThreadSidePanel } from "./side-panel";

const PATCH = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,4 +1,5 @@ export function start() {",
  " line 1",
  " line 2",
  "-line 3",
  "+line three",
  "+line 3b",
  " line 4",
  "\\ No newline at end of file",
  "",
].join("\n");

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

describe("reading a patch", () => {
  it("numbers both sides and leaves out the file header", () => {
    expect(parsePatch(PATCH)).toEqual([
      {
        kind: "hunk",
        text: "@@ -1,4 +1,5 @@ export function start() {",
        section: "export function start() {",
      },
      { kind: "context", text: "line 1", oldNo: 1, newNo: 1 },
      { kind: "context", text: "line 2", oldNo: 2, newNo: 2 },
      { kind: "del", text: "line 3", oldNo: 3 },
      { kind: "add", text: "line three", newNo: 3 },
      { kind: "add", text: "line 3b", newNo: 4 },
      { kind: "context", text: "line 4", oldNo: 4, newNo: 5 },
      { kind: "note", text: "No newline at end of file" },
    ]);
  });

  it("reads a second hunk from its own line numbers", () => {
    const lines = parsePatch(
      "@@ -1 +1 @@\n-a\n+b\n@@ -40,2 +40,2 @@\n x\n-y\n+z\n",
    );
    expect(lines.filter((line) => line.kind === "hunk")).toHaveLength(2);
    expect(lines[lines.length - 1]).toEqual({
      kind: "add",
      text: "z",
      newNo: 41,
    });
  });

  it("splits a path into a folder and a name", () => {
    expect(splitPath("src/km/panel.tsx")).toEqual({
      folder: "src/km/",
      name: "panel.tsx",
    });
    expect(splitPath("README.md")).toEqual({ folder: "", name: "README.md" });
  });

  it("adds up the lines", () => {
    expect(
      totalsOf([file(), file({ path: "b", additions: 10, deletions: 0 })]),
    ).toEqual({ files: 2, additions: 12, deletions: 1 });
  });

  it("says why a file has no diff", () => {
    expect(skipReason(file({ patch: null, skipped: "binary" }))).toMatch(
      /Binary/,
    );
    expect(skipReason(file({ patch: null, skipped: "limit" }))).toMatch(
      /200 KB/,
    );
    expect(
      skipReason(
        file({
          status: "renamed",
          oldPath: "old.ts",
          patch: "diff --git a/old.ts b/src/app.ts\nrename from old.ts\n",
        }),
      ),
    ).toBe("Renamed, with no change inside.");
    expect(skipReason(file())).toBeNull();
  });

  it("turns the reply into what the tab shows", () => {
    const repo = (files: ChangedFile[]): ThreadChangesReply => ({
      ok: true,
      state: "repo",
      root: "/r",
      branch: "main",
      base: null,
      files,
      truncated: false,
    });
    expect(viewOf(repo([]))).toEqual({ kind: "clean", branch: "main" });
    expect(viewOf(repo([file()])).kind).toBe("files");
    expect(viewOf({ ok: true, state: "not-a-repo" })).toEqual({
      kind: "not-a-repo",
    });
    expect(() => viewOf({ ok: false, error: "git took too long" })).toThrow(
      "git took too long",
    );
  });
});

function panel(props: Partial<ChangesPanelProps> = {}): void {
  render(
    <ChangesPanel
      blocked={null}
      view={null}
      error={null}
      loading={false}
      onRetry={() => undefined}
      retrying={false}
      {...props}
    />,
  );
}

describe("the Changes panel", () => {
  it("lists each file with its folder, name and counts, and opens its diff", () => {
    panel({
      view: {
        kind: "files",
        branch: "feat/x",
        truncated: false,
        root: "/work/shop",
        broken: new Map(),
        files: [
          file(),
          file({
            path: "docs/new.md",
            status: "added",
            additions: 4,
            deletions: 0,
            untracked: true,
          }),
        ],
      },
    });
    expect(screen.getByText("2 files changed")).toBeInTheDocument();
    expect(screen.getByText("feat/x")).toBeInTheDocument();
    const row = screen.getByRole("button", { name: /app\.ts/ });
    expect(row).toHaveTextContent("src/");
    expect(row).toHaveTextContent("+2");
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region", { name: "Diff" })).toBeNull();

    fireEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    const diff = screen.getByRole("region", { name: "Diff" });
    expect(diff).toHaveTextContent("line three");
    expect(diff.querySelectorAll('[data-kind="add"]')).toHaveLength(2);
    expect(diff.querySelectorAll('[data-kind="del"]')).toHaveLength(1);

    fireEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "false");
  });

  it("opens a lone file by itself", () => {
    panel({
      view: {
        kind: "files",
        branch: null,
        truncated: false,
        files: [file()],
        root: "/work/shop",
        broken: new Map(),
      },
    });
    expect(screen.getByRole("region", { name: "Diff" })).toBeInTheDocument();
  });

  it("says when the change is over the cap", () => {
    panel({
      view: {
        kind: "files",
        branch: null,
        truncated: true,
        files: [file()],
        root: "/work/shop",
        broken: new Map(),
      },
    });
    expect(screen.getByText(/cut to keep the panel fast/)).toBeInTheDocument();
  });

  it("says nothing about the cap when every file it lists has its whole diff", () => {
    // The folder's other changes went over the cap, this chat's one file did not:
    // "This chat" used to say "Big change" over a file whose diff was whole.
    const mine = file({ path: "src/mine.ts" });
    const other = file({
      path: "src/big.ts",
      patch: null,
      skipped: "limit",
    });
    const view = {
      kind: "files" as const,
      branch: null,
      truncated: true,
      files: [other, mine],
      root: "/work/shop",
      broken: new Map(),
    };
    panel({
      view,
      scoped: { scope: "chat", files: [mine], mine: [mine] },
    });
    expect(screen.queryByText(/cut to keep the panel fast/)).toBeNull();
    expect(screen.getByRole("region", { name: "Diff" })).toHaveTextContent(
      "line three",
    );
  });

  it("says plainly when nothing changed, or the folder is not a repo", () => {
    panel({ view: { kind: "clean", branch: "main" } });
    expect(screen.getByText("Nothing changed yet")).toBeInTheDocument();
    expect(screen.getByText(/last commit on main/)).toBeInTheDocument();
  });

  it("says when the folder is not tracked by git", () => {
    panel({ view: { kind: "not-a-repo" } });
    expect(
      screen.getByText("This folder is not tracked by git"),
    ).toBeInTheDocument();
  });

  it("shows an error with a way to try again", () => {
    const onRetry = vi.fn();
    panel({ error: "git took longer than 5 seconds.", onRetry });
    expect(screen.getByText(/longer than 5 seconds/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalled();
  });
});

describe("a big diff", () => {
  it("draws a page of lines at a time", () => {
    const count = DIFF_PAGE + 50;
    const body = Array.from({ length: count }, (_, at) => `+l${at}`).join("\n");
    render(
      <DiffView patch={`@@ -0,0 +1,${count} @@\n${body}\n`} cut={false} />,
    );
    const diff = screen.getByRole("region", { name: "Diff" });
    // The hunk line is one of the page's lines.
    expect(diff.querySelectorAll('[data-kind="add"]')).toHaveLength(
      DIFF_PAGE - 1,
    );
    fireEvent.click(screen.getByRole("button", { name: /Show 51 more/ }));
    expect(diff.querySelectorAll('[data-kind="add"]')).toHaveLength(count);
  });
});

const THREAD: AgentThread = {
  id: "s1",
  vendor: "claude",
  originUrl: null,
  repo: "shop",
  branch: "main",
  cwd: "/work/shop",
  at: "2026-12-10T11:10:00.000Z",
  prompts: [{ text: "fix the cart", at: "2026-12-10T11:00:00.000Z" }],
  reply: null,
  delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
};

describe("the Memory and Changes tabs", () => {
  afterEach(() => {
    delete (window as { harbor?: unknown }).harbor;
  });

  function sidePanel(tab: "memory" | "changes", onTab = vi.fn()): void {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <ThreadSidePanel
          thread={THREAD}
          tab={tab}
          onTab={onTab}
          running={false}
        />
      </QueryClientProvider>,
    );
  }

  it("puts the counts in the Changes tab and moves between tabs by keyboard", async () => {
    const threadChanges = vi.fn(
      async (): Promise<ThreadChangesReply> => ({
        ok: true,
        state: "repo",
        root: "/work/shop",
        branch: "main",
        base: null,
        files: [file(), file({ path: "b.ts", additions: 5, deletions: 2 })],
        truncated: false,
      }),
    );
    (window as { harbor?: unknown }).harbor = { threadChanges };
    const onTab = vi.fn();
    sidePanel("memory", onTab);

    const memory = screen.getByRole("tab", { name: /Memory/ });
    expect(memory).toHaveAttribute("aria-selected", "true");
    const changes = screen.getByRole("tab", { name: /Changes/ });
    // Closed, the tab carries its file count only, so all three tabs fit.
    await waitFor(() => expect(changes).toHaveTextContent("2 files"));
    expect(changes).not.toHaveTextContent("+7");
    expect(threadChanges).toHaveBeenCalledWith({ cwd: "/work/shop" });

    fireEvent.keyDown(memory, { key: "ArrowRight" });
    expect(onTab).toHaveBeenCalledWith("changes");
    fireEvent.keyDown(memory, { key: "End" });
    expect(onTab).toHaveBeenLastCalledWith("pr");
  });

  it("says to open the app in a plain browser", () => {
    sidePanel("changes");
    expect(screen.getByRole("tabpanel")).toHaveTextContent(
      "Open the Harbor app to see what the agent changed.",
    );
  });
});
