const conventionMock = {
  create: jest.fn(),
  update: jest.fn(),
  updateMany: jest.fn(),
  findFirst: jest.fn(),
  findMany: jest.fn(),
};

jest.mock('@/lib/utils/db', () => ({
  prisma: { convention: conventionMock },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

// The KG hook is fire-and-forget through the registry; stub the whole chain so
// these tests stay about the columns.
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getContextVersionService: () => ({ bump: jest.fn() }),
    getContextOutboxService: () => ({
      enqueue: jest.fn().mockResolvedValue({}),
    }),
    getKnowledgeGraphService: () => ({ recordReviewCatch: jest.fn() }),
  },
}));

import { ContextScopeLevel } from '@prisma/client';

import {
  ConventionService,
  normalizeConventionScope,
} from '@/services/convention.service';

const WS = 'ws_wf4';
const ENGINEERING = 'proj_engineering';
const DESIGN = 'proj_design';

const dataOf = (mock: jest.Mock): Record<string, unknown> =>
  mock.mock.calls[0][0].data as Record<string, unknown>;

beforeEach(() => {
  jest.clearAllMocks();
  conventionMock.create.mockResolvedValue({ status: 'DRAFT' });
  conventionMock.update.mockResolvedValue({ status: 'DRAFT' });
  conventionMock.updateMany.mockResolvedValue({ count: 0 });
  conventionMock.findMany.mockResolvedValue([]);
});

describe('normalizeConventionScope', () => {
  it('widens a single spaceId into a one-element set', () => {
    expect(
      normalizeConventionScope({
        scopeLevel: ContextScopeLevel.PROJECT,
        spaceId: ENGINEERING,
      })
    ).toEqual({
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId: ENGINEERING,
      spaceIds: [ENGINEERING],
    });
  });

  it('mirrors the FIRST entry into the legacy column', () => {
    expect(
      normalizeConventionScope({
        scopeLevel: ContextScopeLevel.PROJECT,
        spaceIds: [DESIGN, ENGINEERING],
      })
    ).toEqual({
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId: DESIGN,
      spaceIds: [DESIGN, ENGINEERING],
    });
  });

  it('empties BOTH columns at workspace scope', () => {
    // Reach does not come from a target list at this level; writing one would
    // make `scopeLevel` look derivable from the array when it is not.
    expect(
      normalizeConventionScope({
        scopeLevel: ContextScopeLevel.WORKSPACE,
        spaceId: ENGINEERING,
        spaceIds: [DESIGN],
      })
    ).toEqual({
      scopeLevel: ContextScopeLevel.WORKSPACE,
      spaceId: null,
      spaceIds: [],
    });
  });

  it('dedupes a target named twice', () => {
    expect(
      normalizeConventionScope({
        scopeLevel: ContextScopeLevel.PROJECT,
        spaceIds: [ENGINEERING, ENGINEERING, DESIGN],
      }).spaceIds
    ).toEqual([ENGINEERING, DESIGN]);
  });
});

describe('create: both columns, from one place', () => {
  it('writes the set alongside the mirror', async () => {
    await new ConventionService().create({
      body: 'Use named exports',
      category: 'CODE_STYLE' as never,
      workspaceId: WS,
      createdById: 'usr_1',
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceIds: [ENGINEERING, DESIGN],
    });

    expect(dataOf(conventionMock.create)).toMatchObject({
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId: ENGINEERING,
      spaceIds: [ENGINEERING, DESIGN],
    });
  });

  it('leaves a pre-slice caller byte-identical: one spaceId, one target', async () => {
    await new ConventionService().create({
      body: 'Use named exports',
      category: 'CODE_STYLE' as never,
      workspaceId: WS,
      createdById: 'usr_1',
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId: DESIGN,
    });

    expect(dataOf(conventionMock.create)).toMatchObject({
      spaceId: DESIGN,
      spaceIds: [DESIGN],
    });
  });
});

describe('update: the scope half moves together or not at all', () => {
  const existing = {
    id: 'conv_1',
    status: 'ACTIVE',
    scopeLevel: ContextScopeLevel.PROJECT,
    spaceId: ENGINEERING,
    spaceIds: [ENGINEERING],
  };

  beforeEach(() => {
    conventionMock.findFirst.mockResolvedValue(existing);
    conventionMock.update.mockResolvedValue({ ...existing, status: 'DRAFT' });
  });

  it('does not touch either column when no scope field was passed', async () => {
    await new ConventionService().update('conv_1', WS, { alwaysInject: true });

    const data = dataOf(conventionMock.update);
    expect(data).not.toHaveProperty('spaceId');
    expect(data).not.toHaveProperty('spaceIds');
  });

  it('replaces the set when a single spaceId is written', async () => {
    await new ConventionService().update('conv_1', WS, { spaceId: DESIGN });

    expect(dataOf(conventionMock.update)).toMatchObject({
      spaceId: DESIGN,
      spaceIds: [DESIGN],
    });
  });

  it('re-normalizes both when only scopeLevel changes', async () => {
    await new ConventionService().update('conv_1', WS, {
      scopeLevel: ContextScopeLevel.WORKSPACE,
    });

    expect(dataOf(conventionMock.update)).toMatchObject({
      spaceId: null,
      spaceIds: [],
    });
  });

  it('inherits a LEGACY row’s mirror column rather than reading its empty array as "targets nothing"', async () => {
    // The 235 dev rows this slice backfilled all looked like this beforehand.
    conventionMock.findFirst.mockResolvedValue({
      ...existing,
      spaceIds: [],
    });

    await new ConventionService().update('conv_1', WS, {
      scopeLevel: ContextScopeLevel.PROJECT,
    });

    expect(dataOf(conventionMock.update)).toMatchObject({
      spaceId: ENGINEERING,
      spaceIds: [ENGINEERING],
    });
  });
});

describe('bulkRescope, the multi-target writer', () => {
  it('accepts a target set', async () => {
    await new ConventionService().bulkRescope(WS, ['conv_1', 'conv_2'], {
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId: null,
      spaceIds: [ENGINEERING, DESIGN],
    });

    expect(dataOf(conventionMock.updateMany)).toEqual({
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId: ENGINEERING,
      spaceIds: [ENGINEERING, DESIGN],
    });
  });

  it('keeps every existing single-target caller working unchanged', async () => {
    await new ConventionService().bulkRescope(WS, ['conv_1'], {
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId: DESIGN,
    });

    expect(dataOf(conventionMock.updateMany)).toEqual({
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId: DESIGN,
      spaceIds: [DESIGN],
    });
  });
});
