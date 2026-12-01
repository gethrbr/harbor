/**
 * The help-kind sweep's workspace query against a REAL
 * Postgres. Its job test mocks `$queryRaw`, which proves the loop and nothing
 * about the SQL: the `?` key test and the `->>` path only run here.
 *
 * Everything happens inside a transaction that is rolled back, the
 * `unanswered-questions.pg.test.ts` way: the query takes its client as a
 * parameter, so `tx` goes in and the throw at the end undoes the seed.
 */
import { HELP_KIND_LABEL_VERSION } from '@/lib/kg/help-kind';
import { PrismaClient } from '@prisma/client';

import { workspacesNeedingHelpKinds } from '@/jobs/kg-help-kind-sweep.job';
import { STORED_FACT_ATOM_TYPE } from '@/lib/kg/stored-values';

const prisma = new PrismaClient();
const TX = { maxWait: 10_000, timeout: 30_000 };

class Rollback extends Error {}

async function inRolledBackTx<T>(
  body: (
    tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]
  ) => Promise<T>
): Promise<T> {
  let captured: T;
  try {
    await prisma.$transaction(async (tx) => {
      captured = await body(tx);
      throw new Rollback();
    }, TX);
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return captured!;
}

afterAll(async () => {
  await prisma.$disconnect();
});

describe('workspacesNeedingHelpKinds against real Postgres', () => {
  it('finds a workspace with an unlabelled live rule or fact, and no other', async () => {
    const { picked, minted } = await inRolledBackTx(async (tx) => {
      const owner = await tx.user.create({
        data: { email: `hk-live-${Date.now()}@fixture.invalid` },
      });
      const workspace = (name: string) =>
        tx.workspace.create({ data: { name, ownerId: owner.id } });
      const rule = await workspace('hk-unlabelled-rule');
      const fact = await workspace('hk-unlabelled-fact');
      const done = await workspace('hk-all-labelled');
      const idle = await workspace('hk-nothing-to-label');

      const atom = (
        workspaceId: string,
        id: string,
        type: string,
        body: Record<string, unknown>,
        reverted = false
      ) => ({ workspaceId, id, type, reverted, body: { id, type, ...body } });

      await tx.kgAtom.createMany({
        data: [
          atom(rule.id, 'ka_conv_1', 'convention', {
            body: 'Verify before done.',
          }),
          atom(fact.id, 'ka_tmem_1', STORED_FACT_ATOM_TYPE, {
            body: 'Staging db is on 5432.',
          }),
          atom(done.id, 'ka_conv_2', 'convention', {
            body: 'Already read.',
            helpKind: 'decision',
            // Labelled under the CURRENT label set; an older version is relabelled.
            helpKindV: HELP_KIND_LABEL_VERSION,
          }),
          // None of these is the sweep's to label.
          atom(idle.id, 'ka_conv_3', 'convention', { body: 'Retired.' }, true),
          atom(idle.id, 'ka_conv_4', 'convention', { body: '   ' }),
          atom(idle.id, 'ka_task_1', 'task', { body: 'A task, not a rule.' }),
        ],
      });

      return {
        picked: await workspacesNeedingHelpKinds(tx),
        minted: { rule: rule.id, fact: fact.id, done: done.id, idle: idle.id },
      };
    });

    expect(picked).toEqual(expect.arrayContaining([minted.rule, minted.fact]));
    expect(picked).not.toContain(minted.done);
    expect(picked).not.toContain(minted.idle);
  });
});
