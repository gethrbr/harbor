import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import {
  hasNewActivity,
  noteVisit,
  parseSeen,
  SEEN_KEY,
  SEEN_LIMIT,
  type SeenThreads,
  useSeenThreads,
} from "./seen";

const NOW = new Date("2026-12-10T12:00:00.000Z");

function seenSince(
  since: string,
  at: Record<string, string> = {},
): SeenThreads {
  return { since, at };
}

describe("parseSeen", () => {
  it("starts fresh at now when nothing is kept", () => {
    expect(parseSeen(null, NOW)).toEqual({ since: NOW.toISOString(), at: {} });
  });

  it("starts fresh when the kept value is not JSON or has no start", () => {
    expect(parseSeen("{not json", NOW).since).toBe(NOW.toISOString());
    expect(parseSeen(JSON.stringify({ at: {} }), NOW).since).toBe(
      NOW.toISOString(),
    );
    expect(parseSeen(JSON.stringify({ since: "never" }), NOW).since).toBe(
      NOW.toISOString(),
    );
  });

  it("keeps the start and drops visits that are not dates", () => {
    const raw = JSON.stringify({
      since: "2026-12-01T00:00:00.000Z",
      at: { a: "2026-12-02T00:00:00.000Z", b: 5, c: "soon" },
    });
    expect(parseSeen(raw, NOW)).toEqual({
      since: "2026-12-01T00:00:00.000Z",
      at: { a: "2026-12-02T00:00:00.000Z" },
    });
  });
});

describe("hasNewActivity", () => {
  const seen = seenSince("2026-12-10T10:00:00.000Z", {
    opened: "2026-12-10T11:00:00.000Z",
  });

  it("is new when the thread moved on after you last opened it", () => {
    expect(
      hasNewActivity({ id: "opened", at: "2026-12-10T11:30:00.000Z" }, seen),
    ).toBe(true);
  });

  it("is not new when nothing happened since you opened it", () => {
    expect(
      hasNewActivity({ id: "opened", at: "2026-12-10T11:00:00.000Z" }, seen),
    ).toBe(false);
    expect(
      hasNewActivity({ id: "opened", at: "2026-12-10T10:30:00.000Z" }, seen),
    ).toBe(false);
  });

  it("measures a thread never opened against the first visit", () => {
    expect(
      hasNewActivity({ id: "other", at: "2026-12-10T09:00:00.000Z" }, seen),
    ).toBe(false);
    expect(
      hasNewActivity({ id: "other", at: "2026-12-10T10:01:00.000Z" }, seen),
    ).toBe(true);
  });

  it("is never new when the thread's time cannot be read", () => {
    expect(hasNewActivity({ id: "other", at: "garbage" }, seen)).toBe(false);
  });
});

describe("noteVisit", () => {
  const seen = seenSince("2026-12-10T10:00:00.000Z", {
    a: "2026-12-10T11:00:00.000Z",
  });

  it("records the latest activity you saw", () => {
    const next = noteVisit(seen, { id: "a", at: "2026-12-10T11:30:00.000Z" });
    expect(next.at.a).toBe("2026-12-10T11:30:00.000Z");
    expect(next.since).toBe(seen.since);
  });

  it("returns the same visits when nothing is newer, and never moves back", () => {
    expect(noteVisit(seen, { id: "a", at: "2026-12-10T11:00:00.000Z" })).toBe(
      seen,
    );
    expect(noteVisit(seen, { id: "a", at: "2026-12-10T10:00:00.000Z" })).toBe(
      seen,
    );
  });

  it("forgets the oldest visits past the limit", () => {
    const at: Record<string, string> = {};
    for (let index = 0; index < SEEN_LIMIT; index += 1) {
      at[`t${index}`] = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
    }
    const next = noteVisit(seenSince(seen.since, at), {
      id: "fresh",
      at: "2026-12-10T11:00:00.000Z",
    });
    expect(Object.keys(next.at)).toHaveLength(SEEN_LIMIT);
    expect(next.at.t0).toBeUndefined();
    expect(next.at.fresh).toBe("2026-12-10T11:00:00.000Z");
  });
});

describe("useSeenThreads", () => {
  afterEach(() => window.localStorage.clear());

  it("marks the open thread seen, again when it moves on, and keeps it", () => {
    window.localStorage.setItem(
      SEEN_KEY,
      JSON.stringify({ since: "2026-12-10T10:00:00.000Z", at: {} }),
    );
    const { result, rerender } = renderHook(
      ({ open }: { open: { id: string; at: string } | null }) =>
        useSeenThreads(open),
      { initialProps: { open: { id: "a", at: "2026-12-10T11:00:00.000Z" } } },
    );
    expect(result.current.at.a).toBe("2026-12-10T11:00:00.000Z");

    act(() => rerender({ open: { id: "a", at: "2026-12-10T11:05:00.000Z" } }));
    expect(result.current.at.a).toBe("2026-12-10T11:05:00.000Z");

    const kept = parseSeen(window.localStorage.getItem(SEEN_KEY), NOW);
    expect(kept.since).toBe("2026-12-10T10:00:00.000Z");
    expect(kept.at.a).toBe("2026-12-10T11:05:00.000Z");
  });

  it("writes the first visit so the next launch measures from it", () => {
    renderHook(() => useSeenThreads(null));
    const raw = window.localStorage.getItem(SEEN_KEY);
    expect(raw).not.toBeNull();
    expect(parseSeen(raw, new Date(0)).since).not.toBe(
      new Date(0).toISOString(),
    );
  });
});
