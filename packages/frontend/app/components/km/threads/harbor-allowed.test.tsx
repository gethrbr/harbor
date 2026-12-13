import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  autoAnswerCount,
  resetApprovals,
  usePendingApprovals,
} from "./approvals-store";
import { allowedLines, allowedWhy, HarborAllowedLines } from "./harbor-allowed";
import type { ApprovalAuto, ThreadRunEvent } from "./model";

const bridge = vi.hoisted(() => ({
  listeners: [] as ((event: unknown) => void)[],
  forgotten: [] as { threadId: string; grantId: string }[],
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
    forgetApprovalGrant: (request: { threadId: string; grantId: string }) => {
      bridge.forgotten.push(request);
      return Promise.resolve({ ok: true });
    },
  }),
}));

const auto = (more: Partial<ApprovalAuto> = {}): ApprovalAuto => ({
  autoId: "x1",
  tool: "Bash",
  action: "run",
  detail: "npm test",
  why: "chat",
  grantId: "g1",
  rule: null,
  reason: null,
  at: "2026-12-11T12:00:00.000Z",
  count: 1,
  ...more,
});

function emit(event: ThreadRunEvent): void {
  act(() => {
    for (const listener of bridge.listeners) listener(event);
  });
}

const answered = (runId: string, more: Partial<ApprovalAuto> = {}): void =>
  emit({ runId, threadId: "t1", kind: "approval-auto", auto: auto(more) });

/** Mounts the store's listener the way the chat does: a card list is always there. */
function Listening(): null {
  usePendingApprovals("t1");
  return null;
}

beforeEach(() => {
  resetApprovals();
  bridge.listeners = [];
  bridge.forgotten = [];
});

describe("why Harbor could answer", () => {
  it("says the chat's own yes, or the rule and the allow-once with its reason", () => {
    expect(allowedWhy(auto())).toBe("you allowed it earlier in this chat");
    expect(
      allowedWhy(
        auto({
          why: "allow-once",
          grantId: null,
          rule: { id: "r", text: "Ask before publishing" },
          reason: "release day",
        }),
      ),
    ).toBe(
      "rule: Ask before publishing, you allowed it once with harbor allow-once (release day)",
    );
  });

  it("says a read-only command ran without asking, one line for the same read", () => {
    const read = auto({
      why: "read-only",
      grantId: null,
      detail: "git status",
    });
    expect(allowedWhy(read)).toBe("read only, so it ran without asking");
    const lines = allowedLines([
      {
        runId: "r",
        threadId: "t1",
        auto: { ...read, autoId: "a" },
        forgotten: false,
      },
      {
        runId: "r",
        threadId: "t1",
        auto: { ...read, autoId: "b" },
        forgotten: false,
      },
      {
        runId: "r",
        threadId: "t1",
        auto: { ...read, autoId: "c", detail: "ls" },
        forgotten: false,
      },
    ]);
    expect(lines.map((line) => [line.answer.auto.detail, line.times])).toEqual([
      ["git status", 2],
      ["ls", 1],
    ]);
  });

  it("folds the same grant on the same call into one line, and keeps others apart", () => {
    const lines = allowedLines([
      {
        runId: "r",
        threadId: "t1",
        auto: auto({ autoId: "a" }),
        forgotten: false,
      },
      {
        runId: "r",
        threadId: "t1",
        auto: auto({ autoId: "b" }),
        forgotten: false,
      },
      {
        runId: "r",
        threadId: "t1",
        auto: auto({ autoId: "c", detail: "npm run lint", grantId: "g2" }),
        forgotten: false,
      },
    ]);
    expect(lines.map((line) => [line.answer.auto.detail, line.times])).toEqual([
      ["npm test", 2],
      ["npm run lint", 1],
    ]);
  });
});

describe("the Harbor allowed line", () => {
  it("shows one quiet line per thing allowed, counts every answer, and leaves with the chat's next run", () => {
    render(
      <>
        <Listening />
        <HarborAllowedLines threadId="t1" />
      </>,
    );
    answered("run-1", { autoId: "a", count: 1 });
    answered("run-1", { autoId: "b", count: 2 });
    expect(screen.getByText(/Harbor allowed/)).toBeTruthy();
    expect(screen.getByText("npm test")).toBeTruthy();
    expect(
      screen.getByText(/2 times, you allowed it earlier in this chat/),
    ).toBeTruthy();
    expect(autoAnswerCount("t1")).toBe(2);
    expect(autoAnswerCount("t2")).toBe(0);
    // No card, no warm mark: a line only.
    expect(screen.queryByRole("alertdialog")).toBeNull();

    emit({ runId: "run-2", threadId: "t1", kind: "text", text: "hi" });
    expect(screen.queryByText(/Harbor allowed/)).toBeNull();
    expect(autoAnswerCount("t1")).toBe(2);
  });

  it("one click forgets the chat's grant, and the line says the next one asks", async () => {
    render(
      <>
        <Listening />
        <HarborAllowedLines threadId="t1" />
      </>,
    );
    answered("run-1");
    fireEvent.click(screen.getByRole("button", { name: "Ask next time" }));
    await waitFor(() =>
      expect(screen.getByText(/Asks you next time/)).toBeTruthy(),
    );
    expect(bridge.forgotten).toEqual([{ threadId: "t1", grantId: "g1" }]);
    expect(screen.queryByRole("button", { name: "Ask next time" })).toBeNull();
  });

  it("has nothing to forget for an allow-once: it was spent on this call", () => {
    render(
      <>
        <Listening />
        <HarborAllowedLines threadId="t1" />
      </>,
    );
    answered("run-1", {
      why: "allow-once",
      grantId: null,
      rule: { id: "r", text: "Ask before publishing" },
      detail: "npm publish",
    });
    expect(screen.getByText(/rule: Ask before publishing/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ask next time" })).toBeNull();
  });
});
