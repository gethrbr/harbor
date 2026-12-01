// Outbox worker tick tests.
// Verify the kind-by-kind dispatch counters + that an empty claim is a
// no-op. The actual claim/dispatch logic is exercised in
// context-outbox.service.test.ts.

const outboxMock = {
  claimBatch: jest.fn(),
  dispatch: jest.fn(),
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

import { runContextOutboxTick } from '@/jobs/context-outbox.worker';

describe('runContextOutboxTick', () => {
  beforeEach(() => {
    outboxMock.claimBatch.mockReset();
    outboxMock.dispatch.mockReset();
  });

  it('is a no-op when nothing is claimable', async () => {
    outboxMock.claimBatch.mockResolvedValue([]);
    const result = await runContextOutboxTick();
    expect(result).toEqual({ claimed: 0, done: 0, retried: 0, failed: 0 });
    expect(outboxMock.dispatch).not.toHaveBeenCalled();
  });

  it('aggregates DONE / PENDING / FAILED outcomes across the batch', async () => {
    const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
    outboxMock.claimBatch.mockResolvedValue(rows);
    outboxMock.dispatch
      .mockResolvedValueOnce('DONE')
      .mockResolvedValueOnce('PENDING')
      .mockResolvedValueOnce('DONE')
      .mockResolvedValueOnce('FAILED');

    const result = await runContextOutboxTick();
    expect(result).toEqual({ claimed: 4, done: 2, retried: 1, failed: 1 });
    expect(outboxMock.dispatch).toHaveBeenCalledTimes(4);
  });
});
