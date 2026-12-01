import {
  ConflictDecider,
  ConventionSource,
  RecommendationConfidence,
  RecommendationSourceType,
} from '@prisma/client';

import {
  adjudicate,
  type AtomAdjudicationSignals,
  isBornSuperseded,
} from '@/lib/kg/conflict-adjudicator';
import type { AtomProvenance } from '@/lib/types/knowledge-graph';

function signals(
  overrides: Partial<AtomAdjudicationSignals> = {}
): AtomAdjudicationSignals {
  return {
    atomId: 'atom',
    ownerId: null,
    autoProvisional: false,
    conventionSource: ConventionSource.CORRECTION,
    confidence: RecommendationConfidence.MEDIUM,
    sourceType: RecommendationSourceType.CHAT,
    provenance: null,
    corroboration: 1,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function prov(overrides: Partial<AtomProvenance> = {}): AtomProvenance {
  return { origin: 'connector', connectorId: 'slack', ...overrides };
}

describe('adjudicate: deterministic ladder', () => {
  describe('rung 1: certified / owner-lock', () => {
    it('routes an owner-locked incumbent to its owner', () => {
      const result = adjudicate(
        signals({ atomId: 'inc', ownerId: 'user_1', autoProvisional: false }),
        signals({ atomId: 'cha' })
      );
      expect(result.verdict).toBe('ROUTE_TO_OWNER');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_CERTIFIED);
    });

    it('protects the owner-locked incumbent even against a higher-authority, newer challenger', () => {
      const result = adjudicate(
        signals({ atomId: 'inc', ownerId: 'user_1', autoProvisional: false }),
        signals({
          atomId: 'cha',
          sourceType: RecommendationSourceType.PR_REVIEW,
          provenance: prov({ sha: 'deadbeef' }),
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
        })
      );
      expect(result.verdict).toBe('ROUTE_TO_OWNER');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_CERTIFIED);
    });

    it('does NOT lock an owned-but-provisional incumbent (auto atoms are fair game)', () => {
      const result = adjudicate(
        signals({ atomId: 'inc', ownerId: 'user_1', autoProvisional: true }),
        signals({
          atomId: 'cha',
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
        })
      );
      // Falls through to recency, not routed.
      expect(result.verdict).toBe('CHALLENGER_WINS');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_RECENCY);
    });
  });

  describe('substantiveVerdict (telemetry: merits winner survives an owner-lock route)', () => {
    it('carries the rungs-2–5 winner even when owner-lock routes the live verdict', () => {
      const result = adjudicate(
        // Owner-locked incumbent → live verdict routes to the owner…
        signals({ atomId: 'inc', ownerId: 'user_1', autoProvisional: false }),
        // …but on the MERITS a merged-PR challenger outranks it (authority rung).
        signals({ atomId: 'cha', provenance: prov({ pr: 'acme/repo#7' }) })
      );
      expect(result.verdict).toBe('ROUTE_TO_OWNER');
      expect(result.substantiveVerdict).toBe('CHALLENGER_WINS'); // the signal telemetry needs
      expect(result.basis.substantiveVerdict).toBe('CHALLENGER_WINS');
    });

    it('equals the verdict when owner-lock does not fire', () => {
      const result = adjudicate(
        signals({
          atomId: 'inc',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        }),
        signals({
          atomId: 'cha',
          createdAt: new Date('2026-06-01T00:00:00.000Z'),
        })
      );
      expect(result.verdict).toBe('CHALLENGER_WINS');
      expect(result.substantiveVerdict).toBe(result.verdict);
    });
  });

  describe('rung 2: authority tier', () => {
    it('a merged-PR challenger beats a chat-captured incumbent', () => {
      const result = adjudicate(
        signals({ atomId: 'inc' }),
        signals({ atomId: 'cha', provenance: prov({ pr: 'acme/repo#12' }) })
      );
      expect(result.verdict).toBe('CHALLENGER_WINS');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_AUTHORITY);
    });

    it('a human-authored (MANUAL) incumbent beats a chat challenger', () => {
      const result = adjudicate(
        signals({ atomId: 'inc', conventionSource: ConventionSource.MANUAL }),
        signals({ atomId: 'cha' })
      );
      expect(result.verdict).toBe('INCUMBENT_WINS');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_AUTHORITY);
    });

    it('PR_REVIEW sourceType also lifts authority', () => {
      const result = adjudicate(
        signals({
          atomId: 'inc',
          sourceType: RecommendationSourceType.PR_REVIEW,
        }),
        signals({ atomId: 'cha' })
      );
      expect(result.verdict).toBe('INCUMBENT_WINS');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_AUTHORITY);
    });

    it('authority outranks confidence (a higher-authority but LOW-confidence challenger still wins)', () => {
      const result = adjudicate(
        signals({ atomId: 'inc', confidence: RecommendationConfidence.HIGH }),
        signals({
          atomId: 'cha',
          confidence: RecommendationConfidence.LOW,
          provenance: prov({ sha: 'cafe' }),
        })
      );
      expect(result.verdict).toBe('CHALLENGER_WINS');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_AUTHORITY);
    });
  });

  describe('rung 3: confidence floor', () => {
    it('holds the incumbent when the challenger is LOW confidence and below it', () => {
      const result = adjudicate(
        signals({ atomId: 'inc', confidence: RecommendationConfidence.MEDIUM }),
        signals({ atomId: 'cha', confidence: RecommendationConfidence.LOW })
      );
      expect(result.verdict).toBe('INCUMBENT_WINS');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_CONFIDENCE);
    });

    it('confidence outranks corroboration and recency (LOW challenger loses despite more sources + newer)', () => {
      const result = adjudicate(
        signals({ atomId: 'inc', confidence: RecommendationConfidence.HIGH }),
        signals({
          atomId: 'cha',
          confidence: RecommendationConfidence.LOW,
          corroboration: 5,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
        })
      );
      expect(result.verdict).toBe('INCUMBENT_WINS');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_CONFIDENCE);
    });

    it('does not fire when both sides are LOW (falls through to recency)', () => {
      const result = adjudicate(
        signals({ atomId: 'inc', confidence: RecommendationConfidence.LOW }),
        signals({
          atomId: 'cha',
          confidence: RecommendationConfidence.LOW,
          createdAt: new Date('2026-03-01T00:00:00.000Z'),
        })
      );
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_RECENCY);
    });
  });

  describe('rung 4: corroboration', () => {
    it('a well-corroborated incumbent (≥2) beats a single-source challenger', () => {
      const result = adjudicate(
        signals({ atomId: 'inc', corroboration: 3 }),
        signals({ atomId: 'cha', corroboration: 1 })
      );
      expect(result.verdict).toBe('INCUMBENT_WINS');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_CORROBORATION);
    });

    it('a well-corroborated challenger (≥2) beats a single-source incumbent', () => {
      const result = adjudicate(
        signals({ atomId: 'inc', corroboration: 1 }),
        signals({ atomId: 'cha', corroboration: 4 })
      );
      expect(result.verdict).toBe('CHALLENGER_WINS');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_CORROBORATION);
    });

    it('does not fire when neither side reaches 2 (falls through to recency)', () => {
      const result = adjudicate(
        signals({ atomId: 'inc', corroboration: 1 }),
        signals({
          atomId: 'cha',
          corroboration: 1,
          createdAt: new Date('2026-05-01T00:00:00.000Z'),
        })
      );
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_RECENCY);
    });

    it('a 2-vs-2 corroboration tie does NOT fire (needs strictly greater): falls through to recency', () => {
      const result = adjudicate(
        signals({
          atomId: 'inc',
          corroboration: 2,
          createdAt: new Date('2026-06-01T00:00:00.000Z'),
        }),
        signals({
          atomId: 'cha',
          corroboration: 2,
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        })
      );
      // Both ≥2 but equal → neither strictly greater → recency decides (incumbent newer).
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_RECENCY);
      expect(result.verdict).toBe('INCUMBENT_WINS');
    });
  });

  describe('rung 5: valid-time recency (tiebreak)', () => {
    it('the newer challenger wins on recency', () => {
      const result = adjudicate(
        signals({
          atomId: 'inc',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        }),
        signals({
          atomId: 'cha',
          createdAt: new Date('2026-06-01T00:00:00.000Z'),
        })
      );
      expect(result.verdict).toBe('CHALLENGER_WINS');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_RECENCY);
    });

    it('the older challenger loses on recency', () => {
      const result = adjudicate(
        signals({
          atomId: 'inc',
          createdAt: new Date('2026-06-01T00:00:00.000Z'),
        }),
        signals({
          atomId: 'cha',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        })
      );
      expect(result.verdict).toBe('INCUMBENT_WINS');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_RECENCY);
    });

    it('provenance.capturedAt overrides createdAt as the valid-time', () => {
      const result = adjudicate(
        signals({
          atomId: 'inc',
          createdAt: new Date('2026-06-01T00:00:00.000Z'),
        }),
        signals({
          atomId: 'cha',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          provenance: prov({ capturedAt: '2026-12-01T00:00:00.000Z' }),
        })
      );
      expect(result.verdict).toBe('CHALLENGER_WINS');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_RECENCY);
    });

    it('an exact valid-time tie goes to the challenger', () => {
      const when = new Date('2026-04-01T00:00:00.000Z');
      const result = adjudicate(
        signals({ atomId: 'inc', createdAt: when }),
        signals({ atomId: 'cha', createdAt: when })
      );
      expect(result.verdict).toBe('CHALLENGER_WINS');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_RECENCY);
    });
  });

  // One 12-month import reads a March decision and its July reversal on
  // the same afternoon, so `capturedAt` ties them and processing order would
  // decide. `validAt` is when each was said at the source.
  describe('rung 5 on the source date (validAt)', () => {
    const READ = '2026-10-05T12:00:00.000Z';
    const MARCH = '2026-03-03T09:00:00.000Z';
    const JULY = '2026-07-14T09:00:00.000Z';

    it('an older challenger loses though it was read later (July ingested first)', () => {
      const result = adjudicate(
        signals({
          atomId: 'july',
          provenance: prov({ capturedAt: READ, validAt: JULY }),
        }),
        signals({
          atomId: 'march',
          provenance: prov({
            capturedAt: '2026-10-05T12:00:05.000Z',
            validAt: MARCH,
          }),
        })
      );
      expect(result.verdict).toBe('INCUMBENT_WINS');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_RECENCY);
      expect(result.basis.challenger.validTime).toBe(MARCH);
      expect(result.basis.incumbent.validTime).toBe(JULY);
    });

    it('a newer challenger wins though it was read earlier (March ingested first)', () => {
      const result = adjudicate(
        signals({
          atomId: 'march',
          provenance: prov({
            capturedAt: '2026-10-05T12:00:05.000Z',
            validAt: MARCH,
          }),
        }),
        signals({
          atomId: 'july',
          provenance: prov({ capturedAt: READ, validAt: JULY }),
        })
      );
      expect(result.verdict).toBe('CHALLENGER_WINS');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_RECENCY);
      expect(result.basis.challenger.validTime).toBe(JULY);
    });

    it('equal source dates go to the challenger, whatever the read times', () => {
      const result = adjudicate(
        signals({
          atomId: 'inc',
          provenance: prov({ capturedAt: READ, validAt: JULY }),
        }),
        signals({
          atomId: 'cha',
          provenance: prov({ capturedAt: MARCH, validAt: JULY }),
        })
      );
      expect(result.verdict).toBe('CHALLENGER_WINS');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_RECENCY);
    });

    it('an atom from before the source date (read time only) is compared on its read time', () => {
      const result = adjudicate(
        signals({ atomId: 'old', provenance: prov({ capturedAt: JULY }) }),
        signals({
          atomId: 'new',
          provenance: prov({ capturedAt: READ, validAt: MARCH }),
        })
      );
      expect(result.verdict).toBe('INCUMBENT_WINS');
      expect(result.basis.incumbent.validTime).toBe(JULY);
    });

    it('a malformed validAt falls back to capturedAt, not to createdAt', () => {
      const result = adjudicate(
        signals({ atomId: 'inc', provenance: prov({ capturedAt: MARCH }) }),
        signals({
          atomId: 'cha',
          createdAt: new Date('2025-01-01T00:00:00.000Z'),
          provenance: prov({
            capturedAt: JULY,
            validAt: 12 as unknown as string,
          }),
        })
      );
      expect(result.verdict).toBe('CHALLENGER_WINS');
      expect(result.basis.challenger.validTime).toBe(JULY);
    });
  });

  describe('basis (re-runnable justification)', () => {
    it('records the fired step, both sides, and the verdict', () => {
      const result = adjudicate(
        signals({ atomId: 'inc', corroboration: 3 }),
        signals({ atomId: 'cha', corroboration: 1 })
      );
      expect(result.basis.step).toBe(result.decidedBy);
      expect(result.basis.verdict).toBe(result.verdict);
      expect(result.basis.incumbent.atomId).toBe('inc');
      expect(result.basis.challenger.atomId).toBe('cha');
      expect(result.basis.incumbent.corroboration).toBe(3);
      expect(typeof result.basis.reason).toBe('string');
      // validTime is serialised as an ISO string for durable storage.
      expect(result.basis.incumbent.validTime).toBe('2026-01-01T00:00:00.000Z');
    });
  });

  describe('null-signal robustness', () => {
    it('treats null confidence as MEDIUM and null provenance as createdAt without throwing', () => {
      const result = adjudicate(
        signals({
          atomId: 'inc',
          confidence: null,
          sourceType: null,
          conventionSource: ConventionSource.IMPORTED,
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
        }),
        signals({
          atomId: 'cha',
          confidence: null,
          sourceType: null,
          conventionSource: ConventionSource.IMPORTED,
          createdAt: new Date('2026-08-01T00:00:00.000Z'),
        })
      );
      // Both tier 1, MEDIUM, single-source → decided purely on recency.
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_RECENCY);
      expect(result.verdict).toBe('CHALLENGER_WINS');
      expect(result.basis.incumbent.confidence).toBe(2);
    });

    it('ignores a non-string capturedAt (a number coerces to a bogus 1970 date) → uses createdAt', () => {
      const result = adjudicate(
        signals({
          atomId: 'inc',
          createdAt: new Date('2026-06-01T00:00:00.000Z'),
        }),
        signals({
          atomId: 'cha',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          // A raw number would parse to 1970 and wrongly lose recency; guard falls back.
          provenance: prov({ capturedAt: 12345 as unknown as string }),
        })
      );
      expect(result.verdict).toBe('INCUMBENT_WINS');
      expect(result.basis.challenger.validTime).toBe(
        '2026-01-01T00:00:00.000Z'
      );
    });

    it('ignores an unparseable capturedAt string → uses createdAt', () => {
      const result = adjudicate(
        signals({
          atomId: 'inc',
          createdAt: new Date('2026-06-01T00:00:00.000Z'),
        }),
        signals({
          atomId: 'cha',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          provenance: prov({ capturedAt: 'not-a-date' }),
        })
      );
      expect(result.verdict).toBe('INCUMBENT_WINS');
      expect(result.basis.challenger.validTime).toBe(
        '2026-01-01T00:00:00.000Z'
      );
    });

    it('does not throw on an invalid createdAt with no valid capturedAt: falls back to epoch 0', () => {
      // A caller can hand us `new Date('garbage')` (an Invalid Date). Without the
      // guard, `describe()` → `validTime().toISOString()` throws RangeError and
      // takes down the whole adjudication before any verdict is produced.
      const result = adjudicate(
        signals({ atomId: 'inc', createdAt: new Date('garbage') }),
        signals({ atomId: 'cha', createdAt: new Date('garbage') })
      );
      // A verdict is still returned (no throw), and the recency rung compares two
      // epoch-0 valid-times → an exact tie goes to the challenger.
      expect(result.verdict).toBe('CHALLENGER_WINS');
      expect(result.decidedBy).toBe(ConflictDecider.LADDER_RECENCY);
      // Both sides fell back to epoch 0 rather than NaN-serialising.
      expect(result.basis.incumbent.validTime).toBe('1970-01-01T00:00:00.000Z');
      expect(result.basis.challenger.validTime).toBe(
        '1970-01-01T00:00:00.000Z'
      );
    });
  });
});

describe('isBornSuperseded', () => {
  const MARCH = '2026-03-03T09:00:00.000Z';
  const JULY = '2026-07-14T09:00:00.000Z';
  const READ = '2026-10-05T12:00:00.000Z';

  function verdictFor(
    incumbent: AtomAdjudicationSignals,
    challenger: AtomAdjudicationSignals
  ): boolean {
    return isBornSuperseded(
      incumbent,
      challenger,
      adjudicate(incumbent, challenger)
    );
  }

  it('an older challenger with both sides source-dated is born superseded', () => {
    expect(
      verdictFor(
        signals({ provenance: prov({ capturedAt: READ, validAt: JULY }) }),
        signals({ provenance: prov({ capturedAt: READ, validAt: MARCH }) })
      )
    ).toBe(true);
  });

  it('an owner-lock does not hide it: the merits are what count', () => {
    expect(
      verdictFor(
        signals({
          ownerId: 'user_1',
          autoProvisional: false,
          provenance: prov({ capturedAt: READ, validAt: JULY }),
        }),
        signals({ provenance: prov({ capturedAt: READ, validAt: MARCH }) })
      )
    ).toBe(true);
  });

  it('a newer challenger is not', () => {
    expect(
      verdictFor(
        signals({ provenance: prov({ capturedAt: READ, validAt: MARCH }) }),
        signals({ provenance: prov({ capturedAt: READ, validAt: JULY }) })
      )
    ).toBe(false);
  });

  it('the same day is not', () => {
    expect(
      verdictFor(
        signals({ provenance: prov({ capturedAt: READ, validAt: JULY }) }),
        signals({ provenance: prov({ capturedAt: READ, validAt: JULY }) })
      )
    ).toBe(false);
  });

  it('an older challenger that wins on authority still contends', () => {
    expect(
      verdictFor(
        signals({ provenance: prov({ capturedAt: READ, validAt: JULY }) }),
        signals({
          sourceType: RecommendationSourceType.PR_REVIEW,
          provenance: prov({ capturedAt: READ, validAt: MARCH, sha: 'abc' }),
        })
      )
    ).toBe(false);
  });

  it('a hand-written rule has no source date: its createdAt is when it was approved', () => {
    // Captured Sunday, approved Tuesday: `createdAt` says Tuesday, and a
    // Monday capture would look older than a rule said a day before it.
    expect(
      verdictFor(
        signals({
          conventionSource: ConventionSource.MANUAL,
          createdAt: new Date(JULY),
        }),
        signals({
          conventionSource: ConventionSource.MANUAL,
          provenance: prov({ capturedAt: READ, validAt: MARCH }),
        })
      )
    ).toBe(false);
  });

  it('a connector rule from before the source date (read time only) is no evidence either', () => {
    expect(
      verdictFor(
        signals({ provenance: prov({ capturedAt: JULY }) }),
        signals({ provenance: prov({ capturedAt: READ, validAt: MARCH }) })
      )
    ).toBe(false);
  });
});
