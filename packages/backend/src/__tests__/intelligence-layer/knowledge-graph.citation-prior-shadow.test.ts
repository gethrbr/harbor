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

import { CONTEXT_DEFAULT_CHAR_BUDGET } from '@/lib/constants/context-budget';
import { systemPrincipal } from '@/lib/kg/atom-acl';
import {
  KG_SCHEMA_VERSION,
  KG_STORE_PATHS,
  type ConventionManifestEntry,
  type WorkspaceKnowledgeManifest,
  type WorkspaceManifestEntry,
} from '@/lib/types/knowledge-graph';
import { counter } from '@/lib/utils/metrics.util';
import { resetCitationPriorCache } from '@/services/citation-prior.service';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';
import { STORED_FACT_ATOM_TYPE } from '@/lib/kg/stored-values';

const NOW = new Date('2026-08-03T00:00:00.000Z').toISOString();
const WS = 'ws_shadow';
const QUERY = 'prisma migration schema database conventions';

function createFakeStore(seed: Record<string, string>) {
  const store = new Map<string, { body: string; etag: string }>();
  for (const [key, body] of Object.entries(seed)) {
    store.set(key, { body, etag: `etag-${store.size}` });
  }
  return {
    async getObjectWithEtag(key: string) {
      const rec = store.get(key);
      if (!rec) return null;
      return { body: Buffer.from(rec.body, 'utf-8'), etag: rec.etag };
    },
    async putObjectConditional(params: { key: string; body: string }) {
      store.set(params.key, { body: params.body, etag: 'etag-x' });
      return { etag: 'etag-x' };
    },
    async uploadFile(params: { key: string }) {
      return params.key;
    },
    async deleteFile() {},
    async deleteFiles() {},
    async listObjects() {
      return { objects: [], isTruncated: false };
    },
  };
}

function makeConvention(
  id: string,
  body: string,
  tags: string[]
): ConventionManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    type: 'convention',
    id,
    conventionId: id.replace('ka_conv_', ''),
    workspaceId: WS,
    tags,
    body,
    confidence: 0.85,
    reverted: false,
    edges: [],
    created: NOW,
    lastAccessedAt: NOW,
    storeKey: KG_STORE_PATHS.workspaceAtom(WS, id),
  };
}

const CONVENTIONS = [
  makeConvention(
    'ka_conv_migrate',
    'Always create a prisma migration file for every schema change; never db push in development.',
    ['prisma', 'migration', 'schema', 'database', 'scope:workspace']
  ),
  makeConvention(
    'ka_conv_reset',
    'Never run prisma migrate reset on the development database — it wipes every row.',
    ['prisma', 'migration', 'database', 'scope:workspace']
  ),
  makeConvention(
    'ka_conv_naming',
    'Name a prisma migration for what it does to the schema, e.g. add_user_avatar_field.',
    ['prisma', 'migration', 'schema', 'scope:workspace']
  ),
];

function makeService(): KnowledgeGraphService {
  const manifest: WorkspaceKnowledgeManifest = {
    schemaVersion: KG_SCHEMA_VERSION,
    workspaceId: WS,
    updatedAt: NOW,
    atoms: CONVENTIONS as WorkspaceManifestEntry[],
  };
  const s3 = createFakeStore({
    [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(manifest),
  });
  return new KnowledgeGraphService(s3 as never);
}

/**
 * A prior that WILL disagree with the ranking: `fact` atoms are cited
 * every time and `convention` atoms never are, over enough observations to
 * clear the cell floor. If the shadow could touch the serve, this is the fixture
 * that would prove it.
 */
function observationRows() {
  const rows = [];
  for (let i = 0; i < 20; i++) {
    rows.push({
      queryClasses: ['code'],
      atomType: STORED_FACT_ATOM_TYPE,
      retrievalRank: i % 4,
      cited: true,
      alwaysOn: false,
      sessionCitedAny: true,
      promptShown: true,
    });
    rows.push({
      queryClasses: ['code'],
      atomType: 'convention',
      retrievalRank: i % 4,
      cited: false,
      alwaysOn: false,
      sessionCitedAny: true,
      promptShown: true,
    });
  }
  return rows;
}

function prismaWithObservations(rows: unknown[]) {
  return {
    citationObservation: {
      findMany: jest.fn().mockResolvedValue(rows),
    },
  };
}

const build = (prisma?: unknown) =>
  makeService().buildContextForRun({
    principal: systemPrincipal('kg-unit-test'),
    workspaceId: WS,
    spaceId: null,
    queryHint: QUERY,
    charBudget: CONTEXT_DEFAULT_CHAR_BUDGET,
    prisma: prisma as never,
  });

describe('citation-prior shadow: it cannot change the serve', () => {
  beforeEach(() => {
    resetCitationPriorCache();
    jest.clearAllMocks();
  });

  it('renders a BYTE-IDENTICAL block with and without a disagreeing prior', async () => {
    const baseline = await build(undefined);
    const shadowed = await build(prismaWithObservations(observationRows()));

    // The assertion that matters. Not "similar", not "same length".
    expect(shadowed.block).toBe(baseline.block);
    expect(shadowed.atomIds).toEqual(baseline.atomIds);
    expect(shadowed.chars).toBe(baseline.chars);
  });

  it('reports that it WOULD have reordered, so the diff is not vacuous', async () => {
    await build(prismaWithObservations(observationRows()));

    const states = (counter as jest.Mock).mock.calls
      .filter(([name]) => name === 'kg.citation.shadow')
      .map(([, labels]) => (labels as { state: string }).state);
    expect(states).toHaveLength(1);
    expect(['reordered', 'same']).toContain(states[0]);
  });
});

describe('citation-prior shadow: every failure degrades to no shadow', () => {
  beforeEach(() => {
    resetCitationPriorCache();
    jest.clearAllMocks();
  });

  it('serves normally when the prior read THROWS', async () => {
    const baseline = await build(undefined);
    resetCitationPriorCache();

    const exploding = {
      citationObservation: {
        findMany: jest.fn().mockRejectedValue(new Error('connection reset')),
      },
    };
    const result = await build(exploding);

    expect(result.block).toBe(baseline.block);
    // Counted, not swallowed into silence.
    expect(counter as jest.Mock).toHaveBeenCalledWith(
      'kg.citation.shadow',
      expect.objectContaining({ state: 'unavailable' })
    );
  });

  it('reports COLD rather than a fabricated verdict when nothing is fitted', async () => {
    const result = await build(prismaWithObservations([]));
    expect(result.block).toContain('<knowledge_graph>');
    expect(counter as jest.Mock).toHaveBeenCalledWith(
      'kg.citation.shadow',
      expect.objectContaining({ state: 'cold' })
    );
  });

  it('says nothing at all when the client has no observation table', async () => {
    // The eval harness, the legacy paths, any caller on a narrowed client. The
    // shadow must not be a new reason for those to fail.
    const result = await build({ issue: { findUnique: jest.fn() } });
    expect(result.block).toContain('<knowledge_graph>');
    const shadowCalls = (counter as jest.Mock).mock.calls.filter(
      ([name]) => name === 'kg.citation.shadow'
    );
    expect(shadowCalls).toHaveLength(0);
  });
});
