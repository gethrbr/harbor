import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApprovalStack } from "./approval-card";
import { resetApprovals } from "./approvals-store";
import { type ChatGuardrails, ChatGuardrailsContext } from "./chat-guardrails";
import {
  type DenialActions,
  deniedCommand,
  DeniedOffers,
  MAX_HELD_COMMAND,
} from "./denied-offer";
import type { ApprovalAsk, ThreadRunEvent } from "./model";

const bridge = vi.hoisted(() => ({
  listeners: [] as ((event: unknown) => void)[],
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
    answerApproval: () => Promise.resolve({ ok: true }),
  }),
}));

const ask = (more: Partial<ApprovalAsk> = {}): ApprovalAsk => ({
  approvalId: "a1",
  tool: "Bash",
  action: "run",
  detail: "npm publish",
  note: null,
  body: "npm publish",
  diff: null,
  file: null,
  scope: "this exact command",
  cwd: "/Users/someone/shop",
  expiresAt: "2026-12-11T12:10:00.000Z",
  rule: null,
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

function actions(more: Partial<DenialActions> = {}): DenialActions {
  return {
    where: "in shop",
    saveRule: vi
      .fn()
      .mockResolvedValue({ historyIds: ["h1"], wroteFiles: false }),
    undoRule: vi.fn().mockResolvedValue(true),
    ...more,
  };
}

const guard = vi.fn();

const guardrails: ChatGuardrails = {
  rules: [],
  failed: false,
  spaceId: null,
  projectId: null,
  guard,
};

function Chat({ with: given }: { with: DenialActions }): React.ReactElement {
  return (
    <ChatGuardrailsContext.Provider value={guardrails}>
      <ApprovalStack threadId="t1" agent="Claude Code" agentId="claude" />
      <DeniedOffers threadId="t1" actions={given} />
    </ChatGuardrailsContext.Provider>
  );
}

/** Say no to the only card, with `reason` typed in "Say why" (none when empty), and wait for it to leave. */
async function deny(reason: string): Promise<void> {
  if (reason === "") {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Deny/ }));
    });
  } else {
    fireEvent.click(screen.getByRole("button", { name: "Say why" }));
    const input = screen.getByLabelText("Why not? Claude Code reads this");
    fireEvent.change(input, { target: { value: reason } });
    await act(async () => {
      fireEvent.submit(input.closest("form") as HTMLFormElement);
    });
  }
  await waitFor(() =>
    expect(screen.queryAllByRole("alertdialog")).toHaveLength(0),
  );
}

beforeEach(() => {
  resetApprovals();
  bridge.listeners = [];
});

describe("a no with a reason", () => {
  it("offers to make the reason a rule, and shows it as Harbor learned with Undo", async () => {
    const given = actions();
    render(<Chat with={given} />);
    emit(card());
    await deny("Never publish from a branch");
    expect(screen.getByText("Never publish from a branch")).toBeTruthy();
    expect(screen.getByText(/Keep the reason as a rule in shop/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Make this a rule" }));
    await waitFor(() =>
      expect(screen.getByText("Harbor learned")).toBeTruthy(),
    );
    expect(given.saveRule).toHaveBeenCalledWith("Never publish from a branch");
    expect(screen.getByText(/Every agent gets it now/)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Make this a rule" }),
    ).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.getByText(/Undone/)).toBeTruthy());
    expect(given.undoRule).toHaveBeenCalledWith({
      historyIds: ["h1"],
      wroteFiles: false,
    });
  });

  it("opens the guardrail dialog on a refused command, asking or stopping, with the reason", async () => {
    guard.mockClear();
    render(<Chat with={actions()} />);
    emit(card());
    await deny("Releases go through CI");
    fireEvent.click(screen.getByRole("button", { name: "Always ask me" }));
    expect(guard).toHaveBeenLastCalledWith(
      "npm publish",
      "HOLD",
      "Releases go through CI",
    );
    fireEvent.click(screen.getByRole("button", { name: "Always stop this" }));
    expect(guard).toHaveBeenLastCalledWith(
      "npm publish",
      "BLOCK",
      "Releases go through CI",
    );
    // The rule offer still stands.
    expect(
      screen.getByRole("button", { name: "Make this a rule" }),
    ).toBeTruthy();
  });

  it("keeps the offer when the rule was not saved", async () => {
    const given = actions({ saveRule: vi.fn().mockResolvedValue(null) });
    render(<Chat with={given} />);
    emit(card());
    await deny("Not today");
    fireEvent.click(screen.getByRole("button", { name: "Make this a rule" }));
    await waitFor(() => expect(given.saveRule).toHaveBeenCalled());
    expect(screen.queryByText("Harbor learned")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Make this a rule" }),
    ).toBeTruthy();
  });

  it("offers no hold for a file, and nothing at all for a no without a reason", async () => {
    render(<Chat with={actions()} />);
    emit(
      card({
        tool: "Write",
        action: "write",
        detail: "a.ts",
        body: "x",
        file: "/w/a.ts",
      }),
    );
    await deny("Generated file");
    expect(
      screen.getByRole("button", { name: "Make this a rule" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Always ask me" })).toBeNull();

    emit(card({ approvalId: "a2" }));
    await deny("");
    expect(
      screen.getAllByRole("button", { name: "Make this a rule" }),
    ).toHaveLength(1);
  });

  it("leaves when put aside, or when the chat's next run starts", async () => {
    render(<Chat with={actions()} />);
    emit(card());
    await deny("First reason");
    emit(card({ approvalId: "a2", detail: "git push", body: "git push" }));
    await deny("Second reason");
    expect(
      screen.getAllByRole("button", { name: "Make this a rule" }),
    ).toHaveLength(2);

    fireEvent.click(
      screen.getAllByRole("button", { name: "Not now" })[0] as HTMLElement,
    );
    expect(screen.queryByText("First reason")).toBeNull();
    expect(screen.getByText("Second reason")).toBeTruthy();

    // The same run ending keeps it; the next run's first word clears it.
    emit({ runId: "r1", threadId: "t1", kind: "done", ok: true });
    expect(screen.getByText("Second reason")).toBeTruthy();
    emit({
      runId: "r2",
      threadId: "t1",
      kind: "text",
      text: "Hi",
    } as ThreadRunEvent);
    expect(screen.queryByText("Second reason")).toBeNull();
  });
});

describe("the command a no can hold", () => {
  const denial = (more: Partial<ApprovalAsk>) => ({
    runId: "r1",
    threadId: "t1",
    ask: ask(more),
    reason: "why",
  });

  it("is one plain shell command, never a file, a long or a many-line one", () => {
    expect(deniedCommand(denial({}))).toBe("npm publish");
    expect(deniedCommand(denial({ body: null, detail: "git push" }))).toBe(
      "git push",
    );
    expect(
      deniedCommand(denial({ tool: "Write", action: "write" })),
    ).toBeNull();
    expect(deniedCommand(denial({ body: "a\nb" }))).toBeNull();
    expect(
      deniedCommand(denial({ body: "x".repeat(MAX_HELD_COMMAND + 1) })),
    ).toBeNull();
  });
});
