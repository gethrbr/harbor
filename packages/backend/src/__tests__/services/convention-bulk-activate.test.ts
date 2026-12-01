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

const enqueue = jest.fn().mockResolvedValue({});
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getContextVersionService: () => ({ bump: jest.fn() }),
    getContextOutboxService: () => ({ enqueue }),
    getKnowledgeGraphService: () => ({ recordReviewCatch: jest.fn() }),
  },
}));

import { ConventionCategory, ConventionStatus } from '@prisma/client';

import { ConventionService } from '@/services/convention.service';

const WS = 'ws_bulk';

const row = (id: string, body: string) => ({
  id,
  body,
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
  status: ConventionStatus.ACTIVE,
});

const wireFindMany = (opts: {
  previouslyActive: string[];
  selected: ReturnType<typeof row>[];
  /** What `archiveContradicting`'s category sweep returns, if it runs at all. */
  categorySweep?: ReturnType<typeof row>[];
}) => {
  conventionMock.findMany.mockImplementation(
    (args: { where: Record<string, unknown>; select?: unknown }) => {
      if (args.select) {
        return Promise.resolve(opts.previouslyActive.map((id) => ({ id })));
      }
      if ('id' in args.where && typeof args.where.id === 'object') {
        const idClause = args.where.id as { in?: string[]; not?: string };
        if (idClause.in) return Promise.resolve(opts.selected);
      }
      // The remaining shape is archiveContradicting's `id: { not: … }` sweep.
      return Promise.resolve(opts.categorySweep ?? []);
    }
  );
};

/** The supersession sweep's write, told apart from the status flip and from
 *  the restore stamp by what it sets. */
const supersessionWrites = () =>
  conventionMock.updateMany.mock.calls.filter(
    (call) => call[0]?.data?.status === ConventionStatus.ARCHIVED
  );

let service: ConventionService;

beforeEach(() => {
  jest.clearAllMocks();
  conventionMock.updateMany.mockResolvedValue({ count: 1 });
  service = new ConventionService();
});

describe('bulkUpdateStatus(ACTIVE): already-active rows', () => {
  it('runs no supersession sweep when every selected row is already ACTIVE', async () => {
    const rows = [row('c1', 'Deploys freeze on Friday'), row('c2', 'Use pnpm')];
    wireFindMany({
      previouslyActive: ['c1', 'c2'],
      selected: rows,
      categorySweep: [row('c9', 'Deploys freeze on Friday')],
    });

    await service.bulkUpdateStatus(WS, ['c1', 'c2'], ConventionStatus.ACTIVE);

    expect(conventionMock.updateMany).toHaveBeenCalledTimes(1);
    expect(conventionMock.updateMany.mock.calls[0][0].data).toEqual({
      status: ConventionStatus.ACTIVE,
    });
  });

  it('does not re-upsert an unchanged row to the graph', async () => {
    const rows = [row('c1', 'Deploys freeze on Friday')];
    wireFindMany({ previouslyActive: ['c1'], selected: rows });

    await service.bulkUpdateStatus(WS, ['c1'], ConventionStatus.ACTIVE);
    // `fireKgHook` enqueues from a floating async IIFE; let it settle.
    await new Promise((resolve) => setImmediate(resolve));

    expect(enqueue).not.toHaveBeenCalled();
  });

  it('never lets two already-active near-duplicates archive each other', async () => {
    const a = row('c1', 'Deploys freeze at 16:00 on Fridays');
    const b = row('c2', 'Deploys freeze at 16:00 on Fridays');
    wireFindMany({
      previouslyActive: ['c1', 'c2'],
      selected: [a, b],
      categorySweep: [a, b],
    });

    await service.bulkUpdateStatus(WS, ['c1', 'c2'], ConventionStatus.ACTIVE);

    expect(conventionMock.updateMany).toHaveBeenCalledTimes(1);
  });
});

describe('bulkUpdateStatus(ACTIVE): rows that really transition', () => {
  it('still sweeps and upserts a row arriving from DRAFT', async () => {
    const activated = row('c1', 'Deploys freeze on Friday');
    const duplicate = row('c9', 'Deploys freeze on Friday');
    wireFindMany({
      previouslyActive: [],
      selected: [activated],
      categorySweep: [duplicate],
    });

    await service.bulkUpdateStatus(WS, ['c1'], ConventionStatus.ACTIVE);
    await new Promise((resolve) => setImmediate(resolve));

    // The near-duplicate is retired. Counted by WHAT was written rather than
    // by how many statements ran: the restore path grew a third write in
    // Unused-rule retirement (the `lastReviewedAt` stamp on
    // rows that transitioned), and a call-count assertion would have failed
    // for a change that does not touch the sweep this case is about.
    expect(supersessionWrites()).toHaveLength(1);
    expect(enqueue).toHaveBeenCalled();
  });

  it('sweeps only the transitioning row in a mixed selection', async () => {
    const stayed = row('c1', 'Use pnpm');
    const arrived = row('c2', 'Deploys freeze on Friday');
    wireFindMany({
      previouslyActive: ['c1'],
      selected: [stayed, arrived],
      categorySweep: [
        row('c8', 'Use pnpm'),
        row('c9', 'Deploys freeze on Friday'),
      ],
    });

    await service.bulkUpdateStatus(WS, ['c1', 'c2'], ConventionStatus.ACTIVE);

    expect(supersessionWrites()).toHaveLength(1);
  });
});
