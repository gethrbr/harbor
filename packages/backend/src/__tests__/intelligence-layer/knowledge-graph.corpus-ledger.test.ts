const prismaMock = {
  convention: { findMany: jest.fn() },
  skill: { findMany: jest.fn() },
  fact: { findMany: jest.fn() },
  kgAtom: {
    findMany: jest.fn(async () => []),
    upsert: jest.fn(async (args: unknown) => args),
    updateMany: jest.fn(async () => ({ count: 0 })),
  },
  kGEvent: { createMany: jest.fn(async () => ({ count: 0 })) },
  atomRetirement: {
    findMany: jest.fn(async (): Promise<{ atomId: string }[]> => []),
    upsert: jest.fn(async (args: unknown) => args),
  },
  atomRetirementEvent: { create: jest.fn(async (args: unknown) => args) },
  $transaction: jest.fn(async (ops: Array<Promise<unknown>>) =>
    Promise.all(ops)
  ),
};

jest.mock('@/lib/utils/db', () => ({ prisma: prismaMock }));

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

jest.mock('@harbor/ai', () => ({
  // Spread the shared manual mock (jest.config maps this specifier to it) so a
  // constant added there never has to be re-listed in every inline factory.
  ...jest.requireActual('@harbor/ai'),
  embedText: jest.fn(async () => []),
  embedTexts: jest.fn(async () => []),
  cosineSimilarity: jest.fn(() => 0),
}));

import {
  causeForWriterType,
  diffLiveMembership,
  normalizeLedgerCause,
  recordCorpusLedger,
} from '@/lib/kg/corpus-ledger';
import {
  KG_SCHEMA_VERSION,
  KG_STORE_PATHS,
  type WorkspaceKnowledgeManifest,
  type WorkspaceManifestEntry,
} from '@/lib/types/knowledge-graph';
import logger from '@/lib/utils/logger';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';
import {
  STORED_FACT_REVOKE_WRITER,
  STORED_MIRROR_HEAL_WRITER,
} from '@/lib/kg/stored-values';

const WS = 'ws_ledger';
const NOW = new Date('2026-08-12T00:00:00.000Z');

interface LedgerRow {
  type: string;
  atomId: string;
  workspaceId: string;
  spaceId: string | null;
  metadata: { cause: string; writerType: string };
}

/** Every ledger row written since the last `clearMocks`, flattened. */
function ledgerRows(): LedgerRow[] {
  return prismaMock.kGEvent.createMany.mock.calls.flatMap(
    (call) => ((call as unknown[])[0] as { data: LedgerRow[] }).data
  );
}

function createFakeStore(seed: Record<string, string>): {
  s3: unknown;
  store: Map<string, { body: string; etag: string }>;
} {
  const store = new Map<string, { body: string; etag: string }>();
  for (const [key, body] of Object.entries(seed)) {
    store.set(key, { body, etag: `etag-${store.size}` });
  }
  let etagCounter = store.size;
  const s3 = {
    async getObjectWithEtag(key: string) {
      const rec = store.get(key);
      return rec
        ? { body: Buffer.from(rec.body, 'utf-8'), etag: rec.etag }
        : null;
    },
    async putObjectConditional(params: { key: string; body: string }) {
      const etag = `etag-${++etagCounter}`;
      store.set(params.key, { body: params.body, etag });
      return { etag };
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
  return { s3, store };
}

function convAtom(
  id: string,
  opts: { reverted?: boolean; capArchivedAt?: string } = {}
): WorkspaceManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    type: 'convention',
    id: `ka_conv_${id}`,
    workspaceId: WS,
    conventionId: id,
    kind: null,
    tags: ['scope:workspace'],
    body: `rule ${id}`,
    confidence: 0.85,
    reverted: opts.reverted ?? false,
    ...(opts.capArchivedAt ? { capArchivedAt: opts.capArchivedAt } : {}),
    edges: [],
    created: NOW.toISOString(),
    lastAccessedAt: NOW.toISOString(),
    storeKey: KG_STORE_PATHS.workspaceAtom(WS, `ka_conv_${id}`),
  } as unknown as WorkspaceManifestEntry;
}

function setup(atoms: WorkspaceManifestEntry[]): KnowledgeGraphService {
  const manifest: WorkspaceKnowledgeManifest = {
    schemaVersion: KG_SCHEMA_VERSION,
    workspaceId: WS,
    updatedAt: NOW.toISOString(),
    atoms,
  };
  const { s3 } = createFakeStore({
    [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(manifest),
  });
  return new KnowledgeGraphService(s3 as never);
}

beforeEach(() => {
  jest.clearAllMocks();
  prismaMock.kgAtom.findMany.mockResolvedValue([]);
  prismaMock.kGEvent.createMany.mockResolvedValue({ count: 0 });
});

describe('diffLiveMembership: the unit of the ledger', () => {
  it('reads a splice as a retirement', () => {
    const delta = diffLiveMembership(
      [convAtom('a'), convAtom('b')],
      [convAtom('a')]
    );
    expect(delta.retiredIds).toEqual(['ka_conv_b']);
    expect(delta.admittedIds).toEqual([]);
  });

  it('reads an IN-PLACE revert as a retirement: the shape the cap and retention use', () => {
    const delta = diffLiveMembership(
      [convAtom('a')],
      [convAtom('a', { reverted: true, capArchivedAt: NOW.toISOString() })]
    );
    expect(delta.retiredIds).toEqual(['ka_conv_a']);
  });

  // The mirror of it: both bidirectional sweeps put atoms BACK, and a net corpus
  // number that counted the archive but not the restore drifts down forever.
  it('reads a restore as an admission', () => {
    const delta = diffLiveMembership(
      [convAtom('a', { reverted: true })],
      [convAtom('a')]
    );
    expect(delta.admittedIds).toEqual(['ka_conv_a']);
    expect(delta.retiredIds).toEqual([]);
  });

  it('says nothing about an atom that was already out of recall on both sides', () => {
    const delta = diffLiveMembership(
      [convAtom('a', { reverted: true })],
      [convAtom('a', { reverted: true })]
    );
    expect(delta).toEqual({ admittedIds: [], retiredIds: [] });
  });

  // An edit, a re-tag, a reinforcement, an outbox retry's force-upsert: all
  // writes, none of them movement.
  it('says nothing when an atom is merely rewritten', () => {
    const delta = diffLiveMembership([convAtom('a')], [convAtom('a')]);
    expect(delta).toEqual({ admittedIds: [], retiredIds: [] });
  });
});

describe('causeForWriterType: a cause is never invented', () => {
  it('names the automatic passes on the retire side', () => {
    expect(causeForWriterType('cap-sweep', 'retire')).toBe('cap');
    expect(causeForWriterType('retention-sweep', 'retire')).toBe('retention');
    expect(causeForWriterType('decay', 'retire')).toBe('decay');
    expect(causeForWriterType(STORED_MIRROR_HEAL_WRITER, 'retire')).toBe(
      'mirror-heal'
    );
  });

  it('refuses to guess for the revoke family', () => {
    for (const writer of [
      'convention-revoke',
      'skill-revoke',
      STORED_FACT_REVOKE_WRITER,
      'memory-chunk-revoke',
    ]) {
      expect(causeForWriterType(writer, 'retire')).toBe('unspecified');
    }
  });

  it('reads the bidirectional sweeps as restores on the admit side', () => {
    expect(causeForWriterType('cap-sweep', 'admit')).toBe('restored');
    expect(causeForWriterType('retention-sweep', 'admit')).toBe('restored');
    expect(causeForWriterType('convention-upsert', 'admit')).toBe('authored');
  });

  // The outbox spreads a stored JSON payload into the revoke methods with no
  // schema in between; an unknown cause must not reach the ledger as one, or the
  // by-cause split stops adding up to the total.
  it('coerces an unknown cause rather than storing it', () => {
    expect(normalizeLedgerCause('cap')).toBe('cap');
    expect(normalizeLedgerCause('nonsense')).toBe('unspecified');
    expect(normalizeLedgerCause(undefined)).toBe('unspecified');
  });
});

describe('recordCorpusLedger', () => {
  it('writes one row per atom, per direction, carrying the cause', async () => {
    await recordCorpusLedger({
      db: prismaMock as never,
      workspaceId: WS,
      spaceId: null,
      delta: { admittedIds: ['ka_conv_a'], retiredIds: ['ka_conv_b'] },
      ledger: { writerType: 'cap-sweep' },
    });
    const rows = ledgerRows();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.type === 'ADMITTED')!.metadata.cause).toBe(
      'restored'
    );
    expect(rows.find((r) => r.type === 'RETIRED')!.metadata.cause).toBe('cap');
  });

  it('writes nothing when nothing moved', async () => {
    await recordCorpusLedger({
      db: prismaMock as never,
      workspaceId: WS,
      spaceId: null,
      delta: { admittedIds: [], retiredIds: [] },
      ledger: { writerType: 'convention-upsert' },
    });
    expect(prismaMock.kGEvent.createMany).not.toHaveBeenCalled();
  });

  it('swallows its own failure: the atom write has already committed', async () => {
    prismaMock.kGEvent.createMany.mockRejectedValueOnce(
      new Error('FK violation: workspaces')
    );
    await expect(
      recordCorpusLedger({
        db: prismaMock as never,
        workspaceId: WS,
        spaceId: null,
        delta: { admittedIds: ['ka_conv_a'], retiredIds: [] },
        ledger: { writerType: 'convention-upsert' },
      })
    ).resolves.toBe(0);
  });

  describe('a rule replaced by a newer one always leaves a record', () => {
    const replaced = (retiredIds: string[]) =>
      recordCorpusLedger({
        db: prismaMock as never,
        workspaceId: WS,
        spaceId: null,
        delta: { admittedIds: [], retiredIds },
        ledger: { writerType: 'convention-revoke', cause: 'supersession' },
      });

    it('writes the receipt and the history when no path wrote its own', async () => {
      await replaced(['ka_conv_a']);

      expect(prismaMock.atomRetirement.upsert).toHaveBeenCalledTimes(1);
      expect(prismaMock.atomRetirementEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          atomId: 'ka_conv_a',
          conventionId: 'a',
          outcome: 'retired',
          cause: 'supersession',
          evidence: 'A newer approved fact replaced this rule.',
        }),
      });
    });

    it('stands down for the atom a settled conflict already wrote one for', async () => {
      prismaMock.atomRetirement.findMany.mockResolvedValueOnce([
        { atomId: 'ka_conv_settled' },
      ]);

      await replaced(['ka_conv_settled', 'ka_conv_a']);

      expect(prismaMock.atomRetirement.upsert).toHaveBeenCalledTimes(1);
      expect(prismaMock.atomRetirement.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ atomId: 'ka_conv_a' }),
        })
      );
    });

    it('asks only about a receipt written for this removal, not an old one', async () => {
      await replaced(['ka_conv_a']);

      const { where } = (
        prismaMock.atomRetirement.findMany.mock.calls as unknown as [
          [{ where: { decidedAt: { gte: Date } } }],
        ]
      )[0][0];
      expect(Date.now() - where.decidedAt.gte.getTime()).toBeLessThanOrEqual(
        60 * 60 * 1000 + 1000
      );
    });
  });

  it('still records why a rule left when the count could not be written', async () => {
    prismaMock.kGEvent.createMany.mockRejectedValueOnce(new Error('FK'));

    await recordCorpusLedger({
      db: prismaMock as never,
      workspaceId: WS,
      spaceId: null,
      delta: { admittedIds: [], retiredIds: ['ka_conv_a'] },
      ledger: { writerType: 'convention-revoke', cause: 'human' },
    });

    expect(prismaMock.atomRetirement.upsert).toHaveBeenCalledTimes(1);
  });

  it('logs a receipt that was rejected, rather than only counting it', async () => {
    prismaMock.atomRetirement.upsert.mockRejectedValueOnce(new Error('pool'));

    await recordCorpusLedger({
      db: prismaMock as never,
      workspaceId: WS,
      spaceId: null,
      delta: { admittedIds: [], retiredIds: ['ka_conv_a'] },
      ledger: { writerType: 'convention-revoke', cause: 'human' },
    });

    expect(logger.warn).toHaveBeenCalledWith(
      '[kg] retirement receipts rejected',
      expect.objectContaining({ rejected: 1, error: 'pool' })
    );
  });
});

describe('the chokepoint: what the real write path records', () => {
  it('records a revoke as one RETIRED row with the caller’s cause', async () => {
    const kg = setup([convAtom('a'), convAtom('b')]);
    await kg.revokeConventionAtom({
      conventionId: 'a',
      workspaceId: WS,
      cause: 'supersession',
    });
    const rows = ledgerRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: 'RETIRED',
      atomId: 'ka_conv_a',
      workspaceId: WS,
      spaceId: null,
      metadata: { cause: 'supersession', writerType: 'convention-revoke' },
    });
  });

  // Property 3: effects, not attempts.
  it('records NOTHING when the revoke was a no-op', async () => {
    const kg = setup([convAtom('a')]);
    await kg.revokeConventionAtom({
      conventionId: 'gone',
      workspaceId: WS,
      cause: 'human',
    });
    expect(prismaMock.kGEvent.createMany).not.toHaveBeenCalled();
  });

  it('records the atom CAP’s archive, which never splices anything', async () => {
    const kg = setup([convAtom('a'), convAtom('b')]);
    const result = await kg.reconcileAtomCapForManifest({
      workspaceId: WS,
      spaceId: null,
      archiveIds: new Set(['ka_conv_b']),
      restoreIds: new Set<string>(),
      now: NOW,
    });
    expect(result.archived).toBe(1);
    const rows = ledgerRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: 'RETIRED',
      atomId: 'ka_conv_b',
      metadata: { cause: 'cap', writerType: 'cap-sweep' },
    });
  });

  it('records the cap’s RESTORE as an admission, so the net cannot drift down', async () => {
    const kg = setup([
      convAtom('a'),
      convAtom('b', { reverted: true, capArchivedAt: NOW.toISOString() }),
    ]);
    const result = await kg.reconcileAtomCapForManifest({
      workspaceId: WS,
      spaceId: null,
      archiveIds: new Set<string>(),
      restoreIds: new Set(['ka_conv_b']),
      now: NOW,
    });
    expect(result.restored).toBe(1);
    expect(ledgerRows()).toEqual([
      expect.objectContaining({
        type: 'ADMITTED',
        atomId: 'ka_conv_b',
        metadata: expect.objectContaining({ cause: 'restored' }),
      }),
    ]);
  });

  it('marks the revoked atom’s row reverted on the object-store path too', async () => {
    const kg = setup([convAtom('a'), convAtom('b')]);
    await kg.revokeConventionAtom({
      conventionId: 'a',
      workspaceId: WS,
      cause: 'human',
    });
    expect(prismaMock.kgAtom.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          workspaceId: WS,
          id: { in: ['ka_conv_a'] },
        }),
        data: { reverted: true },
      })
    );
  });

  it('records NOTHING for a projection repair', async () => {
    const kg = setup([convAtom('a'), convAtom('b'), convAtom('c')]);
    await kg.backfillWorkspaceToDb(WS);
    expect(prismaMock.kgAtom.upsert).toHaveBeenCalled();
    expect(prismaMock.kGEvent.createMany).not.toHaveBeenCalled();
  });
});
