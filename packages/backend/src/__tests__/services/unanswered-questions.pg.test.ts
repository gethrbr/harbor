import { PrismaClient } from '@prisma/client';

import {
  dismissUnansweredQuestion,
  readUnansweredQuestions,
  restoreUnansweredQuestion,
} from '@/services/unanswered-questions.service';

const prisma = new PrismaClient();

const TX = { maxWait: 10_000, timeout: 30_000 };

/** Unwinds the seed whatever the assertions did. */
class Rollback extends Error {}

/** Workspace ids minted inside the transaction, for the leak check below. */
const minted: string[] = [];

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

describe('readUnansweredQuestions against real Postgres', () => {
  it('runs the widened union and groups what it reads', async () => {
    const result = await inRolledBackTx(async (tx) => {
      const owner = await tx.user.create({
        data: { email: `uq-live-${Date.now()}@fixture.invalid` },
      });
      const workspace = await tx.workspace.create({
        data: { name: 'uq-live-fixture', ownerId: owner.id },
      });
      minted.push(workspace.id);
      const occurredAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

      // Three sessions asking the same thing, with the plural split the
      // read-time folding exists for: `migrations` live, `migration` archived.
      await tx.sessionRetrievalLog.createMany({
        data: [
          {
            workspaceId: workspace.id,
            sessionId: 'live-a',
            source: 'SEARCH_KNOWLEDGE',
            atomIds: [],
            queryTokens: ['migrations', 'backfill', 'prod'],
            occurredAt,
          },
          {
            workspaceId: workspace.id,
            sessionId: 'live-b',
            source: 'SEARCH_KNOWLEDGE',
            atomIds: [],
            queryTokens: ['migrations', 'backfill', 'prod'],
            occurredAt,
          },
          // Suppressed: harbor declined this one on purpose. Must not count.
          {
            workspaceId: workspace.id,
            sessionId: 'live-d',
            source: 'SEARCH_KNOWLEDGE',
            atomIds: [],
            queryTokens: ['migrations', 'backfill', 'prod'],
            suppressedReason: 'machine-turn',
            occurredAt,
          },
          // Served something, so it is not a gap.
          {
            workspaceId: workspace.id,
            sessionId: 'live-e',
            source: 'SEARCH_KNOWLEDGE',
            atomIds: ['atom_1'],
            queryTokens: ['migrations', 'backfill', 'prod'],
            occurredAt,
          },
        ],
      });

      await tx.retrievalQuerySample.create({
        data: {
          id: 'uq_live_archived_1',
          workspaceId: workspace.id,
          sessionId: 'live-c',
          source: 'SEARCH_KNOWLEDGE',
          atomIds: [],
          queryTokens: ['migration', 'backfill', 'prod'],
          occurredAt,
        },
      });

      return readUnansweredQuestions(tx as unknown as PrismaClient, {
        workspaceId: workspace.id,
      });
    });

    expect(result.groups).toHaveLength(1);
    const [group] = result.groups;
    // 3 asks from 3 sessions: two live plus the archive-only one.
    expect(group.asks).toBe(3);
    expect(group.sessions).toBe(3);
    // Folded to one group; shown in the spelling asked most often.
    expect(group.key).toBe('backfill migration prod');
    // The commonest PHRASING, in the order it was asked, not the sorted key.
    expect(group.terms).toEqual(['migrations', 'backfill', 'prod']);
    // Suppressed and served rows are out of the denominator too.
    expect(result.emptyRecalls).toBe(3);
    expect(result.groupsFound).toBe(1);
  });

  it('runs the Space filter as a QUERY, not only as a JS pass', async () => {
    const result = await inRolledBackTx(async (tx) => {
      const owner = await tx.user.create({
        data: { email: `uq-space-${Date.now()}@fixture.invalid` },
      });
      const workspace = await tx.workspace.create({
        data: { name: 'uq-live-fixture', ownerId: owner.id },
      });
      minted.push(workspace.id);
      const mine = await tx.space.create({
        data: { name: 'uq-mine', workspaceId: workspace.id },
      });
      const theirs = await tx.space.create({
        data: { name: 'uq-theirs', workspaceId: workspace.id },
      });
      const occurredAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      const ask = (
        spaceId: string | null,
        sessionId: string,
        queryTokens: string[]
      ) => ({
        workspaceId: workspace.id,
        spaceId,
        sessionId,
        source: 'SEARCH_KNOWLEDGE' as const,
        atomIds: [],
        queryTokens,
        occurredAt,
      });

      await tx.sessionRetrievalLog.createMany({
        data: [
          // Reachable Space: clears the floors on its own.
          ask(mine.id, 'sp-a', ['payroll', 'export', 'csv']),
          ask(mine.id, 'sp-b', ['payroll', 'export', 'csv']),
          ask(mine.id, 'sp-c', ['payroll', 'export', 'csv']),
          // A client's Space this reader is not in. Must not appear, and must
          // not reach the denominator either.
          ask(theirs.id, 'sp-d', ['acme', 'invoice', 'vat']),
          ask(theirs.id, 'sp-e', ['acme', 'invoice', 'vat']),
          ask(theirs.id, 'sp-f', ['acme', 'invoice', 'vat']),
          // No Space at all: workspace-level, legible to anyone in the workspace.
          ask(null, 'sp-g', ['deploy', 'freeze', 'window']),
          ask(null, 'sp-h', ['deploy', 'freeze', 'window']),
          ask(null, 'sp-i', ['deploy', 'freeze', 'window']),
        ],
      });

      return readUnansweredQuestions(tx as unknown as PrismaClient, {
        workspaceId: workspace.id,
        readableSpaceIds: [mine.id],
      });
    });

    expect(result.groups.map((group) => group.key).sort()).toEqual([
      'csv export payroll',
      'deploy freeze window',
    ]);
    // The denominator moves with the rows: 6, never 9.
    expect(result.emptyRecalls).toBe(6);
  });

  it('keeps harbor asking harbor off the list AND out of the denominator', async () => {
    const result = await inRolledBackTx(async (tx) => {
      const owner = await tx.user.create({
        data: { email: `uq-echo-${Date.now()}@fixture.invalid` },
      });
      const workspace = await tx.workspace.create({
        data: { name: 'uq-live-fixture', ownerId: owner.id },
      });
      minted.push(workspace.id);
      const occurredAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      // Exactly what the capture pipeline writes for a capture-trigger turn.
      const selfEcho = [
        'capture',
        'pass',
        'call',
        'harbor',
        'record',
        'learning',
        'durable',
        'costly',
        'session',
        'bar',
        'zero',
        'normal',
        'outcome',
        'nothing',
        'qualifies',
        'finish',
      ];
      const ask = (sessionId: string, queryTokens: string[]) => ({
        workspaceId: workspace.id,
        sessionId,
        source: 'SESSION_BUNDLE' as const,
        atomIds: [],
        queryTokens,
        occurredAt,
      });
      await tx.sessionRetrievalLog.createMany({
        data: [
          ask('echo-a', selfEcho),
          ask('echo-b', selfEcho),
          ask('echo-c', selfEcho),
          // A real question beside it, so an empty result cannot pass for the
          // detector working when the read itself returned nothing.
          ask('real-a', ['prisma', 'shadow', 'database']),
          ask('real-b', ['prisma', 'shadow', 'database']),
          ask('real-c', ['prisma', 'shadow', 'database']),
        ],
      });

      return readUnansweredQuestions(tx as unknown as PrismaClient, {
        workspaceId: workspace.id,
      });
    });

    // `databas`, not `database`, `foldPlural` drives `-se` and its plural to
    // one stem so `database`/`databases` cannot split a question in two. The
    // key is an identity; `terms` is what a reader sees.
    expect(result.groups.map((group) => group.key)).toEqual([
      'databas prisma shadow',
    ]);
    expect(result.groups[0].terms).toEqual(['prisma', 'shadow', 'database']);
    // Never a search anybody made, so it is not in "empty searches" either.
    expect(result.emptyRecalls).toBe(3);
  });

  it('a dismissal hides the group, twice is a no-op, and Undo brings it back', async () => {
    const { listed, afterDismiss, afterUndo } = await inRolledBackTx(
      async (tx) => {
        const owner = await tx.user.create({
          data: { email: `uq-dismiss-${Date.now()}@fixture.invalid` },
        });
        const workspace = await tx.workspace.create({
          data: { name: 'uq-dismiss-fixture', ownerId: owner.id },
        });
        minted.push(workspace.id);
        const occurredAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
        await tx.sessionRetrievalLog.createMany({
          data: ['d-a', 'd-b', 'd-c'].map((sessionId) => ({
            workspaceId: workspace.id,
            sessionId,
            source: 'SEARCH_KNOWLEDGE' as const,
            atomIds: [],
            queryTokens: ['copy', 'clipboard', 'contents'],
            occurredAt,
          })),
        });

        const client = tx as unknown as PrismaClient;
        const read = () =>
          readUnansweredQuestions(client, { workspaceId: workspace.id });
        const before = await read();
        const args = { workspaceId: workspace.id, key: before.groups[0].key };
        await dismissUnansweredQuestion(client, args);
        // The unique index makes a careless second insert a P2002; the upsert
        // is what makes a double click harmless.
        await dismissUnansweredQuestion(client, args);
        const dismissed = await read();
        await restoreUnansweredQuestion(client, args);
        return {
          listed: before,
          afterDismiss: dismissed,
          afterUndo: await read(),
        };
      }
    );

    expect(listed.groups.map((group) => group.key)).toEqual([
      'clipboard content copy',
    ]);
    expect(afterDismiss.groups).toEqual([]);
    expect(afterDismiss.groupsFound).toBe(0);
    expect(afterDismiss.emptyRecalls).toBe(3);
    expect(afterUndo.groups.map((group) => group.key)).toEqual([
      'clipboard content copy',
    ]);
  });

  it('leaves nothing behind: every workspace it minted is gone', async () => {
    expect(minted.length).toBeGreaterThan(0);
    const survivors = await prisma.workspace.count({
      where: { id: { in: minted } },
    });
    expect(survivors).toBe(0);
  });
});
