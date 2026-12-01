import { describe, expect, it } from "vitest";

import {
  hasProvenFires,
  hasRealFires,
  type GuardrailEvidence,
  type GuardrailStat,
} from "./guardrails";

const evidence = (fires: number): GuardrailEvidence => ({
  fires,
  sessions: 2,
  window: "30d",
  sampledAt: "2026-09-05",
});

/** What `GET /stats` reports for one candidate key. */
const seen = (
  fires: number,
  lastFiredAt = "2026-09-06T10:00:00.000Z",
): GuardrailStat => ({
  candidateKey: "rm-recursive",
  fires,
  lastFiredAt: fires > 0 ? lastFiredAt : null,
  byTargetClass: {},
});

describe("hasProvenFires", () => {
  it("unlocks on what the machines have watched, with no replay behind it", () => {
    expect(hasProvenFires(null, seen(12), null)).toBe(true);
  });

  // The rule authored yesterday whose candidate has been firing since June: its
  // evidence says nothing and the ledger says plenty.
  it("unlocks on observation even when a replay recorded zero", () => {
    expect(hasProvenFires(evidence(0), seen(3), null)).toBe(true);
  });

  it("stays locked when neither has seen anything", () => {
    expect(hasProvenFires(null, seen(0), null)).toBe(false);
    expect(hasProvenFires(evidence(0), seen(0), null)).toBe(false);
    expect(hasProvenFires(null, undefined, null)).toBe(false);
  });

  it("still unlocks on a replay alone, with nothing observed since", () => {
    expect(hasProvenFires(evidence(47), seen(0), null)).toBe(true);
  });
});

describe("hasRealFires", () => {
  it("is false when there is no evidence at all", () => {
    expect(hasRealFires(null)).toBe(false);
  });

  it("is false for evidence that records zero fires", () => {
    expect(hasRealFires(evidence(0))).toBe(false);
  });

  it("is true from the first real match, which is where the rule sets the bar", () => {
    expect(hasRealFires(evidence(1))).toBe(true);
    expect(hasRealFires(evidence(47))).toBe(true);
  });
});

describe("hasProvenFires - after the matcher changed", () => {
  const EDITED_AT = "2026-09-06T12:00:00.000Z";

  it("does not count fires recorded under the pattern it no longer has", () => {
    expect(
      hasProvenFires(null, seen(100, "2026-09-06T11:59:59.000Z"), EDITED_AT),
    ).toBe(false);
  });

  it("unlocks again on one fire after the edit", () => {
    expect(
      hasProvenFires(null, seen(1, "2026-09-06T12:00:01.000Z"), EDITED_AT),
    ).toBe(true);
  });

  it("still honours evidence attached after the edit", () => {
    expect(hasProvenFires(evidence(47), seen(0), EDITED_AT)).toBe(true);
  });

  it("stays locked when the ledger has nothing at all", () => {
    expect(hasProvenFires(null, undefined, EDITED_AT)).toBe(false);
  });
});
