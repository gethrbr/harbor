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
  type ConventionManifestEntry,
  type KnowledgeManifest,
  type ManifestEntry,
  type WorkspaceKnowledgeManifest,
  type WorkspaceManifestEntry,
} from '@/lib/types/knowledge-graph';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';

const NOW = new Date('2026-08-15T00:00:00.000Z').toISOString();
const WS = 'ws_budget';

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
    async putObjectConditional() {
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
  tags: string[],
  confidence = 0.85
): ConventionManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    type: 'convention',
    id,
    conventionId: id.replace('ka_conv_', ''),
    workspaceId: WS,
    tags,
    body,
    confidence,
    reverted: false,
    edges: [],
    created: NOW,
    lastAccessedAt: NOW,
    storeKey: KG_STORE_PATHS.workspaceAtom(WS, id),
  };
}

const QUERY = 'prisma migration schema database';

function build(atoms: WorkspaceManifestEntry[], charBudget: number) {
  const manifest: WorkspaceKnowledgeManifest = {
    schemaVersion: KG_SCHEMA_VERSION,
    workspaceId: WS,
    updatedAt: NOW,
    atoms,
  };
  const s3 = createFakeStore({
    [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(manifest),
  });
  return new KnowledgeGraphService(s3 as never).buildContextForRun({
    principal: systemPrincipal('kg-budget-test'),
    workspaceId: WS,
    spaceId: null,
    queryHint: QUERY,
    charBudget,
  });
}

const OVERSIZED = makeConvention(
  'ka_conv_long',
  `${'prisma migration schema database '.repeat(60)}`,
  ['prisma', 'migration', 'schema', 'database']
);

/** Relevant, and small enough to fit in what the oversized atom left behind. */
const SHORT = makeConvention(
  'ka_conv_short',
  'Never run `prisma migrate dev` here — hand-author the migration instead.',
  ['prisma', 'migration']
);

describe('injection budget: one long atom must not zero the bundle', () => {
  it('skips an oversized top-ranked atom and still serves the shorter one', async () => {
    const result = await build([OVERSIZED, SHORT], 700);

    expect(result.atomIds).toContain('ka_conv_short');
    expect(result.block).toContain('hand-author the migration');
  });

  it('never exceeds the budget it was given', async () => {
    const result = await build([OVERSIZED, SHORT], 700);
    expect(result.chars).toBeLessThanOrEqual(700);
  });

  it('still returns empty when NOTHING fits, rather than overflowing', async () => {
    // The other half: skipping must not degrade into "serve it anyway".
    const result = await build([OVERSIZED], 700);
    expect(result.atomIds).toEqual([]);
    expect(result.chars).toBe(0);
  });

  it('serves the long atom once the budget is genuinely large enough', async () => {
    // Proves the skip is about FIT and not about having blacklisted long atoms.
    const result = await build([OVERSIZED, SHORT], 6000);
    expect(result.atomIds).toContain('ka_conv_long');
  });
});

describe('session-start injection budget: the no-query path', () => {
  /** Ranked FIRST here by confidence, not by query overlap: this path has no query. */
  const TOP_OVERSIZED = makeConvention(
    'ka_conv_long',
    'prisma migration schema database '.repeat(60),
    ['prisma', 'migration'],
    0.95
  );
  const LOWER_SHORT = makeConvention(
    'ka_conv_short',
    'Never run `prisma migrate dev` here — hand-author the migration instead.',
    ['prisma', 'migration'],
    0.6
  );

  function topK(atoms: WorkspaceManifestEntry[], charBudget: number) {
    const manifest: WorkspaceKnowledgeManifest = {
      schemaVersion: KG_SCHEMA_VERSION,
      workspaceId: WS,
      updatedAt: NOW,
      atoms,
    };
    const s3 = createFakeStore({
      [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(manifest),
    });
    return new KnowledgeGraphService(s3 as never).getTopAtomsByConfidence({
      workspaceId: WS,
      spaceId: null,
      charBudget,
    });
  }

  it('skips an oversized highest-confidence atom and still serves the shorter one', async () => {
    const result = await topK([TOP_OVERSIZED, LOWER_SHORT], 700);

    expect(result.atomIds).toContain('ka_conv_short');
    expect(result.block).toContain('hand-author the migration');
  });

  it('never exceeds the budget it was given', async () => {
    const result = await topK([TOP_OVERSIZED, LOWER_SHORT], 700);
    expect(result.chars).toBeLessThanOrEqual(700);
  });

  it('still returns empty when NOTHING fits, rather than overflowing', async () => {
    const result = await topK([TOP_OVERSIZED], 700);
    expect(result.atomIds).toEqual([]);
    expect(result.chars).toBe(0);
  });

  it('serves the long atom once the budget is genuinely large enough', async () => {
    const result = await topK([TOP_OVERSIZED, LOWER_SHORT], 6000);
    expect(result.atomIds).toContain('ka_conv_long');
  });
});

describe('cold-graph fallback budget: the legacy space-only path', () => {
  const WS_L = 'ws_budget_legacy';
  const PROJ_L = 'proj_budget_legacy';

  function makeRunOutcome(
    id: string,
    body: string,
    tags: string[]
  ): ManifestEntry {
    return {
      schemaVersion: KG_SCHEMA_VERSION,
      type: 'run-outcome',
      id,
      workspaceId: WS_L,
      spaceId: PROJ_L,
      agentRunId: `run_${id}`,
      tags,
      body,
      confidence: 0.85,
      source: 'test',
      reverted: false,
      edges: [],
      created: NOW,
      lastAccessedAt: NOW,
      storeKey: KG_STORE_PATHS.atom(WS_L, PROJ_L, id),
    } as ManifestEntry;
  }

  interface LegacyCallable {
    buildContextForRunLegacy(args: {
      workspaceId: string;
      spaceId: string;
      queryHint: string;
      charBudget: number;
      principal: ReturnType<typeof systemPrincipal>;
    }): Promise<{ block: string; chars: number; atomIds: string[] }>;
  }

  function legacy(atoms: ManifestEntry[], charBudget: number) {
    const pm: KnowledgeManifest = {
      schemaVersion: KG_SCHEMA_VERSION,
      spaceId: PROJ_L,
      updatedAt: NOW,
      atoms,
    };
    const s3 = createFakeStore({
      [KG_STORE_PATHS.manifest(WS_L, PROJ_L)]: JSON.stringify(pm),
    });
    const kg = new KnowledgeGraphService(
      s3 as never
    ) as unknown as LegacyCallable;
    return kg.buildContextForRunLegacy({
      workspaceId: WS_L,
      spaceId: PROJ_L,
      queryHint: QUERY,
      charBudget,
      principal: systemPrincipal('kg-budget-test'),
    });
  }

  /** Ranks FIRST on this path (verified) and cannot fit the tight budget. */
  const LONG = (): ManifestEntry =>
    makeRunOutcome(
      'ka_work_long',
      'prisma migration schema database '.repeat(60),
      ['prisma', 'migration']
    );
  const SHORT = (): ManifestEntry =>
    makeRunOutcome(
      'ka_work_short',
      'Never run `prisma migrate dev` here, hand-author the migration instead.',
      ['prisma', 'migration']
    );

  it('skips the oversized top-scoring atom and still serves the shorter one', async () => {
    const result = await legacy([LONG(), SHORT()], 700);

    // The long atom is picked first; a loop that stopped there would return []
    // without looking at the second candidate.
    expect(result.atomIds).toEqual(['ka_work_short']);
  });

  it('never exceeds the budget it was given', async () => {
    const result = await legacy([LONG(), SHORT()], 700);
    expect(result.chars).toBeLessThanOrEqual(700);
  });

  it('serves the long atom once the budget is genuinely large enough', async () => {
    const result = await legacy([LONG(), SHORT()], 100000);
    expect(result.atomIds).toContain('ka_work_long');
  });
});
