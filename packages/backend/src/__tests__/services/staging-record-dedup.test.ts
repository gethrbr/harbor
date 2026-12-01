import { LearningKind, type StagedMemoryChunk } from '@prisma/client';
import { STORED_FACT_ATOM_TYPE } from '@/lib/kg/stored-values';

// ── Fake prisma (in-memory): staged chunks + live kg atoms ──────────────────

type FakeChunk = Pick<
  StagedMemoryChunk,
  | 'id'
  | 'workspaceId'
  | 'sourceSessionId'
  | 'content'
  | 'kind'
  | 'userId'
  | 'createdAt'
  | 'suggestedAt'
  | 'discardedAt'
  | 'suggestMode'
  | 'recommendationId'
  | 'shortId'
  | 'scope'
  | 'fileName'
  | 'expiresAt'
  | 'evidence'
  | 'corroboratedByAtomId'
  | 'discardMode'
  | 'pendingScope'
>;

type FakeKgAtom = {
  id: string;
  workspaceId: string;
  reverted: boolean;
  isSeed: boolean;
  type: string;
  spaceId: string | null;
  body: { id: string; body: string };
  /** The row the atom was projected from; the atom mirrors its status late. */
  conventionId?: string | null;
  factId?: string | null;
};

/** A rule or memory's own status, which the revoke job copies to its atom. */
type FakeSourceRow = {
  id: string;
  workspaceId: string;
  status: 'ACTIVE' | 'ARCHIVED';
};

const chunks: FakeChunk[] = [];
const conventionRows: FakeSourceRow[] = [];
const factRows: FakeSourceRow[] = [];
let chunkSeq = 0;
const kgAtoms: FakeKgAtom[] = [];
let kgAtomFindManyThrows = false;

function matchesWhere<T extends Record<string, unknown>>(
  row: T,
  where: Record<string, unknown>
): boolean {
  for (const [key, expected] of Object.entries(where)) {
    if (expected === null) {
      if (row[key] !== null && row[key] !== undefined) return false;
      continue;
    }
    if (typeof expected === 'object' && expected !== null) {
      const exp = expected as Record<string, unknown>;
      if ('in' in exp) {
        if (!Array.isArray(exp.in) || !exp.in.includes(row[key])) return false;
        continue;
      }
    }
    if (row[key] !== expected) return false;
  }
  return true;
}

const stagedMemoryChunkApi = {
  create: jest.fn(async ({ data }: { data: Partial<FakeChunk> }) => {
    chunkSeq++;
    const row: FakeChunk = {
      id: `chunk_${chunkSeq}`,
      workspaceId: data.workspaceId!,
      sourceSessionId: data.sourceSessionId!,
      content: data.content!,
      kind: (data.kind ?? null) as LearningKind | null,
      userId: data.userId ?? null,
      createdAt: new Date(),
      suggestedAt: null,
      discardedAt: null,
      suggestMode: null,
      recommendationId: null,
      shortId: data.shortId ?? null,
      scope: data.scope ?? '',
      fileName: data.fileName ?? '',
      expiresAt: data.expiresAt ?? new Date(),
      evidence: data.evidence ?? null,
      corroboratedByAtomId: null,
      discardMode: null,
      pendingScope: null,
    };
    chunks.push(row);
    return row;
  }),
  findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
    // recordLearning's same-session dedup wants the most-recent row.
    for (let i = chunks.length - 1; i >= 0; i--) {
      if (matchesWhere(chunks[i], where)) return chunks[i];
    }
    return null;
  }),
};

const kgAtomApi = {
  findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
    if (kgAtomFindManyThrows) throw new Error('boom: pg unavailable');
    return kgAtoms.filter((a) => matchesWhere(a, where));
  }),
  findFirst: jest.fn(
    async ({ where }: { where: Record<string, unknown> }) =>
      kgAtoms.find((a) => matchesWhere(a, where)) ?? null
  ),
};

function sourceTable(rows: FakeSourceRow[]) {
  return {
    findFirst: jest.fn(
      async ({ where }: { where: Record<string, unknown> }) =>
        rows.find((r) => matchesWhere(r, where)) ?? null
    ),
  };
}

const fakePrisma = {
  stagedMemoryChunk: stagedMemoryChunkApi,
  kgAtom: kgAtomApi,
  convention: sourceTable(conventionRows),
  fact: sourceTable(factRows),
  issue: { findFirst: jest.fn(async () => null) },
};

jest.mock('@/lib/utils/db', () => ({ prisma: fakePrisma }));

jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getKnowledgeGraphService: () => kgService,
    getRecommendationService: () => ({
      createProposal: jest.fn(async () => null),
    }),
  },
}));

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

import { KnowledgeGraphService } from '@/services/knowledge-graph.service';
import { StagingService } from '@/services/staging.service';

const kgService = new KnowledgeGraphService({
  getObjectWithEtag: async () => null,
} as never);

const WS = 'ws_dedup_test';
const RULE = 'Always use named exports over default exports';

function seedLiveAtom(overrides: Partial<FakeKgAtom> = {}): FakeKgAtom {
  const atom: FakeKgAtom = {
    id: overrides.id ?? `atom_${kgAtoms.length + 1}`,
    workspaceId: overrides.workspaceId ?? WS,
    reverted: overrides.reverted ?? false,
    isSeed: overrides.isSeed ?? false,
    type: overrides.type ?? 'convention',
    spaceId: overrides.spaceId ?? null,
    body: overrides.body ?? {
      id: overrides.id ?? `atom_${kgAtoms.length + 1}`,
      body: RULE,
    },
    conventionId: overrides.conventionId ?? null,
    factId: overrides.factId ?? null,
  };
  kgAtoms.push(atom);
  return atom;
}

function record(staging: StagingService, sessionId: string, content: string) {
  return staging.recordLearning({
    workspaceId: WS,
    sessionId,
    userId: 'u1',
    kind: LearningKind.GOTCHA, // GOTCHA → no convention-emergence side path
    content,
  });
}

let reinforceSpy: jest.SpyInstance;

describe('StagingService.recordLearning: live-atom dedup-vs-reinforce', () => {
  const ORIGINAL_ENABLED = process.env.KG_CAPTURE_DEDUPE_ENABLED;
  const ORIGINAL_SIM = process.env.KG_CAPTURE_DEDUPE_SIMILARITY;

  beforeEach(() => {
    chunks.length = 0;
    chunkSeq = 0;
    kgAtoms.length = 0;
    conventionRows.length = 0;
    factRows.length = 0;
    kgAtomFindManyThrows = false;
    stagedMemoryChunkApi.create.mockClear();
    stagedMemoryChunkApi.findFirst.mockClear();
    kgAtomApi.findMany.mockClear();
    reinforceSpy = jest
      .spyOn(kgService, 'reinforceFromCaptureDedupe')
      .mockResolvedValue(undefined);
    process.env.KG_CAPTURE_DEDUPE_ENABLED = 'true';
    delete process.env.KG_CAPTURE_DEDUPE_SIMILARITY;
  });

  afterEach(() => {
    reinforceSpy.mockRestore();
    if (ORIGINAL_ENABLED === undefined)
      delete process.env.KG_CAPTURE_DEDUPE_ENABLED;
    else process.env.KG_CAPTURE_DEDUPE_ENABLED = ORIGINAL_ENABLED;
    if (ORIGINAL_SIM === undefined)
      delete process.env.KG_CAPTURE_DEDUPE_SIMILARITY;
    else process.env.KG_CAPTURE_DEDUPE_SIMILARITY = ORIGINAL_SIM;
  });

  it('reinforces a matching live atom and creates NO staged row', async () => {
    const atom = seedLiveAtom({ id: 'atom_named', spaceId: 'proj_1' });
    const staging = new StagingService();

    const outcome = await record(staging, 's1', RULE);

    expect(outcome.status).toBe('reinforced');
    if (outcome.status !== 'reinforced') throw new Error('unreachable');
    expect(outcome.atomId).toBe('atom_named');
    expect(reinforceSpy).toHaveBeenCalledTimes(1);
    expect(reinforceSpy).toHaveBeenCalledWith({
      workspaceId: WS,
      spaceId: 'proj_1',
      atomIds: [atom.id],
    });
    expect(stagedMemoryChunkApi.create).not.toHaveBeenCalled();
  });

  it('stages as normal when no live atom clears the threshold', async () => {
    seedLiveAtom({
      body: { id: 'a', body: 'Run migrations with db push, never migrate dev' },
    });
    const staging = new StagingService();

    const outcome = await record(staging, 's2', RULE);

    expect(outcome.status).toBe('staged');
    expect(reinforceSpy).not.toHaveBeenCalled();
    expect(stagedMemoryChunkApi.create).toHaveBeenCalledTimes(1);
  });

  it('never matches a live atom from another workspace', async () => {
    seedLiveAtom({ workspaceId: 'ws_other', body: { id: 'x', body: RULE } });
    const staging = new StagingService();

    const outcome = await record(staging, 's3', RULE);

    expect(outcome.status).toBe('staged');
    expect(reinforceSpy).not.toHaveBeenCalled();
    expect(stagedMemoryChunkApi.create).toHaveBeenCalledTimes(1);
  });

  it('honors the env-overridable similarity threshold', async () => {
    const rule = 'we always squash merge the pull requests that we open';
    seedLiveAtom({
      id: 'atom_squash',
      body: { id: 'atom_squash', body: rule },
    });
    const capture = 'always squash merge pull requests open';

    // High bar (0.9) → below → staged.
    process.env.KG_CAPTURE_DEDUPE_SIMILARITY = '0.9';
    const strict = await record(new StagingService(), 's4a', capture);
    expect(strict.status).toBe('staged');
    expect(reinforceSpy).not.toHaveBeenCalled();

    // Loose bar (0.5) → above → reinforced.
    process.env.KG_CAPTURE_DEDUPE_SIMILARITY = '0.5';
    const loose = await record(new StagingService(), 's4b', capture);
    expect(loose.status).toBe('reinforced');
    expect(reinforceSpy).toHaveBeenCalledTimes(1);
  });

  it('stages a capture that REVERSES a live rule instead of reinforcing it', async () => {
    const live =
      'Always run prisma migrate dev before committing a schema change';
    seedLiveAtom({
      id: 'atom_migrate',
      body: { id: 'atom_migrate', body: live },
    });
    const reversal =
      'Never run prisma migrate dev before committing a schema change';

    const outcome = await record(new StagingService(), 's5', reversal);

    expect(outcome.status).toBe('staged');
    expect(reinforceSpy).not.toHaveBeenCalled();
    expect(stagedMemoryChunkApi.create).toHaveBeenCalledTimes(1);
  });

  it('still reinforces a genuine restatement of a live rule', async () => {
    // The other half of the same contract: the guard still reinforces a true
    // restatement.
    const live = 'We always squash merge the pull requests that we open';
    seedLiveAtom({ id: 'atom_keep', body: { id: 'atom_keep', body: live } });

    const outcome = await record(
      new StagingService(),
      's6',
      'We always squash merge pull requests that we open'
    );

    expect(outcome.status).toBe('reinforced');
    expect(reinforceSpy).toHaveBeenCalledTimes(1);
  });

  it('still short-circuits a same-session exact repeat (ahead of the new branch)', async () => {
    // No live atom → the dedup branch finds no match; the same-session guard
    // must still collapse the immediate repeat into the existing row.
    const staging = new StagingService();

    const first = await record(staging, 's5', RULE);
    const second = await record(staging, 's5', RULE);

    expect(first.status).toBe('staged');
    expect(second.status).toBe('staged');
    if (first.status !== 'staged' || second.status !== 'staged') {
      throw new Error('unreachable');
    }
    expect(second.chunk.id).toBe(first.chunk.id);
    expect(stagedMemoryChunkApi.create).toHaveBeenCalledTimes(1);
  });

  it('fails OPEN: a live-atom query error still stages the capture', async () => {
    seedLiveAtom({ body: { id: 'a', body: RULE } });
    kgAtomFindManyThrows = true;
    const staging = new StagingService();

    const outcome = await record(staging, 's6', RULE);

    expect(outcome.status).toBe('staged');
    expect(reinforceSpy).not.toHaveBeenCalled();
    expect(stagedMemoryChunkApi.create).toHaveBeenCalledTimes(1);
  });

  it('excludes isSeed atoms from matching (never reinforces demo content)', async () => {
    seedLiveAtom({ isSeed: true, body: { id: 'seed', body: RULE } });
    const staging = new StagingService();

    const outcome = await record(staging, 's7', RULE);

    expect(outcome.status).toBe('staged');
    expect(reinforceSpy).not.toHaveBeenCalled();
    expect(stagedMemoryChunkApi.create).toHaveBeenCalledTimes(1);
  });

  // Week-one live sim: an agent revoked its rule and recorded the same
  // text a second later, with `replaces`. `ConventionService.archive` had
  // archived the rule, but its atom's `reverted` is set by the CONVENTION_REVOKE
  // job a few seconds after, so the guard reinforced the rule just archived:
  // "Already known", `replaces` ignored, nothing live.
  it('stages a restatement of a rule archived a moment ago, whose atom still reads live', async () => {
    seedLiveAtom({ id: 'ka_conv_x', conventionId: 'conv_x' });
    conventionRows.push({ id: 'conv_x', workspaceId: WS, status: 'ARCHIVED' });

    const outcome = await record(new StagingService(), 's9', RULE);

    expect(outcome.status).toBe('staged');
    expect(reinforceSpy).not.toHaveBeenCalled();
    expect(stagedMemoryChunkApi.create).toHaveBeenCalledTimes(1);
  });

  it('the same for a memory archived a moment ago', async () => {
    seedLiveAtom({
      id: 'ka_mem_x',
      type: STORED_FACT_ATOM_TYPE,
      factId: 'mem_x',
    });
    factRows.push({ id: 'mem_x', workspaceId: WS, status: 'ARCHIVED' });

    const outcome = await record(new StagingService(), 's10', RULE);

    expect(outcome.status).toBe('staged');
    expect(reinforceSpy).not.toHaveBeenCalled();
  });

  it('still reinforces when the rule behind the atom is ACTIVE', async () => {
    seedLiveAtom({ id: 'ka_conv_y', conventionId: 'conv_y' });
    conventionRows.push({ id: 'conv_y', workspaceId: WS, status: 'ACTIVE' });

    const outcome = await record(new StagingService(), 's11', RULE);

    expect(outcome.status).toBe('reinforced');
    expect(reinforceSpy).toHaveBeenCalledTimes(1);
  });

  it('flag OFF: never queries live atoms, always stages', async () => {
    process.env.KG_CAPTURE_DEDUPE_ENABLED = 'false';
    seedLiveAtom({ body: { id: 'a', body: RULE } });
    const staging = new StagingService();

    const outcome = await record(staging, 's8', RULE);

    expect(outcome.status).toBe('staged');
    expect(kgAtomApi.findMany).not.toHaveBeenCalled();
    expect(reinforceSpy).not.toHaveBeenCalled();
    expect(stagedMemoryChunkApi.create).toHaveBeenCalledTimes(1);
  });
});
