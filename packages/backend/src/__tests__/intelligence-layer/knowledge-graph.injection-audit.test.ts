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
  type Edge,
  type WorkspaceKnowledgeManifest,
  type WorkspaceManifestEntry,
} from '@/lib/types/knowledge-graph';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';

const NOW = new Date('2026-08-29T00:00:00.000Z').toISOString();
const WS = 'ws_audit';

function createFakeStore(seed: Record<string, string>) {
  const store = new Map<string, { body: string; etag: string }>();
  for (const [key, body] of Object.entries(seed)) {
    store.set(key, { body, etag: `etag-${store.size}` });
  }
  return {
    async getObjectWithEtag(key: string) {
      const rec = store.get(key);
      return rec
        ? { body: Buffer.from(rec.body, 'utf-8'), etag: rec.etag }
        : null;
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

interface AtomOpts {
  type?: string;
  tags?: string[];
  edges?: Edge[];
  alwaysInject?: boolean;
  confidence?: number;
  /** Marks the atom connector-sourced: see the budget block for why that matters. */
  connector?: boolean;
}

function atom(
  id: string,
  body: string,
  opts: AtomOpts = {}
): WorkspaceManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    type: (opts.type ?? 'convention') as WorkspaceManifestEntry['type'],
    id,
    conventionId: id.replace(/^ka_\w+_/, ''),
    workspaceId: WS,
    tags: opts.tags ?? ['prisma', 'migration'],
    body,
    confidence: opts.confidence ?? 0.85,
    reverted: false,
    edges: opts.edges ?? [],
    created: NOW,
    lastAccessedAt: NOW,
    alwaysInject: opts.alwaysInject,
    provenance: opts.connector
      ? {
          origin: 'connector',
          connectorId: 'slack',
          capturedAt: NOW,
          url: 'https://example.slack.com/archives/C1/p1',
        }
      : undefined,
    storeKey: KG_STORE_PATHS.workspaceAtom(WS, id),
  } as WorkspaceManifestEntry;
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
    principal: systemPrincipal('kg-audit-test'),
    workspaceId: WS,
    spaceId: null,
    queryHint: QUERY,
    charBudget,
  });
}

function restore(
  atoms: WorkspaceManifestEntry[],
  atomIds: string[],
  ordinals: number[],
  charBudget: number
) {
  const manifest: WorkspaceKnowledgeManifest = {
    schemaVersion: KG_SCHEMA_VERSION,
    workspaceId: WS,
    updatedAt: NOW,
    atoms,
  };
  const s3 = createFakeStore({
    [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(manifest),
  });
  return new KnowledgeGraphService(s3 as never).restoreServedContext({
    principal: systemPrincipal('kg-audit-test'),
    workspaceId: WS,
    spaceId: null,
    atomIds,
    ordinals,
    charBudget,
  });
}

/** Every atom named in `atomIds` must appear exactly once in the block. */
function occurrences(block: string, needle: string): number {
  return block.split(needle).length - 1;
}

describe('the bundle must fit the budget it was given', () => {
  const CORPUS = [
    atom(
      'ka_conv_pin',
      'Always cite the migration ticket number in the PR body.',
      {
        alwaysInject: true,
      }
    ),
    atom(
      'ka_conv_a',
      'Never run `prisma migrate dev` here; hand-author the SQL migration.'
    ),
    atom(
      'ka_conv_b',
      'Prisma migrations are reviewed by a second engineer before staging.'
    ),
    atom(
      'ka_run_c',
      'Adding the schema index cut the prisma migration query to 40ms.',
      {
        type: 'run-outcome',
      }
    ),
    atom(
      'ka_chunk_e',
      'The prisma schema lives in packages/backend/prisma/schema.prisma.',
      {
        type: 'memory-chunk',
      }
    ),
    atom(
      'ka_conv_slack',
      'Prisma migration reviews happen in #eng-db before the schema lands.',
      {
        connector: true,
      }
    ),
  ];

  it('never renders more chars than charBudget, swept across the whole range', async () => {
    const overruns: string[] = [];
    for (let budget = 400; budget <= 2400; budget += 5) {
      const result = await build(CORPUS, budget);
      if (result.block.length > budget) {
        overruns.push(
          `budget=${budget} rendered=${result.block.length} over=${result.block.length - budget}`
        );
      }
    }
    expect(overruns).toEqual([]);
  }, 60000);

  it("the loop's own accounting never undercounts what it rendered", async () => {
    // `chars` is what the selection loop believed it spent. If it can drift
    // below the real render, the budget it enforces is a different number from
    // the one the caller asked for, and an overrun goes unseen.
    for (const budget of [500, 730, 900, 1200, 2000]) {
      const result = await build(CORPUS, budget);
      expect(result.chars).toBeGreaterThanOrEqual(result.block.length);
    }
  });

  it('still fills the budget rather than over-reserving it away', async () => {
    // Charging the full render per atom must not degrade into serving nothing.
    // At the 2000-char default this corpus fits several atoms across
    // multiple sections.
    const result = await build(CORPUS, 2000);
    expect(result.atomIds.length).toBeGreaterThanOrEqual(4);
    expect(result.block).toContain('## Relevant Conventions');
  });
});

describe('expansion inherits the corpus-hygiene filters', () => {
  it('does not re-admit an always-on rule as a walked neighbour', async () => {
    const pinned = atom(
      'ka_conv_pin',
      'Always cite the migration ticket in the PR body.',
      {
        alwaysInject: true,
        tags: ['release'],
      }
    );
    const seed = atom(
      'ka_conv_seed',
      'Never run `prisma migrate dev` here; hand-author the SQL migration.',
      {
        edges: [
          {
            targetId: 'ka_conv_pin',
            type: 'resolved',
            weight: 1,
            createdAt: NOW,
          },
        ] as Edge[],
      }
    );
    const result = await build([seed, pinned], 4000);

    expect(result.atomIds).toContain('ka_conv_seed');
    const pinnedIds = result.atomIds.filter((id) => id === 'ka_conv_pin');
    expect(pinnedIds.length).toBeLessThanOrEqual(1);
    expect(
      occurrences(result.block, 'cite the migration ticket')
    ).toBeLessThanOrEqual(1);
  });

  it('does not spend a slot on a body-less atom reached by an edge', async () => {
    const empty = atom('ka_conv_empty', '', { tags: ['release'] });
    const seed = atom(
      'ka_conv_seed',
      'Never run `prisma migrate dev` here; hand-author the SQL migration.',
      {
        edges: [
          {
            targetId: 'ka_conv_empty',
            type: 'resolved',
            weight: 1,
            createdAt: NOW,
          },
        ] as Edge[],
      }
    );
    const result = await build([seed, empty], 4000);
    expect(result.atomIds).not.toContain('ka_conv_empty');
  });
});

describe('the selection bonus is priced by edge KIND, not just weight', () => {
  it('lifts a causal neighbour above a resemblance neighbour of equal weight', async () => {
    // Two identical-relevance atoms; only the edge KIND back to the anchor
    // differs. The causal one must be preferred when only one slot remains.
    const anchor = atom(
      'ka_conv_anchor',
      'Never run `prisma migrate dev` here; hand-author the SQL migration file.'
    );
    const causal = atom(
      'ka_conv_causal',
      'Migration rollbacks are staged behind a flag.',
      {
        tags: ['migration'],
        edges: [
          {
            targetId: 'ka_conv_anchor',
            type: 'resolved',
            weight: 0.5,
            createdAt: NOW,
          },
        ] as Edge[],
      }
    );
    const resemblance = atom(
      'ka_conv_resemble',
      'Migration rollbacks are staged behind a gate.',
      {
        tags: ['migration'],
        edges: [
          {
            targetId: 'ka_conv_anchor',
            type: 'related-to',
            weight: 0.5,
            createdAt: NOW,
          },
        ] as Edge[],
      }
    );

    const svc = new KnowledgeGraphService({} as never);
    // Exercise the helper directly: the loop's arithmetic is what changed, and
    // an end-to-end assertion here would be dominated by lexical scoring noise.
    const bonus = (
      svc as unknown as {
        selectionEdgeBonus: (e: Edge, ids: Set<string>) => number;
      }
    ).selectionEdgeBonus.bind(svc);

    const selected = new Set(['ka_conv_anchor']);
    const causalBonus = bonus(causal.edges[0], selected);
    const resembleBonus = bonus(resemblance.edges[0], selected);

    expect(causalBonus).toBeGreaterThan(resembleBonus);
    // `resolved` is the top of EDGE_BONUS_WEIGHTS, so it keeps full strength.
    expect(causalBonus).toBeCloseTo(0.1 * 0.5 * 1.0, 6);
    // `related-to` (0.08) against the 0.2 max → 0.4×.
    expect(resembleBonus).toBeCloseTo(0.1 * 0.5 * 0.4, 6);
    expect(anchor.id).toBe('ka_conv_anchor');
  });

  it('gives no bonus at all for an edge kind the weight table does not model', async () => {
    const svc = new KnowledgeGraphService({} as never);
    const bonus = (
      svc as unknown as {
        selectionEdgeBonus: (e: Edge, ids: Set<string>) => number;
      }
    ).selectionEdgeBonus.bind(svc);
    const promiscuous = {
      targetId: 'ka_conv_anchor',
      type: 'related',
      weight: 1,
      createdAt: NOW,
    } as unknown as Edge;
    expect(bonus(promiscuous, new Set(['ka_conv_anchor']))).toBe(0);
  });

  it('gives no bonus for an edge whose target was not selected', async () => {
    const svc = new KnowledgeGraphService({} as never);
    const bonus = (
      svc as unknown as {
        selectionEdgeBonus: (e: Edge, ids: Set<string>) => number;
      }
    ).selectionEdgeBonus.bind(svc);
    const edge = {
      targetId: 'ka_conv_anchor',
      type: 'resolved',
      weight: 0.5,
      createdAt: NOW,
    } as Edge;
    expect(bonus(edge, new Set())).toBe(0);
  });
});

describe('the compaction-restore path is budgeted by the same rule', () => {
  /**
   * The fourth site that priced a block it did not render. It matters more than
   * its traffic suggests: this is the surface that re-serves context after a
   * host compacted a session away, and its own comment notes it is "the one path
   * whose failure the user cannot see". An overrun here silently pushes a rule
   * out of a window the agent has no other way to recover.
   *
   * It also gets the one improvement the ranked path cannot have: the real
   * ordinals already exist, so the block is priced with them instead of
   * reserving `[#99]` per atom.
   */
  const SERVED = [
    atom(
      'ka_conv_pin',
      'Always cite the migration ticket number in the PR body.',
      {
        alwaysInject: true,
      }
    ),
    atom(
      'ka_conv_a',
      'Never run `prisma migrate dev` here; hand-author the SQL migration.'
    ),
    atom(
      'ka_run_c',
      'Adding the schema index cut the prisma migration query to 40ms.',
      {
        type: 'run-outcome',
      }
    ),
    atom(
      'ka_conv_slack',
      'Prisma migration reviews happen in #eng-db before the schema lands.',
      {
        connector: true,
      }
    ),
  ];
  const IDS = SERVED.map((a) => a.id);
  const ORDINALS = [1, 2, 3, 4];

  it('never renders more chars than charBudget, swept across the range', async () => {
    const overruns: string[] = [];
    for (let budget = 400; budget <= 2400; budget += 5) {
      const result = await restore(SERVED, IDS, ORDINALS, budget);
      if (result.block.length > budget) {
        overruns.push(
          `budget=${budget} rendered=${result.block.length} over=${result.block.length - budget}`
        );
      }
    }
    expect(overruns).toEqual([]);
  }, 60000);

  it('restores the numbers the session already saw', async () => {
    const result = await restore(SERVED, IDS, ORDINALS, 2000);
    expect(result.atomIds.length).toBeGreaterThanOrEqual(3);
    expect(result.block).toContain('[#2]');
  });
});
