/**
 * Leader election for crons.
 *
 * Mocked-Prisma unit tests for `withLeaderLock`: a born-free row + a guarded
 * `updateMany` claim let exactly one instance run the job; a held lease makes
 * the rest skip; the lease is released (scoped to our ownership) in a finally,
 * even when the job throws.
 */
const mockPrisma = {
  cronLock: {
    upsert: jest.fn(),
    updateMany: jest.fn(),
  },
};

jest.mock('@/lib/utils/db', () => ({ prisma: mockPrisma }));
jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { withLeaderLock } from '@/lib/cron/leader-lock';

describe('withLeaderLock (leader election)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.cronLock.upsert.mockResolvedValue({});
  });

  it('runs fn when it wins the claim, then releases the lease', async () => {
    mockPrisma.cronLock.updateMany
      .mockResolvedValueOnce({ count: 1 }) // claim
      .mockResolvedValueOnce({ count: 1 }); // release
    const fn = jest.fn().mockResolvedValue(undefined);

    const ran = await withLeaderLock('digest:test', 1000, fn);

    expect(ran).toBe(true);
    expect(fn).toHaveBeenCalledTimes(1);

    // Claim uses the stale-or-free predicate so a crashed leader is reclaimable.
    const claim = mockPrisma.cronLock.updateMany.mock.calls[0][0];
    expect(claim.where.jobName).toBe('digest:test');
    expect(claim.where.OR).toEqual([
      { lockedAt: null },
      { expiresAt: { lt: expect.any(Date) } },
    ]);
    expect(claim.data).toEqual({
      lockedAt: expect.any(Date),
      lockedBy: expect.any(String),
      expiresAt: expect.any(Date),
    });

    // Release is scoped to our ownership and frees the lease.
    const release = mockPrisma.cronLock.updateMany.mock.calls[1][0];
    expect(release.where).toEqual({
      jobName: 'digest:test',
      lockedBy: expect.any(String),
    });
    expect(release.data).toEqual({
      lockedAt: null,
      lockedBy: null,
      expiresAt: null,
    });
  });

  it('skips fn (and does not release) when another instance holds the lease', async () => {
    mockPrisma.cronLock.updateMany.mockResolvedValueOnce({ count: 0 }); // claim fails
    const fn = jest.fn();

    const ran = await withLeaderLock('digest:test', 1000, fn);

    expect(ran).toBe(false);
    expect(fn).not.toHaveBeenCalled();
    expect(mockPrisma.cronLock.updateMany).toHaveBeenCalledTimes(1);
  });

  it('releases the lease even when fn throws', async () => {
    mockPrisma.cronLock.updateMany
      .mockResolvedValueOnce({ count: 1 }) // claim
      .mockResolvedValueOnce({ count: 1 }); // release
    const fn = jest.fn().mockRejectedValue(new Error('boom'));

    await expect(withLeaderLock('digest:test', 1000, fn)).rejects.toThrow(
      'boom'
    );
    // claim + release both ran.
    expect(mockPrisma.cronLock.updateMany).toHaveBeenCalledTimes(2);
  });

  describe('the lease is renewed while fn runs', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('extends ITS OWN claim every third of the lease, and stops after fn', async () => {
      mockPrisma.cronLock.updateMany.mockResolvedValue({ count: 1 });
      let finish: () => void = () => undefined;
      const fn = jest.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          })
      );

      const running = withLeaderLock('digest:test', 30_000, fn);
      // Let the claim land and fn start.
      await jest.advanceTimersByTimeAsync(0);
      const claim = mockPrisma.cronLock.updateMany.mock.calls[0][0];

      // Past the original lease: without renewal a peer could claim it now.
      await jest.advanceTimersByTimeAsync(31_000);
      const renewals = mockPrisma.cronLock.updateMany.mock.calls
        .slice(1)
        .map((call) => call[0]);
      expect(renewals).toHaveLength(3);
      for (const renewal of renewals) {
        expect(renewal.where).toEqual({
          jobName: 'digest:test',
          lockedBy: claim.data.lockedBy,
          lockedAt: claim.data.lockedAt,
        });
        expect(renewal.data.expiresAt.getTime()).toBeGreaterThan(
          claim.data.expiresAt.getTime()
        );
      }

      finish();
      await running;
      const callsAfter = mockPrisma.cronLock.updateMany.mock.calls.length;
      await jest.advanceTimersByTimeAsync(60_000);
      // Cleared in finally: no renewal after the release.
      expect(mockPrisma.cronLock.updateMany.mock.calls.length).toBe(callsAfter);
    });

    it('clears the renewal even when fn throws', async () => {
      mockPrisma.cronLock.updateMany.mockResolvedValue({ count: 1 });
      const fn = jest.fn().mockRejectedValue(new Error('job broke'));

      await expect(withLeaderLock('digest:test', 30_000, fn)).rejects.toThrow(
        'job broke'
      );
      const callsAfter = mockPrisma.cronLock.updateMany.mock.calls.length;
      await jest.advanceTimersByTimeAsync(60_000);
      expect(mockPrisma.cronLock.updateMany.mock.calls.length).toBe(callsAfter);
    });
  });
});
