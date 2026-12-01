import { LearningKind } from '@prisma/client';

import {
  EMERGENCE_AUTHOR_THRESHOLD,
  KgAutoMode,
  LearningTier,
  PromotionDecision,
  qualifyLearningTier,
  QualifyLearningInput,
  shouldAutoPromote,
  decideAutoInsert,
  explainAutoInsert,
  parseReviewPolicy,
  reviewGateAllows,
  ReviewPolicy,
  tierCRouter,
} from '@/lib/kg/qualify-learning';

const ALL_MODES: KgAutoMode[] = ['manual', 'hybrid', 'auto'];
const ALL_TIERS: LearningTier[] = ['A', 'B', 'C'];

/** Base input: a non-contradicting, non-emergence convention (→ Tier A). */
function input(
  overrides: Partial<QualifyLearningInput> = {}
): QualifyLearningInput {
  return {
    kind: LearningKind.CONVENTION,
    contradictsLiveAtom: false,
    emergenceAuthorCount: 0,
    // The ordinary capture: an authenticated transport, and a learning
    // rather than a rules file. Overridden by the connector suite at the foot.
    senderIsUnauthenticated: false,
    atomIsAgentDirective: false,
    // The ordinary capture resolves the author of the text itself.
    // Overridden by the transcript case at the foot.
    quoteAuthorIsUnverified: false,
    ...overrides,
  };
}

describe('qualifyLearningTier', () => {
  it('routes a contradiction to Tier C regardless of everything else', () => {
    // Even a fat emergence cluster is C if it contradicts.
    expect(
      qualifyLearningTier(
        input({ emergenceAuthorCount: 10, contradictsLiveAtom: true })
      )
    ).toBe('C');
    expect(
      qualifyLearningTier(
        input({ kind: LearningKind.FACT, contradictsLiveAtom: true })
      )
    ).toBe('C');
  });

  it('routes a novel FACT to Tier A, like any routine capture', () => {
    expect(qualifyLearningTier(input({ kind: LearningKind.FACT }))).toBe('A');
    expect(tierCRouter(input({ kind: LearningKind.FACT }))).toBeNull();
  });

  // Hard router 5. Asserted as a ROUTER (it beats the
  // permissive emergence rule below), not merely as a classification, because
  // the whole risk is that a corroborated-looking transcript slips past it.
  it('routes an item-attributed quote to Tier C, over even a fat emergence cluster', () => {
    expect(qualifyLearningTier(input({ quoteAuthorIsUnverified: true }))).toBe(
      'C'
    );
    expect(
      qualifyLearningTier(
        input({ quoteAuthorIsUnverified: true, emergenceAuthorCount: 10 })
      )
    ).toBe('C');
  });

  it('routes an emergence-corroborated convention to Tier B at the threshold', () => {
    expect(
      qualifyLearningTier(
        input({ emergenceAuthorCount: EMERGENCE_AUTHOR_THRESHOLD })
      )
    ).toBe('B');
  });

  it('drops a sub-threshold emergence cluster to Tier A, not C (boundary)', () => {
    // Below the threshold it is simply not CORROBORATED. That is not the same as
    // risky: it is an ordinary routine capture, and calling it 'C' is what made
    // `hybrid` unable to promote anything.
    expect(
      qualifyLearningTier(
        input({ emergenceAuthorCount: EMERGENCE_AUTHOR_THRESHOLD - 1 })
      )
    ).toBe('A');
  });

  it.each([LearningKind.CONVENTION, LearningKind.PATTERN, LearningKind.GOTCHA])(
    'routes a novel single-author %s to Tier A (routine)',
    (kind) => {
      expect(qualifyLearningTier(input({ kind }))).toBe('A');
    }
  );
});

describe('tierCRouter names the router a hold reports', () => {
  it.each<[string, Partial<QualifyLearningInput>, string]>([
    ['a contradiction', { contradictsLiveAtom: true }, 'contradiction'],
    [
      'an unauthenticated sender',
      { senderIsUnauthenticated: true },
      'unauthenticated_sender',
    ],
    ['an agent-rules file', { atomIsAgentDirective: true }, 'agent_directive'],
    [
      'an unverified quote author',
      { quoteAuthorIsUnverified: true },
      'unverified_quote',
    ],
  ])('names %s', (_label, overrides, router) => {
    expect(tierCRouter(input(overrides))).toBe(router);
    expect(qualifyLearningTier(input(overrides))).toBe('C');
  });

  it('reports the FIRST router in check order when several fire', () => {
    expect(
      tierCRouter(
        input({
          kind: LearningKind.FACT,
          atomIsAgentDirective: true,
          contradictsLiveAtom: true,
        })
      )
    ).toBe('contradiction');
  });

  // The pairing that keeps a hold's name honest: C exactly when a router fired.
  it('is null for Tier A and Tier B, and only for them', () => {
    expect(tierCRouter(input())).toBeNull();
    expect(qualifyLearningTier(input())).toBe('A');
    const emergent = input({
      emergenceAuthorCount: EMERGENCE_AUTHOR_THRESHOLD,
    });
    expect(tierCRouter(emergent)).toBeNull();
    expect(qualifyLearningTier(emergent)).toBe('B');
  });
});

describe('shouldAutoPromote - policy table', () => {
  it('never promotes a contradiction, in ANY tier or mode (the one invariant)', () => {
    for (const tier of ALL_TIERS) {
      for (const mode of ALL_MODES) {
        expect(shouldAutoPromote(tier, mode, true)).toBe('flag');
      }
    }
  });

  it('manual flags every tier', () => {
    for (const tier of ALL_TIERS) {
      expect(shouldAutoPromote(tier, 'manual', false)).toBe('flag');
    }
  });

  it('hybrid promotes A/B and flags C', () => {
    expect(shouldAutoPromote('A', 'hybrid', false)).toBe('promote');
    expect(shouldAutoPromote('B', 'hybrid', false)).toBe('promote');
    expect(shouldAutoPromote('C', 'hybrid', false)).toBe('flag');
  });

  it('auto promotes every tier (contradictions excepted)', () => {
    for (const tier of ALL_TIERS) {
      expect(shouldAutoPromote(tier, 'auto', false)).toBe('promote');
    }
  });

  it('matches the full published policy table', () => {
    const table: Record<KgAutoMode, Record<LearningTier, PromotionDecision>> = {
      manual: { A: 'flag', B: 'flag', C: 'flag' },
      hybrid: { A: 'promote', B: 'promote', C: 'flag' },
      auto: { A: 'promote', B: 'promote', C: 'promote' },
    };
    for (const mode of ALL_MODES) {
      for (const tier of ALL_TIERS) {
        expect(shouldAutoPromote(tier, mode, false)).toBe(table[mode][tier]);
      }
    }
  });
});

describe('decideAutoInsert - no tier is exempt from the workspace mode', () => {
  const shared = {
    kind: LearningKind.CONVENTION,
    contradictsLiveAtom: false,
    reviewPolicy: 'none' as ReviewPolicy,
    identityIsTrusted: true,
  };

  it('holds EVERY tier in manual: nothing auto-inserts without the person', () => {
    for (const tier of ['B', 'C'] as const) {
      expect(
        decideAutoInsert({ ...shared, tier, workspaceMode: 'manual' })
      ).toBe('flag');
    }
  });

  it('still honours an explicit "review everything" policy', () => {
    for (const workspaceMode of ALL_MODES) {
      expect(
        decideAutoInsert({
          ...shared,
          tier: 'B',
          workspaceMode,
          reviewPolicy: 'all',
        })
      ).toBe('flag');
    }
  });

  it('never escapes the contradiction net, in any mode', () => {
    for (const workspaceMode of ALL_MODES) {
      expect(
        decideAutoInsert({
          ...shared,
          tier: 'B',
          workspaceMode,
          contradictsLiveAtom: true,
        })
      ).toBe('flag');
    }
  });

  it('leaves SHARED tiers fully governed by the workspace mode (unchanged by the exemption)', () => {
    // The exemption is scoped to Tier A. B and C still answer to the person.
    for (const tier of ['B', 'C'] as const) {
      expect(
        decideAutoInsert({
          tier,
          kind: LearningKind.CONVENTION,
          contradictsLiveAtom: false,
          workspaceMode: 'manual',
          reviewPolicy: 'none',
          identityIsTrusted: true,
        })
      ).toBe('flag');
    }
    // …and a manual workspace still holds an emergence-corroborated Tier B.
    expect(
      qualifyLearningTier(
        input({ emergenceAuthorCount: EMERGENCE_AUTHOR_THRESHOLD })
      )
    ).toBe('B');
  });
});

// ── All kinds + the review gate: the composed decision ──

describe('parseReviewPolicy', () => {
  it('accepts the three valid policies', () => {
    expect(parseReviewPolicy('none')).toBe('none');
    expect(parseReviewPolicy('high_risk')).toBe('high_risk');
    expect(parseReviewPolicy('all')).toBe('all');
  });

  it('fails to the STRICTER side ("all") on an absent or malformed value', () => {
    expect(parseReviewPolicy(undefined)).toBe('all');
    expect(parseReviewPolicy(null)).toBe('all');
    expect(parseReviewPolicy('bogus')).toBe('all');
    expect(parseReviewPolicy(42)).toBe('all');
  });
});

describe('reviewGateAllows', () => {
  it('none and high_risk both leave the decision to the mode', () => {
    expect(reviewGateAllows(false, 'none')).toBe(true);
    expect(reviewGateAllows(false, 'high_risk')).toBe(true);
  });

  it('all requires review', () => {
    expect(reviewGateAllows(false, 'all')).toBe(false);
  });

  it('a contradiction is always reviewed, regardless of policy', () => {
    for (const policy of ['none', 'high_risk', 'all'] as ReviewPolicy[]) {
      expect(reviewGateAllows(true, policy)).toBe(false);
    }
  });
});

describe('decideAutoInsert (mode ∧ review ∧ ¬contradiction: stricter wins)', () => {
  const base = {
    tier: 'C' as LearningTier,
    kind: LearningKind.CONVENTION,
    contradictsLiveAtom: false,
    workspaceMode: 'auto' as KgAutoMode,
    reviewPolicy: 'none' as ReviewPolicy,
    identityIsTrusted: true,
  };

  it('promotes when the mode allows it AND review is not required', () => {
    expect(decideAutoInsert(base)).toBe('promote');
  });

  it('flags when the mode is manual, even with review none', () => {
    expect(decideAutoInsert({ ...base, workspaceMode: 'manual' })).toBe('flag');
  });

  it('flags a Tier C convention in hybrid (mode veto)', () => {
    expect(decideAutoInsert({ ...base, workspaceMode: 'hybrid' })).toBe('flag');
  });

  it('promotes Tier B in hybrid (the safe shared tier)', () => {
    expect(
      decideAutoInsert({ ...base, tier: 'B', workspaceMode: 'hybrid' })
    ).toBe('promote');
  });

  it('flags when review=all, even at full auto (review veto)', () => {
    expect(decideAutoInsert({ ...base, reviewPolicy: 'all' })).toBe('flag');
  });

  it('treats a FACT at full auto as it treats a rule', () => {
    const tm = { ...base, kind: LearningKind.FACT };
    expect(decideAutoInsert({ ...tm, reviewPolicy: 'high_risk' })).toBe(
      'promote'
    );
    expect(decideAutoInsert({ ...tm, reviewPolicy: 'all' })).toBe('flag');
  });

  it('always flags a contradiction, in every mode/policy combination', () => {
    for (const workspaceMode of ALL_MODES) {
      for (const reviewPolicy of [
        'none',
        'high_risk',
        'all',
      ] as ReviewPolicy[]) {
        expect(
          decideAutoInsert({
            ...base,
            contradictsLiveAtom: true,
            workspaceMode,
            reviewPolicy,
          })
        ).toBe('flag');
      }
    }
  });
});

describe('a mode must differ from the one below it (anti-collapse)', () => {
  const asCaptured = (kind: LearningKind): QualifyLearningInput => ({
    kind,
    contradictsLiveAtom: false,
    emergenceAuthorCount: 0,
    senderIsUnauthenticated: false,
    atomIsAgentDirective: false,
    quoteAuthorIsUnverified: false,
  });

  const decideAsCaptured = (
    kind: LearningKind,
    workspaceMode: KgAutoMode,
    contradictsLiveAtom = false
  ): PromotionDecision =>
    decideAutoInsert({
      tier: qualifyLearningTier({ ...asCaptured(kind), contradictsLiveAtom }),
      kind,
      contradictsLiveAtom,
      workspaceMode,
      reviewPolicy: 'none',
      identityIsTrusted: true,
    });

  it.each([
    LearningKind.CONVENTION,
    LearningKind.PATTERN,
    LearningKind.GOTCHA,
    LearningKind.FACT,
  ])(
    'hybrid AUTO-ADDS an ordinary captured %s, the thing its label promises',
    (kind) => {
      expect(decideAsCaptured(kind, 'hybrid')).toBe('promote');
    }
  );

  it('hybrid is NOT manual: a real capture is decided differently', () => {
    expect(decideAsCaptured(LearningKind.CONVENTION, 'manual')).toBe('flag');
    expect(decideAsCaptured(LearningKind.CONVENTION, 'hybrid')).not.toBe(
      decideAsCaptured(LearningKind.CONVENTION, 'manual')
    );
  });

  it('hybrid still HOLDS the risky shapes: it is not `auto`', () => {
    // Anything that contradicts a rule already live waits for a human (the
    // capture path then settles it newest-wins; this decides the hold).
    expect(decideAsCaptured(LearningKind.CONVENTION, 'hybrid', true)).toBe(
      'flag'
    );
    const directive = (workspaceMode: KgAutoMode): PromotionDecision => {
      const input = {
        ...asCaptured(LearningKind.CONVENTION),
        atomIsAgentDirective: true,
      };
      return decideAutoInsert({
        tier: qualifyLearningTier(input),
        kind: LearningKind.CONVENTION,
        contradictsLiveAtom: false,
        workspaceMode,
        reviewPolicy: 'none',
        identityIsTrusted: true,
      });
    };
    expect(directive('hybrid')).toBe('flag');
    expect(directive('auto')).toBe('promote');
  });
});

describe('identityIsTrusted, the veto, and the mode it now lets through', () => {
  const trusted = {
    tier: 'A' as LearningTier,
    kind: LearningKind.CONVENTION,
    contradictsLiveAtom: false,
    workspaceMode: 'hybrid' as KgAutoMode,
    reviewPolicy: 'none' as ReviewPolicy,
    identityIsTrusted: true,
  };

  it('promotes an ordinary Tier A capture once the author is trusted', () => {
    expect(decideAutoInsert(trusted)).toBe('promote');
  });

  it('holds the identical capture when nothing places its author inside', () => {
    expect(decideAutoInsert({ ...trusted, identityIsTrusted: false })).toBe(
      'flag'
    );
  });

  it('vetoes an untrusted author in EVERY mode, tier and policy', () => {
    for (const workspaceMode of ALL_MODES) {
      for (const tier of ALL_TIERS) {
        for (const reviewPolicy of [
          'none',
          'high_risk',
          'all',
        ] as ReviewPolicy[]) {
          expect(
            decideAutoInsert({
              ...trusted,
              identityIsTrusted: false,
              workspaceMode,
              tier,
              reviewPolicy,
            })
          ).toBe('flag');
        }
      }
    }
  });

  /**
   * The veto runs FIRST, which is why it reports `untrusted` even when the mode
   * and the policy would also have held the row. A funnel that attributed one
   * hold to three causes could not be summed.
   */
  it('names the veto that actually held the row, and only it', () => {
    expect(explainAutoInsert({ ...trusted, identityIsTrusted: false })).toEqual(
      { decision: 'flag', reason: 'untrusted' }
    );
    expect(
      explainAutoInsert({
        ...trusted,
        identityIsTrusted: false,
        workspaceMode: 'manual',
        reviewPolicy: 'all',
      })
    ).toEqual({ decision: 'flag', reason: 'untrusted' });
  });

  it('reports `tier` when the MODE held it', () => {
    expect(
      explainAutoInsert({ ...trusted, tier: 'C', workspaceMode: 'hybrid' })
    ).toEqual({ decision: 'flag', reason: 'tier' });
    expect(explainAutoInsert({ ...trusted, workspaceMode: 'manual' })).toEqual({
      decision: 'flag',
      reason: 'tier',
    });
  });

  it('reports `review_policy` when the mode allowed it and review did not', () => {
    expect(
      explainAutoInsert({
        ...trusted,
        workspaceMode: 'auto',
        reviewPolicy: 'all',
      })
    ).toEqual({ decision: 'flag', reason: 'review_policy' });
  });

  it('reports no reason at all on the promote path', () => {
    expect(explainAutoInsert(trusted)).toEqual({
      decision: 'promote',
      reason: null,
    });
  });

  /**
   * A contradiction is deliberately labelled `tier`, not a reason of its own:
   * `qualifyLearningTier` routes it to C and `shouldAutoPromote` force-flags it.
   * The label matters because the success test is "`untrusted` collapses
   * while `tier` stays flat": a contradiction moving into `untrusted` would
   * read as the swap leaking into the router.
   */
  it('labels a contradiction `tier`, in every mode', () => {
    for (const workspaceMode of ALL_MODES) {
      expect(
        explainAutoInsert({
          ...trusted,
          contradictsLiveAtom: true,
          workspaceMode,
        })
      ).toEqual({ decision: 'flag', reason: 'tier' });
    }
  });

  it('decideAutoInsert is exactly explainAutoInsert, so they cannot drift', () => {
    for (const identityIsTrusted of [true, false]) {
      for (const workspaceMode of ALL_MODES) {
        for (const tier of ALL_TIERS) {
          for (const reviewPolicy of [
            'none',
            'high_risk',
            'all',
          ] as ReviewPolicy[]) {
            const params = {
              ...trusted,
              identityIsTrusted,
              workspaceMode,
              tier,
              reviewPolicy,
            };
            expect(decideAutoInsert(params)).toBe(
              explainAutoInsert(params).decision
            );
          }
        }
      }
    }
  });
});
