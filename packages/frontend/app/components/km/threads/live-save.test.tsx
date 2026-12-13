/**
 * What an agent saves to Harbor while it answers shows in the chat where it
 * happened: the tool line says it in words, and "Harbor learned" under it
 * says what was saved, its type and id, and offers Undo once Harbor gave it
 * an id.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  liveLearning,
  segmentsOf,
  toolActivity,
  toolKind,
  toolSummary,
} from "./stream-model";
import { LiveAnswer } from "./thread-view";
import type { LivePart, LiveRun, LiveSave } from "./use-thread-run";

const SAVE_TOOL = "mcp__harbor__harbor_record_learning";

const save = (answer?: LiveSave["answer"]): LiveSave => ({
  call: "t1",
  text: "The cart tests need a seeded DB.",
  type: "GOTCHA",
  ...(answer ? { answer } : {}),
});

const savePart = (answer?: LiveSave["answer"]): LivePart => ({
  kind: "tool",
  name: SAVE_TOOL,
  detail: SAVE_TOOL,
  saved: save(answer),
});

function liveRun(parts: LivePart[], running = true): LiveRun {
  return {
    prompt: "save some learning for testing",
    sentAt: "2026-12-11T11:00:00.000Z",
    parts,
    running,
    error: null,
  };
}

describe("a save to Harbor, in words", () => {
  it("is its own kind of tool, said as saving to Harbor, never by its name", () => {
    for (const name of [
      SAVE_TOOL,
      "harbor_record_learning",
      "harbor_harbor_record_learning",
    ]) {
      expect(toolKind(name)).toBe("harbor");
    }
    expect(toolActivity(SAVE_TOOL, SAVE_TOOL)).toBe("Saving to Harbor");
    expect(
      toolSummary([
        { index: 0, name: SAVE_TOOL, detail: "" },
        { index: 1, name: "Bash", detail: "ls" },
      ]),
    ).toBe("Saved 1 learning to Harbor, ran 1 command");
  });

  it("puts what was saved right under the tool that saved it, unless nothing new was", () => {
    const parts: LivePart[] = [
      savePart({ ref: "lrn_002d", live: false }),
      { kind: "tool", name: "Bash", detail: "ls" },
    ];
    expect(segmentsOf(parts).map((segment) => segment.kind)).toEqual([
      "tools",
      "saved",
      "tools",
    ]);
    expect(
      segmentsOf([savePart({ ref: null, live: false })]).map(
        (segment) => segment.kind,
      ),
    ).toEqual(["tools"]);
  });

  it("reads as a learning with Harbor's id and state, and a preference as one", () => {
    expect(liveLearning(save({ ref: "lrn_002d", live: false }))).toMatchObject({
      id: "lrn_002d",
      shortId: "lrn_002d",
      text: "The cart tests need a seeded DB.",
      kind: "GOTCHA",
      status: "staged",
    });
    expect(liveLearning(save({ ref: "pref_ab12", live: true }))).toMatchObject({
      kind: "PREFERENCE",
      status: "live",
    });
    expect(liveLearning(save()).shortId).toBeNull();
  });
});

describe("the answer coming in, with a save to Harbor", () => {
  it("says Saving while Harbor has not answered, with no Undo yet", () => {
    render(
      <LiveAnswer
        run={liveRun([savePart(), { kind: "text", text: "Saving it." }])}
        agent="Claude Code"
        onUndoLearning={() => Promise.resolve(true)}
      />,
    );
    expect(
      screen.getByText(
        (_, element) =>
          element?.tagName === "P" &&
          element.textContent === "Harbor learned · Saving",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText("The cart tests need a seeded DB.").length,
    ).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("shows the tool line in words, the type and the id, and undoes it by that id", async () => {
    const undo = vi.fn(() => Promise.resolve(true));
    render(
      <LiveAnswer
        run={liveRun(
          [
            savePart({ ref: "lrn_002d", live: false }),
            { kind: "text", text: "I saved one learning." },
          ],
          false,
        )}
        agent="Claude Code"
        onUndoLearning={undo}
      />,
    );
    expect(screen.getByText("Saved to Harbor:")).toBeInTheDocument();
    expect(screen.queryByText(SAVE_TOOL)).toBeNull();
    expect(screen.getByText("Gotcha")).toBeInTheDocument();
    expect(screen.getByText("lrn_002d")).toBeInTheDocument();
    expect(screen.getByText(/Waiting for your review/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(undo).toHaveBeenCalledWith(
        expect.objectContaining({ id: "lrn_002d" }),
      ),
    );
    await waitFor(() => expect(screen.getByText(/Undone/)).toBeInTheDocument());
  });

  it("says Not saved to Harbor, and no card, when Harbor saved nothing new", () => {
    render(
      <LiveAnswer
        run={liveRun(
          [
            savePart({ ref: null, live: false }),
            { kind: "text", text: "It was known." },
          ],
          false,
        )}
        agent="Codex"
      />,
    );
    expect(screen.getByText("Not saved to Harbor:")).toBeInTheDocument();
    expect(screen.queryByText("Harbor learned")).toBeNull();
  });
});
