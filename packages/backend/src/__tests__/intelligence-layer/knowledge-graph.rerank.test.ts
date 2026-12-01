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
jest.mock('@harbor/ai');
// The owner, for the calls nobody in particular caused (a system principal).
// Mocked so the attribution tests below read the rule and not the database.
jest.mock('@/lib/utils/usage-actor', () => ({
  resolveWorkspaceUsageActor: jest.fn().mockResolvedValue('user_owner'),
}));
// The judged head's size, behind a getter so one abstention test can shrink it
// and prove that what ranked past the head is dropped. 25 everywhere else.
// `defineProperty`, not a getter in an object literal after a spread: below
// ES2018 that literal compiles to `Object.assign`, which reads the getter once
// and stores a plain 25.
const mockHead = { size: 25 };
jest.mock('@/lib/kg/rerank', () =>
  Object.defineProperty(
    {
      ...jest.requireActual<typeof import('@/lib/kg/rerank')>(
        '@/lib/kg/rerank'
      ),
    },
    'RERANK_TOP_N',
    { get: () => mockHead.size }
  )
);

import {
  cosineSimilarity,
  embedText,
  generateStructuredObject,
  isSpendGateRefusal,
} from '@harbor/ai';
import { systemPrincipal, type RecallPrincipal } from '@/lib/kg/atom-acl';
import { KG_EMBEDDING_MODEL } from '@/lib/kg/embedding-model';
import {
  KG_SCHEMA_VERSION,
  KG_STORE_PATHS,
  type KnowledgeManifest,
  type WorkspaceKnowledgeManifest,
  type WorkspaceManifestEntry,
} from '@/lib/types/knowledge-graph';
import {
  getRerankAbstainBelow,
  getRerankMode,
  KnowledgeGraphService,
  rerankModeForHookRecall,
  type RerankMode,
} from '@/services/knowledge-graph.service';

const gen = generateStructuredObject as jest.MockedFunction<
  typeof generateStructuredObject
>;
/** Auto-mocked with the package: says no unless a test names the gate's error. */
const refusalCheck = isSpendGateRefusal as jest.MockedFunction<
  typeof isSpendGateRefusal
>;
const NOW = new Date().toISOString();
const OLD = new Date('2026-01-01T00:00:00.000Z').toISOString();
const WS = 'ws_rr';

// FRESH and STALE are conventions, and governance only tells them apart by age
// with this switch on: by default a standing rule does not age in ranking.
beforeAll(() => {
  process.env.KG_STANDING_RULES_AGE = 'on';
});
afterAll(() => {
  delete process.env.KG_STANDING_RULES_AGE;
});

function createFakeStore(seed: Record<string, string>) {
  const store = new Map(Object.entries(seed));
  return {
    async getObjectWithEtag(k: string) {
      const b = store.get(k);
      return b ? { body: Buffer.from(b, 'utf-8'), etag: 'e' } : null;
    },
    async putObjectConditional() {
      return { etag: 'x' };
    },
    async uploadFile(p: { key: string }) {
      return p.key;
    },
    async deleteFile() {},
    async deleteFiles() {},
    async listObjects() {
      return { objects: [], isTruncated: false };
    },
  };
}

function atom(
  id: string,
  body: string,
  o: { fresh?: boolean; confidence?: number } = {}
): WorkspaceManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    type: 'convention',
    id,
    conventionId: id,
    workspaceId: WS,
    tags: ['prisma', 'migration'],
    body,
    confidence: o.confidence ?? 0.85,
    reverted: false,
    edges: [],
    created: OLD,
    lastAccessedAt: o.fresh ? NOW : OLD,
    storeKey: KG_STORE_PATHS.workspaceAtom(WS, id),
  } as WorkspaceManifestEntry;
}

/**
 * `stale` is the atom the reranker will call most relevant; `fresh` is the one
 * governance favours. Bodies are near-identical so the lexical arm cannot
 * separate them and the ordering is decided by exactly the term under test.
 */
const STALE = atom(
  'ka_conv_stale',
  'Never run `prisma migrate dev`; hand-author the migration SQL.'
);
const FRESH = atom(
  'ka_conv_fresh',
  'Never run `prisma migrate dev`; hand-author the migration file.',
  { fresh: true }
);

function build(charBudget = 4000, rerankMode?: RerankMode) {
  const manifest: WorkspaceKnowledgeManifest = {
    schemaVersion: KG_SCHEMA_VERSION,
    workspaceId: WS,
    updatedAt: NOW,
    atoms: [STALE, FRESH],
  };
  const s3 = createFakeStore({
    [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(manifest),
  });
  return new KnowledgeGraphService(s3 as never).buildContextForRun({
    principal: systemPrincipal('rr'),
    workspaceId: WS,
    spaceId: null,
    queryHint: 'prisma migration schema database',
    charBudget,
    ...(rerankMode ? { rerankMode } : {}),
  });
}

/**
 * The spend gate refuses the reader's call: the daily cap or the Free budget
 * is reached. The package is auto-mocked, so the gate's mark on the error is
 * the predicate recognising this one error and no other.
 */
function spendGateRefuses() {
  const refusal = new Error('Daily AI spend cap reached');
  refusalCheck.mockImplementation((error) => error === refusal);
  gen.mockRejectedValue(refusal);
}

/** The reranker loves the STALE atom and dislikes the fresh one. */
function rerankPrefersStale() {
  gen.mockImplementation(async (args: unknown) => {
    const prompt = (args as { prompt: string }).prompt;
    const lines = prompt.split('FACTS TO SCORE:')[1].trim().split('\n');
    return {
      data: Object.fromEntries(
        lines.map((l, i) => [`f${i + 1}`, l.includes('migration SQL') ? 10 : 1])
      ),
    } as never;
  });
}

const ORIGINAL = process.env.KG_RERANK_MODE;
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.KG_RERANK_MODE;
  else process.env.KG_RERANK_MODE = ORIGINAL;
  gen.mockReset();
  refusalCheck.mockReset();
});

describe('KG_RERANK_MODE=off (the default)', () => {
  it('makes no model call at all', async () => {
    delete process.env.KG_RERANK_MODE;
    await build();
    expect(gen).not.toHaveBeenCalled();
  });
});

describe('KG_RERANK_MODE=shadow', () => {
  it('pays for the judgement and changes nothing that ships', async () => {
    delete process.env.KG_RERANK_MODE;
    const control = await build();

    process.env.KG_RERANK_MODE = 'shadow';
    rerankPrefersStale();
    const shadow = await build();

    expect(gen).toHaveBeenCalledTimes(1);
    // The whole contract of shadow mode: it observed, it did not act.
    expect(shadow.atomIds).toEqual(control.atomIds);
    expect(shadow.block).toBe(control.block);
  });
});

describe('KG_RERANK_MODE=live', () => {
  it('lets relevance outrank the fresher atom governance would have picked', async () => {
    delete process.env.KG_RERANK_MODE;
    const control = await build(4000);
    expect(control.atomIds[0]).toBe(FRESH.id);

    process.env.KG_RERANK_MODE = 'live';
    rerankPrefersStale();
    const live = await build(4000);
    expect(live.atomIds[0]).toBe(STALE.id);
  });

  it('keeps the incumbent order when the model fails', async () => {
    delete process.env.KG_RERANK_MODE;
    const control = await build(4000);

    process.env.KG_RERANK_MODE = 'live';
    gen.mockRejectedValue(new Error('provider down'));
    const degraded = await build(4000);

    expect(degraded.atomIds).toEqual(control.atomIds);
    expect(degraded.block).toBe(control.block);
  });

  it('keeps the incumbent order when the model scores only some atoms', async () => {
    delete process.env.KG_RERANK_MODE;
    const control = await build(4000);

    process.env.KG_RERANK_MODE = 'live';
    gen.mockResolvedValue({ data: { f1: 10 } } as never);
    const partial = await build(4000);

    expect(partial.atomIds).toEqual(control.atomIds);
  });

  it('never lets the reranker widen the candidate set', async () => {
    // It reorders what cleared a floor; it cannot admit anything new. Scoring a
    // reverted atom 10 must not put it in front of a user.
    const reverted = {
      ...atom(
        'ka_conv_gone',
        'Never run prisma migrate dev on the migration database.'
      ),
      reverted: true,
    };
    const manifest: WorkspaceKnowledgeManifest = {
      schemaVersion: KG_SCHEMA_VERSION,
      workspaceId: WS,
      updatedAt: NOW,
      atoms: [STALE, FRESH, reverted as WorkspaceManifestEntry],
    };
    const s3 = createFakeStore({
      [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(manifest),
    });
    process.env.KG_RERANK_MODE = 'live';
    gen.mockImplementation(async (args: unknown) => {
      const prompt = (args as { prompt: string }).prompt;
      const lines = prompt.split('FACTS TO SCORE:')[1].trim().split('\n');
      return {
        data: Object.fromEntries(lines.map((_, i) => [`f${i + 1}`, 10])),
      } as never;
    });
    const r = await new KnowledgeGraphService(s3 as never).buildContextForRun({
      principal: systemPrincipal('rr'),
      workspaceId: WS,
      spaceId: null,
      queryHint: 'prisma migration schema database',
      charBudget: 4000,
    });
    expect(r.atomIds).not.toContain('ka_conv_gone');
  });
});

describe('the shadow arm records what it would have done', () => {
  it('names both picks, so the comparison is a join rather than a replay', async () => {
    delete process.env.KG_RERANK_MODE;
    const control = await build();

    process.env.KG_RERANK_MODE = 'shadow';
    rerankPrefersStale();
    const shadow = await build();

    expect(shadow.atomIds).toEqual(control.atomIds);
    expect(shadow.rerankShadow).toEqual({
      mode: 'shadow',
      topBefore: FRESH.id,
      topAfter: STALE.id,
      displaced: 2,
    });
  });

  it('leaves it undefined when the stage never ran', async () => {
    delete process.env.KG_RERANK_MODE;
    const off = await build();
    expect(off.rerankShadow).toBeUndefined();
  });

  it('records a MISS instead of going quiet when the model fails', async () => {
    process.env.KG_RERANK_MODE = 'shadow';
    gen.mockRejectedValue(new Error('provider down'));
    const degraded = await build();
    expect(degraded.rerankShadow).toEqual({ mode: 'miss' });
  });

  it('records a PAUSE apart from a miss when the spend gate refused the call', async () => {
    // A cap or a budget refusing the reader is the limit working; a provider
    // fault is not. Folded together, a workspace over its budget would read
    // as a flaky reader, and a flaky reader as people over budget.
    process.env.KG_RERANK_MODE = 'shadow';
    spendGateRefuses();
    const paused = await build();
    expect(paused.rerankShadow).toEqual({ mode: 'paused' });
  });

  it('records a MISS on a partial reply too, not a half-order', async () => {
    process.env.KG_RERANK_MODE = 'shadow';
    gen.mockResolvedValue({ data: { f1: 10 } } as never);
    const partial = await build();
    expect(partial.rerankShadow).toEqual({ mode: 'miss' });
  });

  it('records the live arm as well, so the two modes stay comparable', async () => {
    // The before/after pair means the same thing in `live`; the only difference
    // is that `after` is also what gets served. Recording only `shadow` would
    // leave no way to check how the live arm behaves.
    process.env.KG_RERANK_MODE = 'live';
    rerankPrefersStale();
    const live = await build();
    expect(live.rerankShadow?.mode).toBe('live');
    expect(live.rerankShadow?.topAfter).toBe(STALE.id);
    expect(live.atomIds[0]).toBe(STALE.id);
  });
});

describe('KG_RERANK_ABSTAIN_BELOW, the reader can say no', () => {
  const ORIGINAL_BAR = process.env.KG_RERANK_ABSTAIN_BELOW;
  afterEach(() => {
    if (ORIGINAL_BAR === undefined) delete process.env.KG_RERANK_ABSTAIN_BELOW;
    else process.env.KG_RERANK_ABSTAIN_BELOW = ORIGINAL_BAR;
    mockHead.size = 25;
  });

  function scoreEvery(s: number): void {
    gen.mockImplementation(async (args: unknown) => {
      const prompt = (args as { prompt: string }).prompt;
      const lines = prompt.split('FACTS TO SCORE:')[1].trim().split('\n');
      return {
        data: Object.fromEntries(lines.map((_, i) => [`f${i + 1}`, s])),
      } as never;
    });
  }

  function buildWith(
    atoms: WorkspaceManifestEntry[],
    opts: { spaceId?: string; charBudget?: number } = {}
  ) {
    const workspace: WorkspaceKnowledgeManifest = {
      schemaVersion: KG_SCHEMA_VERSION,
      workspaceId: WS,
      updatedAt: NOW,
      atoms,
    };
    const seed: Record<string, string> = {
      [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(workspace),
    };
    if (opts.spaceId) {
      const space: KnowledgeManifest = {
        schemaVersion: KG_SCHEMA_VERSION,
        spaceId: opts.spaceId,
        updatedAt: NOW,
        atoms: [],
      };
      seed[KG_STORE_PATHS.manifest(WS, opts.spaceId)] = JSON.stringify(space);
    }
    return new KnowledgeGraphService(
      createFakeStore(seed) as never
    ).buildContextForRun({
      principal: systemPrincipal('rr'),
      workspaceId: WS,
      spaceId: opts.spaceId ?? null,
      queryHint: 'prisma migration schema database',
      charBudget: opts.charBudget ?? 4000,
    });
  }

  it('reads the bar per call and ignores one that is blank, not a number, or off the 0-10 scale', () => {
    delete process.env.KG_RERANK_ABSTAIN_BELOW;
    expect(getRerankAbstainBelow()).toBeNull();
    for (const raw of ['', '  ', 'abc', '0', '-1', '10.5', 'NaN', 'Infinity']) {
      process.env.KG_RERANK_ABSTAIN_BELOW = raw;
      expect(getRerankAbstainBelow()).toBeNull();
    }
    process.env.KG_RERANK_ABSTAIN_BELOW = '2';
    expect(getRerankAbstainBelow()).toBe(2);
    process.env.KG_RERANK_ABSTAIN_BELOW = '10';
    expect(getRerankAbstainBelow()).toBe(10);
  });

  it('live drops the atom the reader scored below the bar', async () => {
    delete process.env.KG_RERANK_MODE;
    const control = await build();
    expect(control.atomIds).toHaveLength(2);

    process.env.KG_RERANK_MODE = 'live';
    process.env.KG_RERANK_ABSTAIN_BELOW = '5';
    rerankPrefersStale();
    const live = await build();

    expect(live.atomIds).toEqual([STALE.id]);
    expect(live.rerankShadow).toMatchObject({ mode: 'live', abstained: 1 });
  });

  it('keeps an atom scored exactly at the bar', async () => {
    process.env.KG_RERANK_MODE = 'live';
    process.env.KG_RERANK_ABSTAIN_BELOW = '3';
    scoreEvery(3);
    const live = await build();
    expect(live.atomIds).toHaveLength(2);
    expect(live.rerankShadow).toMatchObject({ abstained: 0 });
  });

  it('live serves nothing ranked when the reader rejects every candidate', async () => {
    process.env.KG_RERANK_MODE = 'live';
    process.env.KG_RERANK_ABSTAIN_BELOW = '5';
    scoreEvery(1);
    const live = await build();
    expect(live.atomIds).toEqual([]);
    expect(live.block).toBe('');
    expect(live.rerankShadow).toMatchObject({ mode: 'live', abstained: 2 });
  });

  it('shadow counts what it would drop and serves the bundle it would have served', async () => {
    delete process.env.KG_RERANK_MODE;
    const control = await build();

    process.env.KG_RERANK_MODE = 'shadow';
    process.env.KG_RERANK_ABSTAIN_BELOW = '5';
    rerankPrefersStale();
    const shadow = await build();

    expect(shadow.atomIds).toEqual(control.atomIds);
    expect(shadow.block).toBe(control.block);
    expect(shadow.rerankShadow).toMatchObject({ mode: 'shadow', abstained: 1 });
    // Which served fact live would have kept out, so a
    // week of shadow can be joined with what agents actually used.
    expect(shadow.rerankShadow?.dropped).toEqual([FRESH.id]);
  });

  it('names only SERVED atoms as dropped, never a candidate Step 6 left out', async () => {
    // The smallest budget that fits one of the two lines, read off the
    // unreranked bundle so the test does not hard-code the header's width.
    delete process.env.KG_RERANK_MODE;
    let oneLine = 0;
    for (let budget = 100; budget <= 2000 && !oneLine; budget += 50)
      if ((await build(budget)).atomIds.length === 1) oneLine = budget;
    expect(oneLine).toBeGreaterThan(0);

    process.env.KG_RERANK_MODE = 'shadow';
    process.env.KG_RERANK_ABSTAIN_BELOW = '5';
    scoreEvery(1);
    const shadow = await build(oneLine);
    expect(shadow.atomIds).toHaveLength(1);
    expect(shadow.rerankShadow).toMatchObject({ abstained: 2 });
    expect(shadow.rerankShadow?.dropped).toEqual(shadow.atomIds);
  });

  it('live records no dropped list: what it dropped was never served', async () => {
    process.env.KG_RERANK_MODE = 'live';
    process.env.KG_RERANK_ABSTAIN_BELOW = '5';
    rerankPrefersStale();
    const live = await build();
    expect(live.rerankShadow?.dropped).toBeUndefined();
  });

  it('a per-call mode wins over the env, so one hook recall can run live while the rest stay off', async () => {
    delete process.env.KG_RERANK_MODE;
    process.env.KG_RERANK_ABSTAIN_BELOW = '5';
    rerankPrefersStale();

    const live = await build(4000, 'live');
    expect(live.atomIds).toEqual([STALE.id]);
    expect(live.rerankShadow).toMatchObject({ mode: 'live', abstained: 1 });

    process.env.KG_RERANK_MODE = 'live';
    gen.mockClear();
    const off = await build(4000, 'off');
    expect(gen).not.toHaveBeenCalled();
    expect(off.atomIds).toHaveLength(2);
  });

  it('a miss keeps the incumbent bundle, junk included', async () => {
    delete process.env.KG_RERANK_MODE;
    const control = await build();

    process.env.KG_RERANK_MODE = 'live';
    process.env.KG_RERANK_ABSTAIN_BELOW = '5';
    gen.mockRejectedValue(new Error('provider down'));
    const degraded = await build();

    expect(degraded.atomIds).toEqual(control.atomIds);
    expect(degraded.rerankShadow).toEqual({ mode: 'miss' });
  });

  it('without a bar the stage still only reorders', async () => {
    process.env.KG_RERANK_MODE = 'live';
    delete process.env.KG_RERANK_ABSTAIN_BELOW;
    scoreEvery(0);
    const live = await build();
    expect(live.atomIds).toHaveLength(2);
    expect(live.rerankShadow?.abstained).toBeUndefined();
  });

  it('drops what ranked past the judged head, because nothing read it', async () => {
    mockHead.size = 1;
    process.env.KG_RERANK_MODE = 'live';
    process.env.KG_RERANK_ABSTAIN_BELOW = '5';
    scoreEvery(10);
    const live = await build();

    expect(gen).toHaveBeenCalledTimes(1);
    const prompt = (gen.mock.calls[0][0] as { prompt: string }).prompt;
    expect(prompt.split('FACTS TO SCORE:')[1].trim().split('\n')).toHaveLength(
      1
    );
    expect(live.atomIds).toHaveLength(1);
    expect(live.rerankShadow).toMatchObject({ abstained: 1 });
  });

  it('judges a lone candidate when a bar is set, and leaves it alone for a reorder', async () => {
    process.env.KG_RERANK_MODE = 'live';
    scoreEvery(1);

    delete process.env.KG_RERANK_ABSTAIN_BELOW;
    const reorderOnly = await buildWith([STALE]);
    expect(gen).not.toHaveBeenCalled();
    expect(reorderOnly.atomIds).toEqual([STALE.id]);

    process.env.KG_RERANK_ABSTAIN_BELOW = '5';
    const abstaining = await buildWith([STALE]);
    expect(gen).toHaveBeenCalledTimes(1);
    expect(abstaining.atomIds).toEqual([]);
  });

  it('an emptied bundle is not rescued by the legacy space path', async () => {
    const proto = KnowledgeGraphService.prototype as unknown as {
      buildContextForRunLegacy: (...args: unknown[]) => Promise<unknown>;
    };
    const legacy = jest
      .spyOn(proto, 'buildContextForRunLegacy')
      .mockResolvedValue({ block: 'LEGACY', chars: 6, atomIds: ['ka_legacy'] });
    try {
      // Control: nothing fits a 10-char budget and no bar is set, so the rescue
      // fires. Without this, the assertion below could pass on a path that is
      // simply unreachable from this fixture.
      delete process.env.KG_RERANK_MODE;
      delete process.env.KG_RERANK_ABSTAIN_BELOW;
      const starved = await buildWith([STALE, FRESH], {
        spaceId: 'proj_rr',
        charBudget: 10,
      });
      expect(legacy).toHaveBeenCalledTimes(1);
      expect(starved.atomIds).toEqual(['ka_legacy']);
      legacy.mockClear();

      process.env.KG_RERANK_MODE = 'live';
      process.env.KG_RERANK_ABSTAIN_BELOW = '5';
      scoreEvery(1);
      const abstained = await buildWith([STALE, FRESH], {
        spaceId: 'proj_rr',
      });
      expect(legacy).not.toHaveBeenCalled();
      expect(abstained.atomIds).toEqual([]);
    } finally {
      legacy.mockRestore();
    }
  });
});

describe('the reader and the deadline', () => {
  function buildAt(deadlineAt: number | undefined) {
    const manifest: WorkspaceKnowledgeManifest = {
      schemaVersion: KG_SCHEMA_VERSION,
      workspaceId: WS,
      updatedAt: NOW,
      atoms: [STALE, FRESH],
    };
    const s3 = createFakeStore({
      [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(manifest),
    });
    return new KnowledgeGraphService(s3 as never).buildContextForRun({
      principal: systemPrincipal('rr'),
      workspaceId: WS,
      spaceId: null,
      queryHint: 'prisma migration schema database',
      charBudget: 4000,
      deadlineAt,
    });
  }

  it('does not call the model when the deadline is too close to answer', async () => {
    process.env.KG_RERANK_MODE = 'live';
    rerankPrefersStale();
    const r = await buildAt(Date.now() + 300);
    expect(gen).not.toHaveBeenCalled();
    // Fusion order ships, exactly as on a miss: the fresher atom first.
    expect(r.atomIds[0]).toBe(FRESH.id);
    expect(r.rerankShadow).toBeUndefined();
  });

  it('bounds the call by what is left, not by its own cap', async () => {
    process.env.KG_RERANK_MODE = 'live';
    rerankPrefersStale();
    await buildAt(Date.now() + 1_500);
    expect(gen).toHaveBeenCalledTimes(1);
    const args = gen.mock.calls[0]![0] as { signal?: AbortSignal };
    expect(args.signal).toBeInstanceOf(AbortSignal);
    expect(args.signal?.aborted).toBe(false);
  });

  it('with no deadline the reader keeps its own cap and runs', async () => {
    process.env.KG_RERANK_MODE = 'live';
    rerankPrefersStale();
    const r = await buildAt(undefined);
    expect(gen).toHaveBeenCalledTimes(1);
    expect(r.atomIds[0]).toBe(STALE.id);
  });

  it('a skipped reader is not a miss: the shadow observation stays empty', async () => {
    process.env.KG_RERANK_MODE = 'shadow';
    rerankPrefersStale();
    const r = await buildAt(Date.now() + 100);
    expect(gen).not.toHaveBeenCalled();
    expect(r.rerankShadow).toBeUndefined();
  });
});

describe('requireReaderVerdict, no verdict means no ranked atoms', () => {
  const ORIGINAL_BAR = process.env.KG_RERANK_ABSTAIN_BELOW;
  afterEach(() => {
    if (ORIGINAL_BAR === undefined) delete process.env.KG_RERANK_ABSTAIN_BELOW;
    else process.env.KG_RERANK_ABSTAIN_BELOW = ORIGINAL_BAR;
  });

  function buildFor(
    opts: {
      requireReaderVerdict?: boolean;
      deadlineAt?: number;
      spaceId?: string;
    } = {}
  ) {
    const workspace: WorkspaceKnowledgeManifest = {
      schemaVersion: KG_SCHEMA_VERSION,
      workspaceId: WS,
      updatedAt: NOW,
      atoms: [STALE, FRESH],
    };
    const seed: Record<string, string> = {
      [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(workspace),
    };
    if (opts.spaceId) {
      const space: KnowledgeManifest = {
        schemaVersion: KG_SCHEMA_VERSION,
        spaceId: opts.spaceId,
        updatedAt: NOW,
        atoms: [],
      };
      seed[KG_STORE_PATHS.manifest(WS, opts.spaceId)] = JSON.stringify(space);
    }
    return new KnowledgeGraphService(
      createFakeStore(seed) as never
    ).buildContextForRun({
      principal: systemPrincipal('rr'),
      workspaceId: WS,
      spaceId: opts.spaceId ?? null,
      queryHint: 'prisma migration schema database',
      charBudget: 4000,
      deadlineAt: opts.deadlineAt,
      requireReaderVerdict: opts.requireReaderVerdict,
    });
  }

  it('withholds the ranked atoms when the reader call fails', async () => {
    process.env.KG_RERANK_MODE = 'live';
    process.env.KG_RERANK_ABSTAIN_BELOW = '2';
    gen.mockRejectedValue(new Error('timeout'));

    // Control: the same miss without the flag still serves, so the empty
    // result below is the flag's doing and not an empty fixture.
    const unflagged = await buildFor();
    expect(unflagged.atomIds.length).toBeGreaterThan(0);

    const flagged = await buildFor({ requireReaderVerdict: true });
    expect(flagged.atomIds).toEqual([]);
    expect(flagged.rerankShadow).toEqual({ mode: 'miss' });
  });

  it('withholds them when the deadline left the reader no time', async () => {
    process.env.KG_RERANK_MODE = 'live';
    process.env.KG_RERANK_ABSTAIN_BELOW = '2';
    rerankPrefersStale();
    const r = await buildFor({
      requireReaderVerdict: true,
      deadlineAt: Date.now() + 300,
    });
    expect(gen).not.toHaveBeenCalled();
    expect(r.atomIds).toEqual([]);
  });

  it('serves the plain order when the spend gate paused the reader', async () => {
    process.env.KG_RERANK_MODE = 'live';
    process.env.KG_RERANK_ABSTAIN_BELOW = '2';
    spendGateRefuses();
    const paused = await buildFor({ requireReaderVerdict: true });
    expect(gen).toHaveBeenCalled();
    expect(paused.atomIds.length).toBeGreaterThan(0);
    expect(paused.rerankShadow).toEqual({ mode: 'paused' });

    // The plain order: what the same recall serves with the reader off.
    delete process.env.KG_RERANK_MODE;
    const off = await buildFor({ requireReaderVerdict: true });
    expect(paused.atomIds).toEqual(off.atomIds);
  });

  it('serves what the reader passed when it answered', async () => {
    process.env.KG_RERANK_MODE = 'live';
    process.env.KG_RERANK_ABSTAIN_BELOW = '5';
    rerankPrefersStale();
    const r = await buildFor({ requireReaderVerdict: true });
    expect(r.atomIds).toEqual([STALE.id]);
  });

  it('changes nothing while the reader is off or has no bar', async () => {
    delete process.env.KG_RERANK_MODE;
    const off = await buildFor({ requireReaderVerdict: true });
    expect(off.atomIds.length).toBeGreaterThan(0);

    // `live` with no bar is a pure reorder, so a miss there keeps its old
    // meaning: the incumbent order ships.
    process.env.KG_RERANK_MODE = 'live';
    delete process.env.KG_RERANK_ABSTAIN_BELOW;
    gen.mockRejectedValue(new Error('timeout'));
    const noBar = await buildFor({ requireReaderVerdict: true });
    expect(noBar.atomIds).toEqual(off.atomIds);
  });

  it('is not refilled by the legacy space path', async () => {
    const proto = KnowledgeGraphService.prototype as unknown as {
      buildContextForRunLegacy: (...args: unknown[]) => Promise<unknown>;
    };
    const legacy = jest
      .spyOn(proto, 'buildContextForRunLegacy')
      .mockResolvedValue({ block: 'LEGACY', chars: 6, atomIds: ['ka_legacy'] });
    try {
      process.env.KG_RERANK_MODE = 'live';
      process.env.KG_RERANK_ABSTAIN_BELOW = '2';
      gen.mockRejectedValue(new Error('timeout'));
      const r = await buildFor({
        requireReaderVerdict: true,
        spaceId: 'proj_rr',
      });
      expect(legacy).not.toHaveBeenCalled();
      expect(r.atomIds).toEqual([]);
    } finally {
      legacy.mockRestore();
    }
  });
});

describe('the previous turn reaches the reader, and only the reader', () => {
  it('puts it in the reader prompt beside the query', async () => {
    process.env.KG_RERANK_MODE = 'live';
    rerankPrefersStale();
    const manifest: WorkspaceKnowledgeManifest = {
      schemaVersion: KG_SCHEMA_VERSION,
      workspaceId: WS,
      updatedAt: NOW,
      atoms: [STALE, FRESH],
    };
    await new KnowledgeGraphService(
      createFakeStore({
        [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(manifest),
      }) as never
    ).buildContextForRun({
      principal: systemPrincipal('rr'),
      workspaceId: WS,
      spaceId: null,
      queryHint: 'prisma migration schema database',
      charBudget: 4000,
      conversation: 'User: the deploy failed on the new column',
    });

    const prompt = (gen.mock.calls[0][0] as { prompt: string }).prompt;
    expect(prompt).toContain(
      'TASK THE ENGINEER IS STARTING:\nprisma migration schema database'
    );
    expect(prompt).toContain(
      'EARLIER IN THIS CONVERSATION (only to understand what the task refers to, it is not the task):\nUser: the deploy failed on the new column'
    );
  });
});

describe('a restore after a compaction is read too', () => {
  const ORIGINAL_BAR = process.env.KG_RERANK_ABSTAIN_BELOW;
  afterEach(() => {
    if (ORIGINAL_BAR === undefined) delete process.env.KG_RERANK_ABSTAIN_BELOW;
    else process.env.KG_RERANK_ABSTAIN_BELOW = ORIGINAL_BAR;
  });

  function restore(
    opts: { query?: string; conversation?: string; deadlineAt?: number } = {}
  ) {
    const manifest: WorkspaceKnowledgeManifest = {
      schemaVersion: KG_SCHEMA_VERSION,
      workspaceId: WS,
      updatedAt: NOW,
      atoms: [STALE, FRESH],
    };
    return new KnowledgeGraphService(
      createFakeStore({
        [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(manifest),
      }) as never
    ).restoreServedContext({
      principal: systemPrincipal('rr'),
      workspaceId: WS,
      spaceId: null,
      atomIds: [FRESH.id, STALE.id],
      ordinals: [1, 2],
      charBudget: 4000,
      query: opts.query ?? 'continue with the migration',
      conversation: opts.conversation,
      deadlineAt: opts.deadlineAt,
    });
  }

  it('serves only what the reader passes, under the numbers the agent already read', async () => {
    process.env.KG_RERANK_MODE = 'live';
    process.env.KG_RERANK_ABSTAIN_BELOW = '5';
    rerankPrefersStale();
    const r = await restore();
    expect(r.atomIds).toEqual([STALE.id]);
    expect(r.ordinals).toEqual([2]);
    expect(r.readerDropped).toBe(1);
    expect(r.block).toContain('[#2]');
    expect(r.block).not.toContain('migration file');
  });

  it('judges against the prompt and the turn before it', async () => {
    process.env.KG_RERANK_MODE = 'live';
    process.env.KG_RERANK_ABSTAIN_BELOW = '5';
    rerankPrefersStale();
    await restore({
      query: 'continue',
      conversation: 'User: why did the migration fail\nAssistant: The SQL.',
    });
    const prompt = (gen.mock.calls[0][0] as { prompt: string }).prompt;
    expect(prompt).toContain('TASK THE ENGINEER IS STARTING:\ncontinue');
    expect(prompt).toContain('User: why did the migration fail');
  });

  it('serves nothing when the reader fails, rather than the set unread', async () => {
    process.env.KG_RERANK_MODE = 'live';
    process.env.KG_RERANK_ABSTAIN_BELOW = '2';
    gen.mockRejectedValue(new Error('timeout'));
    const r = await restore();
    expect(r.atomIds).toEqual([]);
    expect(r.readerDropped).toBe(2);
  });

  it('serves nothing and calls no model when the deadline leaves no time', async () => {
    process.env.KG_RERANK_MODE = 'live';
    process.env.KG_RERANK_ABSTAIN_BELOW = '2';
    rerankPrefersStale();
    const r = await restore({ deadlineAt: Date.now() + 300 });
    expect(gen).not.toHaveBeenCalled();
    expect(r.atomIds).toEqual([]);
  });

  it('restores the whole set, unread, when the spend gate paused the reader', async () => {
    // Same rule as the ranked path: over budget, the
    // agent keeps the rules it already had rather than losing them all.
    process.env.KG_RERANK_MODE = 'live';
    process.env.KG_RERANK_ABSTAIN_BELOW = '2';
    spendGateRefuses();
    const r = await restore();
    expect(gen).toHaveBeenCalled();
    expect(r.atomIds).toEqual([FRESH.id, STALE.id]);
    expect(r.ordinals).toEqual([1, 2]);
    expect(r.readerDropped).toBeUndefined();
  });

  it('serves nothing when there is no prompt to read the set against', async () => {
    process.env.KG_RERANK_MODE = 'live';
    process.env.KG_RERANK_ABSTAIN_BELOW = '2';
    rerankPrefersStale();
    const r = await restore({ query: '  ', conversation: 'User: hello' });
    expect(gen).not.toHaveBeenCalled();
    expect(r.atomIds).toEqual([]);
  });

  it('restores the whole set, unread, while the reader is off or has no bar', async () => {
    delete process.env.KG_RERANK_MODE;
    const off = await restore();
    expect(off.atomIds).toEqual([FRESH.id, STALE.id]);
    expect(off.readerDropped).toBeUndefined();

    process.env.KG_RERANK_MODE = 'live';
    delete process.env.KG_RERANK_ABSTAIN_BELOW;
    const noBar = await restore();
    expect(gen).not.toHaveBeenCalled();
    expect(noBar.atomIds).toEqual([FRESH.id, STALE.id]);
  });
});

describe('hook-path calls bill the person whose prompt caused them', () => {
  const ORIGINAL_BAR = process.env.KG_RERANK_ABSTAIN_BELOW;
  const embed = embedText as jest.MockedFunction<typeof embedText>;
  const cosine = cosineSimilarity as jest.MockedFunction<
    typeof cosineSimilarity
  >;
  // The query lands on the atoms' vector (the package's cosine is auto-mocked
  // too, so it has to be told), the semantic arm fits both atoms and the
  // reader has a head to judge. Each test asks a different question: the
  // query embedding is cached by text, and a cache hit makes no call to bill.
  beforeEach(() => {
    embed.mockResolvedValue([1, 0, 0] as never);
    cosine.mockReturnValue(1);
  });
  afterEach(() => {
    if (ORIGINAL_BAR === undefined) delete process.env.KG_RERANK_ABSTAIN_BELOW;
    else process.env.KG_RERANK_ABSTAIN_BELOW = ORIGINAL_BAR;
    embed.mockReset();
    cosine.mockReset();
  });
  const MEMBER: RecallPrincipal = {
    kind: 'user',
    audience: 'model',
    userId: 'u_member',
    workspaceIds: [WS],
    spaceIds: [],
  };
  // Embedded under the current model, or the semantic arm never runs and
  // there is no query embedding to attribute.
  const embedded = (a: WorkspaceManifestEntry): WorkspaceManifestEntry => ({
    ...a,
    embedding: [1, 0, 0],
    embeddingModel: KG_EMBEDDING_MODEL,
  });
  const service = () =>
    new KnowledgeGraphService(
      createFakeStore({
        [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify({
          schemaVersion: KG_SCHEMA_VERSION,
          workspaceId: WS,
          updatedAt: NOW,
          atoms: [embedded(STALE), embedded(FRESH)],
        } satisfies WorkspaceKnowledgeManifest),
      }) as never
    );
  const readerBilling = () =>
    (gen.mock.calls[0][0] as { meter?: unknown }).meter;
  const embedMeter = () =>
    (embed.mock.calls[0][1] as { meter?: unknown }).meter;

  it('the reader and the query embedding bill the caller, not the owner', async () => {
    process.env.KG_RERANK_MODE = 'live';
    rerankPrefersStale();
    await service().buildContextForRun({
      principal: MEMBER,
      workspaceId: WS,
      spaceId: null,
      queryHint: 'prisma migration schema database, billed to the caller',
      charBudget: 4000,
    });
    expect(readerBilling()).toEqual({
      workspaceId: WS,
      userId: 'u_member',
      feature: 'kg_rerank',
    });
    expect(embedMeter()).toEqual({
      workspaceId: WS,
      userId: 'u_member',
      feature: 'kg_embed_query',
    });
  });

  it('a system principal still bills the owner, there is nobody else', async () => {
    process.env.KG_RERANK_MODE = 'live';
    rerankPrefersStale();
    await service().buildContextForRun({
      principal: systemPrincipal('rr'),
      workspaceId: WS,
      spaceId: null,
      queryHint: 'prisma migration schema database, billed to the owner',
      charBudget: 4000,
    });
    expect(readerBilling()).toEqual({
      workspaceId: WS,
      userId: 'user_owner',
      feature: 'kg_rerank',
    });
    expect(embedMeter()).toMatchObject({ userId: 'user_owner' });
  });

  it('the anonymous principal (an empty user id) bills the owner too', async () => {
    process.env.KG_RERANK_MODE = 'live';
    rerankPrefersStale();
    await service().buildContextForRun({
      principal: { ...MEMBER, userId: '' },
      workspaceId: WS,
      spaceId: null,
      queryHint: 'prisma migration schema database, nobody asked',
      charBudget: 4000,
    });
    expect(embedMeter()).toMatchObject({ userId: 'user_owner' });
  });

  it('the judge on a restore bills the caller as well', async () => {
    process.env.KG_RERANK_MODE = 'live';
    process.env.KG_RERANK_ABSTAIN_BELOW = '5';
    rerankPrefersStale();
    await service().restoreServedContext({
      principal: MEMBER,
      workspaceId: WS,
      spaceId: null,
      atomIds: [FRESH.id, STALE.id],
      ordinals: [1, 2],
      charBudget: 4000,
      query: 'continue with the migration',
    });
    expect(readerBilling()).toEqual({
      workspaceId: WS,
      userId: 'u_member',
      feature: 'kg_rerank',
    });
  });

  it('a brain search bills the caller for its query embedding', async () => {
    await service().searchWorkspace({
      principal: MEMBER,
      workspaceId: WS,
      query: 'prisma migration, searched by the caller',
    });
    expect(embedMeter()).toEqual({
      workspaceId: WS,
      userId: 'u_member',
      feature: 'kg_embed_query',
    });
  });
});

describe('rerankModeForHookRecall', () => {
  const ORIGINAL_SHADOW = process.env.KG_RERANK_SHADOW_WORKSPACES;
  afterEach(() => {
    if (ORIGINAL_SHADOW === undefined)
      delete process.env.KG_RERANK_SHADOW_WORKSPACES;
    else process.env.KG_RERANK_SHADOW_WORKSPACES = ORIGINAL_SHADOW;
  });

  it('first_prompt: live on the first prompt, off on a pull and on others’ deltas', () => {
    process.env.KG_RERANK_MODE = 'first_prompt';
    delete process.env.KG_RERANK_SHADOW_WORKSPACES;
    expect(rerankModeForHookRecall('first', WS)).toBe('live');
    expect(rerankModeForHookRecall('delta', WS)).toBe('off');
    expect(rerankModeForHookRecall('pull', WS)).toBe('off');
  });

  it('first_prompt: shadow on the deltas of the listed workspaces only', () => {
    process.env.KG_RERANK_MODE = 'first_prompt';
    process.env.KG_RERANK_SHADOW_WORKSPACES = ' ws_ours , ws_other';
    expect(rerankModeForHookRecall('delta', 'ws_ours')).toBe('shadow');
    expect(rerankModeForHookRecall('delta', 'ws_other')).toBe('shadow');
    expect(rerankModeForHookRecall('delta', WS)).toBe('off');
    // A listed workspace's pull stays off: its deadline skips the reader.
    expect(rerankModeForHookRecall('pull', 'ws_ours')).toBe('off');
    expect(rerankModeForHookRecall('first', 'ws_ours')).toBe('live');
  });

  it('every_prompt: live on every prompt, off on a pull and everywhere else', () => {
    process.env.KG_RERANK_MODE = 'every_prompt';
    process.env.KG_RERANK_SHADOW_WORKSPACES = WS;
    expect(rerankModeForHookRecall('first', WS)).toBe('live');
    expect(rerankModeForHookRecall('delta', WS)).toBe('live');
    expect(rerankModeForHookRecall('delta', 'ws_unlisted')).toBe('live');
    expect(rerankModeForHookRecall('pull', WS)).toBe('off');
    // MCP and the agent API ask through getRerankMode, which stays off.
    expect(getRerankMode()).toBe('off');
  });

  it('any other value is one mode for every call', () => {
    process.env.KG_RERANK_SHADOW_WORKSPACES = WS;
    for (const [raw, mode] of [
      ['off', 'off'],
      ['shadow', 'shadow'],
      ['live', 'live'],
      ['nonsense', 'off'],
    ] as const) {
      process.env.KG_RERANK_MODE = raw;
      for (const kind of ['first', 'delta', 'pull'] as const)
        expect(rerankModeForHookRecall(kind, WS)).toBe(mode);
    }
    delete process.env.KG_RERANK_MODE;
    expect(rerankModeForHookRecall('first', WS)).toBe('off');
  });
});
