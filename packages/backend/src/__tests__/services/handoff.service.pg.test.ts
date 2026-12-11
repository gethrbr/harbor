/**
 * Handoffs against a real Postgres: saving to yourself and to another person,
 * the refusals, the offer window, picking up, withdrawing, the page boxes,
 * recent reads and the retention purge.
 *
 * The local edition has one person per workspace, so the roster the recipient
 * is resolved against is replaced with a list of real users made here.
 */

const roster: { id: string; name: string | null; email: string }[] = [];

jest.mock('@/services/edition-people', () => ({
  editionPeople: () => ({
    people: async (): Promise<unknown[]> =>
      roster.map((user) => ({
        workspaceId: 'w',
        userId: user.id,
        joinedAt: new Date(),
        metadata: null,
        user: {
          ...user,
          avatar: null,
          identityId: null,
          isAIEmployee: false,
        },
      })),
  }),
}));

import { prisma } from '@/lib/utils/db';
import {
  cancelHandoff,
  displayNameOf,
  HANDOFF_DAILY_MAX,
  HANDOFF_NOTE_MAX,
  HANDOFF_OFFER_MS,
  HANDOFF_RETENTION_MS,
  HandoffError,
  handoffsForPage,
  pickHandoff,
  purgeOldHandoffs,
  recentHandoffs,
  repoNameOf,
  saveHandoff,
  storableBranch,
  storableSha,
  storableVendor,
  waitingHandoffs,
} from '@/services/handoff.service';

const ORIGIN = 'git@github.com:acme/harbor.git';

let workspaceId: string;
let dana: { id: string; name: string | null; email: string };
let omer: { id: string; name: string | null; email: string };
let other: { id: string; name: string | null; email: string };

beforeEach(async () => {
  const tag = Math.random().toString(36).slice(2);
  dana = await prisma.user.create({
    data: { email: `dana-${tag}@example.test`, name: 'Dana Cohen' },
    select: { id: true, name: true, email: true },
  });
  omer = await prisma.user.create({
    data: { email: `omer-${tag}@example.test`, name: 'Omer Levi' },
    select: { id: true, name: true, email: true },
  });
  other = await prisma.user.create({
    data: { email: `omer2-${tag}@example.test`, name: 'Omer Bar' },
    select: { id: true, name: true, email: true },
  });
  const ws = await prisma.workspace.create({
    data: { name: `handoff-${tag}`, ownerId: dana.id },
  });
  workspaceId = ws.id;
  roster.length = 0;
  roster.push(dana, omer);
});

afterEach(async () => {
  await prisma.workspace.deleteMany({ where: { id: workspaceId } });
  await prisma.user.deleteMany({
    where: { id: { in: [dana.id, omer.id, other.id] } },
  });
});

function base(
  over: Partial<Parameters<typeof saveHandoff>[0]> = {}
): Parameters<typeof saveHandoff>[0] {
  return {
    workspaceId,
    userId: dana.id,
    originUrl: ORIGIN,
    goal: 'Finish the importer',
    note: 'Left off at the parser.',
    ...over,
  };
}

async function expectRefusal(
  promise: Promise<unknown>,
  status: number,
  message?: RegExp
): Promise<void> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught
  );
  expect(error).toBeInstanceOf(HandoffError);
  expect((error as HandoffError).status).toBe(status);
  if (message) expect((error as HandoffError).message).toMatch(message);
}

describe('the small pure helpers', () => {
  it('keeps only branch, sha and vendor values that look real', () => {
    expect(storableBranch(' feat/x ')).toBe('feat/x');
    expect(storableBranch('main</note>')).toBeNull();
    expect(storableBranch('   ')).toBeNull();
    expect(storableBranch(undefined)).toBeNull();
    expect(storableSha('abc123')).toBe('abc123');
    expect(storableSha('xyz')).toBeNull();
    expect(storableVendor('Claude Code (cli)')).toBe('Claude Code (cli)');
    expect(storableVendor('-rm')).toBeNull();
  });

  it('names a person by name, else email, and a repo by its last part', () => {
    expect(displayNameOf({ name: ' Dana ', email: 'd@x.test' })).toBe('Dana');
    expect(displayNameOf({ name: null, email: 'd@x.test' })).toBe('d@x.test');
    expect(repoNameOf('github.com/acme/harbor')).toBe('harbor');
    expect(repoNameOf('harbor/')).toBe('harbor');
  });
});

describe('saveHandoff', () => {
  it('stores a note to yourself with clean git fields, secrets and emails removed', async () => {
    const now = new Date();
    const { handoff, recipient } = await saveHandoff(
      base({
        branch: 'feat/import',
        headSha: 'deadbeef',
        vendor: 'codex',
        sessionId: ' s1 ',
        note: 'Ask ops@example.test, key AKIAIOSFODNN7EXAMPLE in the env.',
        gitState: { dirty: ['src/a.ts', '   ', 'src/b.ts'], unpushed: 2 },
      }),
      now
    );
    expect(recipient).toBeNull();
    expect(handoff).toMatchObject({
      repo: 'https://github.com/acme/harbor',
      branch: 'feat/import',
      headSha: 'deadbeef',
      vendor: 'codex',
      sessionId: 's1',
      toUserId: null,
      gitState: { dirty: ['src/a.ts', 'src/b.ts'], unpushed: 2 },
    });
    expect(handoff.note).not.toContain('ops@example.test');
    expect(handoff.note).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(handoff.offerUntil.getTime()).toBe(now.getTime() + HANDOFF_OFFER_MS);
    expect(handoff.user.id).toBe(dana.id);
  });

  it('cuts a long note at the cap', async () => {
    const { handoff } = await saveHandoff(
      base({ note: 'n'.repeat(HANDOFF_NOTE_MAX + 100) })
    );
    expect(handoff.note).toHaveLength(HANDOFF_NOTE_MAX);
    expect(handoff.note.endsWith('…')).toBe(true);
  });

  it('refuses a missing repo, goal or note', async () => {
    await expectRefusal(saveHandoff(base({ originUrl: '' })), 400, /originUrl/);
    await expectRefusal(saveHandoff(base({ goal: '  ' })), 400, /goal/);
    await expectRefusal(saveHandoff(base({ note: '  ' })), 400, /note/);
  });

  it('refuses past the daily cap', async () => {
    const now = new Date();
    await prisma.handoff.createMany({
      data: Array.from({ length: HANDOFF_DAILY_MAX }, () => ({
        workspaceId,
        userId: dana.id,
        repo: 'https://github.com/acme/harbor',
        goal: 'g',
        note: 'n',
        createdAt: now,
        offerUntil: now,
      })),
    });
    await expectRefusal(saveHandoff(base(), now), 429, /the limit/);
  });

  it('retires the same session note when it is saved again', async () => {
    const now = new Date();
    const first = await saveHandoff(base({ sessionId: 's1' }), now);
    const later = new Date(now.getTime() + 1000);
    await saveHandoff(base({ sessionId: 's1', note: 'Newer.' }), later);
    const old = await prisma.handoff.findUniqueOrThrow({
      where: { id: first.handoff.id },
    });
    expect(old.offerUntil.getTime()).toBe(later.getTime());
    const waiting = await waitingHandoffs(
      { workspaceId, userId: dana.id, originUrl: ORIGIN },
      new Date(later.getTime() + 1)
    );
    expect(waiting.map((row) => row.note)).toEqual(['Newer.']);
  });

  it('hands it to another person named by first name, @handle or email', async () => {
    const byName = await saveHandoff(base({ to: '@omer' }));
    expect(byName.handoff.toUserId).toBe(omer.id);
    const byEmail = await saveHandoff(base({ to: omer.email.toUpperCase() }));
    expect(byEmail.handoff.toUserId).toBe(omer.id);
    const byFull = await saveHandoff(base({ to: 'Omer Levi' }));
    expect(byFull.handoff.toUser?.id).toBe(omer.id);
  });

  it('treats naming yourself as a note to yourself', async () => {
    const { handoff } = await saveHandoff(base({ to: 'dana' }));
    expect(handoff.toUserId).toBeNull();
  });

  it('refuses an empty name, nobody, and more than one match', async () => {
    await expectRefusal(saveHandoff(base({ to: '@' })), 400, /Name the person/);
    await expectRefusal(saveHandoff(base({ to: 'zed' })), 422, /Nobody/);
    roster.push(other);
    await expectRefusal(saveHandoff(base({ to: 'omer' })), 409, /2 people/);
  });
});

describe('waitingHandoffs', () => {
  it('offers your own notes from other sessions and the ones handed to you', async () => {
    const now = new Date();
    await saveHandoff(base({ sessionId: 'mine' }), now);
    await saveHandoff(base({ sessionId: 'other', goal: 'Other session' }), now);
    await saveHandoff(
      base({ userId: omer.id, to: 'dana', goal: 'From Omer' }),
      now
    );
    const waiting = await waitingHandoffs(
      { workspaceId, userId: dana.id, originUrl: ORIGIN, sessionId: 'mine' },
      new Date(now.getTime() + 1)
    );
    expect(waiting.map((row) => row.goal).sort()).toEqual([
      'From Omer',
      'Other session',
    ]);
  });

  it('offers nothing for a blank repo or after the window', async () => {
    const now = new Date();
    await saveHandoff(base(), now);
    expect(
      await waitingHandoffs({ workspaceId, userId: dana.id, originUrl: '' })
    ).toEqual([]);
    expect(
      await waitingHandoffs(
        { workspaceId, userId: dana.id, originUrl: ORIGIN },
        new Date(now.getTime() + HANDOFF_OFFER_MS + 1)
      )
    ).toEqual([]);
  });
});

describe('pickHandoff and cancelHandoff', () => {
  it('picks once, keeps the first pick on a second pick, and hides it from others', async () => {
    const { handoff } = await saveHandoff(base({ to: 'omer' }));
    const picked = await pickHandoff({
      workspaceId,
      userId: omer.id,
      id: handoff.id,
      vendor: 'cursor',
    });
    expect(picked.pickedByUserId).toBe(omer.id);
    expect(picked.pickedVendor).toBe('cursor');
    const again = await pickHandoff({
      workspaceId,
      userId: omer.id,
      id: handoff.id,
      vendor: 'codex',
    });
    expect(again.pickedVendor).toBe('cursor');
    expect(again.pickedAt?.getTime()).toBe(picked.pickedAt?.getTime());
    // The author cannot pick a note handed to someone else.
    await expectRefusal(
      pickHandoff({ workspaceId, userId: dana.id, id: handoff.id }),
      404
    );
    // And a picked note cannot be withdrawn.
    await expectRefusal(
      cancelHandoff({ workspaceId, userId: dana.id, id: handoff.id }),
      409
    );
  });

  it('withdraws an unpicked note, idempotently, and then refuses to pick it', async () => {
    const { handoff } = await saveHandoff(base());
    const cancelled = await cancelHandoff({
      workspaceId,
      userId: dana.id,
      id: handoff.id,
    });
    expect(cancelled.cancelledAt).toBeInstanceOf(Date);
    const twice = await cancelHandoff({
      workspaceId,
      userId: dana.id,
      id: handoff.id,
    });
    expect(twice.cancelledAt?.getTime()).toBe(cancelled.cancelledAt?.getTime());
    await expectRefusal(
      pickHandoff({ workspaceId, userId: dana.id, id: handoff.id }),
      404,
      /withdrew/
    );
  });

  it('404s an id that is not yours', async () => {
    const { handoff } = await saveHandoff(base());
    await expectRefusal(
      cancelHandoff({ workspaceId, userId: omer.id, id: handoff.id }),
      404
    );
  });
});

describe('the page, recent and the purge', () => {
  it('splits the page into mine and to-me and bounds recent', async () => {
    await saveHandoff(base({ goal: 'To myself' }));
    await saveHandoff(base({ userId: omer.id, to: 'dana', goal: 'To Dana' }));
    const mine = await handoffsForPage({
      workspaceId,
      userId: dana.id,
      box: 'mine',
    });
    expect(mine.map((row) => row.goal)).toEqual(['To myself']);
    const toMe = await handoffsForPage({
      workspaceId,
      userId: dana.id,
      box: 'to-me',
    });
    expect(toMe.map((row) => row.goal)).toEqual(['To Dana']);
    expect(await recentHandoffs({ workspaceId, userId: dana.id })).toHaveLength(
      2
    );
    expect(
      await recentHandoffs({ workspaceId, userId: dana.id, limit: 0 })
    ).toHaveLength(1);
  });

  it('purges rows past retention and keeps the rest', async () => {
    const now = new Date();
    const old = new Date(now.getTime() - HANDOFF_RETENTION_MS - 1000);
    const { handoff: kept } = await saveHandoff(base(), now);
    const { handoff: gone } = await saveHandoff(base({ goal: 'old' }), old);
    expect(await purgeOldHandoffs(now)).toBeGreaterThanOrEqual(1);
    expect(
      await prisma.handoff.findUnique({ where: { id: gone.id } })
    ).toBeNull();
    expect(
      await prisma.handoff.findUnique({ where: { id: kept.id } })
    ).not.toBeNull();
  });
});
