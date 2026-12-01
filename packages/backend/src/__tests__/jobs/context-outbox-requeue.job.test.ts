jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('@/lib/utils/metrics.util', () => ({
  counter: jest.fn(),
  gauge: jest.fn(),
  histogram: jest.fn(),
}));
const backfillMock = jest.fn();
jest.mock('@/services/service-registry', () => ({
  __esModule: true,
  serviceRegistry: {
    getKnowledgeGraphService: () => ({
      backfillWorkspaceProseEmbeddings: (...args: unknown[]) =>
        backfillMock(...args),
    }),
  },
}));
jest.mock('@/lib/utils/db', () => ({ prisma: {} }));

import { ContextOutboxKind, ContextOutboxStatus } from '@prisma/client';

import { counter, gauge } from '@/lib/utils/metrics.util';
import {
  REQUEUE_KINDS,
  REQUEUE_LIMIT_PER_RUN,
  REQUEUE_WINDOW_DAYS,
  runContextOutboxRequeueJob,
  type OutboxRequeueClient,
} from '@/jobs/context-outbox-requeue.job';

const NOW = new Date('2026-09-16T04:40:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

interface FakeRow {
  id: string;
  kind: ContextOutboxKind;
  workspaceId: string;
  status: ContextOutboxStatus;
  attempts: number;
  lastError: string | null;
  completedAt: Date | null;
  nextAttemptAt: Date;
}

function row(partial: Partial<FakeRow> & { id: string }): FakeRow {
  return {
    kind: ContextOutboxKind.CONVENTION_UPSERT,
    workspaceId: 'ws_1',
    status: ContextOutboxStatus.FAILED,
    attempts: 10,
    lastError: 'boom',
    completedAt: new Date(NOW.getTime() - 2 * DAY_MS),
    nextAttemptAt: new Date(NOW.getTime() - 3 * DAY_MS),
    ...partial,
  };
}

/**
 * A client that applies the job's `where` the way Postgres would for the
 * three shapes the job uses, so a wrong predicate fails here rather than only
 * in the live proof.
 */
function fakeClient(rows: FakeRow[], workspaces: string[] = ['ws_1']) {
  const findMany = jest.fn(
    async (args: {
      where: {
        status: ContextOutboxStatus;
        kind: { in: ContextOutboxKind[] };
        completedAt: { gte: Date };
      };
      take: number;
      orderBy: { completedAt: 'asc' };
    }) =>
      rows
        .filter(
          (r) =>
            r.status === args.where.status &&
            args.where.kind.in.includes(r.kind) &&
            r.completedAt !== null &&
            r.completedAt >= args.where.completedAt.gte
        )
        .sort(
          (a, b) =>
            (a.completedAt?.getTime() ?? 0) - (b.completedAt?.getTime() ?? 0)
        )
        .slice(0, args.take)
        .map((r) => ({ id: r.id, kind: r.kind, workspaceId: r.workspaceId }))
  );
  const updateMany = jest.fn(
    async (args: {
      where: { id: { in: string[] }; status: ContextOutboxStatus };
      data: Partial<FakeRow>;
    }) => {
      let count = 0;
      for (const r of rows) {
        if (args.where.id.in.includes(r.id) && r.status === args.where.status) {
          Object.assign(r, args.data);
          count++;
        }
      }
      return { count };
    }
  );
  const count = jest.fn(
    async (args: { where: { status: ContextOutboxStatus } }) =>
      rows.filter((r) => r.status === args.where.status).length
  );
  const client = {
    contextOutboxEvent: { findMany, updateMany, count },
    workspace: {
      findMany: jest.fn(async () => workspaces.map((id) => ({ id }))),
    },
  } as unknown as OutboxRequeueClient;
  return { client, findMany, updateMany, count };
}

beforeEach(() => {
  jest.clearAllMocks();
  backfillMock.mockResolvedValue({ examined: 10, missing: 0, embedded: 0 });
});

describe('runContextOutboxRequeueJob - the requeue', () => {
  it('puts a recent FAILED atom row back on the queue with its attempts reset and its error kept', async () => {
    const rows = [row({ id: 'ob_1' })];
    const { client } = fakeClient(rows);

    const summary = await runContextOutboxRequeueJob({
      client,
      now: NOW,
      embedSweep: false,
    });

    expect(summary.requeued).toBe(1);
    expect(summary.requeuedByKind).toEqual({ CONVENTION_UPSERT: 1 });
    expect(rows[0]).toMatchObject({
      status: ContextOutboxStatus.PENDING,
      attempts: 0,
      completedAt: null,
      nextAttemptAt: NOW,
      lastError: 'boom',
    });
    expect(counter).toHaveBeenCalledWith('kg.outbox.requeued', {
      workspaceId: 'ws_1',
      kind: 'CONVENTION_UPSERT',
    });
    expect(summary.failedRemaining).toBe(0);
    expect(gauge).toHaveBeenCalledWith('kg.outbox.failed_remaining', 0);
  });

  it('leaves the object-store projection, PENDING rows and rows outside the window alone', async () => {
    const rows = [
      row({ id: 'ob_proj', kind: ContextOutboxKind.STORE_MANIFEST_SPACE }),
      row({ id: 'ob_pending', status: ContextOutboxStatus.PENDING }),
      row({
        id: 'ob_old',
        completedAt: new Date(
          NOW.getTime() - (REQUEUE_WINDOW_DAYS + 1) * DAY_MS
        ),
      }),
      row({ id: 'ob_done', status: ContextOutboxStatus.DONE }),
      row({ id: 'ob_revoke', kind: ContextOutboxKind.CONVENTION_REVOKE }),
    ];
    const { client } = fakeClient(rows);

    const summary = await runContextOutboxRequeueJob({
      client,
      now: NOW,
      embedSweep: false,
    });

    expect(summary.requeued).toBe(1);
    expect(summary.requeuedByKind).toEqual({ CONVENTION_REVOKE: 1 });
    expect(rows.find((r) => r.id === 'ob_proj')?.status).toBe('FAILED');
    expect(rows.find((r) => r.id === 'ob_old')?.status).toBe('FAILED');
    expect(rows.find((r) => r.id === 'ob_pending')?.attempts).toBe(10);
    // Two FAILED rows remain: the projection and the one past the window.
    expect(summary.failedRemaining).toBe(2);
  });

  it('every live atom-affecting kind is in the list; the projection and retired kinds are not', () => {
    const all = Object.values(ContextOutboxKind);
    const excluded = all.filter((k) => !REQUEUE_KINDS.includes(k));
    expect(excluded).toEqual([
      ContextOutboxKind.SKILL_UPSERT,
      ContextOutboxKind.SKILL_REVOKE,
      ContextOutboxKind.STORE_MANIFEST_SPACE,
    ]);
  });

  it('never requeues more than the per-run cap, oldest first', async () => {
    const rows = Array.from({ length: REQUEUE_LIMIT_PER_RUN + 5 }, (_, i) =>
      row({
        id: `ob_${i}`,
        completedAt: new Date(NOW.getTime() - (i + 1) * 60_000),
      })
    );
    const { client, findMany } = fakeClient(rows);

    const summary = await runContextOutboxRequeueJob({
      client,
      now: NOW,
      embedSweep: false,
    });

    expect(findMany.mock.calls[0]![0].take).toBe(REQUEUE_LIMIT_PER_RUN);
    expect(summary.requeued).toBe(REQUEUE_LIMIT_PER_RUN);
    // The five newest failures wait for the next night.
    for (let i = 0; i < 5; i++) {
      expect(rows[i]!.status).toBe('FAILED');
    }
    expect(summary.failedRemaining).toBe(5);
  });

  it('re-checks FAILED inside the update predicate, so a row that moved since the read is not moved again', async () => {
    const rows = [row({ id: 'ob_1' })];
    const { client, updateMany } = fakeClient(rows);
    // Someone (the worker, an operator) flipped it between the read and the write.
    updateMany.mockImplementationOnce(async (args) => {
      rows[0]!.status = ContextOutboxStatus.DONE;
      expect(args.where.status).toBe(ContextOutboxStatus.FAILED);
      return { count: 0 };
    });

    const summary = await runContextOutboxRequeueJob({
      client,
      now: NOW,
      embedSweep: false,
    });

    expect(summary.requeued).toBe(0);
    expect(rows[0]!.status).toBe('DONE');
  });
});

describe('runContextOutboxRequeueJob - the embedding sweep', () => {
  it('sweeps every workspace and reports what the backfill could not repair', async () => {
    const { client } = fakeClient([], ['ws_a', 'ws_b']);
    backfillMock
      .mockResolvedValueOnce({ examined: 40, missing: 3, embedded: 3 })
      .mockResolvedValueOnce({ examined: 12, missing: 5, embedded: 1 });

    const summary = await runContextOutboxRequeueJob({ client, now: NOW });

    expect(backfillMock).toHaveBeenCalledTimes(2);
    expect(backfillMock).toHaveBeenCalledWith('ws_a');
    expect(backfillMock).toHaveBeenCalledWith('ws_b');
    expect(gauge).toHaveBeenCalledWith('kg.atom.unembedded', 0, {
      workspaceId: 'ws_a',
    });
    expect(gauge).toHaveBeenCalledWith('kg.atom.unembedded', 4, {
      workspaceId: 'ws_b',
    });
    expect(summary).toMatchObject({ workspacesSwept: 2, unembedded: 4 });
  });

  it('one workspace throwing does not stop the others', async () => {
    const { client } = fakeClient([], ['ws_a', 'ws_b', 'ws_c']);
    backfillMock
      .mockResolvedValueOnce({ examined: 1, missing: 0, embedded: 0 })
      .mockRejectedValueOnce(new Error('manifest unreadable'))
      .mockResolvedValueOnce({ examined: 1, missing: 2, embedded: 0 });

    const summary = await runContextOutboxRequeueJob({ client, now: NOW });

    expect(backfillMock).toHaveBeenCalledTimes(3);
    expect(summary).toMatchObject({ workspacesSwept: 2, unembedded: 2 });
  });

  it('skips the sweep when told to, so a proof does not load every manifest', async () => {
    const { client } = fakeClient([], ['ws_a']);

    const summary = await runContextOutboxRequeueJob({
      client,
      now: NOW,
      embedSweep: false,
    });

    expect(backfillMock).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ workspacesSwept: 0, unembedded: 0 });
  });
});
