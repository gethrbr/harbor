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

const WS = 'ws_k7';
const PROJ = 'proj_k7';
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

function makeConvention(
  id: string,
  body: string,
  confidence = 0.8,
  contentTags: string[] = ['code']
): ConventionManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    type: 'convention',
    id,
    conventionId: id.replace('ka_conv_', ''),
    workspaceId: WS,
    tags: [...contentTags, 'scope:workspace'],
    body,
    confidence,
    reverted: false,
    edges: [],
    created: NOW_ISO,
    lastAccessedAt: NOW_ISO,
    storeKey: KG_STORE_PATHS.workspaceAtom(WS, id),
  };
}

function makeRunOutcome(id: string, body: string): ManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    type: 'run-outcome',
    id,
    workspaceId: WS,
    spaceId: PROJ,
    agentRunId: `run_${id}`,
    issueId: `issue_${id}`,
    tags: ['misc'],
    body,
    confidence: 0.9,
    reverted: false,
    edges: [],
    created: NOW_ISO,
    lastAccessedAt: NOW_ISO,
    storeKey: KG_STORE_PATHS.atom(WS, PROJ, id),
  } as ManifestEntry;
}

function fillerConventions(): ConventionManifestEntry[] {
  const topics = [
    'kubernetes helm chart deployment pipeline cluster pod rollout',
    'ledger accounting journal invoice payment webhook plan refund',
    'analytics posthog funnel event dashboard cohort retention metric',
    'docker container image registry build cache layer multistage',
    'graphql resolver mutation federation gateway apollo persisted',
    'redis cache eviction ttl pubsub queue worker job backoff',
    'sentry crash error monitoring breadcrumb release sourcemap dsn',
    'oauth google calendar webhook integration sync token refresh',
  ];
  return topics.map((body, i) =>
    makeConvention(`ka_conv_filler_${i}`, `${body} ${body}`, 0.8, ['infra'])
  );
}

const PRISMA_CONV = makeConvention(
  'ka_conv_prisma',
  'Always hand-author a Prisma migration file for every schema change. ' +
    'prisma migration schema migrate column index database',
  0.8,
  ['code']
);
const CSS_CONV = makeConvention(
  'ka_conv_css',
  'Use Tailwind utility classes for styling; never write raw CSS. tailwind ' +
    'utility class styling component font spacing variant',
  0.95,
  ['style']
);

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

describe('the no-space build ranks workspace rules by query (not topic-blind confidence)', () => {
  it('surfaces the prisma convention (not the higher-confidence CSS one) on a prisma query', async () => {
    const kg = setup([PRISMA_CONV, CSS_CONV, ...fillerConventions()], []);

    const result = await kg.buildContextForRun({
      principal: systemPrincipal('kg-unit-test'),
      workspaceId: WS,
      spaceId: null,
      queryHint:
        'how do I add a prisma migration file for a schema change in development',
      charBudget: 4000,
    });

    expect(result.atomIds[0]).toBe('ka_conv_prisma');
    expect(result.atomIds).not.toContain('ka_conv_css');
  });

  it('surfaces the CSS convention on a styling query (same corpus, query drives the pick)', async () => {
    const kg = setup([PRISMA_CONV, CSS_CONV, ...fillerConventions()], []);

    const result = await kg.buildContextForRun({
      principal: systemPrincipal('kg-unit-test'),
      workspaceId: WS,
      spaceId: null,
      queryHint:
        'how should I style this component with tailwind utility classes',
      charBudget: 4000,
    });

    // Flip the query → the OTHER convention wins. Proves the no-space path is
    // genuinely query-driven, not a fixed confidence ordering.
    expect(result.atomIds[0]).toBe('ka_conv_css');
    expect(result.atomIds).not.toContain('ka_conv_prisma');
  });

  it('injects NOTHING for an off-topic message (the coverage floor admits nothing)', async () => {
    const kg = setup([PRISMA_CONV, CSS_CONV, ...fillerConventions()], []);

    const result = await kg.buildContextForRun({
      principal: systemPrincipal('kg-unit-test'),
      workspaceId: WS,
      spaceId: null,
      queryHint: 'negotiate the office lease and book the holiday party venue',
      charBudget: 4000,
    });

    expect(result.atomIds).toEqual([]);
    expect(result.block).toBe('');
  });

  it('injects NOTHING for a meta-question (the session-13 anchor addendum)', async () => {
    const kg = setup([PRISMA_CONV, CSS_CONV, ...fillerConventions()], []);

    const result = await kg.buildContextForRun({
      principal: systemPrincipal('kg-unit-test'),
      workspaceId: WS,
      spaceId: null,
      queryHint: 'what is this rules injected',
      charBudget: 4000,
    });

    expect(result.atomIds).toEqual([]);
  });

  it('does NOT load space episodic atoms on a no-space build', async () => {
    const projAtom = makeRunOutcome(
      'ka_proj_prisma_run',
      'Fixed the prisma migration deadlock in the schema reconciliation job ' +
        'prisma migration schema migrate database column'
    );
    const kg = setup([PRISMA_CONV, ...fillerConventions()], [projAtom]);

    const result = await kg.buildContextForRun({
      principal: systemPrincipal('kg-unit-test'),
      workspaceId: WS,
      spaceId: null,
      queryHint: 'prisma migration schema change in development',
      charBudget: 4000,
    });

    expect(result.atomIds).not.toContain('ka_proj_prisma_run');
    expect(result.atomIds).toContain('ka_conv_prisma');
  });

  it('the SAME space atom DOES inject when a space resolves (proves the null path is the gate)', async () => {
    const projAtom = makeRunOutcome(
      'ka_proj_prisma_run',
      'Fixed the prisma migration deadlock in the schema reconciliation job ' +
        'prisma migration schema migrate database column'
    );
    const kg = setup([PRISMA_CONV, ...fillerConventions()], [projAtom]);

    const result = await kg.buildContextForRun({
      principal: systemPrincipal('kg-unit-test'),
      workspaceId: WS,
      spaceId: PROJ,
      queryHint: 'prisma migration schema change in development',
      charBudget: 4000,
    });

    expect(result.atomIds).toContain('ka_proj_prisma_run');
  });
});
