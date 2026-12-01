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
  EPISODIC_ATOM_TYPES,
  KG_SCHEMA_VERSION,
  KG_STORE_PATHS,
  type ConventionManifestEntry,
  type KnowledgeManifest,
  type ManifestEntry,
  type WorkspaceKnowledgeManifest,
  type WorkspaceManifestEntry,
} from '@/lib/types/knowledge-graph';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';

const WS = 'ws_rq';
const PROJ = 'proj_rq';
// Fresh enough that staleness is uniform across atoms (so it cancels in
// confidence tie-break comparisons).
const NOW_ISO = new Date().toISOString();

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

function makeRunOutcome(
  id: string,
  body: string,
  opts: { confidence?: number; tags?: string[] } = {}
): ManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    type: 'run-outcome',
    id,
    workspaceId: WS,
    spaceId: PROJ,
    agentRunId: `run_${id}`,
    tags: opts.tags ?? ['misc'],
    body,
    confidence: opts.confidence ?? 0.7,
    reverted: false,
    edges: [],
    created: NOW_ISO,
    lastAccessedAt: NOW_ISO,
    storeKey: KG_STORE_PATHS.atom(WS, PROJ, id),
  } as ManifestEntry;
}

function makeConvention(
  id: string,
  body: string,
  confidence = 0.8
): ConventionManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    type: 'convention',
    id,
    conventionId: id.replace('ka_conv_', ''),
    workspaceId: WS,
    tags: ['code', 'scope:workspace'],
    body,
    confidence,
    reverted: false,
    edges: [],
    created: NOW_ISO,
    lastAccessedAt: NOW_ISO,
    storeKey: KG_STORE_PATHS.workspaceAtom(WS, id),
  };
}

function fillerAtoms(): ManifestEntry[] {
  const topics = [
    'database migration prisma schema postgres index column',
    'kubernetes helm chart deployment pipeline cluster pod',
    'react component button modal sidebar tailwind layout render',
    'ledger accounting journal invoice payment webhook plan',
    'analytics posthog funnel event dashboard cohort retention',
    'docker container image registry build cache layer',
    'graphql resolver mutation query federation gateway schema',
    'redis cache eviction ttl pubsub queue worker job',
    'sentry crash error monitoring breadcrumb release sourcemap',
    'oauth google calendar webhook integration sync token scope',
  ];
  return topics.map((body, i) =>
    makeRunOutcome(`ka_filler_${i}`, `${body} ${body}`)
  );
}

function wsManifest(
  atoms: WorkspaceManifestEntry[]
): WorkspaceKnowledgeManifest {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    workspaceId: WS,
    updatedAt: NOW_ISO,
    atoms,
  };
}

function projManifest(atoms: ManifestEntry[]): KnowledgeManifest {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    spaceId: PROJ,
    updatedAt: NOW_ISO,
    atoms,
  };
}

function setup(
  wsAtoms: WorkspaceManifestEntry[],
  projAtoms: ManifestEntry[]
): KnowledgeGraphService {
  const { s3 } = createFakeStore({
    [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(wsManifest(wsAtoms)),
    [KG_STORE_PATHS.manifest(WS, PROJ)]: JSON.stringify(
      projManifest(projAtoms)
    ),
  });
  return new KnowledgeGraphService(s3 as never);
}

describe('IDF-weighted coverage floor in buildContextForRun', () => {
  // Strong, repeated, distinctive vocabulary so the on-topic match clears the
  // floor against the diverse filler corpus.
  const STRONG = makeRunOutcome(
    'ka_strong',
    'Detect when an agent loops on MCP tool calls and abort the run loop ' +
      'detector backend abort MCP tool call loop guard runner dispatch',
    { tags: ['agent', 'mcp'] }
  );

  it('injects NOTHING for an off-topic query (no shared distinctive terms)', async () => {
    const kg = setup([], [...fillerAtoms(), STRONG]);

    const result = await kg.buildContextForRun({
      principal: systemPrincipal('kg-unit-test'),
      workspaceId: WS,
      spaceId: PROJ,
      queryHint: 'negotiate the office lease and book the holiday party venue',
      charBudget: 4000,
    });

    expect(result.atomIds).toEqual([]);
    expect(result.block).toBe('');
  });

  it('injects the relevant atom for an on-topic query (clears the floor)', async () => {
    const kg = setup([], [...fillerAtoms(), STRONG]);

    const result = await kg.buildContextForRun({
      principal: systemPrincipal('kg-unit-test'),
      workspaceId: WS,
      spaceId: PROJ,
      queryHint:
        'detect when an agent loops on MCP tool calls and abort the run from the backend',
      charBudget: 4000,
    });

    expect(result.atomIds).toContain('ka_strong');
  });

  it('drops an atom that matches only a low-IDF common term', async () => {
    // "schema" is common across the filler corpus (low IDF); the query's
    // DISTINCTIVE terms (analytics/funnel/retention/cohort) are absent from
    // this atom. Pre-K2 the lone "schema" hit normalized to 1.0 and injected;
    // IDF-weighted coverage now correctly rejects it as noise.
    const kg = setup(
      [],
      [
        ...fillerAtoms(),
        makeRunOutcome(
          'ka_weak',
          'graphql resolver schema federation gateway apollo'
        ),
      ]
    );

    const result = await kg.buildContextForRun({
      principal: systemPrincipal('kg-unit-test'),
      workspaceId: WS,
      spaceId: PROJ,
      queryHint:
        'build the analytics funnel retention dashboard cohort breakdown',
      charBudget: 4000,
    });

    expect(result.atomIds).not.toContain('ka_weak');
  });
});

describe('confidence folds into the query-path ranking (gently)', () => {
  const BODY =
    'Harden the conversation checkpoint persistence with write-ahead logging ' +
    'and redaction WAL checkpoint persistence redaction conversation guard';

  function tieAtoms(confA: number, confB: number): ManifestEntry[] {
    return [
      makeRunOutcome('ka_tie_A', BODY, { confidence: confA }),
      makeRunOutcome('ka_tie_B', BODY, { confidence: confB }),
      ...fillerAtoms(),
    ];
  }

  const QUERY =
    'harden conversation checkpoint persistence with write-ahead logging and redaction';

  it('ranks the higher-confidence atom first on an otherwise-identical tie', async () => {
    const kgHighA = setup([], tieAtoms(0.95, 0.4));
    const resA = await kgHighA.buildContextForRun({
      principal: systemPrincipal('kg-unit-test'),
      workspaceId: WS,
      spaceId: PROJ,
      queryHint: QUERY,
      charBudget: 4000,
    });

    expect(resA.atomIds[0]).toBe('ka_tie_A');
  });

  it('swapping the confidence swaps the order (confidence is the tie-breaker)', async () => {
    const kgHighB = setup([], tieAtoms(0.4, 0.95));
    const resB = await kgHighB.buildContextForRun({
      principal: systemPrincipal('kg-unit-test'),
      workspaceId: WS,
      spaceId: PROJ,
      queryHint: QUERY,
      charBudget: 4000,
    });

    expect(resB.atomIds[0]).toBe('ka_tie_B');
  });
});

describe('the no-query path excludes episodic atom types on request', () => {
  it('surfaces standing rules but excludes episodic atoms when excludeTypes is passed', async () => {
    const kg = setup(
      [makeConvention('ka_conv_rule', 'Always use named exports', 0.9)],
      [
        makeRunOutcome('ka_work_run', 'Fixed the JWT refresh flow', {
          confidence: 0.95,
        }),
      ]
    );

    const result = await kg.getTopAtomsByConfidence({
      workspaceId: WS,
      spaceId: PROJ,
      charBudget: 2000,
      excludeTypes: [...EPISODIC_ATOM_TYPES],
    });

    expect(result.atomIds).toContain('ka_conv_rule');
    expect(result.atomIds).not.toContain('ka_work_run');
  });

  it('without excludeTypes the primitive stays type-agnostic (episodic allowed)', async () => {
    const kg = setup(
      [makeConvention('ka_conv_rule', 'Always use named exports', 0.6)],
      [
        makeRunOutcome('ka_work_run', 'Fixed the JWT refresh flow', {
          confidence: 0.95,
        }),
      ]
    );

    const result = await kg.getTopAtomsByConfidence({
      workspaceId: WS,
      spaceId: PROJ,
      charBudget: 2000,
    });

    expect(result.atomIds).toContain('ka_work_run');
  });
});
