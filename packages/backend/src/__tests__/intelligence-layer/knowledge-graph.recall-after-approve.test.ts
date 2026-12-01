jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('@/lib/utils/metrics.util', () => ({
  counter: jest.fn(),
  gauge: jest.fn(),
  histogram: jest.fn(),
}));

import { KnowledgeGraphService } from '@/services/knowledge-graph.service';
import { STORED_FACT_ATOM_TYPE } from '@/lib/kg/stored-values';

const WS = 'ws_recall';
const OTHER_WS = 'ws_other';
const NOW = new Date('2026-06-18T12:00:00.000Z');
const T0 = new Date(NOW.getTime() - 10 * 24 * 60 * 60 * 1000); // 10d ago

type AtomRow = {
  id: string;
  workspaceId: string;
  type: string;
  reverted: boolean;
  isSeed: boolean;
  atomCreatedAt: Date | null;
  createdAt: Date;
};
type LogRow = { workspaceId: string; atomIds: string[]; occurredAt: Date };

function matches(
  row: Record<string, unknown>,
  where: Record<string, unknown>
): boolean {
  for (const [key, expected] of Object.entries(where)) {
    const val = row[key];
    if (expected !== null && typeof expected === 'object') {
      const exp = expected as Record<string, unknown>;
      if ('in' in exp) {
        if (!(exp.in as unknown[]).includes(val)) return false;
        continue;
      }
      if ('gte' in exp) {
        if (!(val instanceof Date) || val < (exp.gte as Date)) return false;
        continue;
      }
      if ('hasSome' in exp) {
        const want = exp.hasSome as string[];
        if (!(val as string[]).some((v) => want.includes(v))) return false;
        continue;
      }
    } else if (val !== expected) {
      return false;
    }
  }
  return true;
}

function makeFake(atoms: AtomRow[], logs: LogRow[]) {
  return {
    kgAtom: {
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        atoms
          .filter((a) =>
            matches(a as unknown as Record<string, unknown>, where)
          )
          .map((a) => ({
            id: a.id,
            atomCreatedAt: a.atomCreatedAt,
            createdAt: a.createdAt,
          })),
    },
    spawnInjectionLog: {
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        logs
          .filter((l) =>
            matches(l as unknown as Record<string, unknown>, where)
          )
          .map((l) => ({ atomIds: l.atomIds, occurredAt: l.occurredAt })),
    },
  };
}

function withPrisma(kg: KnowledgeGraphService, fake: unknown): void {
  (kg as unknown as { prisma: unknown }).prisma = fake;
}

function atom(partial: Partial<AtomRow> & { id: string }): AtomRow {
  return {
    workspaceId: WS,
    type: 'convention',
    reverted: false,
    isSeed: false,
    atomCreatedAt: T0,
    createdAt: T0,
    ...partial,
  };
}

describe('KnowledgeGraphService.getRecallAfterApproveStats', () => {
  beforeEach(() => jest.clearAllMocks());

  it('counts only knowledge atoms injected AFTER approval; pre-approval injection does not count', async () => {
    const atoms = [
      atom({ id: 'ka_a' }), // injected after created → recalled
      atom({ id: 'ka_b', type: STORED_FACT_ATOM_TYPE }), // injected BEFORE created → not recalled
      atom({ id: 'ka_c', type: 'memory-chunk' }), // never injected → not recalled
      // The Class-B auto type: the invariant is "atoms that enter with no
      // human review are outside the recall-after-approve denominator", and
      // `getRecallAfterApproveStats` enforces it with the allowlist
      // `['convention','fact','memory-chunk']`.
      atom({ id: 'ka_d', type: 'run-outcome' }), // Class-B → excluded
      atom({ id: 'ka_e', reverted: true }), // reverted → excluded
      atom({ id: 'ka_s', isSeed: true }), // seed → excluded
      atom({ id: 'ka_f', workspaceId: OTHER_WS }), // foreign → excluded
    ];
    const logs: LogRow[] = [
      {
        workspaceId: WS,
        atomIds: ['ka_a'],
        occurredAt: new Date(T0.getTime() + 3_600_000),
      },
      {
        workspaceId: WS,
        atomIds: ['ka_b'],
        occurredAt: new Date(T0.getTime() - 3_600_000),
      },
    ];

    const kg = new KnowledgeGraphService({} as never);
    withPrisma(kg, makeFake(atoms, logs));

    const stats = await kg.getRecallAfterApproveStats({
      workspaceId: WS,
      now: NOW,
    });

    expect(stats.approvedAtoms).toBe(3);
    expect(stats.recalledAtoms).toBe(1); // only a (b's injection predates approval)
    expect(stats.rate).toBe(0.33); // round2(1/3)
  });

  it('returns rate=null when there are no approved captures', async () => {
    const kg = new KnowledgeGraphService({} as never);
    withPrisma(kg, makeFake([], []));

    const stats = await kg.getRecallAfterApproveStats({
      workspaceId: WS,
      now: NOW,
    });

    expect(stats).toEqual({ approvedAtoms: 0, recalledAtoms: 0, rate: null });
  });

  it('filters candidates by windowMs on atomCreatedAt', async () => {
    const atoms = [
      atom({
        id: 'ka_recent',
        atomCreatedAt: new Date(NOW.getTime() - 2 * 24 * 3600_000),
      }),
      atom({
        id: 'ka_old',
        atomCreatedAt: new Date(NOW.getTime() - 60 * 24 * 3600_000),
      }),
    ];
    const kg = new KnowledgeGraphService({} as never);
    withPrisma(kg, makeFake(atoms, []));

    const stats = await kg.getRecallAfterApproveStats({
      workspaceId: WS,
      windowMs: 30 * 24 * 3600_000, // last 30d
      now: NOW,
    });

    expect(stats.approvedAtoms).toBe(1); // only ka_recent
  });
});
