import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ChangedFile } from "./changes-model";
import { RevertedLine, TurnChanges } from "./turn-changes";
import {
  type CheckpointTurn,
  type CheckpointsBridge,
  mergeSessions,
  type PlacedLine,
  placeMarks,
} from "./turn-checkpoints";

const file = (path: string, patch: string | null = null): ChangedFile => ({
  path,
  oldPath: null,
  status: "modified",
  additions: 1,
  deletions: 1,
  patch:
    patch ??
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`,
  skipped: null,
  cut: false,
  untracked: false,
});

const TURN: CheckpointTurn = {
  turn: 1,
  prompt: "fix the bug",
  startedAt: "2026-12-11T10:00:00.000Z",
  endedAt: "2026-12-11T10:01:00.000Z",
  files: 2,
  additions: 3,
  deletions: 1,
};

function install(bridge: CheckpointsBridge): void {
  (window as unknown as { harbor?: CheckpointsBridge }).harbor = bridge;
}

afterEach(() => {
  delete (window as unknown as { harbor?: CheckpointsBridge }).harbor;
});

function wrap(node: React.ReactElement): void {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

describe("placing turn lines in a chat", () => {
  const at = (minute: number): string =>
    `2026-12-11T10:${String(minute).padStart(2, "0")}:00.000Z`;
  const lines: PlacedLine[] = [
    { kind: "date", at: at(0) },
    { kind: "message", role: "user", text: "fix the bug", at: at(0) },
    { kind: "message", role: "agent", text: "done", at: at(1) },
    { kind: "message", role: "user", text: "from a terminal", at: at(5) },
    { kind: "message", role: "agent", text: "ok", at: at(6) },
    { kind: "message", role: "user", text: "[Image #1] now tests", at: at(10) },
    { kind: "message", role: "agent", text: "added", at: at(11) },
  ];

  it("puts a turn under its answer and skips prompts sent from outside Harbor", () => {
    const marks = placeMarks(
      lines,
      [
        TURN,
        {
          ...TURN,
          turn: 2,
          prompt: "now tests",
          startedAt: at(10),
          endedAt: at(11),
        },
      ],
      [],
    );
    expect(marks.get(2)).toEqual([
      expect.objectContaining({ kind: "turn", chatTurn: 1 }),
    ]);
    expect(marks.get(6)).toEqual([
      expect.objectContaining({ kind: "turn", chatTurn: 3 }),
    ]);
    expect(marks.has(4)).toBe(false);
  });

  it("shows no line for a turn still running or whose prompt is not in the chat", () => {
    const marks = placeMarks(
      lines,
      [
        { ...TURN, endedAt: null },
        { ...TURN, turn: 2, prompt: "never sent" },
      ],
      [],
    );
    expect(marks.size).toBe(0);
  });

  it("puts a revert where it happened in time, with the chat's turn number", () => {
    const marks = placeMarks(
      lines,
      [TURN],
      [{ id: "r1", turn: 1, at: at(7), files: 2 }],
    );
    expect(marks.get(4)).toEqual([
      expect.objectContaining({ kind: "revert", chatTurn: 1 }),
    ]);
  });
});

describe("a chat that moved between agents", () => {
  const at = (minute: number): string =>
    `2026-12-11T10:${String(minute).padStart(2, "0")}:00.000Z`;
  const lines: PlacedLine[] = [
    { kind: "message", role: "user", text: "fix the bug", at: at(0) },
    { kind: "message", role: "agent", text: "done", at: at(1) },
    { kind: "message", role: "user", text: "now tests", at: at(10) },
    { kind: "message", role: "agent", text: "added", at: at(11) },
  ];

  it("shows each session's turns, each counted from 1, in the order they ran", () => {
    const { turns, reverts } = mergeSessions([
      // The newest session first, as the list knows it.
      {
        threadId: "codex-9",
        turns: [
          { ...TURN, prompt: "now tests", startedAt: at(10), endedAt: at(11) },
        ],
        reverts: [],
      },
      {
        threadId: "claude-1",
        turns: [TURN],
        reverts: [{ id: "r1", turn: 1, at: at(5), files: 2 }],
      },
    ]);
    const marks = placeMarks(lines, turns, reverts);
    expect(marks.get(1)).toEqual([
      expect.objectContaining({
        kind: "turn",
        chatTurn: 1,
        checkpoint: expect.objectContaining({ threadId: "claude-1" }),
      }),
      // The first agent's revert keeps its own turn's number, not the second agent's turn 1.
      expect.objectContaining({
        kind: "revert",
        chatTurn: 1,
        revert: expect.objectContaining({ threadId: "claude-1" }),
      }),
    ]);
    expect(marks.get(3)).toEqual([
      expect.objectContaining({
        kind: "turn",
        chatTurn: 2,
        checkpoint: expect.objectContaining({ threadId: "codex-9" }),
      }),
    ]);
  });
});

describe("a turn's changes line", () => {
  it("opens that turn's diff", async () => {
    const threadTurnDiff = vi.fn().mockResolvedValue({
      ok: true,
      files: [file("src/a.ts")],
      truncated: false,
    });
    install({ threadTurnDiff, threadRevert: vi.fn() });
    wrap(
      <TurnChanges
        threadId="t"
        cwd="/r"
        checkpoint={TURN}
        chatTurn={1}
        busy={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /2 files changed/ }));
    expect(await screen.findByText("a.ts")).toBeTruthy();
    expect(threadTurnDiff).toHaveBeenCalledWith({
      threadId: "t",
      cwd: "/r",
      turn: 1,
    });
    fireEvent.click(screen.getByText("a.ts"));
    expect(screen.getByRole("region", { name: "Diff" })).toBeTruthy();
  });

  it("shows nothing for a turn that changed no files", () => {
    install({ threadRevert: vi.fn() });
    wrap(
      <TurnChanges
        threadId="t"
        cwd="/r"
        checkpoint={{ ...TURN, files: 0 }}
        chatTurn={1}
        busy={false}
      />,
    );
    expect(screen.queryByText(/files? changed/)).toBeNull();
  });

  it("asks inline, shows what would be lost, then reverts", async () => {
    const threadRevertPreview = vi.fn().mockResolvedValue({
      ok: true,
      files: [file("lost.ts")],
      truncated: false,
    });
    const threadRevert = vi.fn().mockResolvedValue({
      ok: true,
      revertId: "abc-123456",
      files: 1,
      failed: [],
    });
    const confirm = vi.spyOn(window, "confirm");
    install({ threadRevertPreview, threadRevert });
    wrap(
      <TurnChanges
        threadId="t"
        cwd="/r"
        checkpoint={TURN}
        chatTurn={3}
        busy={false}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: /Revert to before this turn/ }),
    );
    expect(screen.getByText("Revert to before turn 3?")).toBeTruthy();
    expect(await screen.findByText("lost.ts")).toBeTruthy();
    expect(threadRevert).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Revert 1 file" }));
    await waitFor(() =>
      expect(threadRevert).toHaveBeenCalledWith({
        threadId: "t",
        cwd: "/r",
        turn: 1,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText("Revert to before turn 3?")).toBeNull(),
    );
    expect(confirm).not.toHaveBeenCalled();
  });

  it("cannot revert while the agent answers", () => {
    install({ threadRevert: vi.fn() });
    wrap(
      <TurnChanges threadId="t" cwd="/r" checkpoint={TURN} chatTurn={1} busy />,
    );
    const button = screen.getByRole("button", {
      name: /Revert to before this turn/,
    });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it("says the desktop's own words when a revert fails", async () => {
    install({
      threadRevertPreview: vi.fn().mockResolvedValue({
        ok: true,
        files: [file("x.ts")],
        truncated: false,
      }),
      threadRevert: vi.fn().mockResolvedValue({
        ok: false,
        error: "Harbor could not revert: git took too long.",
      }),
    });
    wrap(
      <TurnChanges
        threadId="t"
        cwd="/r"
        checkpoint={TURN}
        chatTurn={1}
        busy={false}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: /Revert to before this turn/ }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Revert 1 file" }),
    );
    expect(
      await screen.findByText("Harbor could not revert: git took too long."),
    ).toBeTruthy();
  });
});

describe("the reverted line", () => {
  it("says which turn and undoes it", async () => {
    const threadUndoRevert = vi
      .fn()
      .mockResolvedValue({ ok: true, files: 2, failed: [] });
    install({ threadUndoRevert });
    wrap(
      <RevertedLine
        threadId="t"
        cwd="/r"
        revert={{
          id: "abc-123456",
          turn: 1,
          at: "2026-12-11T10:05:00.000Z",
          files: 2,
        }}
        chatTurn={2}
        busy={false}
      />,
    );
    expect(screen.getByText(/Reverted to before turn 2/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(threadUndoRevert).toHaveBeenCalledWith({
        threadId: "t",
        cwd: "/r",
        revertId: "abc-123456",
      }),
    );
  });
});
