// Char-budget control service.
// Verifies get returns the manager value + the effective fallback, and set
// clamps into range, resets to default on null, and bumps contextVersion so
// a client caching the bundle refetches it.

const workspaceFindUniqueMock = jest.fn();
const workspaceUpdateMock = jest.fn();
const bumpContextVersionMock = jest.fn();

jest.mock('@/lib/utils/db', () => ({
  prisma: {
    workspace: {
      findUnique: workspaceFindUniqueMock,
      update: workspaceUpdateMock,
    },
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getContextVersionService: jest.fn(() => ({ bump: bumpContextVersionMock })),
  },
}));

import {
  CONTEXT_DEFAULT_CHAR_BUDGET,
  CONTEXT_MAX_CHAR_BUDGET,
  CONTEXT_MIN_CHAR_BUDGET,
} from '@/lib/constants/context-budget';
import { ContextOverviewService } from '@/services/context-overview.service';

beforeEach(() => {
  jest.clearAllMocks();
  workspaceFindUniqueMock.mockReset();
  workspaceUpdateMock.mockReset().mockResolvedValue({});
  bumpContextVersionMock.mockReset().mockResolvedValue(undefined);
});

describe('ContextOverviewService.getCharBudget', () => {
  it('returns the manager-set value + bounds', async () => {
    workspaceFindUniqueMock.mockResolvedValue({ contextCharBudget: 4000 });

    const svc = new ContextOverviewService();
    const result = await svc.getCharBudget('ws_1');

    expect(result).toEqual({
      budget: 4000,
      effectiveBudget: 4000,
      min: CONTEXT_MIN_CHAR_BUDGET,
      max: CONTEXT_MAX_CHAR_BUDGET,
      default: CONTEXT_DEFAULT_CHAR_BUDGET,
    });
  });

  it('falls back to the default when the workspace has no budget set', async () => {
    workspaceFindUniqueMock.mockResolvedValue({ contextCharBudget: null });

    const svc = new ContextOverviewService();
    const result = await svc.getCharBudget('ws_1');

    expect(result.budget).toBeNull();
    expect(result.effectiveBudget).toBe(CONTEXT_DEFAULT_CHAR_BUDGET);
  });

  it('throws 404 when the workspace is missing', async () => {
    workspaceFindUniqueMock.mockResolvedValue(null);

    const svc = new ContextOverviewService();
    await expect(svc.getCharBudget('ws_x')).rejects.toThrow(
      'Workspace not found'
    );
  });
});

describe('ContextOverviewService.setCharBudget', () => {
  it('persists an in-range value and bumps contextVersion', async () => {
    workspaceFindUniqueMock.mockResolvedValue({ id: 'ws_1' });

    const svc = new ContextOverviewService();
    const result = await svc.setCharBudget('ws_1', 3000);

    expect(workspaceUpdateMock).toHaveBeenCalledWith({
      where: { id: 'ws_1' },
      data: { contextCharBudget: 3000 },
    });
    expect(bumpContextVersionMock).toHaveBeenCalledWith('ws_1');
    expect(result.budget).toBe(3000);
    expect(result.effectiveBudget).toBe(3000);
  });

  it('clamps an over-max value before persisting (defense-in-depth)', async () => {
    workspaceFindUniqueMock.mockResolvedValue({ id: 'ws_1' });

    const svc = new ContextOverviewService();
    const result = await svc.setCharBudget('ws_1', 999_999);

    expect(workspaceUpdateMock).toHaveBeenCalledWith({
      where: { id: 'ws_1' },
      data: { contextCharBudget: CONTEXT_MAX_CHAR_BUDGET },
    });
    expect(result.budget).toBe(CONTEXT_MAX_CHAR_BUDGET);
  });

  it('clamps an under-min value up to the floor', async () => {
    workspaceFindUniqueMock.mockResolvedValue({ id: 'ws_1' });

    const svc = new ContextOverviewService();
    const result = await svc.setCharBudget('ws_1', 1);

    expect(result.budget).toBe(CONTEXT_MIN_CHAR_BUDGET);
  });

  it('resets to the server default when budget is null', async () => {
    workspaceFindUniqueMock.mockResolvedValue({ id: 'ws_1' });

    const svc = new ContextOverviewService();
    const result = await svc.setCharBudget('ws_1', null);

    expect(workspaceUpdateMock).toHaveBeenCalledWith({
      where: { id: 'ws_1' },
      data: { contextCharBudget: null },
    });
    expect(result.budget).toBeNull();
    expect(result.effectiveBudget).toBe(CONTEXT_DEFAULT_CHAR_BUDGET);
  });

  it('throws 404 without writing when the workspace is missing', async () => {
    workspaceFindUniqueMock.mockResolvedValue(null);

    const svc = new ContextOverviewService();
    await expect(svc.setCharBudget('ws_x', 3000)).rejects.toThrow(
      'Workspace not found'
    );
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
    expect(bumpContextVersionMock).not.toHaveBeenCalled();
  });
});
