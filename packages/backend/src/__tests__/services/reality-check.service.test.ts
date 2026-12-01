/**
 * The reality-check seam: scope resolution, the verdict fold, and what gets written.
 *
 * The matcher's own rules are pinned in `lib/kg/__tests__/reality-signal.test.ts`.
 * What is under test HERE is the wiring the matcher cannot see: that the check
 * runs over the atoms this repo is actually SERVED, that an untouched atom
 * writes no row, and that a failed write can never reach the caller.
 */
const upsertMock = jest.fn();
const checkFindManyMock = jest.fn();
const flipFindManyMock = jest.fn();
const flipCreateManyMock = jest.fn();
const resolveContextScopeMock = jest.fn();
const selectAtomsInRepoScopeMock = jest.fn();

jest.mock('@/lib/utils/db', () => ({
  prisma: {
    atomRealityCheck: {
      upsert: (...a: unknown[]) => upsertMock(...a),
      findMany: (...a: unknown[]) => checkFindManyMock(...a),
    },
    atomRealityFlip: {
      findMany: (...a: unknown[]) => flipFindManyMock(...a),
      createMany: (...a: unknown[]) => flipCreateManyMock(...a),
    },
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    debug: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock('@/lib/utils/metrics.util', () => ({ counter: jest.fn() }));

jest.mock('@/services/context-scope-resolver', () => ({
  resolveContextScope: (...a: unknown[]) => resolveContextScopeMock(...a),
}));

jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getKnowledgeGraphService: () => ({
      selectAtomsInRepoScope: (...a: unknown[]) =>
        selectAtomsInRepoScopeMock(...a),
    }),
  },
}));

import {
  recordCaptureExaminations,
  runRepoPushRealityCheck,
} from '@/services/reality-check.service';

const WORKSPACE_ID = 'ws_1';
const ORIGIN = 'https://github.com/acme/web';

function atom(id: string, body: string): { id: string; body: string } {
  return { id, body };
}

beforeEach(() => {
  jest.clearAllMocks();
  upsertMock.mockResolvedValue({});
  checkFindManyMock.mockResolvedValue([]);
  flipFindManyMock.mockResolvedValue([]);
  flipCreateManyMock.mockResolvedValue({ count: 0 });
  resolveContextScopeMock.mockResolvedValue({ resolvedSpaceId: 'proj_1' });
  selectAtomsInRepoScopeMock.mockResolvedValue([]);
});

describe('runRepoPushRealityCheck: scope', () => {
  it('runs the LADDER and hands its spaceId to the atom selector', async () => {
    await runRepoPushRealityCheck({
      workspaceId: WORKSPACE_ID,
      originUrl: ORIGIN,
      changed: { removed: ['src/a/b.ts'], present: [] },
    });

    expect(resolveContextScopeMock).toHaveBeenCalledWith({
      workspaceId: WORKSPACE_ID,
      originUrl: ORIGIN,
      access: 'system',
    });
    expect(resolveContextScopeMock.mock.calls[0][0]).not.toHaveProperty(
      'userId'
    );
    expect(selectAtomsInRepoScopeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        spaceId: 'proj_1',
      })
    );
  });

  it('passes a null space through as the workspace-only rung', async () => {
    resolveContextScopeMock.mockResolvedValue({ resolvedSpaceId: null });
    await runRepoPushRealityCheck({
      workspaceId: WORKSPACE_ID,
      originUrl: ORIGIN,
      changed: { removed: ['src/a/b.ts'], present: [] },
    });
    expect(selectAtomsInRepoScopeMock).toHaveBeenCalledWith(
      expect.objectContaining({ spaceId: null })
    );
  });

  it('does no work at all for a push with neither list', async () => {
    const summary = await runRepoPushRealityCheck({
      workspaceId: WORKSPACE_ID,
      originUrl: ORIGIN,
      changed: { removed: [], present: [] },
    });
    expect(resolveContextScopeMock).not.toHaveBeenCalled();
    expect(summary.written).toBe(0);
  });
});

describe('runRepoPushRealityCheck: what gets written', () => {
  it('writes one row per atom the push touched, keyed for upsert', async () => {
    selectAtomsInRepoScopeMock.mockResolvedValue([
      atom('ka_conv_1', 'Auth lives in lib/authz/can-manage-scope.ts'),
      atom('ka_conv_2', 'Never use the any type'),
    ]);

    const summary = await runRepoPushRealityCheck({
      workspaceId: WORKSPACE_ID,
      originUrl: ORIGIN,
      changed: {
        removed: ['packages/backend/src/lib/authz/can-manage-scope.ts'],
        present: [],
      },
      signalRef: 'sha_abc',
    });

    expect(summary).toMatchObject({
      atomsInScope: 2,
      atomsTouched: 1,
      contradicted: 1,
      corroborated: 0,
      ambiguous: 0,
      written: 1,
    });
    expect(upsertMock).toHaveBeenCalledTimes(1);
    const call = upsertMock.mock.calls[0][0];
    expect(call.where.workspaceId_atomId_signalKind).toEqual({
      workspaceId: WORKSPACE_ID,
      atomId: 'ka_conv_1',
      signalKind: 'repo_push',
    });
    expect(call.create.verdict).toBe('contradicted');
    expect(call.create.signalRef).toBe('sha_abc');
    // The retirement receipt quotes a FACT, so the path has to be in the sentence.
    expect(call.create.evidence).toContain(
      'packages/backend/src/lib/authz/can-manage-scope.ts'
    );
  });

  it('writes NOTHING for atoms the push did not touch', async () => {
    selectAtomsInRepoScopeMock.mockResolvedValue([
      atom('ka_conv_1', 'Never use the any type'),
      atom('ka_conv_2', 'Prefer const over let'),
    ]);

    const summary = await runRepoPushRealityCheck({
      workspaceId: WORKSPACE_ID,
      originUrl: ORIGIN,
      changed: { removed: ['src/unrelated/file.ts'], present: [] },
    });

    expect(upsertMock).not.toHaveBeenCalled();
    expect(summary.atomsInScope).toBe(2);
    expect(summary.written).toBe(0);
  });

  it('records a surviving file as corroboration, from the same code path', async () => {
    selectAtomsInRepoScopeMock.mockResolvedValue([
      atom('ka_conv_1', 'Auth lives in lib/authz/can-manage-scope.ts'),
    ]);
    const summary = await runRepoPushRealityCheck({
      workspaceId: WORKSPACE_ID,
      originUrl: ORIGIN,
      changed: {
        removed: [],
        present: ['packages/backend/src/lib/authz/can-manage-scope.ts'],
      },
    });
    expect(summary.corroborated).toBe(1);
    expect(upsertMock.mock.calls[0][0].create.verdict).toBe('corroborated');
  });

  it('a failed write is counted honestly and never thrown', async () => {
    selectAtomsInRepoScopeMock.mockResolvedValue([
      atom('ka_conv_1', 'Auth lives in lib/authz/can-manage-scope.ts'),
    ]);
    upsertMock.mockRejectedValue(new Error('db down'));

    const summary = await runRepoPushRealityCheck({
      workspaceId: WORKSPACE_ID,
      originUrl: ORIGIN,
      changed: { removed: ['src/lib/authz/can-manage-scope.ts'], present: [] },
    });
    // The verdict was reached; the row was not. `written` is what says so.
    expect(summary.contradicted).toBe(1);
    expect(summary.written).toBe(0);
  });
});

describe('recordCaptureExaminations', () => {
  it('stores the classified set under its own signal kind, both verdicts', async () => {
    const summary = await recordCaptureExaminations({
      workspaceId: WORKSPACE_ID,
      sourceLabel: 'a learning an agent session recorded',
      signalRef: 'sess_1',
      examined: [
        { atomId: 'ka_conv_a', contradicted: false },
        { atomId: 'ka_conv_b', contradicted: true },
      ],
    });

    expect(summary).toMatchObject({
      corroborated: 1,
      contradicted: 1,
      written: 2,
    });
    const kinds = upsertMock.mock.calls.map(
      (c) => c[0].where.workspaceId_atomId_signalKind.signalKind
    );
    // Its own kind, so a capture can never overwrite what the repo said.
    expect(new Set(kinds)).toEqual(new Set(['capture_examination']));
    expect(upsertMock.mock.calls[0][0].create.evidence).toContain(
      'did not contradict it'
    );
    expect(upsertMock.mock.calls[1][0].create.evidence).toContain(
      'CONTRADICTS'
    );
  });

  it('writes nothing for an empty examined set', async () => {
    const summary = await recordCaptureExaminations({
      workspaceId: WORKSPACE_ID,
      examined: [],
    });
    expect(upsertMock).not.toHaveBeenCalled();
    expect(summary.written).toBe(0);
  });

  it('stores a connector-fired examination under its OWN class', async () => {
    await recordCaptureExaminations({
      workspaceId: WORKSPACE_ID,
      sourceLabel: 'an item ingested from the slack connector',
      signalRef: 'https://slack.example/p1',
      signalKind: 'connector_item',
      examined: [{ atomId: 'ka_conv_a', contradicted: false }],
    });

    const kinds = upsertMock.mock.calls.map(
      (c) => c[0].where.workspaceId_atomId_signalKind.signalKind
    );
    expect(new Set(kinds)).toEqual(new Set(['connector_item']));
  });
});

describe('the flip origin survives a dropped projection', () => {
  const examine = (atomId: string, contradicted: boolean) =>
    recordCaptureExaminations({
      workspaceId: WORKSPACE_ID,
      signalRef: 'sess_1',
      examined: [{ atomId, contradicted }],
    });

  it('appends NOTHING when the projection is cold but the flip log already says the same verdict', async () => {
    checkFindManyMock.mockResolvedValue([]); // the cache was dropped
    flipFindManyMock.mockResolvedValue([
      { atomId: 'ka_conv_a', toVerdict: 'corroborated' },
    ]);

    await examine('ka_conv_a', false);

    expect(upsertMock).toHaveBeenCalledTimes(1); // the verdict still lands
    expect(flipCreateManyMock).not.toHaveBeenCalled(); // flip-only holds
  });

  it('records the true predecessor on a reversal the projection does not show', async () => {
    checkFindManyMock.mockResolvedValue([]);
    flipFindManyMock.mockResolvedValue([
      { atomId: 'ka_conv_a', toVerdict: 'corroborated' },
    ]);

    await examine('ka_conv_a', true); // now contradicted

    const [{ data }] = flipCreateManyMock.mock.calls[0];
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      atomId: 'ka_conv_a',
      fromVerdict: 'corroborated',
      toVerdict: 'contradicted',
    });
  });

  it('still records a genuine first observation as an origin', async () => {
    checkFindManyMock.mockResolvedValue([]);
    flipFindManyMock.mockResolvedValue([]); // nothing has ever been said

    await examine('ka_conv_new', false);

    const [{ data }] = flipCreateManyMock.mock.calls[0];
    expect(data[0]).toMatchObject({
      fromVerdict: null,
      toVerdict: 'corroborated',
    });
  });

  it('does not touch the flip log at all when the projection can answer', async () => {
    checkFindManyMock.mockResolvedValue([
      { atomId: 'ka_conv_a', verdict: 'corroborated' },
    ]);

    await examine('ka_conv_a', true);

    expect(flipFindManyMock).not.toHaveBeenCalled();
    expect(flipCreateManyMock.mock.calls[0][0].data[0]).toMatchObject({
      fromVerdict: 'corroborated',
    });
  });

  it('asks the flip log only for the atoms the projection could not speak for', async () => {
    checkFindManyMock.mockResolvedValue([
      { atomId: 'ka_conv_known', verdict: 'corroborated' },
    ]);
    flipFindManyMock.mockResolvedValue([]);

    await recordCaptureExaminations({
      workspaceId: WORKSPACE_ID,
      examined: [
        { atomId: 'ka_conv_known', contradicted: false },
        { atomId: 'ka_conv_missing', contradicted: false },
      ],
    });

    expect(flipFindManyMock).toHaveBeenCalledTimes(1);
    const [subject] = flipFindManyMock.mock.calls[0][0].where.AND;
    expect(subject.atomId.in).toEqual(['ka_conv_missing']);
  });

  it('reads only PRODUCT-authored history: a fixture is not a prior verdict', async () => {
    checkFindManyMock.mockResolvedValue([]);
    flipFindManyMock.mockResolvedValue([]);

    await examine('ka_conv_x', false);

    const { AND } = flipFindManyMock.mock.calls[0][0].where;
    expect(AND).toContainEqual({ authoredBy: null });
  });

  it('…and a DECLARED process still sees its own history', async () => {
    const declared = process.env.HARBOR_SIGNAL_PROVENANCE;
    process.env.HARBOR_SIGNAL_PROVENANCE = 'gate:TEST';
    try {
      checkFindManyMock.mockResolvedValue([]);
      flipFindManyMock.mockResolvedValue([]);

      await examine('ka_conv_y', false);

      const { AND } = flipFindManyMock.mock.calls[0][0].where;
      expect(AND).not.toContainEqual({ authoredBy: null });
      expect(flipCreateManyMock.mock.calls[0][0].data[0]).toMatchObject({
        authoredBy: 'gate:TEST',
      });
    } finally {
      if (declared === undefined) delete process.env.HARBOR_SIGNAL_PROVENANCE;
      else process.env.HARBOR_SIGNAL_PROVENANCE = declared;
    }
  });

  it('stamps the product’s own writes NULL, never the string "product"', async () => {
    checkFindManyMock.mockResolvedValue([]);
    flipFindManyMock.mockResolvedValue([]);

    await examine('ka_conv_z', false);

    expect(flipCreateManyMock.mock.calls[0][0].data[0]).toMatchObject({
      authoredBy: null,
    });
  });
});
