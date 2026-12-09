// Unit tests for the live
// invalidation channel's primitives: bump (tx + non-tx paths) and get.

const workspaceUpdateMock = jest.fn();
const workspaceFindUniqueMock = jest.fn();

const mockPrismaState = {
  workspace: {
    update: workspaceUpdateMock,
    findUnique: workspaceFindUniqueMock,
  },
};

jest.mock('@/lib/utils/db', () => ({
  prisma: mockPrismaState,
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { ContextVersionService } from '@/services/context-version.service';

beforeEach(() => {
  jest.clearAllMocks();
  workspaceUpdateMock.mockReset();
  workspaceFindUniqueMock.mockReset();
});

describe('ContextVersionService.bump (default prisma client)', () => {
  it('increments contextVersion and returns the new value', async () => {
    workspaceUpdateMock.mockResolvedValue({ contextVersion: 7 });
    const svc = new ContextVersionService();
    const next = await svc.bump('ws_1');
    expect(next).toBe(7);
    expect(workspaceUpdateMock).toHaveBeenCalledWith({
      where: { id: 'ws_1' },
      data: { contextVersion: { increment: 1 } },
      select: { contextVersion: true },
    });
  });

  it('swallows errors on the default-client path and returns -1', async () => {
    workspaceUpdateMock.mockRejectedValue(new Error('db down'));
    const svc = new ContextVersionService();
    const next = await svc.bump('ws_1');
    expect(next).toBe(-1);
  });
});

describe('ContextVersionService.bump (tx client)', () => {
  it('routes the update through the passed transaction client', async () => {
    const txUpdate = jest.fn().mockResolvedValue({ contextVersion: 12 });
    // A fake of the one delegate `bump` uses, not a whole Prisma client.
    const tx = { workspace: { update: txUpdate } } as never;

    const svc = new ContextVersionService();
    const next = await svc.bump('ws_2', tx);
    expect(next).toBe(12);
    expect(txUpdate).toHaveBeenCalledTimes(1);
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });

  it('re-throws errors on the tx path so the caller can abort the transaction', async () => {
    const txUpdate = jest.fn().mockRejectedValue(new Error('serialization'));
    // A fake of the one delegate `bump` uses, not a whole Prisma client.
    const tx = { workspace: { update: txUpdate } } as never;

    const svc = new ContextVersionService();
    await expect(svc.bump('ws_3', tx)).rejects.toThrow('serialization');
  });
});

describe('ContextVersionService.get', () => {
  it('returns the workspace contextVersion', async () => {
    workspaceFindUniqueMock.mockResolvedValue({ contextVersion: 42 });
    const svc = new ContextVersionService();
    const v = await svc.get('ws_4');
    expect(v).toBe(42);
    expect(workspaceFindUniqueMock).toHaveBeenCalledWith({
      where: { id: 'ws_4' },
      select: { contextVersion: true },
    });
  });

  it('returns 0 when the workspace row is missing (defensive default)', async () => {
    workspaceFindUniqueMock.mockResolvedValue(null);
    const svc = new ContextVersionService();
    const v = await svc.get('ws_missing');
    expect(v).toBe(0);
  });
});
