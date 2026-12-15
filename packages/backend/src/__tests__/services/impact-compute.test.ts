import {
  type AgentVendor,
  computeImpact,
  type ImpactAtom,
  type ImpactInput,
  type ImpactServe,
  vendorFromLabel,
} from '@/services/impact-compute';

const NOW = new Date('2026-11-08T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number): Date => new Date(NOW.getTime() - days * DAY);

const atom = (id: string, overrides: Partial<ImpactAtom> = {}): ImpactAtom => ({
  atomId: `ka_conv_${id}`,
  entityId: id,
  kind: 'CONVENTION',
  label: `Rule ${id}`,
  createdAt: daysAgo(60),
  createdById: 'u-author',
  origin: 'MANUAL',
  alwaysOn: false,
  ...overrides,
});

const serve = (
  sessionId: string,
  atomIds: string[],
  at: Date,
  userId: string | null = 'u-author'
): ImpactServe => ({ sessionId, userId, atomIds, occurredAt: at });

const input = (overrides: Partial<ImpactInput> = {}): ImpactInput => ({
  now: NOW,
  windowDays: 30,
  serves: [],
  atoms: new Map(),
  vendorBySession: new Map(),
  citedBySession: new Map(),
  ...overrides,
});

const atoms = (...list: ImpactAtom[]): Map<string, ImpactAtom> =>
  new Map(list.map((a) => [a.atomId, a]));

describe('computeImpact', () => {
  it('counts a rule re-sent many times in one session as one delivery', () => {
    const a = atom('a');
    const result = computeImpact(
      input({
        atoms: atoms(a),
        serves: [
          serve('s1', [a.atomId], daysAgo(3)),
          serve('s1', [a.atomId, a.atomId], daysAgo(2)),
          serve('s1', [a.atomId], daysAgo(1)),
        ],
      })
    );
    expect(result.metrics.delivered.value).toBe(1);
    expect(result.metrics.sessionsHelped.value).toBe(1);
    expect(result.metrics.reused.value).toBe(0);
  });

  it('calls a delivery reuse only when an earlier, different session got the rule', () => {
    const a = atom('a');
    const result = computeImpact(
      input({
        atoms: atoms(a),
        serves: [
          serve('s1', [a.atomId], daysAgo(5)),
          serve('s2', [a.atomId], daysAgo(4)),
          serve('s3', [a.atomId], daysAgo(1)),
        ],
      })
    );
    expect(result.metrics.delivered.value).toBe(3);
    expect(result.metrics.reused.value).toBe(2);
  });

  it('counts reuse whose first delivery was before the window', () => {
    const a = atom('a');
    const result = computeImpact(
      input({
        windowDays: 7,
        atoms: atoms(a),
        serves: [
          serve('old', [a.atomId], daysAgo(40)),
          serve('new', [a.atomId], daysAgo(2)),
        ],
      })
    );
    expect(result.metrics.delivered.value).toBe(1);
    expect(result.metrics.reused.value).toBe(1);
  });

  it('marks long-term recall at 14 days, not 13', () => {
    const fresh = atom('fresh', { createdAt: daysAgo(14.5 - 1) });
    const old = atom('old', { createdAt: daysAgo(16) });
    const result = computeImpact(
      input({
        atoms: atoms(fresh, old),
        serves: [serve('s1', [fresh.atomId, old.atomId], daysAgo(1))],
      })
    );
    expect(result.metrics.longTermRecalled.value).toBe(1);
    expect(result.metrics.oldestRecallDays).toBe(15);
  });

  it('needs two named agents for cross-agent use, and ignores unknown ones', () => {
    const a = atom('a');
    const b = atom('b');
    const vendors = new Map<string, AgentVendor>([
      ['c1', 'claude'],
      ['c2', 'claude'],
      ['x1', 'cursor'],
      ['u1', 'unknown'],
    ]);
    const result = computeImpact(
      input({
        atoms: atoms(a, b),
        vendorBySession: vendors,
        serves: [
          serve('c1', [a.atomId, b.atomId], daysAgo(5)),
          serve('x1', [a.atomId], daysAgo(3)),
          serve('c2', [b.atomId], daysAgo(2)),
          serve('u1', [b.atomId], daysAgo(1)),
        ],
      })
    );
    expect(result.metrics.usedAcrossAgents.value).toBe(1);
    expect(result.vendorsSeen).toEqual(['claude', 'cursor']);
  });

  it('keeps always-on rules in delivered but out of reuse, recall and rankings', () => {
    const always = atom('always', { alwaysOn: true });
    const result = computeImpact(
      input({
        atoms: atoms(always),
        serves: [
          serve('s1', [always.atomId], daysAgo(3)),
          serve('s2', [always.atomId], daysAgo(2)),
          serve('s3', [always.atomId], daysAgo(1)),
        ],
      })
    );
    expect(result.metrics.delivered.value).toBe(3);
    expect(result.metrics.reused.value).toBe(0);
    expect(result.metrics.longTermRecalled.value).toBe(0);
    expect(result.topKnowledge).toEqual([]);
    expect(result.highlight).toBeNull();
  });

  it('leaves out rules the viewer cannot read, from counts as well as lists', () => {
    const visible = atom('visible');
    const result = computeImpact(
      input({
        atoms: atoms(visible),
        serves: [serve('s1', [visible.atomId, 'ka_conv_hidden'], daysAgo(1))],
      })
    );
    expect(result.metrics.delivered.value).toBe(1);
    expect(result.deliveredAtomIds.has('ka_conv_hidden')).toBe(false);
  });

  it('splits current and previous windows with no overlap', () => {
    const a = atom('a');
    const result = computeImpact(
      input({
        windowDays: 7,
        atoms: atoms(a),
        serves: [
          serve('cur', [a.atomId], daysAgo(7)),
          serve('prev', [a.atomId], new Date(daysAgo(7).getTime() - 1)),
          serve('older', [a.atomId], daysAgo(15)),
        ],
      })
    );
    expect(result.metrics.delivered.value).toBe(1);
    expect(result.metrics.delivered.previous).toBe(1);
  });

  it('counts agent-reported use only for rules that session was sent', () => {
    const a = atom('a');
    const result = computeImpact(
      input({
        atoms: atoms(a),
        serves: [serve('s1', [a.atomId], daysAgo(1))],
        citedBySession: new Map([
          ['s1', new Set([a.atomId])],
          ['s-other', new Set([a.atomId])],
        ]),
      })
    );
    expect(result.metrics.agentReportedUsed.value).toBe(1);
  });

  it('ranks most valuable knowledge by distinct sessions, not raw serves', () => {
    const chatty = atom('chatty');
    const broad = atom('broad');
    const serves: ImpactServe[] = [];
    for (let i = 0; i < 20; i += 1) {
      serves.push(serve('long-chat', [chatty.atomId], daysAgo(2)));
    }
    serves.push(serve('other', [chatty.atomId], daysAgo(1)));
    for (const id of ['b1', 'b2', 'b3']) {
      serves.push(serve(id, [broad.atomId], daysAgo(1)));
    }
    const result = computeImpact(
      input({ atoms: atoms(chatty, broad), serves })
    );
    expect(result.topKnowledge.map((row) => row.atom.entityId)).toEqual([
      'broad',
      'chatty',
    ]);
    expect(result.topKnowledge[0].sessions).toBe(3);
  });

  it('prefers a cited long-term recall as the biggest win', () => {
    const popular = atom('popular', { createdAt: daysAgo(3) });
    const oldCited = atom('oldcited', { createdAt: daysAgo(47) });
    const result = computeImpact(
      input({
        atoms: atoms(popular, oldCited),
        serves: [
          serve('s1', [popular.atomId], daysAgo(2)),
          serve('s2', [popular.atomId], daysAgo(1)),
          serve('s3', [popular.atomId, oldCited.atomId], daysAgo(0)),
        ],
        citedBySession: new Map([['s3', new Set([oldCited.atomId])]]),
      })
    );
    expect(result.highlight?.kind).toBe('cited_long_term');
    expect(result.highlight?.atom.entityId).toBe('oldcited');
    expect(result.highlight?.ageDays).toBe(47);
  });

  it('builds journeys only from real events, oldest delivery first', () => {
    const a = atom('a', { createdAt: daysAgo(40) });
    const result = computeImpact(
      input({
        atoms: atoms(a),
        vendorBySession: new Map<string, AgentVendor>([
          ['s1', 'claude'],
          ['s3', 'cursor'],
        ]),
        serves: [
          serve('s1', [a.atomId], daysAgo(38)),
          serve('s2', [a.atomId], daysAgo(10)),
          serve('s3', [a.atomId], daysAgo(1)),
        ],
      })
    );
    expect(result.journeys).toHaveLength(1);
    const [journey] = result.journeys;
    expect(journey.steps.map((step) => step.type)).toEqual([
      'learned',
      'first_delivered',
      'recalled',
    ]);
    expect(journey.steps[1]).toMatchObject({ vendor: 'claude' });
    expect(journey.steps[2]).toMatchObject({
      vendor: 'cursor',
      sessionsBetween: 1,
      cited: false,
    });
    expect(journey.spanDays).toBe(39);
  });

  it('returns an empty, honest result when nothing happened', () => {
    const result = computeImpact(input());
    expect(result.metrics.delivered).toEqual({ value: 0, previous: 0 });
    expect(result.highlight).toBeNull();
    expect(result.journeys).toEqual([]);
    expect(result.topKnowledge).toEqual([]);
    // A rolling 30-day window touches 31 calendar days.
    expect(result.series).toHaveLength(31);
  });

  it('counts each session once in the series, on its first day, matching the tile', () => {
    const a = atom('a');
    const b = atom('b');
    const result = computeImpact(
      input({
        atoms: atoms(a, b),
        serves: [
          serve('s1', [a.atomId], daysAgo(3)),
          serve('s1', [b.atomId], daysAgo(2)),
          serve('s2', [a.atomId], daysAgo(2)),
          // A rule this viewer cannot read counts nowhere.
          serve('s3', ['ka_conv_hidden'], daysAgo(1)),
        ],
      })
    );
    const newSessions = result.series.reduce(
      (sum, p) => sum + p.newSessions,
      0
    );
    const delivered = result.series.reduce((sum, p) => sum + p.delivered, 0);
    expect(newSessions).toBe(result.metrics.sessionsHelped.value);
    expect(newSessions).toBe(2);
    expect(delivered).toBe(result.metrics.delivered.value);
    expect(
      result.series.find((p) => p.date === '2026-11-05')?.newSessions
    ).toBe(1);
    expect(
      result.series.find((p) => p.date === '2026-11-06')?.newSessions
    ).toBe(1);
  });

  it("keeps a delivery on the window's first, partial day in the series", () => {
    const a = atom('a');
    // 29.9 days ago: inside the window, on its first calendar day (Oct 9).
    const result = computeImpact(
      input({
        atoms: atoms(a),
        serves: [serve('s1', [a.atomId], daysAgo(29.9))],
      })
    );
    expect(result.metrics.sessionsHelped.value).toBe(1);
    expect(result.series[0].date).toBe('2026-10-09');
    expect(result.series.reduce((sum, p) => sum + p.newSessions, 0)).toBe(1);
  });
});

describe('vendorFromLabel', () => {
  it.each([
    ['claude', 'claude'],
    ['claude-code', 'claude'],
    ['Cursor', 'cursor'],
    ['codex', 'codex'],
    ['github-copilot', 'copilot'],
    ['antigravity', 'antigravity'],
    ['cli-hook', 'unknown'],
    [null, 'unknown'],
  ])('%s is %s', (label, vendor) => {
    expect(vendorFromLabel(label)).toBe(vendor);
  });
});
