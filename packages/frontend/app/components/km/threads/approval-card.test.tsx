import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ApprovalStack,
  ARM_MS,
  askTitle,
  NeedsYouBadge,
} from "./approval-card";
import { resetApprovals, useWaitingThreads } from "./approvals-store";
import type { ApprovalAsk, ThreadRunEvent } from "./model";

const bridge = vi.hoisted(() => ({
  listeners: [] as ((event: unknown) => void)[],
  answers: [] as unknown[],
  fail: false,
}));

vi.mock("./model", async (original) => ({
  ...(await original<typeof import("./model")>()),
  threadsBridge: () => ({
    onThreadEvent: (listener: (event: unknown) => void) => {
      bridge.listeners.push(listener);
      return () => {
        bridge.listeners = bridge.listeners.filter((each) => each !== listener);
      };
    },
    answerApproval: (answer: unknown) => {
      bridge.answers.push(answer);
      return bridge.fail
        ? Promise.reject(new Error("No handler registered"))
        : Promise.resolve({ ok: true });
    },
  }),
}));

const ask = (more: Partial<ApprovalAsk> = {}): ApprovalAsk => ({
  approvalId: "a1",
  tool: "Bash",
  action: "run",
  detail: "npm publish",
  note: "Publish the package",
  body: "npm publish --access public",
  diff: null,
  file: null,
  scope: "this exact command",
  cwd: "/Users/someone/harbor",
  expiresAt: "2026-12-10T12:10:00.000Z",
  ...more,
});

function emit(event: ThreadRunEvent): void {
  act(() => {
    for (const listener of bridge.listeners) listener(event);
  });
}

const card = (
  more: Partial<ApprovalAsk> = {},
  runId = "r1",
): ThreadRunEvent => ({
  runId,
  threadId: "t1",
  kind: "approval",
  approval: ask(more),
});

beforeEach(() => {
  resetApprovals();
  bridge.listeners = [];
  bridge.answers = [];
  bridge.fail = false;
});

afterEach(() => {
  vi.useRealTimers();
});

/** The card has been up long enough for Enter to allow it. */
function armed(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + ARM_MS);
}

describe("the approval card", () => {
  it("says what the agent wants, where, and the command in full", () => {
    render(
      <ApprovalStack threadId="t1" agent="Claude Code" agentId="claude" />,
    );
    emit(card());
    const dialog = screen.getByRole("alertdialog", {
      name: "Claude Code wants to run npm publish",
    });
    expect(dialog.textContent).toContain("Publish the package");
    expect(dialog.textContent).toContain("~/harbor");
    expect(dialog.textContent).toContain("npm publish --access public");
    expect(dialog.textContent).not.toContain(String.fromCharCode(0x2014));
  });

  it("names the Harbor rule behind the ask, and no rule when the agent asks on its own", () => {
    render(
      <ApprovalStack threadId="t1" agent="Claude Code" agentId="claude" />,
    );
    emit(
      card({
        rule: { id: "no-publish", text: "Publishing ships to every user." },
      }),
    );
    emit(card({ approvalId: "a2", detail: "ls", body: "ls", rule: null }));
    emit(card({ approvalId: "a3", detail: "pwd", body: "pwd" }));
    const held = screen.getByRole("alertdialog", {
      name: "Claude Code wants to run npm publish",
    });
    expect(held.textContent).toContain("Rule: Publishing ships to every user.");
    for (const name of [
      "Claude Code wants to run ls",
      "Claude Code wants to run pwd",
    ]) {
      expect(
        screen.getByRole("alertdialog", { name }).textContent,
      ).not.toContain("Rule:");
    }
  });

  it("shows an edit as lines taken out and put in", () => {
    render(
      <ApprovalStack threadId="t1" agent="Claude Code" agentId="claude" />,
    );
    emit(
      card({
        tool: "Edit",
        action: "edit",
        detail: "/w/src/cart.ts",
        file: "/w/src/cart.ts",
        body: null,
        diff: { before: "const a = 1;", after: "const a = 2;" },
      }),
    );
    expect(
      screen.getByRole("alertdialog", {
        name: "Claude Code wants to edit cart.ts",
      }),
    ).toBeTruthy();
    expect(screen.getByText("Removed:")).toBeTruthy();
    expect(screen.getByText("const a = 2;")).toBeTruthy();
  });

  it("allows once on Enter, and the card leaves", async () => {
    render(
      <ApprovalStack threadId="t1" agent="Claude Code" agentId="claude" />,
    );
    emit(card());
    armed();
    await act(async () => {
      fireEvent.keyDown(window, { key: "Enter" });
    });
    expect(bridge.answers).toEqual([
      { runId: "r1", approvalId: "a1", decision: "allow" },
    ]);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("denies on Esc, but leaves Enter and Esc alone while you type elsewhere", async () => {
    render(
      <>
        <textarea aria-label="Message" />
        <ApprovalStack threadId="t1" agent="Claude Code" agentId="claude" />
      </>,
    );
    emit(card());
    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Enter" });
    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Escape" });
    expect(bridge.answers).toEqual([]);
    await act(async () => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(bridge.answers).toEqual([
      { runId: "r1", approvalId: "a1", decision: "deny" },
    ]);
  });

  it("sends a no with the reason you give", async () => {
    render(
      <ApprovalStack threadId="t1" agent="Claude Code" agentId="claude" />,
    );
    emit(card());
    fireEvent.click(screen.getByRole("button", { name: "Say why" }));
    const input = screen.getByLabelText("Why not? Claude Code reads this");
    fireEvent.change(input, { target: { value: " Not on main " } });
    await act(async () => {
      fireEvent.submit(input.closest("form") as HTMLFormElement);
    });
    expect(bridge.answers).toEqual([
      {
        runId: "r1",
        approvalId: "a1",
        decision: "deny",
        reason: "Not on main",
      },
    ]);
  });

  it("allows for this chat from its button, naming what that covers", async () => {
    render(
      <ApprovalStack threadId="t1" agent="Claude Code" agentId="claude" />,
    );
    emit(card());
    const button = screen.getByRole("button", { name: "Allow for this chat" });
    expect(button.getAttribute("title")).toContain("this exact command");
    await act(async () => {
      fireEvent.click(button);
    });
    expect(bridge.answers).toEqual([
      { runId: "r1", approvalId: "a1", decision: "allow-always" },
    ]);
  });

  it("ignores an Enter held down or pressed as the card arrives", async () => {
    render(
      <ApprovalStack threadId="t1" agent="Claude Code" agentId="claude" />,
    );
    emit(card());
    await act(async () => {
      fireEvent.keyDown(window, { key: "Enter" });
    });
    expect(bridge.answers).toEqual([]);
    armed();
    await act(async () => {
      fireEvent.keyDown(window, { key: "Enter", repeat: true });
    });
    expect(bridge.answers).toEqual([]);
    expect(screen.getByRole("alertdialog")).toBeTruthy();
  });

  it("answers only the top card from the keyboard", async () => {
    render(
      <ApprovalStack threadId="t1" agent="Claude Code" agentId="claude" />,
    );
    emit(card());
    emit(card({ approvalId: "a2", detail: "git push", body: "git push" }));
    expect(screen.getAllByRole("alertdialog")).toHaveLength(2);
    armed();
    await act(async () => {
      fireEvent.keyDown(window, { key: "Enter" });
    });
    expect(bridge.answers).toEqual([
      { runId: "r1", approvalId: "a1", decision: "allow" },
    ]);
  });

  it("brings the card back and says so when the answer cannot reach the app", async () => {
    bridge.fail = true;
    render(
      <ApprovalStack threadId="t1" agent="Claude Code" agentId="claude" />,
    );
    emit(card());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Allow once/ }));
    });
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(
      "could not pass your answer on",
    );
  });

  it("names each kind of ask in plain words", () => {
    expect(
      askTitle(
        ask({ action: "fetch", tool: "WebFetch", detail: "https://x.dev" }),
      ),
    ).toEqual({ verb: "open", object: "https://x.dev" });
    expect(
      askTitle(ask({ action: "use", tool: "mcp__gh__pr", note: "pr on gh" })),
    ).toEqual({ verb: "use", object: "pr on gh" });
    expect(askTitle(ask({ action: "write", file: "/w/a/new.md" }))).toEqual({
      verb: "write",
      object: "new.md",
    });
  });
});

describe("chats waiting on you", () => {
  it("are waiting from the card until it is settled or the run ends", () => {
    const { result } = renderHook(() => useWaitingThreads());
    render(<NeedsYouBadge threadId="t1" />);
    emit(card());
    expect([...result.current]).toEqual(["t1"]);
    expect(screen.getByText("Needs you")).toBeTruthy();
    emit({
      runId: "r1",
      threadId: "t1",
      kind: "approval-done",
      approvalId: "a1",
      decision: "deny",
    });
    expect(result.current.size).toBe(0);
    emit(card({ approvalId: "a3" }));
    expect(result.current.has("t1")).toBe(true);
    emit({
      runId: "r1",
      threadId: "t1",
      kind: "done",
      ok: false,
      error: "Stopped.",
    });
    expect(result.current.size).toBe(0);
  });

  it("drop the last run's cards when a new run asks", async () => {
    const { result } = renderHook(() => useWaitingThreads());
    render(
      <ApprovalStack threadId="t1" agent="Claude Code" agentId="claude" />,
    );
    emit(card({ approvalId: "old" }, "r1"));
    emit(card({ approvalId: "new" }, "r2"));
    await waitFor(() =>
      expect(screen.getAllByRole("alertdialog")).toHaveLength(1),
    );
    expect(result.current.has("t1")).toBe(true);
  });
});
