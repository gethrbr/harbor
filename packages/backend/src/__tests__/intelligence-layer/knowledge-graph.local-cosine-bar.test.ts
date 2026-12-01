/**
 * The local edition's cosine bar follows the size of the brain.
 *
 * A rule whose cosine to the prompt sits under the full-brain bar (0.32) but well
 * above what unrelated rules reach is served from a small brain and not from a full
 * one, and an explicit `KG_COSINE_FLOOR` is used as it is at every size.
 *
 * Offline and deterministic: real cosine over hand-built unit vectors, `rng` pinned.
 */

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

jest.mock('@harbor/ai', () => {
  const cosineSimilarity = (a: number[], b: number[]): number => {
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
    return na > 0 && nb > 0 ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
  };
  return {
    embedText: jest.fn(),
    embedTexts: jest.fn(),
    cosineSimilarity,
    maskIdentifiers: () => ({ posture: 'mask-identifiers' }),
  };
});

import { embedText } from '@harbor/ai';

import { systemPrincipal } from '@/lib/kg/atom-acl';
import {
  KG_SCHEMA_VERSION,
  KG_STORE_PATHS,
  type ConventionManifestEntry,
  type WorkspaceManifestEntry,
} from '@/lib/types/knowledge-graph';

type ServiceModule = typeof import('@/services/knowledge-graph.service');

const mockEmbedText = embedText as jest.Mock;
const LOCAL_MODEL = 'local/all-MiniLM-L6-v2';
const WS = 'ws_local_bar';
const NOW = new Date('2026-08-10T00:00:00.000Z').toISOString();
const DIM = 3;

/** A unit vector at cosine `weight` to the query axis (index 0). */
function atCosine(weight: number, filler: 1 | 2): number[] {
  const v = new Array<number>(DIM).fill(0);
  v[0] = weight;
  v[filler] = Math.sqrt(1 - weight * weight);
  return v;
}

const QUERY = 'I need to build a confirmation popup for delete actions';
const QUERY_VECTOR = [1, 0, 0];

function convention(
  id: string,
  body: string,
  embedding: number[]
): WorkspaceManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    id,
    workspaceId: WS,
    type: 'convention',
    conventionId: id.replace('ka_conv_', ''),
    tags: ['scope:workspace'],
    body,
    confidence: 0.85,
    reverted: false,
    edges: [],
    created: NOW,
    lastAccessedAt: NOW,
    storeKey: KG_STORE_PATHS.workspaceAtom(WS, id),
    embedding,
    embeddingModel: LOCAL_MODEL,
  } as ConventionManifestEntry;
}

/** The answer: no shared word with the query, cosine 0.28, under the full-brain bar. */
const ANSWER = convention(
  'ka_conv_answer',
  'Use Radix UI primitives (Dialog, DropdownMenu, Popover) for all interactive components.',
  atCosine(0.28, 1)
);

/** Unrelated rules at cosine 0.05, each with words of its own. */
function others(count: number): WorkspaceManifestEntry[] {
  return Array.from({ length: count }, (_, i) =>
    convention(
      `ka_conv_other${i}`,
      `Rule ${i}: keep the ledger${i} totals in cents for invoice${i} exports.`,
      atCosine(0.05, 2)
    )
  );
}

function createFakeStore(seed: Record<string, string>): unknown {
  const store = new Map<string, { body: string; etag: string }>();
  for (const [key, body] of Object.entries(seed))
    store.set(key, { body, etag: `etag-${store.size}` });
  return {
    async getObjectWithEtag(key: string) {
      const rec = store.get(key);
      return rec
        ? { body: Buffer.from(rec.body, 'utf-8'), etag: rec.etag }
        : null;
    },
    async putObjectConditional(params: { key: string; body: string }) {
      store.set(params.key, { body: params.body, etag: 'etag-next' });
      return { etag: 'etag-next' };
    },
    async uploadFile() {
      return 'noop';
    },
    async deleteFile() {},
    async deleteFiles() {},
    async listObjects() {
      return { objects: [], isTruncated: false };
    },
  };
}

/** The service module as the local edition loads it. */
async function localService(): Promise<ServiceModule> {
  const before = process.env.HARBOR_EDITION;
  process.env.HARBOR_EDITION = 'local';
  try {
    let loaded: ServiceModule | undefined;
    await jest.isolateModulesAsync(async () => {
      loaded = await import('@/services/knowledge-graph.service');
    });
    if (!loaded) throw new Error('knowledge-graph.service did not load');
    return loaded;
  } finally {
    if (before === undefined) delete process.env.HARBOR_EDITION;
    else process.env.HARBOR_EDITION = before;
  }
}

async function served(atoms: WorkspaceManifestEntry[]): Promise<string[]> {
  const { KnowledgeGraphService } = await localService();
  const s3 = createFakeStore({
    [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify({
      schemaVersion: KG_SCHEMA_VERSION,
      workspaceId: WS,
      updatedAt: NOW,
      atoms,
    }),
  });
  const kg = new KnowledgeGraphService(s3 as never);
  const res = (await kg.buildContextForRun({
    principal: systemPrincipal('kg-unit-test'),
    workspaceId: WS,
    spaceId: null,
    queryHint: QUERY,
    charBudget: 4000,
    maxRankedAtoms: 3,
    rng: () => 0.5,
  })) as { atomIds: string[] };
  return res.atomIds;
}

beforeEach(() => {
  mockEmbedText.mockReset().mockImplementation(async () => QUERY_VECTOR);
  process.env.KG_GRAPH_EXPANSION_ENABLED = 'false';
  delete process.env.KG_COSINE_FLOOR;
  delete process.env.KG_FUSION_COSINE_MIN;
});

afterAll(() => {
  delete process.env.KG_GRAPH_EXPANSION_ENABLED;
  delete process.env.KG_COSINE_FLOOR;
  delete process.env.KG_FUSION_COSINE_MIN;
});

describe('local cosine bar, sized to the brain', () => {
  it('serves the rule from a 25-rule brain, where 0.28 is well above what unrelated rules reach', async () => {
    expect(await served([ANSWER, ...others(24)])).toContain(ANSWER.id);
  });

  it('does not serve it from a 400-rule brain, which keeps the full-brain bar', async () => {
    expect(await served([ANSWER, ...others(399)])).not.toContain(ANSWER.id);
  });

  it('stays silent on a small brain when nothing clears even the lowered bar', async () => {
    const weak = convention(
      'ka_conv_weak',
      'Use Radix UI primitives for every dialog.',
      atCosine(0.15, 1)
    );
    expect(await served([weak, ...others(24)])).toEqual([]);
  });

  it('uses an explicit KG_COSINE_FLOOR as it is, whatever the brain size', async () => {
    process.env.KG_COSINE_FLOOR = '0.32';
    process.env.KG_FUSION_COSINE_MIN = '0.32';
    expect(await served([ANSWER, ...others(24)])).not.toContain(ANSWER.id);
  });
});

describe('local gated fusion', () => {
  /** Shares the query's words, but its cosine (0.12) sits far under the bar. */
  const KEYWORD = convention(
    'ka_conv_keyword',
    'Every delete confirmation popup names the record it removes.',
    atCosine(0.12, 1)
  );

  // The rare-word arm off, so only the keyword ranking can reach KEYWORD.
  beforeEach(() => {
    process.env.KG_MIN_DISTINCTIVE_MATCHES = '99';
    process.env.KG_DISTINCTIVE_SOLO_COVERAGE = '2';
  });

  afterEach(() => {
    delete process.env.KG_LOCAL_GATED_FUSION;
    delete process.env.KG_LOCAL_AGREEMENT_GATE;
    delete process.env.KG_MIN_DISTINCTIVE_MATCHES;
    delete process.env.KG_DISTINCTIVE_SOLO_COVERAGE;
  });

  it('on a turn the bar opens, also serves a rule the keyword ranking finds', async () => {
    expect(await served([ANSWER, KEYWORD, ...others(23)])).toEqual(
      expect.arrayContaining([ANSWER.id, KEYWORD.id])
    );
  });

  it('does not, with KG_LOCAL_GATED_FUSION=false', async () => {
    process.env.KG_LOCAL_GATED_FUSION = 'false';
    expect(await served([ANSWER, KEYWORD, ...others(23)])).not.toContain(
      KEYWORD.id
    );
  });

  it('serves the same as before on a turn neither the bar nor the agreement gate opens', async () => {
    const weak = convention(
      'ka_conv_weak',
      'Use Radix UI primitives for every dialog.',
      atCosine(0.15, 1)
    );
    const brain = [weak, KEYWORD, ...others(23)];
    process.env.KG_LOCAL_AGREEMENT_GATE = 'false';
    const on = await served(brain);
    process.env.KG_LOCAL_GATED_FUSION = 'false';
    expect(on).toEqual(await served(brain));
  });
});

describe('local agreement gate', () => {
  // Shares the query's words; the 25-rule bar is about 0.23.
  const near = (cos: number): WorkspaceManifestEntry =>
    convention(
      'ka_conv_keyword',
      'Every delete confirmation popup names the record it removes.',
      atCosine(cos, 1)
    );

  beforeEach(() => {
    process.env.KG_MIN_DISTINCTIVE_MATCHES = '99';
    process.env.KG_DISTINCTIVE_SOLO_COVERAGE = '2';
  });

  afterEach(() => {
    delete process.env.KG_LOCAL_AGREEMENT_GATE;
    delete process.env.KG_MIN_DISTINCTIVE_MATCHES;
    delete process.env.KG_DISTINCTIVE_SOLO_COVERAGE;
  });

  it('answers a turn under the bar when the top keyword hit is read near the bar', async () => {
    expect(await served([near(0.12), ...others(24)])).toContain(
      'ka_conv_keyword'
    );
  });

  it('stays silent with KG_LOCAL_AGREEMENT_GATE=false', async () => {
    process.env.KG_LOCAL_AGREEMENT_GATE = 'false';
    expect(await served([near(0.12), ...others(24)])).toEqual([]);
  });

  it('stays silent when the keyword hit is far from the meaning of the turn', async () => {
    expect(await served([near(0.02), ...others(24)])).toEqual([]);
  });
});
