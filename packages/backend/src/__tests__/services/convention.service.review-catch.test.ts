const recordReviewCatchMock = jest.fn();
const enqueueMock = jest.fn();
const bumpMock = jest.fn();

jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getContextOutboxService: jest.fn(() => ({ enqueue: enqueueMock })),
    getContextVersionService: jest.fn(() => ({ bump: bumpMock })),
    getKnowledgeGraphService: jest.fn(() => ({
      recordReviewCatch: recordReviewCatchMock,
    })),
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const findFirstConvention = jest.fn();
const updateConvention = jest.fn();
jest.mock('@/lib/utils/db', () => ({
  prisma: {
    convention: {
      findFirst: findFirstConvention,
      update: updateConvention,
      // An ACTIVE row is now claimed ACTIVE -> ARCHIVED conditionally, then
      // read back; the read returns whatever the test set as the archived row.
      updateMany: jest.fn(async () => ({ count: 1 })),
      findUniqueOrThrow: (...args: unknown[]) => updateConvention(...args),
    },
  },
}));

import { ConventionService } from '@/services/convention.service';

// fireKgHook is a fire-and-forget IIFE; let it run before asserting.
const flush = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  jest.clearAllMocks();
  recordReviewCatchMock.mockReset();
  enqueueMock.mockReset().mockResolvedValue(undefined);
  bumpMock.mockReset().mockResolvedValue(undefined);
  findFirstConvention.mockReset();
  updateConvention.mockReset();
});

describe('ConventionService.archive REVIEW_CATCH producer', () => {
  const archivedRow = {
    id: 'conv_1',
    body: 'use pnpm',
    category: 'TOOLING',
    scopeLevel: 'PROJECT',
    workspaceId: 'ws_1',
    spaceId: 'proj_1',
    kind: 'CONVENTION',
    status: 'ARCHIVED',
  };

  it('fires recordReviewCatch with the canonical atom id when archiving an ACTIVE convention', async () => {
    findFirstConvention.mockResolvedValue({ id: 'conv_1', status: 'ACTIVE' });
    updateConvention.mockResolvedValue(archivedRow);

    await new ConventionService().archive('conv_1', 'ws_1');
    await flush();

    expect(recordReviewCatchMock).toHaveBeenCalledTimes(1);
    expect(recordReviewCatchMock).toHaveBeenCalledWith({
      workspaceId: 'ws_1',
      atomId: 'ka_conv_conv_1',
      spaceId: 'proj_1',
      reason: 'revoke',
    });
  });

  it('does NOT fire when the convention was already inactive (no revoke hook)', async () => {
    findFirstConvention.mockResolvedValue({ id: 'conv_2', status: 'ARCHIVED' });
    updateConvention.mockResolvedValue({ ...archivedRow, id: 'conv_2' });

    await new ConventionService().archive('conv_2', 'ws_1');
    await flush();

    expect(recordReviewCatchMock).not.toHaveBeenCalled();
  });

  describe('a MACHINE retirement is not a review catch', () => {
    it('does NOT fire for subject-death', async () => {
      findFirstConvention.mockResolvedValue({ id: 'conv_3', status: 'ACTIVE' });
      updateConvention.mockResolvedValue({ ...archivedRow, id: 'conv_3' });

      await new ConventionService().archive('conv_3', 'ws_1', 'subject-death');
      await flush();

      expect(recordReviewCatchMock).not.toHaveBeenCalled();
      expect(enqueueMock).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({ cause: 'subject-death' }),
        })
      );
    });

    it('does NOT fire for the expiry sweep either', async () => {
      findFirstConvention.mockResolvedValue({
        id: 'conv_4',
        status: 'ACTIVE',
        expiresAt: new Date(Date.now() - 1000),
      });
      updateConvention.mockResolvedValue({ ...archivedRow, id: 'conv_4' });

      await new ConventionService().archive('conv_4', 'ws_1');
      await flush();

      expect(recordReviewCatchMock).not.toHaveBeenCalled();
      expect(enqueueMock).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({ cause: 'expiry' }),
        })
      );
    });
  });
});
