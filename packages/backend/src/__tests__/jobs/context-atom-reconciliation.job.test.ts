const queryRawMock = jest.fn();

jest.mock('@/lib/utils/db', () => ({
  prisma: {
    $queryRaw: (...args: unknown[]) => queryRawMock(...args),
  },
}));

const outboxMock = {
  enqueue: jest.fn(),
};

jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getContextOutboxService: jest.fn(() => outboxMock),
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { runContextAtomReconciliationJob } from '@/jobs/context-atom-reconciliation.job';
import { STORED_FACT_ID_KEY } from '@/lib/kg/stored-values';

describe('runContextAtomReconciliationJob', () => {
  beforeEach(() => {
    queryRawMock.mockReset();
    outboxMock.enqueue.mockReset();
    outboxMock.enqueue.mockResolvedValue({ id: 'enq-1' });
  });

  it('enqueues nothing when there is no drift across any kind', async () => {
    queryRawMock.mockResolvedValue([]);
    const summary = await runContextAtomReconciliationJob();
    expect(summary.conventionRevokesEnqueued).toBe(0);
    expect(summary.factRevokesEnqueued).toBe(0);
    expect(outboxMock.enqueue).not.toHaveBeenCalled();
    expect(queryRawMock).toHaveBeenCalledTimes(2);
  });

  it('enqueues a CONVENTION_REVOKE for each drifted convention', async () => {
    queryRawMock
      .mockResolvedValueOnce([
        { id: 'conv-1', workspaceId: 'ws-1' },
        { id: 'conv-2', workspaceId: 'ws-2' },
      ]) // conventions
      .mockResolvedValueOnce([]); // facts

    const summary = await runContextAtomReconciliationJob();

    expect(summary.conventionRevokesEnqueued).toBe(2);
    expect(outboxMock.enqueue).toHaveBeenCalledTimes(2);
    expect(outboxMock.enqueue.mock.calls[0][0]).toEqual({
      workspaceId: 'ws-1',
      kind: 'CONVENTION_REVOKE',
      payload: {
        conventionId: 'conv-1',
        workspaceId: 'ws-1',
        cause: 'reconcile',
      },
    });
    expect(outboxMock.enqueue.mock.calls[1][0]).toEqual({
      workspaceId: 'ws-2',
      kind: 'CONVENTION_REVOKE',
      // Corpus ledger: every revoke this sweep enqueues carries `cause: 'reconcile'`,
      // and it is asserted rather than tolerated: without it a nightly heal of
      // drifted rows would land in the corpus ledger indistinguishable from a
      // week of people archiving rules.
      payload: {
        conventionId: 'conv-2',
        workspaceId: 'ws-2',
        cause: 'reconcile',
      },
    });
  });

  it('uses the correct id key per kind (FACT_REVOKE uses factId)', async () => {
    queryRawMock
      .mockResolvedValueOnce([]) // conventions
      .mockResolvedValueOnce([{ id: 'tm-1', workspaceId: 'ws-1' }]); // facts

    const summary = await runContextAtomReconciliationJob();

    expect(summary.factRevokesEnqueued).toBe(1);
    const tmCall = outboxMock.enqueue.mock.calls.find(
      (c) => c[0].kind === 'FACT_REVOKE'
    );
    expect(tmCall[0].payload).toEqual({
      [STORED_FACT_ID_KEY]: 'tm-1',
      workspaceId: 'ws-1',
      cause: 'reconcile',
    });
  });

  it('keeps going when one row enqueue throws', async () => {
    queryRawMock
      .mockResolvedValueOnce([
        { id: 'conv-1', workspaceId: 'ws-1' },
        { id: 'conv-2', workspaceId: 'ws-2' },
        { id: 'conv-3', workspaceId: 'ws-3' },
      ])
      .mockResolvedValueOnce([]);
    outboxMock.enqueue
      .mockResolvedValueOnce({ id: 'enq-1' })
      .mockRejectedValueOnce(new Error('db hiccup'))
      .mockResolvedValueOnce({ id: 'enq-3' });

    const summary = await runContextAtomReconciliationJob();

    expect(summary.conventionRevokesEnqueued).toBe(2);
    expect(outboxMock.enqueue).toHaveBeenCalledTimes(3);
  });

  it('returns a non-negative durationMs', async () => {
    queryRawMock.mockResolvedValue([]);
    const summary = await runContextAtomReconciliationJob();
    expect(summary.durationMs).toBeGreaterThanOrEqual(0);
  });
});
