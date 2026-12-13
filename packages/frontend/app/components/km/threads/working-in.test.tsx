/**
 * A chat whose agent moved its work to another worktree or clone of the repo
 * (`workingIn`, `worktrees.ts`): the header shows the branch it works on now
 * with the worktree mark, the folder it started in stays one hover away, and
 * the folder tabs read the folder it works in.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ChatHeaderMeta, ChatHeaderMore } from "./chat-header-meta";
import type { AgentThread, ThreadWorkingIn } from "./model";
import type { ThreadPrsReply } from "./pr-model";
import { ThreadSidePanel } from "./side-panel";
import { headerBranch, movedTo, workingThread } from "./worktrees";

const THREAD: AgentThread = {
  id: "t1",
  vendor: "claude",
  originUrl: null,
  repo: "shop",
  branch: "feat/start",
  cwd: "/Users/me/shop",
  at: "2026-12-12T20:30:00.000Z",
  prompts: [{ text: "fix the 404s", at: "2026-12-12T19:00:00.000Z" }],
  reply: null,
  delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
};

const MOVED: ThreadWorkingIn = {
  cwd: "/Users/me/shop-fix",
  branch: "fix/the-404s",
  since: "2026-12-12T21:41:00",
  how: "worktree",
  kind: "worktree",
};

const NOW = new Date("2026-12-12T22:00:00");

afterEach(() => {
  delete (window as { harbor?: unknown }).harbor;
});

describe("where a chat works now", () => {
  it("is the chat's own folder until the agent moves its work", () => {
    expect(movedTo(THREAD, null)).toBeNull();
    expect(movedTo(THREAD, undefined)).toBeNull();
    expect(movedTo(THREAD, { ...MOVED, cwd: THREAD.cwd ?? "" })).toBeNull();
    expect(workingThread(THREAD, null)).toBe(THREAD);
  });

  it("keeps the folder tools in the start folder when the worktree is gone", () => {
    const gone: ThreadWorkingIn = { ...MOVED, gone: true };
    expect(movedTo(THREAD, gone)).toBeNull();
    expect(workingThread(THREAD, gone)).toBe(THREAD);
    expect(headerBranch(THREAD, gone)?.name).toBe("feat/start");
  });

  it("puts the folder tools on the folder and branch it works in now", () => {
    const here = workingThread(THREAD, MOVED);
    expect(here.cwd).toBe("/Users/me/shop-fix");
    expect(here.branch).toBe("fix/the-404s");
    expect(here.id).toBe("t1");
  });

  it("heads the chat with the branch it works on now, and where it started on hover", () => {
    expect(headerBranch(THREAD, MOVED, NOW)).toEqual({
      name: "fix/the-404s",
      title:
        "Working in ~/shop-fix (a separate worktree) since 9:41 PM. Started in ~/shop on feat/start.",
      worktree: true,
      mark: "worktree",
      lines: [
        "Working in ~/shop-fix (a separate worktree) since 9:41 PM.",
        "Started in ~/shop on feat/start.",
      ],
    });
  });

  it("names a second clone as one, and the folder when no branch is checked out", () => {
    const clone = headerBranch(
      THREAD,
      { ...MOVED, kind: "clone", branch: undefined },
      NOW,
    );
    expect(clone?.name).toBe("shop-fix");
    expect(clone?.mark).toBe("clone");
    expect(clone?.title).toContain("(a separate clone)");
  });

  it("keeps the old header when the work never moved", () => {
    expect(headerBranch(THREAD, null)).toEqual({
      name: "feat/start",
      title: "On feat/start",
      worktree: false,
    });
    expect(headerBranch({ ...THREAD, branch: null }, null)).toBeNull();
  });

  it("draws the worktree mark and the start in the ... menu", async () => {
    const branch = headerBranch(THREAD, MOVED, NOW);
    render(
      <>
        <ChatHeaderMeta
          agentId={null}
          name="Fix"
          branch={branch}
          tally={null}
        />
        <ChatHeaderMore branch={branch} tally={null} />
      </>,
    );
    const part = document.querySelector('[data-header-part="branch"]');
    expect(part).toHaveTextContent("fix/the-404s");
    expect(part).toHaveTextContent("worktree");
    expect(part?.getAttribute("title")).toContain(
      "Started in ~/shop on feat/start.",
    );
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "More about this chat" }),
      { button: 0, ctrlKey: false },
    );
    expect(
      await screen.findByText("Started in ~/shop on feat/start."),
    ).toBeInTheDocument();
  });

  it("reads the PR tab from the folder it works in", async () => {
    const reply: ThreadPrsReply = {
      ok: true,
      state: "prs",
      repo: "acme/shop",
      branch: "fix/the-404s",
      head: "fix/the-404s",
      pushed: true,
      onDefault: false,
      prs: [],
    };
    const threadPullRequests = vi.fn(async () => reply);
    (window as { harbor?: unknown }).harbor = {
      threadPullRequests,
      threadPrChecks: vi.fn(async () => ({ ok: true as const, checks: [] })),
      threadCheckLog: vi.fn(async () => ({
        ok: true as const,
        lines: [],
        cut: false,
      })),
      gitOpenPullRequest: vi.fn(async () => ({ ok: true as const })),
    };
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <ThreadSidePanel
          thread={workingThread(THREAD, MOVED)}
          tab="pr"
          onTab={vi.fn()}
          running={false}
        />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(threadPullRequests).toHaveBeenCalled());
    for (const [request] of threadPullRequests.mock.calls as unknown as [
      { cwd: string },
    ][]) {
      expect(request.cwd).toBe("/Users/me/shop-fix");
    }
  });
});
