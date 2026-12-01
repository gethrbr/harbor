import { LearningKind } from '@prisma/client';

import {
  HOLD_REASON_IDS,
  HOLD_REASONS,
  holdReasonList,
  holdSentence,
  isHoldReason,
  mayNewestWinsSettle,
  type HoldReason,
} from '@/lib/kg/capture-policy';
import {
  explainAutoInsert,
  KG_AUTO_MODES,
  qualifyLearningTier,
  type KgAutoMode,
  type QualifyLearningInput,
} from '@/lib/kg/qualify-learning';

/** A person's clean capture, with one router switched on. */
function decideIn(
  mode: KgAutoMode,
  router: Partial<QualifyLearningInput> = {}
): 'promote' | 'flag' {
  const input: QualifyLearningInput = {
    kind: LearningKind.CONVENTION,
    contradictsLiveAtom: false,
    emergenceAuthorCount: 0,
    senderIsUnauthenticated: false,
    atomIsAgentDirective: false,
    quoteAuthorIsUnverified: false,
    ...router,
  };
  return explainAutoInsert({
    tier: qualifyLearningTier(input),
    kind: input.kind,
    contradictsLiveAtom: input.contradictsLiveAtom,
    workspaceMode: mode,
    reviewPolicy: 'none',
    identityIsTrusted: true,
  }).decision;
}

describe('HOLD_REASONS: the modes each reason holds in', () => {
  // The reasons a mode decides. Every other reason holds in every mode, which
  // the capture paths enforce outside the mode (`capture-hold-reason.test.ts`,
  // `connector-auto-insert.test.ts`).
  const MODE_RULED: ReadonlyArray<[HoldReason, Partial<QualifyLearningInput>]> =
    [
      ['public_source', { senderIsUnauthenticated: true }],
      ['meeting_quote', { quoteAuthorIsUnverified: true }],
      ['agent_instructions', { atomIsAgentDirective: true }],
      ['manual', {}],
    ];

  it.each(MODE_RULED)(
    '%s holds in the modes the engine holds it in',
    (id, router) => {
      const heldIn = KG_AUTO_MODES.filter(
        (mode) => decideIn(mode, router) === 'flag'
      );

      expect(heldIn).toEqual([...HOLD_REASONS[id].modes]);
    }
  );

  it('holds every other reason in every mode', () => {
    const modeRuled = new Set<HoldReason>(MODE_RULED.map(([id]) => id));

    for (const id of HOLD_REASON_IDS.filter((r) => !modeRuled.has(r))) {
      expect([id, [...HOLD_REASONS[id].modes]]).toEqual([
        id,
        [...KG_AUTO_MODES],
      ]);
    }
  });

  it('holds a clash in every mode', () => {
    for (const mode of KG_AUTO_MODES) {
      expect(decideIn(mode, { contradictsLiveAtom: true })).toBe('flag');
    }
  });
});

describe('holdSentence', () => {
  it('completes "Waiting because …" for every reason', () => {
    for (const { id, sentence } of holdReasonList()) {
      // Lower case unless it opens on a name, and one full stop at the end.
      expect([id, /^(?:[a-z]|Harbor\b|harbor init\b)/.test(sentence)]).toEqual([
        id,
        true,
      ]);
      expect([id, sentence.endsWith('.') && !sentence.endsWith('..')]).toEqual([
        id,
        true,
      ]);
    }
  });

  it('reads a stored reason and nothing else', () => {
    expect(holdSentence('secret')).toBe(HOLD_REASONS.secret.sentence);
    expect(holdSentence('url')).toBeNull();
    expect(holdSentence(null)).toBeNull();
    expect(isHoldReason('toString')).toBe(false);
  });
});

describe('mayNewestWinsSettle', () => {
  // The sweep may still put a held proposal live when the hold was the pair,
  // the mode it re-reads, a Space it takes from the old rule, or a failed
  // check. A row with no recorded reason may settle too.
  it.each<[unknown, boolean]>([
    [null, true],
    [undefined, true],
    ['contradiction', true],
    ['manual', true],
    ['no_space', true],
    ['check_failed', true],
    // A `replaces` its recorder could not have retired.
    ['named_rule', false],
    // #95: a contradiction its recorder could not have retired.
    ['reverses_rule', false],
    // A connected source never retires a live rule on its own.
    ['source_reverses_rule', false],
    ['harbor_init', false],
    ['outside_author', false],
    ['install', false],
    ['secret', false],
    ['public_source', false],
  ])('%s → %s', (reason, settles) => {
    expect(mayNewestWinsSettle(reason)).toBe(settles);
  });
});

describe('holdReasonList', () => {
  it('serves every reason once, in the list’s order', () => {
    expect(holdReasonList().map((r) => r.id)).toEqual(
      Object.keys(HOLD_REASONS)
    );
  });

  it('fits the column', () => {
    for (const id of HOLD_REASON_IDS) expect(id.length).toBeLessThanOrEqual(40);
  });
});
