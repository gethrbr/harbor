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
  KG_SCHEMA_VERSION,
  KG_STORE_PATHS,
  ledgerThompsonSample,
  sampleBeta,
  type KnowledgeManifest,
  type ManifestEntry,
  type OutcomeLedger,
} from '@/lib/types/knowledge-graph';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';

const WS = 'ws_o4';
const PROJ = 'proj_o4';
const NOW_ISO = new Date().toISOString();
const RANK = 'KG_OUTCOME_RANKING_ENABLED';
const EXPLORE = 'KG_OUTCOME_EXPLORATION_ENABLED';

function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function ledger(over: Partial<OutcomeLedger>): OutcomeLedger {
  return { injected: 0, applied: 0, wins: 0, losses: 0, ...over };
}

const mean = (xs: number[]): number =>
  xs.reduce((a, b) => a + b, 0) / xs.length;
const range = (xs: number[]): number => Math.max(...xs) - Math.min(...xs);

describe('exploration: sampleBeta (pure)', () => {
  it('is reproducible: same seed ⇒ identical draw', () => {
    const a = sampleBeta(8, 2, mulberry32(42));
    const b = sampleBeta(8, 2, mulberry32(42));
    expect(a).toBe(b);
  });

  it('returns values strictly inside [0, 1]', () => {
    const rng = mulberry32(7);
    for (let i = 0; i < 500; i++) {
      const x = sampleBeta(3, 5, rng);
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(1);
    }
  });

  it('is unbiased: sample mean ≈ posterior mean α/(α+β)', () => {
    const rng = mulberry32(11);
    const draws = Array.from({ length: 4000 }, () => sampleBeta(8, 2, rng));
    // E[Beta(8,2)] = 0.8.
    expect(Math.abs(mean(draws) - 0.8)).toBeLessThan(0.03);
  });

  it('handles the α<1 / β<1 boosting path (low pseudo-counts)', () => {
    const rng = mulberry32(13);
    const draws = Array.from({ length: 4000 }, () => sampleBeta(0.6, 0.4, rng));
    draws.forEach((x) => {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(1);
    });
    // E[Beta(0.6,0.4)] = 0.6.
    expect(Math.abs(mean(draws) - 0.6)).toBeLessThan(0.05);
  });
});

function sampleMany(
  n: number,
  l: OutcomeLedger,
  taskClass: string | undefined,
  prior: number,
  seed: number
): number[] {
  const rng = mulberry32(seed);
  return Array.from(
    { length: n },
    () => ledgerThompsonSample(l, taskClass, prior, rng) as number
  );
}

describe('exploration: ledgerThompsonSample (pure)', () => {
  it('null cold-start contract matches ranking (no ledger / no decided outcome → null)', () => {
    const rng = mulberry32(1);
    // No ledger at all.
    expect(
      ledgerThompsonSample(undefined, 'bugfix:backend', 0.7, rng)
    ).toBeNull();
    // Injected but never decided (every run neutral).
    expect(
      ledgerThompsonSample(ledger({ injected: 9 }), undefined, 0.7, rng)
    ).toBeNull();
    // A task-class with no overall evidence either.
    expect(
      ledgerThompsonSample(ledger({}), 'feature:frontend', 0.8, rng)
    ).toBeNull();
  });

  it('does NOT consume the RNG on a no-evidence atom (the anchor guarantee)', () => {
    let calls = 0;
    const counting = (): number => {
      calls += 1;
      return 0.5;
    };
    expect(
      ledgerThompsonSample(undefined, undefined, 0.7, counting)
    ).toBeNull();
    expect(
      ledgerThompsonSample(ledger({ injected: 3 }), undefined, 0.7, counting)
    ).toBeNull();
    expect(calls).toBe(0); // RNG never touched → empty-ledger eval stays exact
  });

  it('is reproducible: same seed ⇒ identical draw', () => {
    const l = ledger({ injected: 10, applied: 10, wins: 7, losses: 3 });
    const a = ledgerThompsonSample(l, undefined, 0.5, mulberry32(123));
    const b = ledgerThompsonSample(l, undefined, 0.5, mulberry32(123));
    expect(a).toBe(b);
  });

  it('HIGH evidence draws tightly near the earned win-rate (exploitation)', () => {
    const winner = ledger({ injected: 50, applied: 50, wins: 50, losses: 0 });
    const draws = sampleMany(2000, winner, undefined, 0.5, 3);
    expect(mean(draws)).toBeGreaterThan(0.9); // clusters near ~0.96
    expect(Math.min(...draws)).toBeGreaterThan(0.78);
  });

  it('LOW evidence draws WIDELY: the exploration property (sometimes high, sometimes low)', () => {
    // 1 win / 1 loss with a 0.5 prior → mean 0.5 but a wide posterior.
    const uncertain = ledger({ injected: 2, applied: 2, wins: 1, losses: 1 });
    const draws = sampleMany(2000, uncertain, undefined, 0.5, 3);
    expect(draws.some((d) => d > 0.8)).toBe(true); // occasionally lifted HIGH
    expect(draws.some((d) => d < 0.2)).toBe(true); // occasionally pushed LOW
  });

  it('spread shrinks with evidence: a well-tried atom varies LESS than an under-tried one', () => {
    const tight = sampleMany(
      2000,
      ledger({ wins: 40, losses: 40 }),
      undefined,
      0.5,
      9
    );
    const wide = sampleMany(
      2000,
      ledger({ wins: 1, losses: 1 }),
      undefined,
      0.5,
      9
    );
    // Same posterior MEAN (0.5) for both; only the variance differs.
    expect(Math.abs(mean(tight) - 0.5)).toBeLessThan(0.05);
    expect(Math.abs(mean(wide) - 0.5)).toBeLessThan(0.08);
    expect(range(tight)).toBeLessThan(range(wide));
  });

  it('is SITUATIONAL: draws prefer the task-class bucket over the overall tally', () => {
    // Poor overall (1/10) but a strong bugfix:backend record (9/1).
    const l = ledger({
      injected: 11,
      applied: 11,
      wins: 1,
      losses: 10,
      byClass: { 'bugfix:backend': { wins: 9, losses: 1 } },
    });
    const inClass = mean(sampleMany(2000, l, 'bugfix:backend', 0.5, 21));
    const overall = mean(sampleMany(2000, l, undefined, 0.5, 21));
    expect(inClass).toBeGreaterThan(0.5); // earns trust where it has won
    expect(overall).toBeLessThan(0.5); // poor everywhere-averaged
    expect(inClass).toBeGreaterThan(overall);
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
  ledgerVal: OutcomeLedger | undefined,
  confidence = 0.5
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
    confidence,
    reverted: false,
    edges: [],
    created: NOW_ISO,
    lastAccessedAt: NOW_ISO,
    ledger: ledgerVal,
    storeKey: KG_STORE_PATHS.atom(WS, PROJ, id),
  } as ManifestEntry;
}

// Diverse filler so the strong body's terms stay RARE (high IDF) and the
// contested pair clears the coverage floor, as in production. All fillers
// carry NO ledger, so exploration never samples them (RNG untouched by filler).
function fillerAtoms(): ManifestEntry[] {
  const topics = [
    'database migration prisma schema postgres index column',
    'kubernetes helm chart deployment pipeline cluster pod',
    'react component button modal sidebar tailwind layout render',
    'checkout ledger refund invoice payment webhook card',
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

// Same posterior MEAN (0.5) for both atoms, so ranking's lower bound deterministically
// prefers the TIGHT (well-tried) atom, and exploration's draw gives the WIDE (under-tried)
// one its exploration chances.
const TIGHT = (): OutcomeLedger =>
  ledger({
    injected: 16,
    applied: 16,
    wins: 8,
    losses: 8,
    lastOutcomeAt: NOW_ISO,
  });
const WIDE = (): OutcomeLedger =>
  ledger({
    injected: 2,
    applied: 2,
    wins: 1,
    losses: 1,
    lastOutcomeAt: NOW_ISO,
  });

describe('exploration: buildContextForRun', () => {
  const ORIG_RANK = process.env[RANK];
  const ORIG_EXPLORE = process.env[EXPLORE];
  afterEach(() => {
    if (ORIG_RANK === undefined) delete process.env[RANK];
    else process.env[RANK] = ORIG_RANK;
    if (ORIG_EXPLORE === undefined) delete process.env[EXPLORE];
    else process.env[EXPLORE] = ORIG_EXPLORE;
  });

  async function rank(
    kg: KnowledgeGraphService,
    rng?: () => number
  ): Promise<string[]> {
    const result = await kg.buildContextForRun({
      principal: systemPrincipal('kg-unit-test'),
      workspaceId: WS,
      spaceId: PROJ,
      queryHint: ON_TOPIC,
      charBudget: 8000,
      rng,
    });
    return result.atomIds.filter((id) => id === 'ka_a' || id === 'ka_b');
  }

  // Fixed ids + positions; only the ledger / draw varies.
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

  it('flag ON + EMPTY ledgers: identical to flags-off (RNG never fires: anchor-safe)', async () => {
    process.env[RANK] = 'false'; // default on; only =false disables
    process.env[EXPLORE] = 'false';
    const off = await rank(setup(corpus(undefined, undefined)), mulberry32(5));

    process.env[RANK] = 'true';
    process.env[EXPLORE] = 'true';
    const onCold = await rank(
      setup(corpus(undefined, undefined)),
      mulberry32(5)
    );

    // No decided evidence anywhere → ledgerThompsonSample null → confidence prior
    // → byte-identical ranking whether exploration is on or off.
    expect(onCold).toEqual(off);
  });

  it('exploration is a SUB-MODE of ranking: with the RANKING flag OFF the ledger is ignored', async () => {
    process.env[RANK] = 'false'; // default on; only =false disables
    process.env[EXPLORE] = 'true';
    const o1 = await rank(setup(corpus(TIGHT(), WIDE())), mulberry32(1));
    const o2 = await rank(setup(corpus(WIDE(), TIGHT())), mulberry32(1));
    expect(o1).toEqual(o2);
  });

  it('flag ON (exploration): the SAME seed yields the SAME order (reproducible)', async () => {
    process.env[RANK] = 'true';
    process.env[EXPLORE] = 'true';
    const kg = setup(corpus(TIGHT(), WIDE()));
    const a = await rank(kg, mulberry32(99));
    const b = await rank(kg, mulberry32(99));
    expect(a).toContain('ka_a');
    expect(a).toContain('ka_b');
    expect(a).toEqual(b);
  });

  it('ranking alone deterministically prefers the well-tried atom; exploration lets the under-tried one win SOME seeds', async () => {
    // Ranking alone: the lower bound favors the TIGHT atom (ka_a) every time, no RNG.
    process.env[RANK] = 'true';
    process.env[EXPLORE] = 'false'; // default on; only =false disables
    const o3a = await rank(setup(corpus(TIGHT(), WIDE())));
    const o3b = await rank(setup(corpus(TIGHT(), WIDE())));
    expect(o3a.indexOf('ka_a')).toBeLessThan(o3a.indexOf('ka_b'));
    expect(o3a).toEqual(o3b); // deterministic across calls

    // Exploration: across seeds the WIDE atom (ka_b) sometimes outranks the tight one.
    process.env[EXPLORE] = 'true';
    const kg = setup(corpus(TIGHT(), WIDE()));
    let aFirst = 0;
    let bFirst = 0;
    for (let seed = 1; seed <= 30; seed++) {
      const order = await rank(kg, mulberry32(seed));
      if (order.indexOf('ka_a') < order.indexOf('ka_b')) aFirst += 1;
      else bFirst += 1;
    }
    // Exploration is real: BOTH outcomes occur (the under-tried atom gets its
    // chances), unlike ranking's single fixed order.
    expect(aFirst).toBeGreaterThan(0);
    expect(bFirst).toBeGreaterThan(0);
  });
});
