const findFirstMock = jest.fn();
const updateMock = jest.fn();
const createMock = jest.fn();

const prismaMock = {
  recommendation: {
    findFirst: findFirstMock,
    update: updateMock,
    create: createMock,
  },
};

jest.mock('@/lib/utils/db', () => ({
  prisma: prismaMock,
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { RecommendationStatus, RecommendationType } from '@prisma/client';

import { RecommendationService } from '@/services/recommendation.service';

type WhereArg = { where: Record<string, unknown> };

const FREEZE_BODY =
  'Freeze deploys to staging and production until the schema migration lands.';

beforeEach(() => {
  jest.clearAllMocks();
  findFirstMock.mockReset().mockResolvedValue(null);
  updateMock.mockReset().mockResolvedValue({ id: 'rec_keep' });
  createMock
    .mockReset()
    .mockImplementation(({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({ id: 'rec_new', ...data })
    );
});

describe('createProposal: pending-duplicate backstop', () => {
  it('collapses an active PENDING duplicate: bumps uniqueUserCount, no insert, returns null', async () => {
    // 1st findFirst = suppressed-by-bodyHash check (none); 2nd = active dup (hit).
    findFirstMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'rec_keep' });

    const svc = new RecommendationService();
    const result = await svc.createProposal({
      type: RecommendationType.CONVENTION,
      body: FREEZE_BODY,
      workspaceId: 'ws_1',
    });

    expect(result).toBeNull();
    expect(createMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(updateMock).toHaveBeenCalledWith({
      where: { id: 'rec_keep' },
      data: { uniqueUserCount: { increment: 1 } },
    });

    // The dedup query is keyed exactly like the nightly sweep:
    // (workspaceId, type, bodyHash) over PENDING, oldest first.
    const dupWhere = (findFirstMock.mock.calls[1][0] as WhereArg).where;
    expect(dupWhere.workspaceId).toBe('ws_1');
    expect(dupWhere.type).toBe(RecommendationType.CONVENTION);
    expect(dupWhere.status).toBe(RecommendationStatus.PENDING);
    expect(typeof dupWhere.bodyHash).toBe('string');
    expect((dupWhere.bodyHash as string).length).toBeGreaterThan(0);
  });

  it('inserts a new proposal when no active duplicate exists', async () => {
    findFirstMock.mockResolvedValue(null); // suppressed: none; active dup: none

    const svc = new RecommendationService();
    const result = await svc.createProposal({
      type: RecommendationType.CONVENTION,
      body: 'Always run database migrations before deploying.',
      workspaceId: 'ws_1',
    });

    expect(createMock).toHaveBeenCalledTimes(1);
    expect(updateMock).not.toHaveBeenCalled();
    expect(result).not.toBeNull();
    expect((result as { id: string }).id).toBe('rec_new');
  });

  it('two identical captures yield ONE row reinforced to uniqueUserCount 2', async () => {
    const svc = new RecommendationService();

    // First capture: no suppressed, no active dup → insert (count starts at 1).
    findFirstMock.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    const first = await svc.createProposal({
      type: RecommendationType.CONVENTION,
      body: FREEZE_BODY,
      workspaceId: 'ws_1',
    });
    expect(first).not.toBeNull();
    const firstData = (
      createMock.mock.calls[0][0] as { data: { uniqueUserCount: number } }
    ).data;
    expect(firstData.uniqueUserCount).toBe(1);

    // Second identical capture: no suppressed, active dup found → collapse.
    findFirstMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'rec_new' });
    const second = await svc.createProposal({
      type: RecommendationType.CONVENTION,
      body: FREEZE_BODY,
      workspaceId: 'ws_1',
    });
    expect(second).toBeNull();
    expect(createMock).toHaveBeenCalledTimes(1); // still only ONE insert
    expect(updateMock).toHaveBeenCalledWith({
      where: { id: 'rec_new' },
      data: { uniqueUserCount: { increment: 1 } },
    });
  });
});
