const conventionMock = {
  findMany: jest.fn(),
};

jest.mock('@/lib/utils/db', () => ({
  prisma: {
    convention: conventionMock,
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { ConventionService } from '@/services/convention.service';

const WS = 'ws_k7';
const SOURCE = 'src_claude_md';

beforeEach(() => {
  jest.clearAllMocks();
  conventionMock.findMany.mockResolvedValue([]);
});

describe('ConventionService.list: the source filter', () => {
  it('narrows to one uploaded document when sourceId is given', async () => {
    await new ConventionService().list(WS, {
      status: 'DRAFT' as never,
      sourceId: SOURCE,
    });

    expect(conventionMock.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          workspaceId: WS,
          status: 'DRAFT',
          sourceId: SOURCE,
        }),
      })
    );
  });

  it('does not constrain sourceId on the unfiltered inbox', async () => {
    await new ConventionService().list(WS, { status: 'DRAFT' as never });

    const where = conventionMock.findMany.mock.calls[0][0].where;
    expect(where).not.toHaveProperty('sourceId');
  });
});
