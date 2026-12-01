const conventionMock = {
  update: jest.fn(),
  updateMany: jest.fn(),
  findFirst: jest.fn(),
  findMany: jest.fn(),
};

const factMock = {
  update: jest.fn(),
  updateMany: jest.fn(),
  findFirst: jest.fn(),
  findMany: jest.fn(),
};

jest.mock('@/lib/utils/db', () => ({
  prisma: { convention: conventionMock, fact: factMock },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getContextVersionService: () => ({ bump: jest.fn() }),
    getContextOutboxService: () => ({
      enqueue: jest.fn().mockResolvedValue({}),
    }),
    getKnowledgeGraphService: () => ({ recordReviewCatch: jest.fn() }),
  },
}));

import { ConventionCategory, ConventionStatus, FactType } from '@prisma/client';

import { ConventionService } from '@/services/convention.service';
import { FactService } from '@/services/fact.service';

const WS = 'ws_restore';

const convention = (status: ConventionStatus) => ({
  id: 'conv_1',
  body: 'Never force-push to master.',
  workspaceId: WS,
  category: ConventionCategory.WORKFLOW,
  scopeLevel: 'WORKSPACE',
  spaceId: null,
  spaceIds: [],
  kind: 'CONVENTION',
  autoProvisional: false,
  alwaysInject: false,
  ownerId: null,
  createdById: 'usr_1',
  status,
});

const memory = (status: ConventionStatus) => ({
  id: 'mem_1',
  name: 'The release window',
  description: 'When we ship.',
  content: 'Tuesdays, never Fridays.',
  workspaceId: WS,
  type: FactType.REFERENCE,
  category: ConventionCategory.WORKFLOW,
  scopeLevel: 'WORKSPACE',
  spaceId: null,
  ownerId: null,
  createdById: 'usr_1',
  status,
});

/** The `data` the service actually wrote, whatever else it passed. */
const writtenData = (mock: jest.Mock): Record<string, unknown> =>
  (mock.mock.calls[0][0] as { data: Record<string, unknown> }).data;

let conventions: ConventionService;
let memories: FactService;

beforeEach(() => {
  jest.clearAllMocks();
  conventionMock.updateMany.mockResolvedValue({ count: 1 });
  factMock.updateMany.mockResolvedValue({ count: 1 });
  conventionMock.findMany.mockResolvedValue([]);
  factMock.findMany.mockResolvedValue([]);
  conventions = new ConventionService();
  memories = new FactService();
});

describe('ConventionService.update: restore stamps lastReviewedAt', () => {
  it('stamps on ARCHIVED → ACTIVE', async () => {
    conventionMock.findFirst.mockResolvedValue(
      convention(ConventionStatus.ARCHIVED)
    );
    conventionMock.update.mockResolvedValue(
      convention(ConventionStatus.ACTIVE)
    );

    await conventions.update('conv_1', WS, { status: ConventionStatus.ACTIVE });

    expect(writtenData(conventionMock.update).lastReviewedAt).toBeInstanceOf(
      Date
    );
  });

  it('stamps on DRAFT → ACTIVE, because approving a draft is reviewing it', async () => {
    conventionMock.findFirst.mockResolvedValue(
      convention(ConventionStatus.DRAFT)
    );
    conventionMock.update.mockResolvedValue(
      convention(ConventionStatus.ACTIVE)
    );

    await conventions.update('conv_1', WS, { status: ConventionStatus.ACTIVE });

    expect(writtenData(conventionMock.update).lastReviewedAt).toBeInstanceOf(
      Date
    );
  });

  it('does NOT stamp an edit to a rule that was already active', async () => {
    // Otherwise every typo fix would buy a rule another full window, and the
    // marker would stop meaning "somebody confirmed this is still true".
    conventionMock.findFirst.mockResolvedValue(
      convention(ConventionStatus.ACTIVE)
    );
    conventionMock.update.mockResolvedValue(
      convention(ConventionStatus.ACTIVE)
    );

    await conventions.update('conv_1', WS, {
      body: 'Never force-push to master, ever.',
    });

    expect(writtenData(conventionMock.update)).not.toHaveProperty(
      'lastReviewedAt'
    );
  });

  it('does NOT stamp an archive', async () => {
    conventionMock.findFirst.mockResolvedValue(
      convention(ConventionStatus.ACTIVE)
    );
    conventionMock.update.mockResolvedValue(
      convention(ConventionStatus.ARCHIVED)
    );

    await conventions.update('conv_1', WS, {
      status: ConventionStatus.ARCHIVED,
    });

    expect(writtenData(conventionMock.update)).not.toHaveProperty(
      'lastReviewedAt'
    );
  });

  it('an explicit timestamp from the caller wins: "still true" sends its own', async () => {
    const theirs = new Date('2026-01-01T00:00:00.000Z');
    conventionMock.findFirst.mockResolvedValue(
      convention(ConventionStatus.ARCHIVED)
    );
    conventionMock.update.mockResolvedValue(
      convention(ConventionStatus.ACTIVE)
    );

    await conventions.update('conv_1', WS, {
      status: ConventionStatus.ACTIVE,
      lastReviewedAt: theirs,
    });

    expect(writtenData(conventionMock.update).lastReviewedAt).toBe(theirs);
  });
});

describe('ConventionService.bulkUpdateStatus: the bulk bar is a restore too', () => {
  it('stamps only the rows that actually transitioned', async () => {
    // `c_active` was already ACTIVE: the sweep skips it, and so must the stamp.
    conventionMock.findMany.mockImplementation((args: { select?: unknown }) =>
      Promise.resolve(args.select ? [{ id: 'c_active' }] : [])
    );

    await conventions.bulkUpdateStatus(
      WS,
      ['c_active', 'c_archived'],
      ConventionStatus.ACTIVE
    );

    const stampCall = conventionMock.updateMany.mock.calls.find(
      (call) =>
        'lastReviewedAt' in (call[0] as { data: Record<string, unknown> }).data
    );
    expect(stampCall).toBeDefined();
    expect(
      (stampCall![0] as { where: { id: { in: string[] } } }).where.id.in
    ).toEqual(['c_archived']);
  });

  it('writes no stamp statement when every selected row was already active', async () => {
    conventionMock.findMany.mockImplementation((args: { select?: unknown }) =>
      Promise.resolve(args.select ? [{ id: 'c_active' }] : [])
    );

    await conventions.bulkUpdateStatus(
      WS,
      ['c_active'],
      ConventionStatus.ACTIVE
    );

    expect(
      conventionMock.updateMany.mock.calls.filter(
        (call) =>
          'lastReviewedAt' in
          (call[0] as { data: Record<string, unknown> }).data
      )
    ).toHaveLength(0);
  });

  it('does not stamp a bulk archive', async () => {
    conventionMock.findMany.mockImplementation((args: { select?: unknown }) =>
      Promise.resolve(args.select ? [{ id: 'c_active' }] : [])
    );

    await conventions.bulkUpdateStatus(
      WS,
      ['c_active'],
      ConventionStatus.ARCHIVED
    );

    expect(
      conventionMock.updateMany.mock.calls.filter(
        (call) =>
          'lastReviewedAt' in
          (call[0] as { data: Record<string, unknown> }).data
      )
    ).toHaveLength(0);
  });
});

describe('FactService: the same contract on the other kind', () => {
  it('stamps a single restore', async () => {
    factMock.findFirst.mockResolvedValue(memory(ConventionStatus.ARCHIVED));
    factMock.update.mockResolvedValue(memory(ConventionStatus.ACTIVE));

    await memories.update('mem_1', WS, { status: ConventionStatus.ACTIVE });

    expect(writtenData(factMock.update).lastReviewedAt).toBeInstanceOf(Date);
  });

  it('does not stamp an edit to a live memory', async () => {
    factMock.findFirst.mockResolvedValue(memory(ConventionStatus.ACTIVE));
    factMock.update.mockResolvedValue(memory(ConventionStatus.ACTIVE));

    await memories.update('mem_1', WS, { content: 'Tuesdays only.' });

    expect(writtenData(factMock.update)).not.toHaveProperty('lastReviewedAt');
  });

  it('stamps only the transitioned rows in a bulk restore', async () => {
    factMock.findMany.mockImplementation((args: { select?: unknown }) =>
      Promise.resolve(args.select ? [{ id: 'm_active' }] : [])
    );

    await memories.bulkUpdateStatus(
      WS,
      ['m_active', 'm_archived'],
      ConventionStatus.ACTIVE
    );

    const stampCall = factMock.updateMany.mock.calls.find(
      (call) =>
        'lastReviewedAt' in (call[0] as { data: Record<string, unknown> }).data
    );
    expect(stampCall).toBeDefined();
    expect(
      (stampCall![0] as { where: { id: { in: string[] } } }).where.id.in
    ).toEqual(['m_archived']);
  });
});

/**
 * TEAM_WEEK_ONE review: the daily expiry sweep archives an ACTIVE row whose
 * `expiresAt` has passed, so a rule restored after its date was archived again
 * the next morning. Agent captures carry dates now, so this path is common.
 */
describe('a restore outlives a date that has passed', () => {
  const PASSED = new Date(Date.now() - 86_400_000);
  const AHEAD = new Date(Date.now() + 86_400_000);

  it.each([
    [
      'a rule',
      () => conventionMock,
      () =>
        conventions.update('conv_1', WS, { status: ConventionStatus.ACTIVE }),
      convention,
    ],
    [
      'a fact',
      () => factMock,
      () => memories.update('mem_1', WS, { status: ConventionStatus.ACTIVE }),
      memory,
    ],
  ] as const)(
    'clears the passed date of %s on ARCHIVED → ACTIVE',
    async (_label, mock, restore, row) => {
      mock().findFirst.mockResolvedValue({
        ...row(ConventionStatus.ARCHIVED),
        expiresAt: PASSED,
      });
      mock().update.mockResolvedValue(row(ConventionStatus.ACTIVE));

      await restore();

      expect(writtenData(mock().update).expiresAt).toBeNull();
    }
  );

  it('keeps a date still ahead, and one the caller sends', async () => {
    conventionMock.findFirst.mockResolvedValue({
      ...convention(ConventionStatus.ARCHIVED),
      expiresAt: AHEAD,
    });
    conventionMock.update.mockResolvedValue(
      convention(ConventionStatus.ACTIVE)
    );
    await conventions.update('conv_1', WS, { status: ConventionStatus.ACTIVE });
    expect(writtenData(conventionMock.update)).not.toHaveProperty('expiresAt');

    conventionMock.update.mockClear();
    conventionMock.findFirst.mockResolvedValue({
      ...convention(ConventionStatus.ARCHIVED),
      expiresAt: PASSED,
    });
    await conventions.update('conv_1', WS, {
      status: ConventionStatus.ACTIVE,
      expiresAt: AHEAD,
    });
    expect(writtenData(conventionMock.update).expiresAt).toBe(AHEAD);
  });

  it('leaves the date of an edit to a rule that was already active', async () => {
    conventionMock.findFirst.mockResolvedValue({
      ...convention(ConventionStatus.ACTIVE),
      expiresAt: PASSED,
    });
    conventionMock.update.mockResolvedValue(
      convention(ConventionStatus.ACTIVE)
    );

    await conventions.update('conv_1', WS, {
      body: 'Never force-push to main.',
    });

    expect(writtenData(conventionMock.update)).not.toHaveProperty('expiresAt');
  });

  // Week-one review: the rule half of the bulk bar had no test.
  it('clears passed dates on the restored rules of a bulk restore only', async () => {
    conventionMock.findMany.mockImplementation((args: { select?: unknown }) =>
      Promise.resolve(args.select ? [{ id: 'c_active' }] : [])
    );

    await conventions.bulkUpdateStatus(
      WS,
      ['c_active', 'c_archived'],
      ConventionStatus.ACTIVE
    );

    const clearCall = conventionMock.updateMany.mock.calls.find(
      (call) =>
        (call[0] as { data: Record<string, unknown> }).data.expiresAt === null
    );
    expect(clearCall![0]).toMatchObject({
      where: {
        id: { in: ['c_archived'] },
        workspaceId: WS,
        expiresAt: { lte: expect.any(Date) },
      },
    });
  });

  it('clears passed dates on the restored rows of a bulk restore only', async () => {
    factMock.findMany.mockImplementation((args: { select?: unknown }) =>
      Promise.resolve(args.select ? [{ id: 'm_active' }] : [])
    );

    await memories.bulkUpdateStatus(
      WS,
      ['m_active', 'm_archived'],
      ConventionStatus.ACTIVE
    );

    const clearCall = factMock.updateMany.mock.calls.find(
      (call) =>
        (call[0] as { data: Record<string, unknown> }).data.expiresAt === null
    );
    expect(clearCall![0]).toMatchObject({
      where: {
        id: { in: ['m_archived'] },
        expiresAt: { lte: expect.any(Date) },
      },
    });
  });
});
