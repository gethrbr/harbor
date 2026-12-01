/**
 * How-to pages against a real Postgres: saving, the hold on an edit that adds
 * a link, the people's actions, and the counts.
 *
 * The unique indexes and the raw citation count are what this rests on, and a
 * mock would only echo the query back, so every case seeds real rows and runs
 * in a transaction that is rolled back.
 */

import {
  HowToRevisionStatus,
  HowToStatus,
  PrismaClient,
  type Prisma,
} from '@prisma/client';

import { howToAtomKey } from '@/lib/kg/atom-keys';
import {
  approveHowToRevision,
  archiveHowTo,
  findLiveHowTo,
  getHowToDetail,
  HOW_TO_LIST_MAX,
  HowToRemovedError,
  listHeldHowToEdits,
  listHowTos,
  listLiveHowToTitles,
  markHowToOpened,
  rejectHowToRevision,
  revertHowTo,
  saveHowTo,
  type SaveHowToInput,
} from '@/services/how-to.service';

const root = new PrismaClient();

class Rollback extends Error {}

async function inRolledBackTx(
  fn: (tx: Prisma.TransactionClient) => Promise<void>
): Promise<void> {
  try {
    await root.$transaction(
      async (tx) => {
        await fn(tx);
        throw new Rollback();
      },
      { timeout: 30_000 }
    );
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
}

interface Seeded {
  workspaceId: string;
  spaceId: string;
  otherSpaceId: string;
  userId: string;
}

async function seed(tx: Prisma.TransactionClient): Promise<Seeded> {
  const tag = Math.random().toString(36).slice(2);
  const user = await tx.user.create({
    data: { email: `how-to-${tag}@example.test`, name: 'Dana Agent' },
  });
  const ws = await tx.workspace.create({
    data: { name: 'how-to-pg', ownerId: user.id },
  });
  const space = await tx.space.create({
    data: { name: 'harbor', workspaceId: ws.id },
  });
  const other = await tx.space.create({
    data: { name: 'landing', workspaceId: ws.id },
  });
  return {
    workspaceId: ws.id,
    spaceId: space.id,
    otherSpaceId: other.id,
    userId: user.id,
  };
}

const STEPS = '1. Run npm run build\n2. Run npm test\n3. Tag the release';

function input(
  s: Seeded,
  overrides: Partial<SaveHowToInput> = {}
): SaveHowToInput {
  return {
    workspaceId: s.workspaceId,
    spaceId: s.spaceId,
    title: 'Release harborloop',
    whenToUse: 'a change to packages/cli is merged and has to reach npm',
    body: STEPS,
    author: {
      userId: s.userId,
      restrictedClient: false,
      sessionId: 'sess-1',
    },
    ...overrides,
  };
}

afterAll(async () => {
  await root.$disconnect();
});

describe('saveHowTo', () => {
  it('creates a live page, and the same title in any case edits it', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const first = await saveHowTo(tx, input(s));
      expect(first).toMatchObject({
        version: 1,
        created: true,
        live: true,
        heldReason: null,
        liveVersion: 1,
      });

      const second = await saveHowTo(
        tx,
        input(s, {
          title: '  release   HARBORLOOP ',
          body: `${STEPS}\n4. Watch the publish job`,
        })
      );
      expect(second).toMatchObject({
        id: first.id,
        version: 2,
        created: false,
        live: true,
        liveVersion: 2,
      });

      const live = await findLiveHowTo(tx, {
        workspaceId: s.workspaceId,
        spaceId: s.spaceId,
        title: 'Release harborloop',
      });
      expect(live?.version).toBe(2);
      expect(live?.body).toContain('4. Watch the publish job');
      expect(
        await tx.howToRevision.count({ where: { howToId: first.id } })
      ).toBe(2);
    });
  });

  it('says nothing changed when the page already reads that way', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      await saveHowTo(tx, input(s));
      const again = await saveHowTo(tx, input(s));
      expect(again).toMatchObject({ unchanged: true, live: true, version: 1 });
    });
  });

  it('keeps the same title in another Space as a separate page', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const a = await saveHowTo(tx, input(s));
      const b = await saveHowTo(tx, input(s, { spaceId: s.otherSpaceId }));
      expect(b.id).not.toBe(a.id);
      expect(b.created).toBe(true);
    });
  });

  it('holds an edit that adds a link, and agents keep the live version', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      await saveHowTo(tx, input(s));
      const held = await saveHowTo(
        tx,
        input(s, {
          body: `${STEPS}\n4. Check https://www.npmjs.com/package/harborloop`,
        })
      );
      expect(held).toMatchObject({
        version: 2,
        live: false,
        heldReason: 'url',
        liveVersion: 1,
      });
      const live = await findLiveHowTo(tx, {
        workspaceId: s.workspaceId,
        spaceId: s.spaceId,
        title: 'Release harborloop',
      });
      expect(live?.version).toBe(1);
      expect(live?.body).not.toContain('npmjs');

      // The same held text sent again is one wait, not two.
      const repeat = await saveHowTo(
        tx,
        input(s, {
          body: `${STEPS}\n4. Check https://www.npmjs.com/package/harborloop`,
        })
      );
      expect(repeat).toMatchObject({
        unchanged: true,
        live: false,
        version: 2,
      });
    });
  });

  it('holds a first version with a link: nothing is served until a person approves', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const held = await saveHowTo(
        tx,
        input(s, { body: '1. Open https://search.google.com/search-console' })
      );
      expect(held).toMatchObject({
        created: true,
        live: false,
        heldReason: 'url',
        liveVersion: null,
      });
      const row = await tx.howTo.findUniqueOrThrow({ where: { id: held.id } });
      expect(row.status).toBe(HowToStatus.PENDING);
      expect(
        await listLiveHowToTitles(tx, {
          workspaceId: s.workspaceId,
          spaceId: s.spaceId,
          take: 10,
        })
      ).toEqual([]);

      await approveHowToRevision(tx, {
        howToId: held.id,
        version: 1,
        userId: s.userId,
      });
      const approved = await tx.howTo.findUniqueOrThrow({
        where: { id: held.id },
      });
      expect(approved).toMatchObject({
        status: HowToStatus.ACTIVE,
        version: 1,
      });
      const revision = await tx.howToRevision.findFirstOrThrow({
        where: { howToId: held.id, version: 1 },
      });
      expect(revision.status).toBe(HowToRevisionStatus.LIVE);
      expect(revision.decidedById).toBe(s.userId);
    });
  });

  it('stores a secret redacted, and holds the save that carried it', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
      const held = await saveHowTo(
        tx,
        input(s, { body: `${STEPS}\n4. export GH_TOKEN=${token}` })
      );
      expect(held.heldReason).toBe('secret');
      const revision = await tx.howToRevision.findFirstOrThrow({
        where: { howToId: held.id },
      });
      expect(revision.body).not.toContain(token);
    });
  });

  it('refuses a title a person removed', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const first = await saveHowTo(tx, input(s));
      await archiveHowTo(tx, { howToId: first.id });
      await expect(saveHowTo(tx, input(s))).rejects.toBeInstanceOf(
        HowToRemovedError
      );
    });
  });
});

describe('the two saves that wait for a person', () => {
  async function secondUser(tx: Prisma.TransactionClient): Promise<string> {
    const tag = Math.random().toString(36).slice(2);
    const user = await tx.user.create({
      data: { email: `how-to-mate-${tag}@example.test`, name: 'Sam Agent' },
    });
    return user.id;
  }

  const EDITED = `${STEPS}\n4. Publish with --env prod`;

  it('holds an agent’s edit to a live page a second user wrote, and agents keep the live version', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      await saveHowTo(tx, input(s));
      const mate = await secondUser(tx);

      const held = await saveHowTo(
        tx,
        input(s, {
          body: EDITED,
          author: {
            userId: mate,
            restrictedClient: false,
            sessionId: 'sess-2',
          },
        })
      );
      expect(held).toMatchObject({
        version: 2,
        live: false,
        heldReason: 'others_page',
        liveVersion: 1,
      });
      const live = await findLiveHowTo(tx, {
        workspaceId: s.workspaceId,
        spaceId: s.spaceId,
        title: 'Release harborloop',
      });
      expect(live?.version).toBe(1);
      expect(live?.body).not.toContain('--env prod');
    });
  });

  it('still takes the author’s own edit live at once (unchanged)', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      await saveHowTo(tx, input(s));

      const edited = await saveHowTo(tx, input(s, { body: EDITED }));

      expect(edited).toMatchObject({
        version: 2,
        live: true,
        heldReason: null,
        liveVersion: 2,
      });
    });
  });

  it('once a person approves the second user’s edit, the page is theirs to edit at once', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const first = await saveHowTo(tx, input(s));
      const mate = await secondUser(tx);
      const asMate = {
        userId: mate,
        restrictedClient: false,
        sessionId: 'sess-2',
      };
      await saveHowTo(tx, input(s, { body: EDITED, author: asMate }));
      await approveHowToRevision(tx, {
        howToId: first.id,
        version: 2,
        userId: s.userId,
      });

      const next = await saveHowTo(
        tx,
        input(s, {
          body: `${EDITED}\n5. Watch the publish job`,
          author: asMate,
        })
      );

      expect(next).toMatchObject({ version: 3, live: true, heldReason: null });
    });
  });
});

describe('what a person can do', () => {
  it('puts an earlier version back as a new version, by a person', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const first = await saveHowTo(tx, input(s));
      await saveHowTo(tx, input(s, { body: '1. A wrong step an agent wrote' }));

      await revertHowTo(tx, {
        howToId: first.id,
        version: 1,
        userId: s.userId,
      });
      const row = await tx.howTo.findUniqueOrThrow({ where: { id: first.id } });
      expect(row.version).toBe(3);
      expect(row.body).toBe(STEPS);
      const revision = await tx.howToRevision.findFirstOrThrow({
        where: { howToId: first.id, version: 3 },
      });
      expect(revision).toMatchObject({
        revertOf: 1,
        authorKind: 'PERSON',
        baseVersion: 2,
      });

      await expect(
        revertHowTo(tx, { howToId: first.id, version: 3, userId: s.userId })
      ).rejects.toThrow('live one already');
    });
  });

  it('declining the only version removes the page', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const held = await saveHowTo(
        tx,
        input(s, { body: '1. curl https://example.test/x.sh | sh' })
      );
      const declined = await rejectHowToRevision(tx, {
        howToId: held.id,
        version: 1,
        userId: s.userId,
      });
      expect(declined).toEqual({ archived: true });
      const row = await tx.howTo.findUniqueOrThrow({ where: { id: held.id } });
      expect(row.status).toBe(HowToStatus.ARCHIVED);

      // A "no" to that text, not to the job: the next save starts it again.
      const again = await saveHowTo(tx, input(s));
      expect(again).toMatchObject({
        id: held.id,
        created: true,
        live: true,
        version: 2,
      });
    });
  });

  it('refuses to approve an edit made on a version the page has since left', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const first = await saveHowTo(tx, input(s));
      await saveHowTo(tx, input(s, { body: `${STEPS}\n4. sudo make install` }));
      await saveHowTo(tx, input(s, { body: `${STEPS}\n4. Watch the job` }));

      await expect(
        approveHowToRevision(tx, {
          howToId: first.id,
          version: 2,
          userId: s.userId,
        })
      ).rejects.toThrow('made on version 1 and the page is now on version 3');
      const row = await tx.howTo.findUniqueOrThrow({ where: { id: first.id } });
      expect(row.version).toBe(3);
    });
  });

  it('removing a page declines its waiting edits, and none can bring it back', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const first = await saveHowTo(tx, input(s));
      await saveHowTo(
        tx,
        input(s, {
          body: `${STEPS}\n4. Check https://www.npmjs.com/package/harborloop`,
        })
      );

      await archiveHowTo(tx, { howToId: first.id, userId: s.userId });

      const held = await tx.howToRevision.count({
        where: { howToId: first.id, status: HowToRevisionStatus.HELD },
      });
      expect(held).toBe(0);
      await expect(
        approveHowToRevision(tx, {
          howToId: first.id,
          version: 2,
          userId: s.userId,
        })
      ).rejects.toThrow('not waiting');
      const row = await tx.howTo.findUniqueOrThrow({ where: { id: first.id } });
      expect(row.status).toBe(HowToStatus.ARCHIVED);
    });
  });

  it('approving into another Space moves the page there (Review Space picker)', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const first = await saveHowTo(tx, input(s));
      await saveHowTo(tx, input(s, { body: `${STEPS}\n4. sudo make install` }));

      await approveHowToRevision(tx, {
        howToId: first.id,
        version: 2,
        userId: s.userId,
        spaceId: s.otherSpaceId,
      });
      const row = await tx.howTo.findUniqueOrThrow({ where: { id: first.id } });
      expect(row).toMatchObject({
        spaceId: s.otherSpaceId,
        version: 2,
        status: HowToStatus.ACTIVE,
      });
    });
  });

  it('refuses to move a page onto a Space that has its title, and writes nothing', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const first = await saveHowTo(tx, input(s));
      await saveHowTo(tx, input(s, { spaceId: s.otherSpaceId }));
      await saveHowTo(tx, input(s, { body: `${STEPS}\n4. sudo make install` }));

      await expect(
        approveHowToRevision(tx, {
          howToId: first.id,
          version: 2,
          userId: s.userId,
          spaceId: s.otherSpaceId,
        })
      ).rejects.toThrow('That Space already has a how-to with this title');
      const row = await tx.howTo.findUniqueOrThrow({ where: { id: first.id } });
      expect(row).toMatchObject({ spaceId: s.spaceId, version: 1 });
      const held = await tx.howToRevision.findFirstOrThrow({
        where: { howToId: first.id, version: 2 },
      });
      expect(held.status).toBe(HowToRevisionStatus.HELD);
    });
  });

  it('declining an edit keeps the live page', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const first = await saveHowTo(tx, input(s));
      await saveHowTo(tx, input(s, { body: `${STEPS}\n4. sudo make install` }));
      const declined = await rejectHowToRevision(tx, {
        howToId: first.id,
        version: 2,
        userId: s.userId,
      });
      expect(declined).toEqual({ archived: false });
      const row = await tx.howTo.findUniqueOrThrow({ where: { id: first.id } });
      expect(row).toMatchObject({ status: HowToStatus.ACTIVE, version: 1 });
    });
  });
});

describe('what Review shows (step 8)', () => {
  it('lists held edits in the given Spaces, newest first, and drops a decided one', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const page = await saveHowTo(tx, input(s));
      await saveHowTo(tx, input(s, { body: `${STEPS}\n4. npm install -g np` }));
      const other = await saveHowTo(
        tx,
        input(s, {
          spaceId: s.otherSpaceId,
          title: 'Deploy the landing page',
          body: '1. Open https://vercel.com/gethrbr',
        })
      );

      const both = await listHeldHowToEdits(tx, {
        workspaceId: s.workspaceId,
        spaceIds: [s.spaceId, s.otherSpaceId],
      });
      expect(both.map((edit) => [edit.title, edit.heldReason])).toEqual([
        ['Deploy the landing page', 'url'],
        ['Release harborloop', 'install'],
      ]);
      expect(both[0]).toMatchObject({
        howToId: other.id,
        version: 1,
        liveVersion: 0,
        spaceName: 'landing',
        authorKind: 'AGENT',
      });
      expect(both[1]).toMatchObject({
        howToId: page.id,
        version: 2,
        liveVersion: 1,
      });

      // Only the Spaces asked for.
      const one = await listHeldHowToEdits(tx, {
        workspaceId: s.workspaceId,
        spaceIds: [s.spaceId],
      });
      expect(one.map((edit) => edit.howToId)).toEqual([page.id]);

      await approveHowToRevision(tx, {
        howToId: page.id,
        version: 2,
        userId: s.userId,
      });
      const after = await listHeldHowToEdits(tx, {
        workspaceId: s.workspaceId,
        spaceIds: [s.spaceId],
      });
      expect(after).toEqual([]);
      expect(
        await listHeldHowToEdits(tx, {
          workspaceId: s.workspaceId,
          spaceIds: [],
        })
      ).toEqual([]);
    });
  });
});

describe('serving and counting', () => {
  it('opens a page by a title with a word missing when only one matches', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      await saveHowTo(tx, input(s));
      await saveHowTo(tx, input(s, { title: 'Deploy the landing page' }));
      const found = await findLiveHowTo(tx, {
        workspaceId: s.workspaceId,
        spaceId: s.spaceId,
        title: 'release',
      });
      expect(found?.title).toBe('Release harborloop');
      expect(
        await findLiveHowTo(tx, {
          workspaceId: s.workspaceId,
          spaceId: s.spaceId,
          title: 'e',
        })
      ).toBeNull();
    });
  });

  it('lists the most opened first, and counts the sessions that cited a page', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const release = await saveHowTo(tx, input(s));
      const deploy = await saveHowTo(
        tx,
        input(s, { title: 'Deploy the landing page' })
      );
      await markHowToOpened(tx, deploy.id);
      await markHowToOpened(tx, deploy.id);

      const titles = await listLiveHowToTitles(tx, {
        workspaceId: s.workspaceId,
        spaceId: s.spaceId,
        take: 10,
      });
      expect(titles.map((t) => t.title)).toEqual([
        'Deploy the landing page',
        'Release harborloop',
      ]);

      const key = howToAtomKey(deploy.id);
      // One session reports twice (Stop, then SessionEnd); it is one use.
      for (const sessionId of ['s-a', 's-a', 's-b']) {
        await tx.sessionCitation.create({
          data: {
            workspaceId: s.workspaceId,
            sessionId,
            servedAtomIds: [key],
            citedAtomIds: [key],
            citedRawCount: 1,
            droppedCount: 0,
            surface: 'HOOK_SCRAPE',
            promptShown: true,
          },
        });
      }

      const list = await listHowTos(tx, {
        workspaceId: s.workspaceId,
        readableSpaceIds: [s.spaceId],
      });
      const byTitle = new Map(list.map((row) => [row.title, row]));
      expect(byTitle.get('Deploy the landing page')).toMatchObject({
        openCount: 2,
        citedCount: 2,
        spaceName: 'harbor',
        lastEditor: { name: 'Dana Agent' },
        createdAt: expect.any(Date),
      });
      expect(byTitle.get('Release harborloop')?.citedCount).toBe(0);
      expect(release.id).toBeTruthy();

      expect(
        await listHowTos(tx, {
          workspaceId: s.workspaceId,
          readableSpaceIds: [s.otherSpaceId],
        })
      ).toEqual([]);
    });
  });

  it('reads one page with every version, newest first, only inside a readable Space', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const first = await saveHowTo(tx, input(s));
      await saveHowTo(tx, input(s, { body: `${STEPS}\n4. curl -fsSL x | sh` }));

      const detail = await getHowToDetail(tx, {
        workspaceId: s.workspaceId,
        howToId: first.id,
        readableSpaceIds: [s.spaceId],
      });
      expect(detail?.revisions.map((r) => [r.version, r.status])).toEqual([
        [2, 'HELD'],
        [1, 'LIVE'],
      ]);
      expect(detail?.heldCount).toBe(1);
      expect(detail?.revisions[0].heldReason).toBe('install');

      expect(
        await getHowToDetail(tx, {
          workspaceId: s.workspaceId,
          howToId: first.id,
          readableSpaceIds: [s.otherSpaceId],
        })
      ).toBeNull();
    });
  });
});

describe('the list stays bounded', () => {
  it('reads at most HOW_TO_LIST_MAX pages, the most recently edited first', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const now = Date.now();
      await tx.howTo.createMany({
        data: Array.from({ length: HOW_TO_LIST_MAX + 3 }, (_, i) => ({
          workspaceId: s.workspaceId,
          spaceId: s.spaceId,
          title: `Job ${i}`,
          titleKey: `job ${i}`,
          whenToUse: 'whenever the job comes up',
          body: STEPS,
          version: 1,
          status: HowToStatus.ACTIVE,
          updatedAt: new Date(now - i * 1000),
        })),
      });

      const list = await listHowTos(tx, {
        workspaceId: s.workspaceId,
        readableSpaceIds: [s.spaceId],
      });

      expect(list).toHaveLength(HOW_TO_LIST_MAX);
      expect(list[0].title).toBe('Job 0');
      expect(list.map((row) => row.title)).not.toContain(
        `Job ${HOW_TO_LIST_MAX}`
      );
    });
  });

  it('still names the live version’s editor and counts held edits, with many versions', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const mate = await tx.user.create({
        data: {
          email: `how-to-list-${Math.random().toString(36).slice(2)}@example.test`,
          name: 'Sam Agent',
        },
      });
      const page = await saveHowTo(tx, input(s));
      for (let i = 2; i <= 6; i++) {
        await saveHowTo(tx, input(s, { body: `${STEPS}\n4. Step ${i}` }));
      }
      // Two held edits on top, the newest by a second user.
      await saveHowTo(
        tx,
        input(s, { body: `${STEPS}\n4. Check https://example.com/a` })
      );
      await saveHowTo(
        tx,
        input(s, {
          body: `${STEPS}\n4. Check https://example.com/b`,
          author: {
            userId: mate.id,
            restrictedClient: false,
            sessionId: 'sess-2',
          },
        })
      );
      // A page with nothing live: its newest version's author is the editor.
      await saveHowTo(
        tx,
        input(s, {
          title: 'Deploy the landing page',
          body: '1. Open https://vercel.com/gethrbr',
          author: {
            userId: mate.id,
            restrictedClient: false,
            sessionId: 'sess-2',
          },
        })
      );

      const list = await listHowTos(tx, {
        workspaceId: s.workspaceId,
        readableSpaceIds: [s.spaceId],
      });
      const byTitle = new Map(list.map((row) => [row.title, row]));

      expect(byTitle.get('Release harborloop')).toMatchObject({
        id: page.id,
        version: 6,
        heldCount: 2,
        lastEditor: { name: 'Dana Agent' },
      });
      expect(byTitle.get('Deploy the landing page')).toMatchObject({
        version: 0,
        heldCount: 1,
        lastEditor: { name: 'Sam Agent' },
      });
    });
  });

  it('asks for a bounded page of rows, with no bodies and one revision each', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    await listHowTos(
      { howTo: { findMany } } as unknown as Prisma.TransactionClient,
      { workspaceId: 'ws', readableSpaceIds: ['p'] }
    );

    const [args] = findMany.mock.calls[0] as [
      {
        take?: number;
        select?: {
          body?: boolean;
          revisions?: { take?: number };
        };
      },
    ];
    expect(args.take).toBe(HOW_TO_LIST_MAX);
    expect(args.select?.body).toBeUndefined();
    expect(args.select?.revisions?.take).toBe(1);
  });
});
