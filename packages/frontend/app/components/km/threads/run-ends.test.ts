import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import {
  clearEnd,
  ENDS_KEY,
  ENDS_LIMIT,
  noteEnd,
  onRunEndEvent,
  parseEnds,
  resetEndsForTests,
  type RunEnds,
  useClearEndOnLeave,
  useRunEnds,
} from "./run-ends";

const NOW = new Date("2026-12-10T12:00:00.000Z");

afterEach(() => {
  window.localStorage.clear();
  resetEndsForTests();
});

function kept(): RunEnds {
  return parseEnds(window.localStorage.getItem(ENDS_KEY));
}

describe("parseEnds", () => {
  it("keeps only well-formed ends", () => {
    const raw = JSON.stringify({
      a: { at: "2026-12-10T10:00:00.000Z", ok: true },
      b: { at: "soon", ok: true },
      c: { at: "2026-12-10T10:00:00.000Z", ok: "yes" },
      d: "nope",
    });
    expect(parseEnds(raw)).toEqual({
      a: { at: "2026-12-10T10:00:00.000Z", ok: true },
    });
  });

  it("is empty for nothing, broken JSON or a list", () => {
    expect(parseEnds(null)).toEqual({});
    expect(parseEnds("{nope")).toEqual({});
    expect(parseEnds("[]")).toEqual({});
  });
});

describe("noteEnd and clearEnd", () => {
  it("notes an end under each id, and clears one", () => {
    const ends = noteEnd({}, ["draft", "session"], false, NOW);
    expect(ends.draft).toEqual({ at: NOW.toISOString(), ok: false });
    expect(ends.session).toEqual({ at: NOW.toISOString(), ok: false });
    expect(clearEnd(ends, "draft")).toEqual({ session: ends.session });
  });

  it("gives back the same object when there was nothing to clear", () => {
    const ends = noteEnd({}, ["a"], true, NOW);
    expect(clearEnd(ends, "b")).toBe(ends);
  });

  it("drops the oldest past the limit", () => {
    let ends: RunEnds = {};
    for (let index = 0; index <= ENDS_LIMIT; index += 1) {
      ends = noteEnd(
        ends,
        [`t${index}`],
        true,
        new Date(NOW.getTime() + index),
      );
    }
    expect(Object.keys(ends)).toHaveLength(ENDS_LIMIT);
    expect(ends.t0).toBeUndefined();
    expect(ends[`t${ENDS_LIMIT}`]).toBeDefined();
  });
});

describe("onRunEndEvent", () => {
  it("keeps a finished and a failed run, and a new chat under its agent id too", () => {
    onRunEndEvent({ runId: "r1", threadId: "a", kind: "done", ok: true }, NOW);
    onRunEndEvent(
      { runId: "r2", threadId: "draft", kind: "session", sessionId: "s-1" },
      NOW,
    );
    onRunEndEvent(
      { runId: "r2", threadId: "draft", kind: "done", ok: false, error: "No" },
      NOW,
    );
    expect(kept()).toEqual({
      a: { at: NOW.toISOString(), ok: true },
      draft: { at: NOW.toISOString(), ok: false },
      "s-1": { at: NOW.toISOString(), ok: false },
    });
  });

  it("keeps that a run stopped on the agent's usage limit", () => {
    onRunEndEvent(
      {
        runId: "r1",
        threadId: "a",
        kind: "done",
        ok: false,
        error: "5-hour limit reached",
        limit: { vendor: "claude", label: "5-hour limit" },
      },
      NOW,
    );
    expect(kept()).toEqual({
      a: { at: NOW.toISOString(), ok: false, limit: true },
    });
  });

  it("says nothing about a run you stopped yourself", () => {
    onRunEndEvent(
      {
        runId: "r1",
        threadId: "a",
        kind: "done",
        ok: false,
        error: "Stopped.",
      },
      NOW,
    );
    expect(kept()).toEqual({});
  });
});

describe("useClearEndOnLeave", () => {
  it("clears a chat's end when you move on from it, not as it opens", () => {
    onRunEndEvent({ runId: "r1", threadId: "a", kind: "done", ok: true }, NOW);
    onRunEndEvent({ runId: "r2", threadId: "b", kind: "done", ok: false }, NOW);
    const { result, rerender } = renderHook(
      ({ openId }: { openId: string | null }) => {
        useClearEndOnLeave(openId);
        return useRunEnds();
      },
      { initialProps: { openId: "a" as string | null } },
    );
    expect(Object.keys(result.current)).toEqual(["a", "b"]);
    act(() => rerender({ openId: "b" }));
    expect(Object.keys(result.current)).toEqual(["b"]);
    act(() => rerender({ openId: null }));
    expect(result.current).toEqual({});
    expect(kept()).toEqual({});
  });
});
