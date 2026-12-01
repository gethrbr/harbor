import { describe, expect, it } from "vitest";

import { summarizeFires, type GuardrailFire } from "./guardrails";

/**
 * One fire, defaulted to the boring case: observed, direct, attributed.
 * Each test overrides only the field it is about.
 */
const fire = (over: Partial<GuardrailFire> = {}): GuardrailFire => ({
  id: "f1",
  candidateKey: "never-print-something",
  guardrailId: "g1",
  mode: "OBSERVE",
  program: "grep",
  via: "direct",
  targetClass: null,
  operandCount: 2,
  sessionId: "s1",
  userId: "u1",
  firedAt: "2026-09-08T10:00:00.000Z",
  ...over,
});

describe("summarizeFires", () => {
  it("takes the total from the aggregate and flags the sample as partial", () => {
    const digest = summarizeFires([fire(), fire({ id: "f2" })], 3412);

    expect(digest.total).toBe(3412);
    expect(digest.sampled).toBe(2);
    expect(digest.truncated).toBe(true);
  });

  it("is not truncated when the sample is the whole ledger", () => {
    expect(summarizeFires([fire(), fire({ id: "f2" })], 2).truncated).toBe(
      false,
    );
  });

  it("separates the developers it stopped from the ones it watched", () => {
    const digest = summarizeFires(
      [
        fire({ id: "f1", mode: "BLOCK" }),
        fire({ id: "f2", mode: "OBSERVE" }),
        fire({ id: "f3", mode: "OBSERVE" }),
      ],
      3,
    );

    expect(digest.refused).toBe(1);
    expect(digest.observed).toBe(2);
  });

  // a leak carries its rule's mode, but it stopped nothing.
  it("does not count a leak as a call it stopped", () => {
    const digest = summarizeFires(
      [
        fire({ id: "f1", mode: "BLOCK" }),
        fire({ id: "f2", mode: "BLOCK", via: "leak" }),
      ],
      2,
    );

    expect(digest.refused).toBe(1);
  });

  it("counts distinct sessions rather than fires", () => {
    const digest = summarizeFires(
      [
        fire({ id: "f1", sessionId: "s1" }),
        fire({ id: "f2", sessionId: "s1" }),
        fire({ id: "f3", sessionId: "s2" }),
      ],
      3,
    );

    expect(digest.sessions).toBe(2);
    expect(digest.unattributed).toBe(0);
  });

  it("counts fires with no session apart instead of inventing one", () => {
    const digest = summarizeFires(
      [
        fire({ id: "f1", sessionId: "s1" }),
        fire({ id: "f2", sessionId: null }),
        fire({ id: "f3", sessionId: null }),
      ],
      3,
    );

    expect(digest.sessions).toBe(1);
    expect(digest.unattributed).toBe(2);
  });

  it("counts distinct people and ignores fires nobody is attached to", () => {
    const digest = summarizeFires(
      [
        fire({ id: "f1", userId: "u1" }),
        fire({ id: "f2", userId: "u2" }),
        fire({ id: "f3", userId: "u2" }),
        fire({ id: "f4", userId: null }),
      ],
      4,
    );

    expect(digest.people).toBe(2);
  });

  it("ranks the routes the command was reached through, commonest first", () => {
    const digest = summarizeFires(
      [
        fire({ id: "f1", via: "direct" }),
        fire({ id: "f2", via: "npm run lint" }),
        fire({ id: "f3", via: "npm run lint" }),
        fire({ id: "f4", via: "direct" }),
        fire({ id: "f5", via: "npm run lint" }),
      ],
      5,
    );

    expect(digest.routes).toEqual([
      { via: "npm run lint", count: 3 },
      { via: "direct", count: 2 },
    ]);
  });

  it("spans the window the fires arrived in, whatever order they came back", () => {
    const digest = summarizeFires(
      [
        fire({ id: "f1", firedAt: "2026-09-08T10:00:00.000Z" }),
        fire({ id: "f2", firedAt: "2026-09-05T09:00:00.000Z" }),
        fire({ id: "f3", firedAt: "2026-09-07T23:00:00.000Z" }),
      ],
      3,
    );

    expect(digest.firstFiredAt).toBe("2026-09-05T09:00:00.000Z");
    expect(digest.lastFiredAt).toBe("2026-09-08T10:00:00.000Z");
  });

  // The panel words a span only when there is one, and this is the shape it
  // decides on: one fire has no window, and "over 0 seconds" beside "last 5
  // minutes ago" reads as a broken page rather than as a single observation.
  it("reports one fire as an instant, not as a window", () => {
    const digest = summarizeFires([fire()], 1);

    expect(digest.firstFiredAt).toBe(digest.lastFiredAt);
  });

  it("says nothing at all about an empty ledger", () => {
    const digest = summarizeFires([], 0);

    expect(digest).toMatchObject({
      total: 0,
      sampled: 0,
      refused: 0,
      observed: 0,
      sessions: 0,
      unattributed: 0,
      people: 0,
      routes: [],
      firstFiredAt: null,
      lastFiredAt: null,
      truncated: false,
    });
  });
});
