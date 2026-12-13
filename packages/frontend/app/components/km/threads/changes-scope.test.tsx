import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type ChangedFile,
  type ChangesView,
  chatFiles,
  chatPaths,
  scopedFiles,
  type ThreadChangesReply,
  viewOf,
} from "./changes-model";
import { ChangesPanel } from "./changes-panel";
import { DiffView } from "./diff-view";
import type { AgentThread } from "./model";
import { ThreadSidePanel } from "./side-panel";

const PATCH = [
  "diff --git a/x b/x",
  "--- a/x",
  "+++ b/x",
  "@@ -1,2 +1,2 @@",
  " keep",
  "-old",
  "+new",
  "",
].join("\n");

function file(path: string, overrides: Partial<ChangedFile> = {}): ChangedFile {
  return {
    path,
    oldPath: null,
    status: "modified",
    additions: 1,
    deletions: 1,
    patch: PATCH,
    skipped: null,
    cut: false,
    untracked: false,
    ...overrides,
  };
}

type FilesView = Extract<ChangesView, { kind: "files" }>;

function filesView(
  files: ChangedFile[],
  overrides: Partial<FilesView> = {},
): FilesView {
  return {
    kind: "files",
    files,
    branch: "main",
    truncated: false,
    root: "/work/shop",
    broken: new Map(),
    ...overrides,
  };
}

describe("this chat's files", () => {
  it("places absolute paths and paths from the chat's folder in the repo, and leaves out the rest", () => {
    const paths = chatPaths(
      [
        "/work/shop/src/a.ts",
        "lib/b.ts",
        "../shop/c.ts",
        "/work/other/d.ts",
        "~/e.ts",
        "/private/tmp/repo/f.ts",
      ],
      "/work/shop",
      "/work/shop",
    );
    expect([...paths]).toEqual(["src/a.ts", "lib/b.ts", "c.ts"]);
    expect([
      ...chatPaths(["/private/tmp/repo/f.ts"], "/tmp/repo", null),
    ]).toEqual(["f.ts"]);
  });

  it("reads a path from a chat that ran in a subfolder from that subfolder", () => {
    expect([...chatPaths(["cart.ts"], "/work/shop", "/work/shop/src")]).toEqual(
      ["src/cart.ts"],
    );
  });

  it("finds a renamed file by either name", () => {
    const files = [
      file("new.ts", { status: "renamed", oldPath: "old.ts" }),
      file("x.ts"),
    ];
    expect(chatFiles(files, new Set(["old.ts"])).map((f) => f.path)).toEqual([
      "new.ts",
    ]);
  });

  it("starts on this chat's changes when it made any, else on the whole folder, and keeps a pick", () => {
    const view = filesView([
      file("src/a.ts"),
      file("src/b.ts"),
      file("src/c.ts"),
    ]);
    const mine = scopedFiles(view, ["/work/shop/src/b.ts"], "/work/shop", null);
    expect(mine.scope).toBe("chat");
    expect(mine.files.map((f) => f.path)).toEqual(["src/b.ts"]);

    expect(
      scopedFiles(view, ["/elsewhere/z.ts"], "/work/shop", null).scope,
    ).toBe("all");
    expect(
      scopedFiles(view, ["/work/shop/src/b.ts"], "/work/shop", "all").files,
    ).toHaveLength(3);
  });

  it("lists the whole folder, with no switch, when nobody can say what the chat changed", () => {
    const view = filesView([file("a.ts")]);
    expect(scopedFiles(view, null, "/work/shop", null)).toMatchObject({
      scope: "all",
      mine: null,
    });
    expect(scopedFiles(view, undefined, "/work/shop", "chat")).toMatchObject({
      scope: "all",
      mine: null,
    });
  });
});

describe("the flags from the guard", () => {
  it("are read off the reply by path, and are empty when the rules could not be asked", () => {
    const reply: ThreadChangesReply = {
      ok: true,
      state: "repo",
      root: "/work/shop",
      branch: "main",
      base: null,
      files: [file("db/m.sql")],
      truncated: false,
      flags: [
        {
          path: "db/m.sql",
          rules: [
            { ruleId: "r1", mode: "hold", text: "Migrations are append-only" },
          ],
        },
      ],
    };
    const view = viewOf(reply) as FilesView;
    expect(view.broken.get("db/m.sql")).toEqual([
      { ruleId: "r1", mode: "hold", text: "Migrations are append-only" },
    ]);
    const { flags: _gone, ...without } = reply;
    expect((viewOf(without) as FilesView).broken.size).toBe(0);
  });
});

function panel(
  view: FilesView,
  edited: readonly string[] | null,
  onScope = vi.fn(),
): void {
  render(
    <ChangesPanel
      blocked={null}
      view={view}
      scoped={scopedFiles(view, edited, "/work/shop", null)}
      onScope={onScope}
      error={null}
      loading={false}
      onRetry={() => undefined}
      retrying={false}
    />,
  );
}

describe("the Changes panel with a chat's own edits", () => {
  it("lists this chat's files first, says so, and offers the whole folder", () => {
    const onScope = vi.fn();
    panel(
      filesView([file("src/a.ts"), file("src/b.ts")]),
      ["/work/shop/src/b.ts"],
      onScope,
    );
    expect(screen.getByText("1 file changed")).toBeInTheDocument();
    expect(
      screen.getByText(/By this chat, not committed yet/),
    ).toBeInTheDocument();
    const chat = screen.getByRole("button", { name: /This chat/ });
    const all = screen.getByRole("button", { name: /Whole folder/ });
    expect(chat).toHaveAttribute("aria-pressed", "true");
    expect(chat).toHaveTextContent("1");
    expect(all).toHaveTextContent("2");
    expect(screen.queryByRole("button", { name: /a\.ts/ })).toBeNull();
    fireEvent.click(all);
    expect(onScope).toHaveBeenCalledWith("all");
  });

  it("shows no switch when nobody can say what the chat changed", () => {
    panel(filesView([file("src/a.ts")]), null);
    expect(screen.queryByRole("group", { name: "Which changes" })).toBeNull();
    expect(screen.getByText(/^Not committed yet/)).toBeInTheDocument();
  });
});

describe("a file that breaks a live rule", () => {
  const RULE = {
    ruleId: "r1",
    mode: "hold" as const,
    text: "Never edit an applied migration",
  };

  it("carries a quiet marker, and its diff says the rule in one line under the hunk", () => {
    panel(
      filesView([file("db/m.sql"), file("src/ok.ts")], {
        broken: new Map([["db/m.sql", [RULE]]]),
      }),
      null,
    );
    const flagged = screen.getByRole("button", { name: /m\.sql/ });
    expect(flagged).toHaveAttribute("data-broken");
    expect(flagged).toHaveTextContent("Breaks a rule.");
    const clean = screen.getByRole("button", { name: /ok\.ts/ });
    expect(clean).not.toHaveAttribute("data-broken");

    fireEvent.click(flagged);
    const diff = screen.getByRole("region", { name: "Diff" });
    const rows = [...diff.children];
    expect(rows[0]).toHaveAttribute("data-kind", "hunk");
    expect(rows[1]).toHaveAttribute("data-rule", "r1");
    expect(rows[1]).toHaveTextContent("Rule:Never edit an applied migration");
    expect(diff.querySelectorAll("[data-rule]")).toHaveLength(1);
  });

  it("draws nothing extra when no rule is broken", () => {
    render(<DiffView patch={PATCH} cut={false} />);
    expect(
      screen
        .getByRole("region", { name: "Diff" })
        .querySelectorAll("[data-rule]"),
    ).toHaveLength(0);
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

describe("the side panel's Changes tab", () => {
  afterEach(() => {
    delete (window as { harbor?: unknown }).harbor;
  });

  it("counts this chat's changes in the tab, and the whole folder's once picked", async () => {
    (window as { harbor?: unknown }).harbor = {
      threadChanges: async (): Promise<ThreadChangesReply> => ({
        ok: true,
        state: "repo",
        root: "/work/shop",
        branch: "main",
        base: null,
        files: [file("a.ts"), file("b.ts"), file("c.ts", { additions: 9 })],
        truncated: false,
      }),
    };
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <ThreadSidePanel
          thread={THREAD}
          tab="changes"
          onTab={vi.fn()}
          running={false}
          edited={["/work/shop/c.ts"]}
        />
      </QueryClientProvider>,
    );
    const tab = screen.getByRole("tab", { name: /Changes/ });
    await waitFor(() => expect(tab).toHaveTextContent("1 file"));
    // The tab carries the file count only; the line counts sit in the panel.
    expect(tab).not.toHaveTextContent("+9");
    fireEvent.click(screen.getByRole("button", { name: /Whole folder/ }));
    await waitFor(() => expect(tab).toHaveTextContent("3 files"));
    expect(
      screen.getByRole("button", { name: /Whole folder/ }),
    ).toHaveAttribute("aria-pressed", "true");
  });
});
