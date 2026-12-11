/**
 * On-demand search over the graph: the space and workspace searches with both
 * arms and the kill switch, path anchors, the dedup and corroboration helpers,
 * open disputes and principal resolution. Real folder store, real Postgres.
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

import { cosineSimilarity, embedText } from '@harbor/ai';
import {
  ConflictDetector,
  ConflictEntityType,
  ConflictResolution,
  ContextScopeLevel,
  ConventionCategory,
  ConventionStatus,
  RecommendationStatus,
} from '@prisma/client';

import { systemPrincipal, type RecallPrincipal } from '@/lib/kg/atom-acl';
import { prisma } from '@/lib/utils/db';
import { queryEmbedCache } from '@/services/knowledge-graph/config';

import {
  addRule,
  addRun,
  makeKgHarness,
  type KgHarness,
} from './kg-test-harness';

const embedOne = embedText as jest.Mock;
const cosine = cosineSimilarity as jest.Mock;

let h: KgHarness;
const SYSTEM = systemPrincipal('test');

beforeEach(async () => {
  embedOne.mockReset().mockResolvedValue([]);
  cosine.mockReset().mockReturnValue(0);
  queryEmbedCache.clear();
  h = await makeKgHarness('search');
});

afterEach(async () => {
  delete process.env.KG_SEMANTIC_RETRIEVAL_ENABLED;
  await h.cleanup();
});

describe('searchWorkspace', () => {
  it('finds a rule by its words, filters by tag and space, and reports the corpus', async () => {
    await addRule(
      h,
      'pg',
      'Use Postgres advisory locks for the migration runner'
    );
    await addRule(h, 'css', 'Prefer CSS grid for page layout');
    await addRule(h, 'local', 'Postgres pool size is twenty in the api', {
      spaceId: h.spaceId,
    });

    const all = await h.kg.searchWorkspace({
      workspaceId: h.workspaceId,
      query: 'postgres advisory locks',
      principal: SYSTEM,
      withAtomMeta: true,
      rng: () => 0.5,
    });
    expect(all.results[0].id).toBe('ka_conv_pg');
    expect(all.results[0].atomMeta).toBeDefined();
    expect(all.matchedBy).toBeDefined();

    const inOther = await h.kg.searchWorkspace({
      workspaceId: h.workspaceId,
      query: 'postgres pool size',
      scopeSpaceId: h.otherSpaceId,
      principal: SYSTEM,
    });
    expect(inOther.results.map((result) => result.id)).not.toContain(
      'ka_conv_local'
    );
    const inSpace = await h.kg.searchWorkspace({
      workspaceId: h.workspaceId,
      query: 'postgres pool size',
      scopeSpaceIds: [h.spaceId],
      principal: SYSTEM,
    });
    expect(inSpace.results.map((result) => result.id)).toContain(
      'ka_conv_local'
    );

    const tagged = await h.kg.searchWorkspace({
      workspaceId: h.workspaceId,
      query: 'postgres advisory locks',
      tags: ['nonexistent-tag'],
      principal: SYSTEM,
    });
    expect(tagged.results).toEqual([]);

    // Served again from the cached index.
    const again = await h.kg.searchWorkspace({
      workspaceId: h.workspaceId,
      query: 'css grid layout',
      principal: SYSTEM,
    });
    expect(again.results[0]?.id).toBe('ka_conv_css');
  });

  it('ranks raw BM25 with the semantic kill switch', async () => {
    process.env.KG_SEMANTIC_RETRIEVAL_ENABLED = 'false';
    await addRule(h, 'k1', 'Run eslint with the max warnings flag in CI');
    const result = await h.kg.searchWorkspace({
      workspaceId: h.workspaceId,
      query: 'eslint max warnings',
      principal: SYSTEM,
      limit: 1,
    });
    expect(result.results.map((r) => r.id)).toEqual(['ka_conv_k1']);
    expect(result.results[0].score).toBeGreaterThan(1);
  });

  it('adds a rule close in meaning that shares no words', async () => {
    embedOne.mockResolvedValue([1, 0]);
    await addRule(h, 'sem', 'Never push straight to master');
    cosine.mockReturnValue(0.95);
    const result = await h.kg.searchWorkspace({
      workspaceId: h.workspaceId,
      query: 'skipping code review on the main branch',
      principal: SYSTEM,
    });
    expect(result.results.map((r) => r.id)).toEqual(['ka_conv_sem']);
  });

  it('is empty for a workspace with no graph, or nothing in scope', async () => {
    const none = await h.kg.searchWorkspace({
      workspaceId: h.workspaceId,
      query: 'anything',
      principal: SYSTEM,
    });
    expect(none.results).toEqual([]);
    await addRule(h, 'only-space', 'Space only rule about queues', {
      spaceId: h.spaceId,
    });
    const scoped = await h.kg.searchWorkspace({
      workspaceId: h.workspaceId,
      query: 'queues',
      scopeSpaceId: h.otherSpaceId,
      principal: SYSTEM,
    });
    expect(scoped.corpusSize).toBe(0);
  });
});

describe('searchSpace', () => {
  it('finds a run outcome in the space and skips low-trust and tag-mismatched atoms', async () => {
    await addRun(h, 's1', 'Fixed the flaky websocket reconnect test', [
      'src/ws.ts',
    ]);
    await addRun(h, 's2', 'Tuned the redis eviction policy', [
      'infra/redis.conf',
    ]);
    const found = await h.kg.searchSpace({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      query: 'websocket reconnect',
      principal: SYSTEM,
      withAtomMeta: true,
      rng: () => 0.5,
    });
    expect(found.results[0].id).toBe('ka_run_s1');
    expect(found.corpusSize).toBe(2);

    process.env.KG_SEMANTIC_RETRIEVAL_ENABLED = 'false';
    const lexical = await h.kg.searchSpace({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      query: 'redis eviction',
      tags: ['no-such-tag'],
      principal: SYSTEM,
    });
    expect(lexical.results).toEqual([]);
  });

  it('adds a semantic match in the space', async () => {
    embedOne.mockResolvedValue([0, 1]);
    await addRun(h, 's3', 'Shipped the billing export to the warehouse', [
      'etl.py',
    ]);
    cosine.mockReturnValue(0.9);
    const result = await h.kg.searchSpace({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      query: 'invoices pipeline',
      principal: SYSTEM,
    });
    expect(result.results.map((r) => r.id)).toEqual(['ka_run_s3']);
  });

  it('is empty for a space with no graph', async () => {
    const result = await h.kg.searchSpace({
      workspaceId: h.workspaceId,
      spaceId: h.otherSpaceId,
      query: 'anything',
      principal: SYSTEM,
    });
    expect(result.results).toEqual([]);
  });
});

describe('findPathAnchoredAtoms', () => {
  it('returns the rules whose anchors name a changed file', async () => {
    await addRule(
      h,
      'anch',
      'Never edit src/generated/client.ts by hand; regenerate it'
    );
    await addRule(h, 'plain', 'Write tests before code');
    const found = await h.kg.findPathAnchoredAtoms({
      workspaceId: h.workspaceId,
      paths: ['src/generated/client.ts', 'README.md'],
      scopeSpaceIds: [],
      principal: SYSTEM,
    });
    expect(found.map((item) => item.result.id)).toEqual(['ka_conv_anch']);
    expect(found[0].paths).toEqual(['src/generated/client.ts']);
    expect(
      await h.kg.findPathAnchoredAtoms({
        workspaceId: h.workspaceId,
        paths: [],
        scopeSpaceIds: [],
        principal: SYSTEM,
      })
    ).toEqual([]);
    expect(
      await h.kg.findPathAnchoredAtoms({
        workspaceId: 'ws-without-graph',
        paths: ['a.ts'],
        scopeSpaceIds: [],
        principal: SYSTEM,
      })
    ).toEqual([]);
  });
});

describe('dedup and corroboration helpers', () => {
  async function rule(body: string, status: ConventionStatus): Promise<string> {
    const row = await prisma.convention.create({
      data: {
        body,
        status,
        category: ConventionCategory.WORKFLOW,
        scopeLevel: ContextScopeLevel.WORKSPACE,
        workspaceId: h.workspaceId,
        createdById: h.userId,
      },
    });
    return row.id;
  }

  it('finds live and draft rules that restate a body', async () => {
    const live = await rule(
      'Always squash commits before merging a pull request',
      ConventionStatus.ACTIVE
    );
    await rule('Rotate secrets every ninety days', ConventionStatus.DRAFT);
    await rule('Squash commits before merging', ConventionStatus.ARCHIVED);
    const similar = await h.kg.findSimilarConventions({
      prisma,
      workspaceId: h.workspaceId,
      body: 'squash commits before merging pull requests',
    });
    expect(similar.map((s) => s.id)).toEqual([live]);
    expect(
      await h.kg.findSimilarConventions({
        prisma,
        workspaceId: h.workspaceId,
        body: '  ',
      })
    ).toEqual([]);
    expect(
      await h.kg.findSimilarConventions({
        prisma,
        workspaceId: h.workspaceId,
        body: 'zzzz qqqq',
        mode: 'emergence',
      })
    ).toEqual([]);
    expect(
      await h.kg.findSimilarConventions({
        prisma,
        workspaceId: 'ws-none',
        body: 'x',
      })
    ).toEqual([]);
  });

  it('finds staged conventions that say the same thing, excluding the seed', async () => {
    const make = async (content: string, extra: { discarded?: boolean } = {}) =>
      prisma.stagedMemoryChunk.create({
        data: {
          workspaceId: h.workspaceId,
          sourceSessionId: 'sess',
          scope: 'project',
          fileName: 'x.md',
          content,
          kind: 'CONVENTION',
          expiresAt: new Date(Date.now() + 86_400_000),
          discardedAt: extra.discarded ? new Date() : null,
        },
      });
    const seed = await make('Run database migrations before deploying the api');
    const twin = await make(
      'Always run the database migrations before you deploy'
    );
    await make('Run database migrations before deploying', { discarded: true });
    await make('Use tabs in makefiles');

    const matches = await h.kg.findSimilarStagedConventions({
      prisma,
      workspaceId: h.workspaceId,
      content: 'run database migrations before deploying',
      excludeId: seed.id,
    });
    expect(matches.map((m) => m.id)).toEqual([twin.id]);
    expect(
      await h.kg.findSimilarStagedConventions({
        prisma,
        workspaceId: h.workspaceId,
        content: '',
      })
    ).toEqual([]);
    expect(
      await h.kg.findSimilarStagedConventions({
        prisma,
        workspaceId: 'ws-none',
        content: 'anything',
      })
    ).toEqual([]);
  });

  it('finds recent run outcomes that corroborate a claim', async () => {
    await addRun(
      h,
      'c1',
      'Migrated the auth service to the new session store',
      ['src/auth/session.ts']
    );
    await addRule(h, 'not-a-run', 'Session store rules live in the workspace');
    const matches = await h.kg.findCorroboratingTaskAtoms({
      workspaceId: h.workspaceId,
      content: 'auth session store migration',
    });
    expect(matches.map((m) => m.id)).toEqual(['ka_run_c1']);
    expect(
      await h.kg.findCorroboratingTaskAtoms({
        workspaceId: h.workspaceId,
        content: 'auth session store migration',
        windowDays: -1,
      })
    ).toEqual([]);
    expect(
      await h.kg.findCorroboratingTaskAtoms({
        workspaceId: h.workspaceId,
        content: ' ',
      })
    ).toEqual([]);
  });
});

describe('readOpenDisputes', () => {
  async function liveRule(
    body: string,
    spaceId: string | null = null
  ): Promise<string> {
    const row = await prisma.convention.create({
      data: {
        body,
        status: ConventionStatus.ACTIVE,
        category: ConventionCategory.WORKFLOW,
        scopeLevel: spaceId
          ? ContextScopeLevel.PROJECT
          : ContextScopeLevel.WORKSPACE,
        spaceId,
        workspaceId: h.workspaceId,
        createdById: h.userId,
      },
    });
    return row.id;
  }

  async function dispute(
    incumbentId: string,
    challenger: { challengerId?: string; challengerRecommendationId?: string },
    detector: ConflictDetector = ConflictDetector.HUMAN,
    entityType: ConflictEntityType = ConflictEntityType.CONVENTION,
    detectedAt: Date = new Date()
  ): Promise<void> {
    await prisma.atomConflict.create({
      data: {
        workspaceId: h.workspaceId,
        incumbentId,
        ...challenger,
        entityType,
        scopeLevel: ContextScopeLevel.WORKSPACE,
        detector,
        resolution: ConflictResolution.ROUTED,
        detectedAt,
      },
    });
  }

  it('quotes a visible challenger, hides one in an unread space and marks agent flags', async () => {
    const incumbent = await liveRule('Deploy on Fridays');
    const challenger = await liveRule('Never deploy on Fridays');
    const privateChallenger = await liveRule(
      'Deploy only on Tuesdays',
      h.otherSpaceId
    );
    const rec = await prisma.recommendation.create({
      data: {
        workspaceId: h.workspaceId,
        body: 'Deploy only after the freeze lifts',
        status: RecommendationStatus.PENDING,
      },
    });
    const otherIncumbent = await liveRule('Ship weekly');
    const agentOnly = await liveRule('Ship daily');

    await dispute(
      incumbent,
      { challengerId: privateChallenger },
      ConflictDetector.HUMAN,
      ConflictEntityType.CONVENTION,
      new Date(Date.now() - 3000)
    );
    await dispute(
      incumbent,
      { challengerId: challenger },
      ConflictDetector.HUMAN,
      ConflictEntityType.CONVENTION,
      new Date(Date.now() - 2000)
    );
    await dispute(
      otherIncumbent,
      { challengerRecommendationId: rec.id },
      ConflictDetector.AGENT
    );
    await dispute(
      agentOnly,
      { challengerId: challenger },
      ConflictDetector.AGENT
    );
    await dispute(
      agentOnly,
      { challengerId: challenger },
      ConflictDetector.AGENT
    );
    await dispute(
      'fact-1',
      { challengerId: challenger },
      ConflictDetector.HUMAN,
      ConflictEntityType.FACT
    );
    await dispute('gone', { challengerId: 'no-such-rule' });

    const reader: RecallPrincipal = {
      kind: 'user',
      audience: 'model',
      userId: h.userId,
      workspaceIds: [h.workspaceId],
      spaceIds: [h.spaceId],
    };
    const disputes = await h.kg.readOpenDisputes(h.workspaceId, reader, []);
    expect(disputes.get(`ka_conv_${incumbent}`)).toEqual({
      since: expect.any(String),
      body: 'Never deploy on Fridays',
    });
    expect(disputes.get(`ka_conv_${otherIncumbent}`)).toEqual({
      since: expect.any(String),
      byAgent: true,
    });
    expect(disputes.get(`ka_conv_${agentOnly}`)).toEqual({
      since: expect.any(String),
      byAgent: true,
    });
    expect(disputes.get('ka_tmem_fact-1')?.body).toBe(
      'Never deploy on Fridays'
    );
    expect(disputes.has('ka_conv_gone')).toBe(false);

    // A served space counts as seen; the system sees every space.
    const served = await h.kg.readOpenDisputes(h.workspaceId, reader, [
      h.otherSpaceId,
    ]);
    expect(served.get(`ka_conv_${incumbent}`)?.body).toBe(
      'Deploy only on Tuesdays'
    );
    const system = await h.kg.readOpenDisputes(h.workspaceId, SYSTEM, []);
    expect(system.get(`ka_conv_${incumbent}`)?.body).toBe(
      'Deploy only on Tuesdays'
    );
  });

  it('is empty with no open conflicts', async () => {
    expect((await h.kg.readOpenDisputes(h.workspaceId, SYSTEM, [])).size).toBe(
      0
    );
  });
});

describe('principals', () => {
  it('resolves a user to their workspaces and spaces, and no user to anonymous', async () => {
    const principal = await h.kg.resolveTransportPrincipal({
      userId: h.userId,
      audience: 'model',
    });
    expect(principal).toMatchObject({ kind: 'user', userId: h.userId });
    const anonymous = await h.kg.resolveTransportPrincipal({
      audience: 'human',
    });
    expect(anonymous).toMatchObject({ kind: 'user', userId: '', spaceIds: [] });
    const redacted = h.kg.redactForPrincipal([], anonymous);
    expect(redacted).toEqual({ atoms: [], redactedCount: 0 });
  });
});
