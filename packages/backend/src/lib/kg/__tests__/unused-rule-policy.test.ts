import {
  COVERAGE_FRESHNESS_DAYS,
  classifyRule,
  coverageAvailableFrom,
  isUnusedRetireDays,
  windowCanAnswer,
  type ServeWindow,
  type UnusedPolicyContext,
  type UnusedRuleCandidate,
} from '@/lib/kg/unused-rule-policy';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-09-18T12:00:00.000Z');
const daysAgo = (n: number): Date => new Date(NOW.getTime() - n * DAY);

const SPACE = 'cmrbr1nmh000zp9p6woo2mt0e';

/** A workspace whose ledger comfortably covers 90 days and ran last night. */
const GOOD_WINDOW: ServeWindow = {
  trackingSince: daysAgo(200),
  coveredThrough: daysAgo(1),
};

const baseRule: UnusedRuleCandidate = {
  kind: 'CONVENTION',
  // The table it lives in AND the capture it was. They agree here and do not
  // have to: a Convention row is just as often a PATTERN or a GOTCHA.
  learningKind: 'CONVENTION',
  id: 'conv-1',
  status: 'ACTIVE',
  alwaysInject: false,
  autoProvisional: false,
  expiresAt: null,
  createdAt: daysAgo(300),
  lastServedAt: daysAgo(120),
  lastReviewedAt: null,
  scopeLevel: 'WORKSPACE',
  spaceIds: [],
  citedByGuardrail: false,
  fileDistributed: false,
};

const baseCtx: UnusedPolicyContext = {
  now: NOW,
  days: 90,
  window: GOOD_WINDOW,
  // Empty is the column's default, so it is the default here too.
  exemptKinds: new Set(),
  spaceLastRecallAt: new Map(),
};

const rule = (
  over: Partial<UnusedRuleCandidate> = {}
): UnusedRuleCandidate => ({
  ...baseRule,
  ...over,
});
const ctx = (over: Partial<UnusedPolicyContext> = {}): UnusedPolicyContext => ({
  ...baseCtx,
  ...over,
});

describe('classifyRule: the rule that is actually unused', () => {
  it('is eligible, and reports the date it was last heard from', () => {
    const verdict = classifyRule(rule(), ctx());
    expect(verdict).toEqual({ eligible: true, lastSignOfLife: daysAgo(120) });
  });

  it('never served, but tracked for longer than the window, is eligible', () => {
    // NULL `lastServedAt` is only safe to read this way because criterion 7
    // already proved the ledger covers the window. That is the whole contract.
    const verdict = classifyRule(rule({ lastServedAt: null }), ctx());
    expect(verdict).toEqual({ eligible: true, lastSignOfLife: daysAgo(300) });
  });

  it('a Fact is judged by the same predicate', () => {
    const verdict = classifyRule(rule({ kind: 'FACT', id: 'mem-1' }), ctx());
    expect(verdict).toMatchObject({ eligible: true });
  });
});

describe('classifyRule: the exemptions, in the order they are asked', () => {
  it('not-active: a draft was never in anyone recall', () => {
    expect(classifyRule(rule({ status: 'DRAFT' }), ctx())).toEqual({
      eligible: false,
      reason: 'not-active',
    });
    expect(classifyRule(rule({ status: 'ARCHIVED' }), ctx())).toEqual({
      eligible: false,
      reason: 'not-active',
    });
  });

  it('always-on: an explicitly pinned rule is never retired by a decay pass', () => {
    expect(classifyRule(rule({ alwaysInject: true }), ctx())).toEqual({
      eligible: false,
      reason: 'always-on',
    });
  });

  it('kind-exempt: a kind the workspace protected is never judged on silence', () => {
    expect(
      classifyRule(
        rule({ learningKind: 'GOTCHA', lastServedAt: null }),
        ctx({ exemptKinds: new Set(['GOTCHA']) })
      )
    ).toEqual({ eligible: false, reason: 'kind-exempt' });
  });

  it('…and the SAME rule is retired when the list is empty', () => {
    // The falsifier for the case above. Without it, that test also passes
    // against a predicate that exempts every gotcha unconditionally, or one
    // that has stopped retiring anything at all.
    expect(
      classifyRule(rule({ learningKind: 'GOTCHA', lastServedAt: null }), ctx())
    ).toMatchObject({ eligible: true });
  });

  it('exempts only the kinds named, not their neighbours', () => {
    expect(
      classifyRule(
        rule({ learningKind: 'PATTERN', lastServedAt: null }),
        ctx({ exemptKinds: new Set(['GOTCHA']) })
      )
    ).toMatchObject({ eligible: true });
  });

  it('reads the capture kind, not the table the row lives in', () => {
    expect(
      classifyRule(
        rule({
          kind: 'CONVENTION',
          learningKind: 'GOTCHA',
          lastServedAt: null,
        }),
        ctx({ exemptKinds: new Set(['CONVENTION']) })
      )
    ).toMatchObject({ eligible: true });
  });

  it('exempts every fact as one class', () => {
    expect(
      classifyRule(
        rule({
          kind: 'FACT',
          learningKind: 'FACT',
          lastServedAt: null,
        }),
        ctx({ exemptKinds: new Set(['FACT']) })
      )
    ).toEqual({ eligible: false, reason: 'kind-exempt' });
  });

  it('reads as kind-exempt even when the ledger cannot answer either', () => {
    expect(
      classifyRule(
        rule({ learningKind: 'GOTCHA', lastServedAt: null }),
        ctx({ window: null, exemptKinds: new Set(['GOTCHA']) })
      )
    ).toEqual({ eligible: false, reason: 'kind-exempt' });
  });

  it('file-distributed: a memory harbor sync writes to disk is read without any recall', () => {
    expect(
      classifyRule(rule({ kind: 'FACT', fileDistributed: true }), ctx())
    ).toEqual({
      eligible: false,
      reason: 'file-distributed',
    });
  });

  it('file-distributed outranks every statistical reason, including a rule silent for 300 days', () => {
    // The whole point: this rule looks maximally dead to the ledger, because
    // the channel that serves it does not write to the ledger at all.
    expect(
      classifyRule(
        rule({
          kind: 'FACT',
          fileDistributed: true,
          lastServedAt: null,
          lastReviewedAt: null,
          createdAt: daysAgo(300),
        }),
        ctx()
      )
    ).toEqual({ eligible: false, reason: 'file-distributed' });
  });

  it('file-distributed false leaves the same memory eligible, so the flag is what decides', () => {
    // The falsifier for the two above: without this, a test asserting the
    // exemption would also pass against a predicate that exempts every memory.
    expect(
      classifyRule(
        rule({
          kind: 'FACT',
          fileDistributed: false,
          lastServedAt: null,
          lastReviewedAt: null,
          createdAt: daysAgo(300),
        }),
        ctx()
      )
    ).toEqual({ eligible: true, lastSignOfLife: daysAgo(300) });
  });

  it('guardrail-cited: a rule nobody trips is a rule that is working', () => {
    expect(classifyRule(rule({ citedByGuardrail: true }), ctx())).toEqual({
      eligible: false,
      reason: 'guardrail-cited',
    });
  });

  it('provisional: a rule nobody has reviewed stays out of this sweep', () => {
    expect(classifyRule(rule({ autoProvisional: true }), ctx())).toEqual({
      eligible: false,
      reason: 'provisional',
    });
  });

  it('future-expiry: the author already chose this rule lifetime', () => {
    expect(
      classifyRule(rule({ expiresAt: new Date(NOW.getTime() + DAY) }), ctx())
    ).toEqual({
      eligible: false,
      reason: 'future-expiry',
    });
  });

  it('a PAST expiry is not an exemption: that rule is the expiry sweep to take', () => {
    expect(classifyRule(rule({ expiresAt: daysAgo(5) }), ctx())).toMatchObject({
      eligible: true,
    });
  });

  it('recently-used: a serve inside the window', () => {
    expect(classifyRule(rule({ lastServedAt: daysAgo(89) }), ctx())).toEqual({
      eligible: false,
      reason: 'recently-used',
    });
  });

  it('recently-used: "still true" on /review counts, even with no serve at all', () => {
    expect(
      classifyRule(
        rule({ lastServedAt: null, lastReviewedAt: daysAgo(10) }),
        ctx()
      )
    ).toEqual({ eligible: false, reason: 'recently-used' });
  });

  it('the order is structural first: an always-on rule reads as always-on, not unused', () => {
    const verdict = classifyRule(
      rule({ alwaysInject: true, lastServedAt: null, createdAt: daysAgo(400) }),
      ctx()
    );
    expect(verdict).toEqual({ eligible: false, reason: 'always-on' });
  });
});

describe('classifyRule: criterion 7, the difference between silence and not looking', () => {
  it('not-measured: no ledger row at all', () => {
    expect(classifyRule(rule(), ctx({ window: null }))).toEqual({
      eligible: false,
      reason: 'not-measured',
    });
  });

  it('not-measured: the record is younger than the window', () => {
    const young: ServeWindow = {
      trackingSince: daysAgo(89),
      coveredThrough: daysAgo(1),
    };
    expect(classifyRule(rule(), ctx({ window: young }))).toEqual({
      eligible: false,
      reason: 'not-measured',
    });
  });

  it('exactly N days of coverage is enough: the edge is inclusive', () => {
    const exact: ServeWindow = {
      trackingSince: daysAgo(91),
      coveredThrough: daysAgo(1),
    };
    expect(classifyRule(rule(), ctx({ window: exact }))).toMatchObject({
      eligible: true,
    });
  });

  it('not-measured: a STALLED roll-up stops the policy instead of feeding it', () => {
    const stalled: ServeWindow = {
      trackingSince: daysAgo(200),
      coveredThrough: daysAgo(3),
    };
    expect(classifyRule(rule(), ctx({ window: stalled }))).toEqual({
      eligible: false,
      reason: 'not-measured',
    });
  });

  it('the freshness edge is exactly 2 days', () => {
    expect(COVERAGE_FRESHNESS_DAYS).toBe(2);
    const edge: ServeWindow = {
      trackingSince: daysAgo(200),
      coveredThrough: new Date(NOW.getTime() - COVERAGE_FRESHNESS_DAYS * DAY),
    };
    expect(classifyRule(rule(), ctx({ window: edge }))).toMatchObject({
      eligible: true,
    });
  });

  it('younger-than-window: the rule is younger than the window it is being judged over', () => {
    expect(classifyRule(rule({ createdAt: daysAgo(30) }), ctx())).toEqual({
      eligible: false,
      reason: 'younger-than-window',
    });
  });

  it('…and a stalled ledger is still the OTHER reason, over the same rule', () => {
    const stalled: ServeWindow = {
      trackingSince: daysAgo(200),
      coveredThrough: daysAgo(3),
    };
    expect(
      classifyRule(rule({ createdAt: daysAgo(30) }), ctx({ window: stalled }))
    ).toEqual({ eligible: false, reason: 'not-measured' });
  });
});

describe('classifyRule: criterion 8, a Space nobody opened', () => {
  const spaceRule = rule({ scopeLevel: 'PROJECT', spaceIds: [SPACE] });

  it('scope-idle: the Space resolved no recall inside the window', () => {
    const recalls = new Map([[SPACE, daysAgo(120)]]);
    expect(
      classifyRule(spaceRule, ctx({ spaceLastRecallAt: recalls }))
    ).toEqual({
      eligible: false,
      reason: 'scope-idle',
    });
  });

  it('scope-idle: the Space has never resolved a recall', () => {
    expect(
      classifyRule(
        spaceRule,
        ctx({ spaceLastRecallAt: new Map([[SPACE, null]]) })
      )
    ).toEqual({ eligible: false, reason: 'scope-idle' });
    expect(classifyRule(spaceRule, ctx())).toEqual({
      eligible: false,
      reason: 'scope-idle',
    });
  });

  it('an ACTIVE Space makes its silent rule eligible', () => {
    const recalls = new Map([[SPACE, daysAgo(2)]]);
    expect(
      classifyRule(spaceRule, ctx({ spaceLastRecallAt: recalls }))
    ).toMatchObject({
      eligible: true,
    });
  });

  it('one active Space out of several is enough', () => {
    const many = rule({
      scopeLevel: 'PROJECT',
      spaceIds: ['idle-space', SPACE],
    });
    const recalls = new Map([
      ['idle-space', daysAgo(300)],
      [SPACE, daysAgo(2)],
    ]);
    expect(
      classifyRule(many, ctx({ spaceLastRecallAt: recalls }))
    ).toMatchObject({
      eligible: true,
    });
  });

  it('a PROJECT rule filed under no Space cannot prove anything, so it is kept', () => {
    const orphan = rule({ scopeLevel: 'PROJECT', spaceIds: [] });
    expect(classifyRule(orphan, ctx())).toEqual({
      eligible: false,
      reason: 'scope-idle',
    });
  });

  it('a WORKSPACE rule is never scope-idle, whatever the Spaces did', () => {
    expect(
      classifyRule(rule(), ctx({ spaceLastRecallAt: new Map() }))
    ).toMatchObject({
      eligible: true,
    });
  });
});

describe('windowCanAnswer / coverageAvailableFrom', () => {
  it('refuses a window that is long enough but stale, and one that is fresh but short', () => {
    expect(windowCanAnswer(GOOD_WINDOW, 90, NOW)).toBe(true);
    expect(
      windowCanAnswer(
        { trackingSince: daysAgo(200), coveredThrough: daysAgo(4) },
        90,
        NOW
      )
    ).toBe(false);
    expect(
      windowCanAnswer(
        { trackingSince: daysAgo(30), coveredThrough: daysAgo(1) },
        90,
        NOW
      )
    ).toBe(false);
    expect(windowCanAnswer(null, 90, NOW)).toBe(false);
  });

  it('counts coverage already accrued: it is trackingSince + N, not now + N', () => {
    const started = new Date('2026-09-16T00:00:00.000Z');
    const from = coverageAvailableFrom(
      { trackingSince: started, coveredThrough: NOW },
      90
    );
    expect(from?.toISOString()).toBe('2026-12-15T00:00:00.000Z');
  });

  it('cannot name a date before the clock has started', () => {
    expect(coverageAvailableFrom(null, 90)).toBeNull();
  });
});

describe('isUnusedRetireDays', () => {
  it('accepts only the three supported windows', () => {
    expect([60, 90, 180].every(isUnusedRetireDays)).toBe(true);
    // 7 days is what made the /insights tile read "201 of 417", and 30 is the
    // pruning lane going through /review. Neither may become a silent policy.
    expect([7, 30, 45, 365, 0, -90, 90.5].some(isUnusedRetireDays)).toBe(false);
    expect(isUnusedRetireDays(null)).toBe(false);
    expect(isUnusedRetireDays('90')).toBe(false);
  });
});
