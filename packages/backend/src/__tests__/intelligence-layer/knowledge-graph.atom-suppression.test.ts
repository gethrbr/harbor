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
import {
  MIN_CORPUS_OBSERVATIONS,
  resetAtomSuppressionCache,
} from '@/services/citation-prior.service';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';

import {
  groupObservations,
  type ObservationRow,
} from '../fixtures/citation-observation-groupby';

const NOW = new Date('2026-10-12T00:00:00.000Z').toISOString();
const WS = 'ws_suppress';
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

const PARASITE = 'ka_conv_reset';

const CONVENTIONS = [
  makeConvention(
    'ka_conv_migrate',
    'Always create a prisma migration file for every schema change; never db push in development.',
    ['prisma', 'migration', 'schema', 'database', 'scope:workspace']
  ),
  makeConvention(
    PARASITE,
    'Never run prisma migrate reset on the development database, it wipes every row.',
    ['prisma', 'migration', 'database', 'scope:workspace']
  ),
  makeConvention(
    'ka_conv_naming',
    'Name a prisma migration for what it does to the schema, e.g. add_user_avatar_field.',
    ['prisma', 'migration', 'schema', 'scope:workspace']
  ),
];

/**
 * A workspace past `MIN_CORPUS_OBSERVATIONS` citing at ~50%, and the parasite
 * served ten times and cited never: under half the base rate, so it is fitted.
 * The other two conventions have no record of their own and stay.
 */
function observationRows(): Array<{
  atomId: string;
  cited: boolean;
  alwaysOn: boolean;
}> {
  const rows = [];
  for (let i = 0; i < MIN_CORPUS_OBSERVATIONS; i++) {
    rows.push({
      atomId: `elsewhere_${i % 20}`,
      cited: i % 2 === 0,
      alwaysOn: false,
    });
  }
  for (let i = 0; i < 10; i++) {
    rows.push({ atomId: PARASITE, cited: false, alwaysOn: false });
  }
  return rows;
}

function observationClient(rows: ObservationRow[] | Error) {
  return {
    citationObservation: {
      groupBy:
        rows instanceof Error
          ? jest.fn().mockRejectedValue(rows)
          : jest
              .fn()
              .mockImplementation((args: { where: { alwaysOn?: boolean } }) =>
                Promise.resolve(groupObservations(rows, args.where))
              ),
    },
  };
}

/** A service whose OWN client is `ownPrisma`, the way production builds one. */
function makeService(ownPrisma: unknown): KnowledgeGraphService {
  const manifest: WorkspaceKnowledgeManifest = {
    schemaVersion: KG_SCHEMA_VERSION,
    workspaceId: WS,
    updatedAt: NOW,
    atoms: CONVENTIONS as WorkspaceManifestEntry[],
  };
  const s3 = createFakeStore({
    [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(manifest),
  });
  const service = new KnowledgeGraphService(s3 as never);
  (service as unknown as { prisma: unknown }).prisma = ownPrisma;
  return service;
}

const build = (service: KnowledgeGraphService, callerPrisma?: unknown) =>
  service.buildContextForRun({
    principal: systemPrincipal('kg-unit-test'),
    workspaceId: WS,
    spaceId: null,
    queryHint: QUERY,
    charBudget: CONTEXT_DEFAULT_CHAR_BUDGET,
    ...(callerPrisma ? { prisma: callerPrisma as never } : {}),
  });

const suppressedCounts = (): number =>
  (counter as jest.Mock).mock.calls.filter(
    ([name]) => name === 'kg.inject.atom_suppressed'
  ).length;

describe('usage-earned suppression', () => {
  const savedSwitch = process.env.KG_ATOM_SUPPRESSION;

  beforeEach(() => {
    resetAtomSuppressionCache();
    jest.clearAllMocks();
    delete process.env.KG_ATOM_SUPPRESSION;
  });
  afterAll(() => {
    if (savedSwitch === undefined) delete process.env.KG_ATOM_SUPPRESSION;
    else process.env.KG_ATOM_SUPPRESSION = savedSwitch;
  });

  it('is a fair test: the parasite is served when nothing is fitted', async () => {
    const result = await build(makeService(observationClient([])));
    expect(result.atomIds).toContain(PARASITE);
  });

  // MUTATION: key the step on the caller's `prisma` alone again and it goes red.
  it('drops a fitted atom with no caller client, using the service’s own client', async () => {
    const own = observationClient(observationRows());

    const result = await build(makeService(own));

    expect(own.citationObservation.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: WS, alwaysOn: false } })
    );
    expect(result.atomIds).not.toContain(PARASITE);
    expect(result.atomIds).toEqual(
      expect.arrayContaining(['ka_conv_migrate', 'ka_conv_naming'])
    );
    expect(suppressedCounts()).toBe(1);
  });

  it('reads the caller’s client when one is passed, as the offline scripts do', async () => {
    const own = observationClient([]);
    const caller = observationClient(observationRows());

    const result = await build(makeService(own), caller);

    expect(caller.citationObservation.groupBy).toHaveBeenCalled();
    expect(own.citationObservation.groupBy).not.toHaveBeenCalled();
    expect(result.atomIds).not.toContain(PARASITE);
  });

  it('serves everything with the kill switch off', async () => {
    process.env.KG_ATOM_SUPPRESSION = 'off';
    const own = observationClient(observationRows());

    const result = await build(makeService(own));

    expect(own.citationObservation.groupBy).not.toHaveBeenCalled();
    expect(result.atomIds).toContain(PARASITE);
  });

  it('fails open when the observation read throws', async () => {
    const result = await build(
      makeService(observationClient(new Error('connection reset')))
    );
    expect(result.atomIds).toContain(PARASITE);
    expect(suppressedCounts()).toBe(0);
  });
});
