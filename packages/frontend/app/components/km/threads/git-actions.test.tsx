import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ChangedFile, ChangesView, ScopedFiles } from "./changes-model";
import { ChangesPanel } from "./changes-panel";
import {
  commitPaths,
  type GitState,
  type GitStatusReply,
  type GitTarget,
  suggestCommitMessage,
  trackingWords,
} from "./git-actions";

const SHA = "a".repeat(40);
const NEW_SHA = "b".repeat(40);

function file(overrides: Partial<ChangedFile> = {}): ChangedFile {
  return {
    path: "src/cart.ts",
    oldPath: null,
    status: "modified",
    additions: 2,
    deletions: 1,
    patch: null,
    skipped: "binary",
    cut: false,
    untracked: false,
    ...overrides,
  };
}

function gitState(overrides: Partial<GitState> = {}): GitState {
  return {
    root: "/work/shop",
    branch: "feat/cart",
    head: SHA,
    upstream: "origin/feat/cart",
    ahead: 2,
    behind: 0,
    defaultBranch: "main",
    onDefault: false,
    origin: true,
    pullRequest: false,
    ...overrides,
  };
}

const TARGET: GitTarget = {
  threadId: "t1",
  cwd: "/work/shop",
  running: false,
  firstPrompt: "please fix the cart total when a coupon is applied.",
};

function filesView(
  files: ChangedFile[],
): Extract<ChangesView, { kind: "files" }> {
  return {
    kind: "files",
    files,
    branch: "feat/cart",
    truncated: false,
    root: "/work/shop",
    broken: new Map(),
  };
}

interface Harness {
  status: { current: GitState };
  gitStatus: ReturnType<typeof vi.fn>;
  gitCommit: ReturnType<typeof vi.fn>;
  gitUndoCommit: ReturnType<typeof vi.fn>;
  gitPush: ReturnType<typeof vi.fn>;
  gitOpenPullRequest: ReturnType<typeof vi.fn>;
}

function install(state: GitState): Harness {
  const status = { current: state };
  const harness: Harness = {
    status,
    gitStatus: vi.fn(
      async (): Promise<GitStatusReply> => ({
        ok: true,
        state: "repo",
        ...status.current,
      }),
    ),
    gitCommit: vi.fn(async () => {
      status.current = { ...status.current, head: NEW_SHA, ahead: 3 };
      return {
        ok: true,
        sha: NEW_SHA,
        short: "bbbbbbb",
        subject: "Fix the cart",
        files: 2,
      };
    }),
    gitUndoCommit: vi.fn(async () => {
      status.current = { ...status.current, head: SHA, ahead: 2 };
      return { ok: true };
    }),
    gitPush: vi.fn(async () => ({ ok: true, upstream: "origin/feat/cart" })),
    gitOpenPullRequest: vi.fn(async () => ({ ok: true })),
  };
  const { status: _kept, ...bridge } = harness;
  (window as { harbor?: unknown }).harbor = bridge;
  return harness;
}

function panel(
  files: ChangedFile[],
  target: GitTarget = TARGET,
  scoped: ScopedFiles | null = null,
): void {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ChangesPanel
        blocked={null}
        view={
          files.length
            ? filesView(files)
            : { kind: "clean", branch: "feat/cart" }
        }
        scoped={scoped}
        error={null}
        loading={false}
        onRetry={() => undefined}
        retrying={false}
        git={target}
      />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  delete (window as { harbor?: unknown }).harbor;
});

describe("the suggested commit message", () => {
  it("is the first prompt's first line, tidied", () => {
    expect(suggestCommitMessage(TARGET.firstPrompt)).toBe(
      "Fix the cart total when a coupon is applied",
    );
    expect(
      suggestCommitMessage("\n  add   a   retry button\nsecond line"),
    ).toBe("Add a retry button");
    expect(suggestCommitMessage(null)).toBe("");
  });

  it("is empty when the prompt does not read like a task", () => {
    // A chat that opened with "yes" suggested the commit message "Yes".
    for (const reply of [
      "yes",
      "Yes!",
      "ok go on",
      "continue",
      "yes, do it now please",
      "sounds good, ship it",
      "why does the cart total break?",
      "fix it",
    ]) {
      expect(suggestCommitMessage(reply)).toBe("");
    }
    expect(suggestCommitMessage("please fix the flaky login test")).toBe(
      "Fix the flaky login test",
    );
  });

  it("is cut at a word within 72 characters", () => {
    const long = `rename ${"the very long thing ".repeat(8)}`;
    const cut = suggestCommitMessage(long);
    expect(cut.length).toBeLessThanOrEqual(72);
    expect(cut.endsWith(" ")).toBe(false);
    expect(long.startsWith(cut.toLowerCase())).toBe(true);
  });
});

describe("the paths a commit takes", () => {
  it("brings a rename's old name too", () => {
    expect(
      commitPaths([
        file({ path: "b.ts", oldPath: "a.ts", status: "renamed" }),
        file({ path: "c.ts" }),
      ]),
    ).toEqual(["b.ts", "a.ts", "c.ts"]);
  });
});

describe("the branch line", () => {
  it("says where the branch stands", () => {
    expect(trackingWords(gitState())).toBe("2 ahead origin/feat/cart");
    expect(trackingWords(gitState({ ahead: 0, behind: 1 }))).toBe(
      "1 behind origin/feat/cart",
    );
    expect(trackingWords(gitState({ ahead: 0 }))).toBe(
      "Up to date with origin/feat/cart",
    );
    expect(trackingWords(gitState({ upstream: null }))).toBe("Not pushed yet");
    expect(trackingWords(gitState({ upstream: null, origin: false }))).toBe(
      "No remote to push to",
    );
  });

  it("keeps the bar's 40px row while git is read, so the files never drop", async () => {
    const harness = install(gitState());
    let answer: (reply: GitStatusReply) => void = () => undefined;
    harness.gitStatus.mockImplementation(
      () => new Promise<GitStatusReply>((resolve) => (answer = resolve)),
    );
    panel([file()]);
    const pending = document.querySelector("[data-git-bar-pending]");
    expect(pending).not.toBeNull();
    expect(pending?.className).toContain("border-b");
    expect(pending?.querySelector(".h-10")).not.toBeNull();
    expect(document.querySelector("[data-git-bar]")).toBeNull();
    answer({ ok: true, state: "repo", ...harness.status.current });
    expect(
      await screen.findByText("2 ahead origin/feat/cart"),
    ).toBeInTheDocument();
    expect(document.querySelector("[data-git-bar-pending]")).toBeNull();
    expect(document.querySelector("[data-git-bar] .h-10")).not.toBeNull();
  });

  it("shows the branch and pushes it to its upstream", async () => {
    const harness = install(gitState());
    panel([file()]);
    expect(
      await screen.findByText("2 ahead origin/feat/cart"),
    ).toBeInTheDocument();
    expect(
      document.querySelector("[data-git-bar] .font-mono"),
    ).toHaveTextContent("feat/cart");
    fireEvent.click(screen.getByRole("button", { name: "Push" }));
    await waitFor(() =>
      expect(harness.gitPush).toHaveBeenCalledWith({
        cwd: "/work/shop",
        setUpstream: false,
        toDefault: false,
      }),
    );
    expect(
      await screen.findByText("Pushed to origin/feat/cart."),
    ).toBeInTheDocument();
  });

  it("offers to set the upstream when there is none", async () => {
    const harness = install(gitState({ upstream: null, ahead: 0 }));
    panel([]);
    const button = await screen.findByRole("button", {
      name: "Push and set upstream to origin/feat/cart",
    });
    fireEvent.click(button);
    await waitFor(() =>
      expect(harness.gitPush).toHaveBeenCalledWith(
        expect.objectContaining({ setUpstream: true }),
      ),
    );
  });

  it("asks for a tick before pushing the default branch", async () => {
    const harness = install(
      gitState({ branch: "main", upstream: "origin/main", onDefault: true }),
    );
    panel([]);
    const push = await screen.findByRole("button", { name: "Push" });
    expect(push).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /Push to main/ }));
    expect(push).toBeEnabled();
    fireEvent.click(push);
    await waitFor(() =>
      expect(harness.gitPush).toHaveBeenCalledWith(
        expect.objectContaining({ toDefault: true }),
      ),
    );
  });

  it("shows git's refusal in plain words", async () => {
    const harness = install(gitState());
    harness.gitPush.mockResolvedValueOnce({
      ok: false,
      error:
        "The push was refused: origin/feat/cart has commits this branch does not have. Pull them in first (git pull), then push again.",
    });
    panel([]);
    fireEvent.click(await screen.findByRole("button", { name: "Push" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Pull them in first",
    );
  });

  it("shows Open pull request only when the desktop app says it can", async () => {
    install(gitState());
    panel([]);
    await screen.findByRole("button", { name: "Push" });
    expect(
      screen.queryByRole("button", { name: /Open pull request/ }),
    ).toBeNull();
  });

  it("opens the pull request form once the branch is pushed", async () => {
    const harness = install(gitState({ pullRequest: true, ahead: 0 }));
    panel([]);
    const open = await screen.findByRole("button", {
      name: /Open pull request/,
    });
    fireEvent.click(open);
    await waitFor(() =>
      expect(harness.gitOpenPullRequest).toHaveBeenCalledWith({
        cwd: "/work/shop",
      }),
    );
  });

  it("shows nothing without the desktop app's git", () => {
    (window as { harbor?: unknown }).harbor = {};
    panel([file()]);
    expect(screen.queryByRole("button", { name: /Push/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Commit/ })).toBeNull();
  });
});

describe("the commit box", () => {
  const files = [
    file({ path: "src/cart.ts" }),
    file({ path: "src/new.ts", oldPath: "src/old.ts", status: "renamed" }),
  ];

  it("commits exactly the ticked files, and none once every tick is off", async () => {
    const harness = install(gitState());
    panel([...files, file({ path: "docs/notes.md" })]);
    expect(screen.getByText("3 files changed")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Commit docs/notes.md" }),
    );
    expect(screen.getByText("2 of 3 ticked")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Commit 2 files" }));
    await waitFor(() =>
      expect(harness.gitCommit).toHaveBeenCalledWith(
        expect.objectContaining({
          paths: ["src/cart.ts", "src/new.ts", "src/old.ts"],
        }),
      ),
    );
  });

  it("asks for a tick when every file is unticked", () => {
    install(gitState());
    panel(files);
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Untick every file" }),
    );
    expect(screen.getByText("0 of 2 ticked")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Commit" })).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "Tick every file" }));
    expect(
      screen.getByRole("button", { name: "Commit 2 files" }),
    ).toBeInTheDocument();
  });

  it("commits exactly the files listed, then offers Undo that puts the message back", async () => {
    const harness = install(gitState());
    panel(files);
    const message = screen.getByRole("textbox", { name: "Commit message" });
    expect(message).toHaveValue("Fix the cart total when a coupon is applied");
    fireEvent.change(message, { target: { value: "Fix the cart" } });
    fireEvent.click(screen.getByRole("button", { name: "Commit 2 files" }));

    await waitFor(() =>
      expect(harness.gitCommit).toHaveBeenCalledWith({
        cwd: "/work/shop",
        threadId: "t1",
        paths: ["src/cart.ts", "src/new.ts", "src/old.ts"],
        message: "Fix the cart",
      }),
    );
    expect(await screen.findByText("bbbbbbb")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Commit message" })).toHaveValue(
      "",
    );

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(harness.gitUndoCommit).toHaveBeenCalledWith({
        cwd: "/work/shop",
        threadId: "t1",
        sha: NEW_SHA,
      }),
    );
    await waitFor(() => expect(screen.queryByText("bbbbbbb")).toBeNull());
    expect(screen.getByRole("textbox", { name: "Commit message" })).toHaveValue(
      "Fix the cart",
    );
  });

  it("commits only this chat's files when the tab shows this chat", async () => {
    const harness = install(gitState());
    const mine = [files[0]];
    panel(files, TARGET, { scope: "chat", files: mine, mine });
    fireEvent.click(screen.getByRole("button", { name: "Commit 1 file" }));
    await waitFor(() =>
      expect(harness.gitCommit).toHaveBeenCalledWith(
        expect.objectContaining({ paths: ["src/cart.ts"] }),
      ),
    );
  });

  it("waits while the agent is answering in this chat", () => {
    const harness = install(gitState());
    panel(files, { ...TARGET, running: true });
    expect(
      screen.getByRole("button", { name: "Commit 2 files" }),
    ).toBeDisabled();
    expect(
      screen.getByText(
        "The agent is working in this chat. Commit when it finishes.",
      ),
    ).toBeInTheDocument();
    expect(harness.gitCommit).not.toHaveBeenCalled();
  });

  it("needs a message, and says git's error", async () => {
    const harness = install(gitState());
    harness.gitCommit.mockResolvedValueOnce({
      ok: false,
      error: "Git does not know who you are, so it cannot sign the commit.",
    });
    panel(files, { ...TARGET, firstPrompt: null });
    const button = screen.getByRole("button", { name: "Commit 2 files" });
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Commit message" }), {
      target: { value: "Fix" },
    });
    fireEvent.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Git does not know who you are",
    );
  });
});
