/**
 * Scheduled upkeep on a real folder store: reconciliation of retired atoms and
 * dangling edges, weekly decay and archive, the provisional earn-or-die pass,
 * retention, the atom cap and space deletes.
 */

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import {
  ContextScopeLevel,
  ConventionCategory,
  ConventionStatus,
} from '@prisma/client';

import { type ManifestEntry } from '@/lib/types/knowledge-graph';
import { prisma } from '@/lib/utils/db';

import {
  addRule,
  addRun,
  makeKgHarness,
  spaceAtom,
  wsAtom,
  type KgHarness,
} from './kg-test-harness';

let h: KgHarness;

beforeEach(async () => {
  h = await makeKgHarness('upkeep');
});

afterEach(async () => {
  await h.cleanup();
});

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number): string =>
  new Date(Date.now() - days * DAY).toISOString();

/** Rewrite the space manifest's atoms as a test fixture. */
async function editSpace(
  edit: (atoms: ManifestEntry[]) => ManifestEntry[],
  spaceId: string = h.spaceId
): Promise<void> {
  await h.kg.mutateManifest({
    workspaceId: h.workspaceId,
    spaceId,
    writerType: 'reconcile',
    mutator: (prev) => {
      if (!prev) throw new Error('space manifest missing');
      return { next: { ...prev, atoms: edit(prev.atoms) }, atomWrites: [] };
    },
  });
}

describe('runReconciliationForSpace', () => {
  it('reaps retired and untyped atoms and strips edges to atoms that are gone', async () => {
    const live = await addRun(h, 'live', 'Kept run outcome about caching', [
      'cache.ts',
    ]);
    await editSpace((atoms) => {
      const base = atoms[0];
      return [
        {
          ...base,
          edges: [
            {
              targetId: 'ka_task_old',
              type: 'related-to',
              weight: 0.5,
              createdAt: daysAgo(1),
            },
            {
              targetId: 'ka_missing',
              type: 'related-to',
              weight: 0.5,
              createdAt: daysAgo(1),
            },
          ],
        },
        {
          ...base,
          id: 'ka_task_old',
          type: 'task',
          edges: [],
        } as unknown as ManifestEntry,
        {
          ...base,
          id: 'ka_untyped',
          type: undefined,
          edges: [],
        } as unknown as ManifestEntry,
      ];
    });
    const result = await h.kg.runReconciliationForSpace({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
    });
    expect(result).toEqual({
      orphanedPruned: 2,
      spaceIdMismatches: 0,
      danglingBackRefs: 2,
    });
    expect((await spaceAtom(h, live))?.edges).toEqual([]);
    expect(await spaceAtom(h, 'ka_task_old')).toBeUndefined();

    // Clean now: a second pass changes nothing; an empty space is a no-op too.
    expect(
      await h.kg.runReconciliationForSpace({
        workspaceId: h.workspaceId,
        spaceId: h.spaceId,
      })
    ).toEqual({ orphanedPruned: 0, spaceIdMismatches: 0, danglingBackRefs: 0 });
    expect(
      await h.kg.runReconciliationForSpace({
        workspaceId: h.workspaceId,
        spaceId: h.otherSpaceId,
      })
    ).toEqual({ orphanedPruned: 0, spaceIdMismatches: 0, danglingBackRefs: 0 });
  });
});

describe('listSpaceIdsWithManifest and deleteSpaceAtoms', () => {
  it('lists spaces with a manifest and deletes one space subtree', async () => {
    await addRun(h, 'del', 'A run in the first space about queues', ['q.ts']);
    await h.kg.upsertRunOutcomeAtom({
      agentRunId: 'other',
      workspaceId: h.workspaceId,
      spaceId: h.otherSpaceId,
      summary: 'A run in the second space about caches',
      whatChanged: ['c.ts'],
    });
    expect((await h.kg.listSpaceIdsWithManifest(h.workspaceId)).sort()).toEqual(
      [h.spaceId, h.otherSpaceId].sort()
    );
    await h.kg.deleteSpaceAtoms({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
    });
    expect(await h.kg.listSpaceIdsWithManifest(h.workspaceId)).toEqual([
      h.otherSpaceId,
    ]);
    expect(await h.kg.loadManifest(h.workspaceId, h.spaceId)).toBeNull();
  });
});

describe('runDecayForSpace', () => {
  it('decays unused atoms, archives old weak ones, and spares seeds', async () => {
    const stale = await addRun(h, 'stale', 'A stale run outcome on logging', [
      'log.ts',
    ]);
    const weak = await addRun(h, 'weak', 'A weak old run outcome on metrics', [
      'm.ts',
    ]);
    const seed = await addRun(h, 'seed', 'A seed run outcome for the demo', [
      'demo.ts',
    ]);
    const fresh = await addRun(h, 'fresh', 'A fresh run outcome on tracing', [
      't.ts',
    ]);
    await editSpace((atoms) =>
      atoms.map((atom) => {
        if (atom.id === stale)
          return { ...atom, lastReinforcedAt: daysAgo(10), confidence: 0.6 };
        if (atom.id === weak)
          return {
            ...atom,
            lastReinforcedAt: daysAgo(90),
            created: daysAgo(90),
            confidence: 0.32,
            edges: [],
          };
        if (atom.id === seed)
          return {
            ...atom,
            isSeed: true,
            lastReinforcedAt: daysAgo(90),
            confidence: 0.1,
          };
        return {
          ...atom,
          edges: [
            {
              targetId: weak,
              type: 'related-to',
              weight: 0.5,
              createdAt: daysAgo(1),
            },
          ],
        };
      })
    );

    const result = await h.kg.runDecayForSpace({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
    });
    expect(result).toEqual({ decayed: 2, pruned: 1 });
    expect((await spaceAtom(h, stale))?.confidence).toBeCloseTo(0.55);
    expect((await spaceAtom(h, weak))?.reverted).toBe(true);
    expect((await spaceAtom(h, seed))?.confidence).toBe(0.1);
    expect((await spaceAtom(h, fresh))?.edges).toEqual([]);

    // Nothing more is due within the hour.
    const again = await h.kg.runDecayForSpace({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      unusedThresholdDays: 365,
    });
    expect(again).toEqual({ decayed: 0, pruned: 0 });
    expect(
      await h.kg.runDecayForSpace({
        workspaceId: h.workspaceId,
        spaceId: h.otherSpaceId,
      })
    ).toEqual({ decayed: 0, pruned: 0 });
  });
});

describe('runProvisionalDecayForWorkspace', () => {
  async function row(
    autoProvisional: boolean,
    status: ConventionStatus = ConventionStatus.ACTIVE
  ): Promise<string> {
    const created = await prisma.convention.create({
      data: {
        body: 'Provisional rule body',
        category: ConventionCategory.WORKFLOW,
        status,
        scopeLevel: ContextScopeLevel.WORKSPACE,
        autoProvisional,
        workspaceId: h.workspaceId,
        createdById: h.userId,
      },
    });
    return created.id;
  }

  async function fact(autoProvisional: boolean): Promise<string> {
    const created = await prisma.fact.create({
      data: {
        name: 'Trial memory',
        description: 'A memory on trial',
        content: 'The staging database resets every Sunday night.',
        type: 'PROJECT',
        category: ConventionCategory.WORKFLOW,
        status: ConventionStatus.ACTIVE,
        autoProvisional,
        workspaceId: h.workspaceId,
        createdById: h.userId,
      },
    });
    return created.id;
  }

  it('archives stale unproven rules and memories that Postgres still holds on trial', async () => {
    const staleRule = await row(true);
    const servedRule = await row(true);
    const graduatedRow = await row(false);
    const staleFact = await fact(true);
    for (const [id, body] of [
      [staleRule, 'Stale provisional rule about retries'],
      [servedRule, 'Served provisional rule about timeouts'],
      [graduatedRow, 'Graduated rule whose manifest still says provisional'],
    ]) {
      await addRule(h, id, body, { autoProvisional: true });
    }
    await h.kg.upsertFactAtom({
      teamMemoryId: staleFact,
      name: 'Trial memory',
      content: 'The staging database resets every Sunday night.',
      type: 'PROJECT',
      category: 'WORKFLOW',
      scopeLevel: 'WORKSPACE',
      workspaceId: h.workspaceId,
      autoProvisional: true,
    });
    const now = new Date(Date.now() + 30 * DAY);
    await h.kg.recordSuccessfulInjection({
      workspaceId: h.workspaceId,
      atomIds: [`ka_conv_${servedRule}`],
    });
    // The serve has to land inside the window, so stamp it at "now".
    await h.kg.mutateWorkspaceManifest({
      workspaceId: h.workspaceId,
      writerType: 'reinforcement-workspace',
      mutator: (prev) => {
        if (!prev) throw new Error('missing');
        return {
          next: {
            ...prev,
            atoms: prev.atoms.map((atom) =>
              atom.id === `ka_conv_${servedRule}`
                ? { ...atom, lastServedAt: now.toISOString() }
                : atom
            ),
          },
          atomWrites: [],
        };
      },
    });

    const result = await h.kg.runProvisionalDecayForWorkspace({
      workspaceId: h.workspaceId,
      now,
    });
    expect(result).toEqual({ archived: 2 });
    expect(await wsAtom(h, `ka_conv_${staleRule}`)).toBeUndefined();
    expect(await wsAtom(h, `ka_tmem_${staleFact}`)).toBeUndefined();
    expect(await wsAtom(h, `ka_conv_${servedRule}`)).toBeDefined();
    expect(await wsAtom(h, `ka_conv_${graduatedRow}`)).toBeDefined();
    const statuses = await prisma.convention.findMany({
      where: { id: { in: [staleRule, servedRule, graduatedRow] } },
      select: { id: true, status: true },
    });
    expect(new Map(statuses.map((s) => [s.id, s.status]))).toEqual(
      new Map([
        [staleRule, ConventionStatus.ARCHIVED],
        [servedRule, ConventionStatus.ACTIVE],
        [graduatedRow, ConventionStatus.ACTIVE],
      ])
    );
  });

  it('does nothing with no graph or nothing on trial', async () => {
    expect(
      await h.kg.runProvisionalDecayForWorkspace({ workspaceId: h.workspaceId })
    ).toEqual({
      archived: 0,
    });
    await addRule(h, 'durable', 'A durable human rule');
    expect(
      await h.kg.runProvisionalDecayForWorkspace({
        workspaceId: h.workspaceId,
        now: new Date(Date.now() + 60 * DAY),
      })
    ).toEqual({ archived: 0 });
    expect(
      await h.kg.archiveStaleProvisionalMemories(h.workspaceId, ['none'])
    ).toBe(0);
  });

  it('archives nothing when Postgres no longer holds the rule on trial', async () => {
    const id = await row(true, ConventionStatus.ARCHIVED);
    await addRule(h, id, 'Already archived by a person', {
      autoProvisional: true,
    });
    expect(
      await h.kg.runProvisionalDecayForWorkspace({
        workspaceId: h.workspaceId,
        now: new Date(Date.now() + 60 * DAY),
      })
    ).toEqual({ archived: 0 });
  });
});

describe('reconcileRetentionForSpace', () => {
  it('archives atoms past the window and restores them when the window widens', async () => {
    const old = await addRun(h, 'old', 'An old run outcome on billing', [
      'b.ts',
    ]);
    const seed = await addRun(
      h,
      'rseed',
      'A seed run outcome that never ages',
      ['s.ts']
    );
    await editSpace((atoms) =>
      atoms.map((atom) =>
        atom.id === old
          ? {
              ...atom,
              created: daysAgo(100),
              lastAccessedAt: daysAgo(100),
              lastReinforcedAt: daysAgo(100),
            }
          : atom.id === seed
            ? {
                ...atom,
                isSeed: true,
                created: daysAgo(100),
                lastAccessedAt: daysAgo(100),
              }
            : atom
      )
    );
    const narrow = await h.kg.reconcileRetentionForSpace({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      windowDays: 30,
    });
    expect(narrow).toEqual({ archived: 1, restored: 0 });
    expect(await spaceAtom(h, old)).toMatchObject({
      reverted: true,
      planArchivedAt: expect.any(String),
    });

    expect(
      await h.kg.reconcileRetentionForSpace({
        workspaceId: h.workspaceId,
        spaceId: h.spaceId,
        windowDays: 30,
      })
    ).toEqual({ archived: 0, restored: 0 });

    const wide = await h.kg.reconcileRetentionForSpace({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      windowDays: Infinity,
    });
    expect(wide).toEqual({ archived: 0, restored: 1 });
    const restored = await spaceAtom(h, old);
    expect(restored?.reverted).toBe(false);
    expect(restored).not.toHaveProperty('planArchivedAt');

    expect(
      await h.kg.reconcileRetentionForSpace({
        workspaceId: h.workspaceId,
        spaceId: h.otherSpaceId,
        windowDays: 1,
      })
    ).toEqual({ archived: 0, restored: 0 });
  });
});

describe('reconcileAtomCapForManifest', () => {
  it('archives and restores over-cap atoms in the workspace manifest', async () => {
    const a = await addRule(
      h,
      'cap-a',
      'Least recently used rule about logging'
    );
    const seed = await addRule(h, 'cap-seed', 'Seed rule that is never capped');
    await h.kg.markAtomsAsSeed({ workspaceId: h.workspaceId, atomIds: [seed] });

    const archived = await h.kg.reconcileAtomCapForManifest({
      workspaceId: h.workspaceId,
      spaceId: null,
      archiveIds: new Set([a, seed]),
      restoreIds: new Set(),
    });
    expect(archived).toEqual({ archived: 1, restored: 0 });
    expect(await wsAtom(h, a)).toMatchObject({
      reverted: true,
      capArchivedAt: expect.any(String),
    });

    const restored = await h.kg.reconcileAtomCapForManifest({
      workspaceId: h.workspaceId,
      spaceId: null,
      archiveIds: new Set(),
      restoreIds: new Set([a]),
    });
    expect(restored).toEqual({ archived: 0, restored: 1 });
    expect(await wsAtom(h, a)).not.toHaveProperty('capArchivedAt');

    // Already live: a restore of it changes nothing.
    expect(
      await h.kg.reconcileAtomCapForManifest({
        workspaceId: h.workspaceId,
        spaceId: null,
        archiveIds: new Set(),
        restoreIds: new Set([a]),
      })
    ).toEqual({ archived: 0, restored: 0 });
    expect(
      await h.kg.reconcileAtomCapForManifest({
        workspaceId: h.workspaceId,
        spaceId: null,
        archiveIds: new Set(),
        restoreIds: new Set(),
      })
    ).toEqual({ archived: 0, restored: 0 });
  });

  it('archives and restores in a space manifest', async () => {
    const run = await addRun(h, 'cap-run', 'A run outcome on rate limits', [
      'rl.ts',
    ]);
    expect(
      await h.kg.reconcileAtomCapForManifest({
        workspaceId: h.workspaceId,
        spaceId: h.spaceId,
        archiveIds: new Set([run]),
        restoreIds: new Set(),
      })
    ).toEqual({ archived: 1, restored: 0 });
    expect(
      await h.kg.reconcileAtomCapForManifest({
        workspaceId: h.workspaceId,
        spaceId: h.spaceId,
        archiveIds: new Set(),
        restoreIds: new Set([run]),
      })
    ).toEqual({ archived: 0, restored: 1 });
    expect(
      await h.kg.reconcileAtomCapForManifest({
        workspaceId: h.workspaceId,
        spaceId: h.spaceId,
        archiveIds: new Set(['ka_none']),
        restoreIds: new Set(),
      })
    ).toEqual({ archived: 0, restored: 0 });
    expect(
      await h.kg.reconcileAtomCapForManifest({
        workspaceId: h.workspaceId,
        spaceId: h.otherSpaceId,
        archiveIds: new Set(['x']),
        restoreIds: new Set(),
      })
    ).toEqual({ archived: 0, restored: 0 });
  });
});
