jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('@/lib/utils/metrics.util', () => ({
  counter: jest.fn(),
  gauge: jest.fn(),
  histogram: jest.fn(),
}));

import { systemPrincipal } from '@/lib/kg/atom-acl';
import {
  KG_LIMITS,
  KG_SCHEMA_VERSION,
  KG_STORE_PATHS,
  ledgerTrustScore,
  type KnowledgeManifest,
  type ManifestEntry,
  type OutcomeLedger,
} from '@/lib/types/knowledge-graph';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';

const WS = 'ws_o3';
const PROJ = 'proj_o3';
const NOW_ISO = new Date().toISOString();
const FLAG = 'KG_OUTCOME_RANKING_ENABLED';

function ledger(over: Partial<OutcomeLedger>): OutcomeLedger {
  return { injected: 0, applied: 0, wins: 0, losses: 0, ...over };
}

describe('outcome ranking: ledgerTrustScore (pure)', () => {
  it('returns null with no ledger (cold atom → caller uses the confidence prior)', () => {
    expect(ledgerTrustScore(undefined, 'bugfix:backend', 0.7)).toBeNull();
  });

  it('returns null when the ledger has injections but no DECIDED outcomes', () => {
    expect(
      ledgerTrustScore(ledger({ injected: 5 }), undefined, 0.7)
    ).toBeNull();
  });

  it('returns null for a task-class with no overall evidence either', () => {
    expect(ledgerTrustScore(ledger({}), 'feature:frontend', 0.8)).toBeNull();
  });

  it('a proven winner scores ABOVE its confidence prior; a proven loser BELOW', () => {
    const prior = 0.7;
    const winner = ledgerTrustScore(
      ledger({ injected: 10, applied: 10, wins: 10, losses: 0 }),
      undefined,
      prior
    );
    const loser = ledgerTrustScore(
      ledger({ injected: 10, applied: 10, wins: 0, losses: 10 }),
      undefined,
      prior
    );
    expect(winner).not.toBeNull();
    expect(loser).not.toBeNull();
    expect(winner as number).toBeGreaterThan(prior);
    expect(loser as number).toBeLessThan(prior);
  });

  it('the lower bound is BELOW the raw win-rate (pessimistic for finite n)', () => {
    // 8/10 = 0.8 empirically; the lower bound must sit under it.
    const lb = ledgerTrustScore(
      ledger({ injected: 10, applied: 10, wins: 8, losses: 2 }),
      undefined,
      0.5
    );
    expect(lb as number).toBeLessThan(0.8);
  });

  it('a single lucky win barely moves off the prior (prior-strength shrinkage)', () => {
    const prior = 0.7;
    const oneWin = ledgerTrustScore(
      ledger({ injected: 1, applied: 1, wins: 1, losses: 0 }),
      undefined,
      prior
    ) as number;
    const manyWins = ledgerTrustScore(
      ledger({ injected: 20, applied: 20, wins: 20, losses: 0 }),
      undefined,
      prior
    ) as number;
    // One win stays in the prior's neighborhood; 20 wins earn a wider band.
    expect(Math.abs(oneWin - prior)).toBeLessThan(0.15);
    expect(manyWins).toBeGreaterThan(oneWin);
  });

  it('is monotonic in evidence: more wins ⇒ higher, more losses ⇒ lower', () => {
    const prior = 0.6;
    const few = ledgerTrustScore(
      ledger({ wins: 3, losses: 1 }),
      undefined,
      prior
    ) as number;
    const more = ledgerTrustScore(
      ledger({ wins: 30, losses: 1 }),
      undefined,
      prior
    ) as number;
    const worse = ledgerTrustScore(
      ledger({ wins: 3, losses: 30 }),
      undefined,
      prior
    ) as number;
    expect(more).toBeGreaterThan(few);
    expect(worse).toBeLessThan(few);
  });

  it('is SITUATIONAL: prefers the task-class bucket over the overall tally', () => {
    // Overall is poor (1 win / 9 losses) but this atom WINS on bugfix:backend.
    const l = ledger({
      injected: 10,
      applied: 10,
      wins: 1,
      losses: 9,
      byClass: { 'bugfix:backend': { wins: 9, losses: 1 } },
    });
    const inClass = ledgerTrustScore(l, 'bugfix:backend', 0.5) as number;
    const overall = ledgerTrustScore(l, undefined, 0.5) as number;
    expect(inClass).toBeGreaterThan(0.5); // earns trust where it has won
    expect(overall).toBeLessThan(0.5); // poor everywhere-averaged
    expect(inClass).toBeGreaterThan(overall);
  });

  it('falls back to the OVERALL tally when the task-class bucket is absent', () => {
    const l = ledger({
      injected: 10,
      applied: 10,
      wins: 9,
      losses: 1,
      byClass: { 'bugfix:backend': { wins: 9, losses: 1 } },
    });
    // A different class with no bucket → uses the overall (good here).
    const otherClass = ledgerTrustScore(l, 'feature:frontend', 0.5) as number;
    const overall = ledgerTrustScore(l, undefined, 0.5) as number;
    expect(otherClass).toBe(overall);
    expect(otherClass).toBeGreaterThan(0.5);
  });

  it('clamps into [0,1] for extreme priors', () => {
    const hi = ledgerTrustScore(
      ledger({ wins: 50, losses: 0 }),
      undefined,
      0.95
    ) as number;
    const lo = ledgerTrustScore(
      ledger({ wins: 0, losses: 50 }),
      undefined,
      0.05
    ) as number;
    expect(hi).toBeLessThanOrEqual(1);
    expect(hi).toBeGreaterThanOrEqual(0);
    expect(lo).toBeLessThanOrEqual(1);
    expect(lo).toBeGreaterThanOrEqual(0);
  });

  it('uses the documented prior-strength + z constants (sanity)', () => {
    expect(KG_LIMITS.OUTCOME_TRUST_PRIOR_STRENGTH).toBe(4);
    expect(KG_LIMITS.OUTCOME_TRUST_Z).toBe(1);
  });
});

function createFakeStore(seed: Record<string, string>): { s3: unknown } {
  const store = new Map<string, { body: string; etag: string }>();
  for (const [key, body] of Object.entries(seed)) {
    store.set(key, { body, etag: `etag-${store.size}` });
  }
  const s3 = {
    async getObjectWithEtag(
      key: string
    ): Promise<{ body: Buffer; etag: string } | null> {
      const rec = store.get(key);
      if (!rec) return null;
      return { body: Buffer.from(rec.body, 'utf-8'), etag: rec.etag };
    },
    async putObjectConditional(): Promise<{ etag: string }> {
      return { etag: 'noop' };
    },
    async uploadFile(): Promise<string> {
      return 'noop';
    },
    async deleteFile(): Promise<void> {},
    async deleteFiles(): Promise<void> {},
    async listObjects(): Promise<{ objects: never[]; isTruncated: boolean }> {
      return { objects: [], isTruncated: false };
    },
  };
  return { s3 };
}

const STRONG_BODY =
  'Detect when an agent loops on MCP tool calls and abort the run loop ' +
  'detector backend abort MCP tool call loop guard runner dispatch';
const ON_TOPIC =
  'detect when an agent loops on MCP tool calls and abort the run from the backend';

function runOutcome(
  id: string,
  body: string,
  ledgerVal: OutcomeLedger | undefined
): ManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    type: 'run-outcome',
    id,
    workspaceId: WS,
    spaceId: PROJ,
    agentRunId: `run_${id}`,
    issueId: `issue_${id}`,
    tags: ['agent', 'mcp'],
    body,
    confidence: 0.7,
    reverted: false,
    edges: [],
    created: NOW_ISO,
    lastAccessedAt: NOW_ISO,
    ledger: ledgerVal,
    storeKey: KG_STORE_PATHS.atom(WS, PROJ, id),
  } as ManifestEntry;
}

// Diverse filler so the strong body's distinctive terms stay RARE (high IDF)
// and the contested pair clears the coverage floor, as in production.
function fillerAtoms(): ManifestEntry[] {
  const topics = [
    'database migration prisma schema postgres index column',
    'kubernetes helm chart deployment pipeline cluster pod',
    'react component button modal sidebar tailwind layout render',
    'checkout ledger refund invoice payment webhook plan',
    'analytics posthog funnel event dashboard cohort retention',
    'redis cache eviction ttl pubsub queue worker job',
  ];
  return topics.map((body, i) =>
    runOutcome(`ka_filler_${i}`, `${body} ${body}`, undefined)
  );
}

function setup(projAtoms: ManifestEntry[]): KnowledgeGraphService {
  const wsManifest = {
    schemaVersion: KG_SCHEMA_VERSION,
    workspaceId: WS,
    updatedAt: NOW_ISO,
    atoms: [],
  };
  const projManifest: KnowledgeManifest = {
    schemaVersion: KG_SCHEMA_VERSION,
    spaceId: PROJ,
    updatedAt: NOW_ISO,
    atoms: projAtoms,
  };
  const { s3 } = createFakeStore({
    [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(wsManifest),
    [KG_STORE_PATHS.manifest(WS, PROJ)]: JSON.stringify(projManifest),
  });
  return new KnowledgeGraphService(s3 as never);
}

const WINNER = (): OutcomeLedger => ({
  injected: 12,
  applied: 12,
  wins: 12,
  losses: 0,
  lastOutcomeAt: NOW_ISO,
});
const LOSER = (): OutcomeLedger => ({
  injected: 12,
  applied: 12,
  wins: 0,
  losses: 12,
  lastOutcomeAt: NOW_ISO,
});

describe('outcome ranking: buildContextForRun', () => {
  const ORIGINAL = process.env[FLAG];
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env[FLAG];
    else process.env[FLAG] = ORIGINAL;
  });

  async function rank(kg: KnowledgeGraphService): Promise<string[]> {
    const result = await kg.buildContextForRun({
      principal: systemPrincipal('kg-unit-test'),
      workspaceId: WS,
      spaceId: PROJ,
      queryHint: ON_TOPIC,
      charBudget: 8000,
    });
    return result.atomIds.filter((id) => id === 'ka_a' || id === 'ka_b');
  }

  function corpus(
    aLedger: OutcomeLedger | undefined,
    bLedger: OutcomeLedger | undefined
  ): ManifestEntry[] {
    return [
      ...fillerAtoms(),
      runOutcome('ka_a', STRONG_BODY, aLedger),
      runOutcome('ka_b', STRONG_BODY, bLedger),
    ];
  }

  it('flag ON: the proven-winner atom outranks the equal-relevance proven-loser', async () => {
    process.env[FLAG] = 'true';
    const bWins = await rank(setup(corpus(LOSER(), WINNER())));
    const aWins = await rank(setup(corpus(WINNER(), LOSER())));
    expect(bWins).toContain('ka_a');
    expect(bWins).toContain('ka_b');
    expect(bWins.indexOf('ka_b')).toBeLessThan(bWins.indexOf('ka_a'));
    expect(aWins.indexOf('ka_a')).toBeLessThan(aWins.indexOf('ka_b'));
  });

  it('flag OFF: swapping the winning ledger does NOT change the order (ledger ignored)', async () => {
    process.env[FLAG] = 'false'; // default on; only =false disables
    const order1 = await rank(setup(corpus(LOSER(), WINNER())));
    const order2 = await rank(setup(corpus(WINNER(), LOSER())));
    expect(order1).toEqual(order2);
  });

  it('flag ON + EMPTY ledgers: selection is identical to the flag-off path (cold-start = today)', async () => {
    process.env[FLAG] = 'false'; // default on; only =false disables
    const off = await rank(setup(corpus(undefined, undefined)));

    process.env[FLAG] = 'true';
    const onCold = await rank(setup(corpus(undefined, undefined)));

    // No decided evidence anywhere → ledgerTrustScore null → confidence prior →
    // byte-identical ranking whether the flag is on or off.
    expect(onCold).toEqual(off);
  });
});
