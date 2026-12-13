import {
  HowToAuthorKind,
  HowToRevisionStatus,
  HowToStatus,
  Prisma,
  type PrismaClient,
} from '@prisma/client';

import {
  HOW_TO_TITLE_MAX,
  HOW_TO_WHEN_MAX,
  cleanHowToBody,
  cleanHowToLine,
  howToTitleKey,
  riskyAddition,
  sameHowToText,
  type HowToHeldReason,
  type HowToText,
} from '@/lib/how-to/how-to-text';
import { howToAtomKey } from '@/lib/kg/atom-keys';
import { redactSecretsInString } from '@/lib/utils/secret-patterns';
import { AppError } from '@/middleware/error-handler';

/**
 * One page per job the workspace repeats, written and kept by the
 * agents that do the job. Function-style over a client, so a test can run
 * every write inside a transaction it rolls back.
 */

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Run `fn` in a transaction, or in the caller's when `db` already is one, so
 * a test can hand every write a transaction it then rolls back.
 */
function inTransaction<T>(
  db: Db,
  fn: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  return '$transaction' in db ? db.$transaction(fn) : fn(db);
}

interface HowToSaveAuthor {
  readonly userId: string;
  /**
   * A restricted client (a PUBLIC-profile bearer) saved it.
   */
  readonly restrictedClient: boolean;
  readonly sessionId: string | null;
  /**
   * Who wrote the words: an agent through `harbor_save_how_to` (the default),
   * or the person in the app. A person's own page goes live at once, as a
   * rule a person writes does (`convention.service` creates it ACTIVE).
   */
  readonly kind?: HowToAuthorKind;
}

export interface SaveHowToInput {
  readonly workspaceId: string;
  readonly spaceId: string;
  readonly title: string;
  readonly whenToUse: string;
  readonly body: string;
  readonly author: HowToSaveAuthor;
}

interface SaveHowToOutcome {
  readonly id: string;
  readonly title: string;
  /** This save's version, or the matching one when nothing changed. */
  readonly version: number;
  readonly created: boolean;
  readonly unchanged: boolean;
  readonly live: boolean;
  readonly heldReason: HowToHeldReason | null;
  /** The version agents get now; null while nothing is live. */
  readonly liveVersion: number | null;
}

/** A save of a title a person removed. 409, with a sentence for the agent. */
export class HowToRemovedError extends AppError {
  constructor(readonly title: string) {
    super(
      `A person removed the how-to "${title}" from this Space, so it cannot be saved again under that title. Tell the user, or save it under a different title.`,
      409
    );
  }
}

/**
 * Save an agent's version of a page, or a person's. The same title in the
 * same Space edits that page; a new title makes one. An agent's goes live at
 * once unless it adds a link, an install, a risky command or a secret the live
 * page did not have, or it edits a live page a different author wrote: then
 * it waits as a held revision and agents keep the live version. A person's
 * always goes live (`whyItWaits`).
 *
 * Secrets are redacted before anything is stored, as for a learning; the
 * risk check reads the text as sent, so a redacted secret still holds it.
 */
export async function saveHowTo(
  db: Db,
  input: SaveHowToInput
): Promise<SaveHowToOutcome> {
  const sent: HowToText = {
    title: cleanHowToLine(input.title),
    whenToUse: cleanHowToLine(input.whenToUse),
    body: cleanHowToBody(input.body),
  };
  // Cut to the columns after redaction: a marker can be longer than the
  // secret it replaced, and NFKC can lengthen a title's key.
  const stored: HowToText = {
    title: redactSecretsInString(sent.title).text.slice(0, HOW_TO_TITLE_MAX),
    whenToUse: redactSecretsInString(sent.whenToUse).text.slice(
      0,
      HOW_TO_WHEN_MAX
    ),
    body: redactSecretsInString(sent.body).text,
  };
  const titleKey = howToTitleKey(stored.title).slice(0, HOW_TO_TITLE_MAX);

  // Two agents saving the same new title, or the next version, at the same
  // moment: the unique indexes decide, and the loser reads again.
  for (let attempt = 1; ; attempt++) {
    try {
      return await inTransaction(db, (tx) =>
        saveOnce(tx, input, sent, stored, titleKey)
      );
    } catch (error) {
      const raced =
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002';
      if (!raced || attempt >= 3) throw error;
    }
  }
}

async function saveOnce(
  tx: Prisma.TransactionClient,
  input: SaveHowToInput,
  sent: HowToText,
  stored: HowToText,
  titleKey: string
): Promise<SaveHowToOutcome> {
  const { workspaceId, spaceId, author } = input;
  const existing = await tx.howTo.findUnique({
    where: {
      workspaceId_spaceId_titleKey: { workspaceId, spaceId, titleKey },
    },
  });
  // A page a person removed after it went live keeps its title out. One that
  // was declined before it ever went live (version 0) was a "no" to that text,
  // not to the job: a new save starts it again, and waits again if it must.
  if (existing?.status === HowToStatus.ARCHIVED && existing.version > 0) {
    throw new HowToRemovedError(existing.title);
  }
  const revived = existing?.status === HowToStatus.ARCHIVED;

  const live: HowToText | null =
    existing?.status === HowToStatus.ACTIVE ? existing : null;
  const liveVersion = live && existing ? existing.version : null;

  if (existing && live && sameHowToText(live, stored)) {
    return outcome(existing.id, stored.title, existing.version, {
      unchanged: true,
      live: true,
      heldReason: null,
      liveVersion,
    });
  }

  const latest = existing
    ? await tx.howToRevision.findFirst({
        where: { howToId: existing.id },
        orderBy: { version: 'desc' },
      })
    : null;
  // The same held text sent twice is one wait, not two.
  if (
    existing &&
    latest?.status === HowToRevisionStatus.HELD &&
    sameHowToText(latest, stored)
  ) {
    return outcome(existing.id, stored.title, latest.version, {
      unchanged: true,
      live: false,
      heldReason: (latest.heldReason as HowToHeldReason | null) ?? null,
      liveVersion,
    });
  }

  const heldReason = await whyItWaits(tx, author, existing, live, sent);
  const version = (latest?.version ?? 0) + 1;
  const goesLive = heldReason === null;

  const howTo = existing
    ? goesLive
      ? await tx.howTo.update({
          where: { id: existing.id },
          data: { ...stored, version, status: HowToStatus.ACTIVE },
        })
      : revived
        ? await tx.howTo.update({
            where: { id: existing.id },
            data: { ...stored, status: HowToStatus.PENDING },
          })
        : existing
    : await tx.howTo.create({
        data: {
          workspaceId,
          spaceId,
          titleKey,
          ...stored,
          version: goesLive ? version : 0,
          status: goesLive ? HowToStatus.ACTIVE : HowToStatus.PENDING,
        },
      });

  await tx.howToRevision.create({
    data: {
      howToId: howTo.id,
      workspaceId,
      version,
      ...stored,
      status: goesLive ? HowToRevisionStatus.LIVE : HowToRevisionStatus.HELD,
      heldReason,
      baseVersion: liveVersion ?? 0,
      authorKind: author.kind ?? HowToAuthorKind.AGENT,
      authorUserId: author.userId,
      sessionId: author.sessionId?.slice(0, 200) ?? null,
    },
  });

  return outcome(howTo.id, stored.title, version, {
    created: !existing || revived,
    unchanged: false,
    live: goesLive,
    heldReason,
    liveVersion: goesLive ? version : liveVersion,
  });
}

/**
 * Why this save waits for a person, or null when it goes live: who saved it,
 * then what it adds, then whose live page it changes.
 */
async function whyItWaits(
  tx: Prisma.TransactionClient,
  author: HowToSaveAuthor,
  existing: { id: string; version: number } | null,
  live: HowToText | null,
  sent: HowToText
): Promise<HowToHeldReason | null> {
  // The holds guard against steps an agent picked up from text it read. The
  // person typing or choosing these words is the reviewer they would wait for.
  if (author.kind === HowToAuthorKind.PERSON) return null;
  const risky = riskyAddition(live, sent);
  if (risky) return risky;
  if (!existing || !live) return null;
  // The page is whoever wrote the live version, so a different person's
  // agent cannot swap a step in it unseen. An approved version stays its
  // author's; one a person put back is that person's.
  const liveRevision = await tx.howToRevision.findUnique({
    where: {
      howToId_version: { howToId: existing.id, version: existing.version },
    },
    select: { authorUserId: true },
  });
  return liveRevision?.authorUserId === author.userId ? null : 'others_page';
}

function outcome(
  id: string,
  title: string,
  version: number,
  rest: Omit<SaveHowToOutcome, 'id' | 'title' | 'version' | 'created'> & {
    readonly created?: boolean;
  }
): SaveHowToOutcome {
  return { id, title, version, created: rest.created ?? false, ...rest };
}

// ─── Serving ────────────────────────────────────────────────────────────────

interface LiveHowTo extends HowToText {
  readonly id: string;
  readonly version: number;
  readonly updatedAt: Date;
}

/**
 * The live page an agent asked for by title. The exact title first; then, so
 * a title copied with a word missing still opens, the one live page whose
 * title contains what was asked, when exactly one does.
 */
export async function findLiveHowTo(
  prisma: Db,
  args: { workspaceId: string; spaceId: string; title: string }
): Promise<LiveHowTo | null> {
  const titleKey = howToTitleKey(args.title);
  if (titleKey.length === 0) return null;
  const select = {
    id: true,
    title: true,
    whenToUse: true,
    body: true,
    version: true,
    updatedAt: true,
  } as const;
  const exact = await prisma.howTo.findFirst({
    where: {
      workspaceId: args.workspaceId,
      spaceId: args.spaceId,
      titleKey,
      status: HowToStatus.ACTIVE,
    },
    select,
  });
  if (exact) return exact;
  const near = await prisma.howTo.findMany({
    where: {
      workspaceId: args.workspaceId,
      spaceId: args.spaceId,
      status: HowToStatus.ACTIVE,
      titleKey: { contains: titleKey },
    },
    select,
    take: 2,
  });
  return near.length === 1 ? near[0] : null;
}

/** The pages the first-prompt list names, most opened first. */
export async function listLiveHowToTitles(
  prisma: Db,
  args: { workspaceId: string; spaceId: string; take: number }
): Promise<Array<Pick<HowToText, 'title' | 'whenToUse'>>> {
  return prisma.howTo.findMany({
    where: {
      workspaceId: args.workspaceId,
      spaceId: args.spaceId,
      status: HowToStatus.ACTIVE,
    },
    orderBy: [{ openCount: 'desc' }, { updatedAt: 'desc' }],
    select: { title: true, whenToUse: true },
    take: args.take,
  });
}

/** One open, counted on the page. `updatedAt` is left alone: it means edited. */
export async function markHowToOpened(prisma: Db, id: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "how_tos"
    SET "openCount" = "openCount" + 1, "lastOpenedAt" = NOW()
    WHERE "id" = ${id}`;
}

// ─── The app ────────────────────────────────────────────────────────────────

interface HowToAuthorView {
  readonly id: string;
  readonly name: string;
  readonly avatarUrl: string | null;
}

export interface HowToSummary {
  readonly id: string;
  readonly title: string;
  readonly whenToUse: string;
  readonly spaceId: string;
  readonly spaceName: string;
  readonly status: HowToStatus;
  readonly version: number;
  readonly openCount: number;
  /** Sessions whose agent cited the page with `harbor-applied`. */
  readonly citedCount: number;
  readonly lastOpenedAt: Date | null;
  /** When the page was first written; `updatedAt` moves with every edit. */
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly heldCount: number;
  readonly lastEditor: HowToAuthorView | null;
}

interface HowToRevisionView {
  readonly version: number;
  readonly title: string;
  readonly whenToUse: string;
  readonly body: string;
  readonly status: HowToRevisionStatus;
  readonly heldReason: HowToHeldReason | null;
  readonly baseVersion: number;
  readonly revertOf: number | null;
  readonly authorKind: HowToAuthorKind;
  readonly author: HowToAuthorView | null;
  readonly createdAt: Date;
  readonly decidedBy: HowToAuthorView | null;
  readonly decidedAt: Date | null;
}

export interface HowToDetail extends HowToSummary {
  readonly body: string;
  readonly revisions: readonly HowToRevisionView[];
}

const userView = {
  select: { id: true, name: true, email: true, avatar: true },
} as const;

type UserRow = {
  id: string;
  name: string | null;
  email: string;
  avatar: string | null;
};

function authorView(user: UserRow | null): HowToAuthorView | null {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name?.trim() || user.email,
    avatarUrl: user.avatar,
  };
}

/**
 * Security: the most pages
 * one list call reads. Far above what a workspace writes; the most recently edited
 * come first, so a cut drops the stalest.
 */
export const HOW_TO_LIST_MAX = 500;

/**
 * The pages in the Spaces this person can read, newest edit first, at most
 * {@link HOW_TO_LIST_MAX}.
 *
 * This read every page with its body and every revision ever saved,
 * and every save adds a revision, so an agent's saves grew each call without
 * limit. It now reads what a row shows: no body, the newest revision (the
 * editor of a page with nothing live), held edits counted rather than loaded,
 * and the live revision in one more query.
 */
export async function listHowTos(
  prisma: Db,
  args: { workspaceId: string; readableSpaceIds: readonly string[] }
): Promise<HowToSummary[]> {
  if (args.readableSpaceIds.length === 0) return [];
  const rows = await prisma.howTo.findMany({
    where: {
      workspaceId: args.workspaceId,
      spaceId: { in: [...args.readableSpaceIds] },
      status: { in: [HowToStatus.ACTIVE, HowToStatus.PENDING] },
    },
    orderBy: { updatedAt: 'desc' },
    take: HOW_TO_LIST_MAX,
    select: {
      id: true,
      title: true,
      whenToUse: true,
      spaceId: true,
      status: true,
      version: true,
      openCount: true,
      lastOpenedAt: true,
      createdAt: true,
      updatedAt: true,
      space: { select: { name: true } },
      revisions: {
        orderBy: { version: 'desc' },
        take: 1,
        select: {
          version: true,
          status: true,
          author: userView,
        },
      },
      _count: {
        select: {
          revisions: { where: { status: HowToRevisionStatus.HELD } },
        },
      },
    },
  });
  const withLive = rows.filter((row) => row.version > 0);
  const liveRevisions =
    withLive.length === 0
      ? []
      : await prisma.howToRevision.findMany({
          where: {
            OR: withLive.map((row) => ({
              howToId: row.id,
              version: row.version,
            })),
          },
          select: {
            howToId: true,
            version: true,
            status: true,
            author: userView,
          },
        });
  const liveByPage = new Map(
    liveRevisions.map((revision) => [revision.howToId, revision])
  );
  const cited = await citedSessionCounts(
    prisma,
    args.workspaceId,
    rows.map((row) => row.id)
  );
  return rows.map((row) => {
    const live = liveByPage.get(row.id);
    return summaryOf(
      row,
      live ? [...row.revisions, live] : row.revisions,
      cited,
      row._count.revisions
    );
  });
}

/** One page with every version, or null when it is not this person's to read. */
export async function getHowToDetail(
  prisma: Db,
  args: {
    workspaceId: string;
    howToId: string;
    readableSpaceIds: readonly string[];
  }
): Promise<HowToDetail | null> {
  const row = await prisma.howTo.findFirst({
    where: {
      id: args.howToId,
      workspaceId: args.workspaceId,
      spaceId: { in: [...args.readableSpaceIds] },
      status: { in: [HowToStatus.ACTIVE, HowToStatus.PENDING] },
    },
    include: {
      space: { select: { name: true } },
      revisions: {
        orderBy: { version: 'desc' },
        include: { author: userView, decidedBy: userView },
      },
    },
  });
  if (!row) return null;
  const cited = await citedSessionCounts(prisma, args.workspaceId, [row.id]);
  return {
    ...summaryOf(row, row.revisions, cited),
    body: row.body,
    revisions: row.revisions.map((revision) => ({
      version: revision.version,
      title: revision.title,
      whenToUse: revision.whenToUse,
      body: revision.body,
      status: revision.status,
      heldReason: (revision.heldReason as HowToHeldReason | null) ?? null,
      baseVersion: revision.baseVersion,
      revertOf: revision.revertOf,
      authorKind: revision.authorKind,
      author: authorView(revision.author),
      createdAt: revision.createdAt,
      decidedBy: authorView(revision.decidedBy),
      decidedAt: revision.decidedAt,
    })),
  };
}

/** An edit that waits for a person, as Review shows it. */
export interface HeldHowToEdit {
  readonly howToId: string;
  readonly version: number;
  /** The held version's own title and when-line, which may differ from live. */
  readonly title: string;
  readonly whenToUse: string;
  readonly heldReason: HowToHeldReason | null;
  readonly spaceId: string;
  readonly spaceName: string;
  /** The version agents get until this one is decided; 0 when none went live. */
  readonly liveVersion: number;
  readonly authorKind: HowToAuthorKind;
  readonly author: HowToAuthorView | null;
  readonly createdAt: Date;
}

/** Held edits on live or pending pages in the given Spaces, newest first. */
export async function listHeldHowToEdits(
  prisma: Db,
  args: { workspaceId: string; spaceIds: readonly string[] }
): Promise<HeldHowToEdit[]> {
  if (args.spaceIds.length === 0) return [];
  const rows = await prisma.howToRevision.findMany({
    where: {
      workspaceId: args.workspaceId,
      status: HowToRevisionStatus.HELD,
      howTo: {
        spaceId: { in: [...args.spaceIds] },
        status: { in: [HowToStatus.ACTIVE, HowToStatus.PENDING] },
      },
    },
    orderBy: { createdAt: 'desc' },
    include: {
      author: userView,
      howTo: {
        select: {
          id: true,
          version: true,
          spaceId: true,
          space: { select: { name: true } },
        },
      },
    },
  });
  return rows.map((row) => ({
    howToId: row.howTo.id,
    version: row.version,
    title: row.title,
    whenToUse: row.whenToUse,
    heldReason: (row.heldReason as HowToHeldReason | null) ?? null,
    spaceId: row.howTo.spaceId,
    spaceName: row.howTo.space.name,
    liveVersion: row.howTo.version,
    authorKind: row.authorKind,
    author: authorView(row.author),
    createdAt: row.createdAt,
  }));
}

function summaryOf(
  row: {
    id: string;
    title: string;
    whenToUse: string;
    spaceId: string;
    space: { name: string };
    status: HowToStatus;
    version: number;
    openCount: number;
    lastOpenedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  },
  /** Newest first: the live one and the newest at least. */
  revisions: ReadonlyArray<{
    version: number;
    status: HowToRevisionStatus;
    author: UserRow | null;
  }>,
  cited: ReadonlyMap<string, number>,
  /** Counted by the caller when `revisions` is not every version. */
  heldCount = revisions.filter((r) => r.status === HowToRevisionStatus.HELD)
    .length
): HowToSummary {
  const liveRevision = revisions.find((r) => r.version === row.version);
  return {
    id: row.id,
    title: row.title,
    whenToUse: row.whenToUse,
    spaceId: row.spaceId,
    spaceName: row.space.name,
    status: row.status,
    version: row.version,
    openCount: row.openCount,
    citedCount: cited.get(row.id) ?? 0,
    lastOpenedAt: row.lastOpenedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    heldCount,
    lastEditor: authorView(
      liveRevision?.author ?? revisions[0]?.author ?? null
    ),
  };
}

/**
 * Sessions whose agent named the page in `harbor-applied`. Distinct sessions,
 * because one session can report more than once (Stop, then SessionEnd).
 */
async function citedSessionCounts(
  prisma: Db,
  workspaceId: string,
  howToIds: readonly string[]
): Promise<Map<string, number>> {
  if (howToIds.length === 0) return new Map();
  const keys = howToIds.map(howToAtomKey);
  const rows = await prisma.$queryRaw<Array<{ key: string; sessions: bigint }>>`
    SELECT cited.key AS key, COUNT(DISTINCT c."sessionId") AS sessions
    FROM "session_citations" c
    CROSS JOIN LATERAL unnest(c."citedAtomIds") AS cited(key)
    WHERE c."workspaceId" = ${workspaceId}
      AND cited.key = ANY(${keys}::text[])
    GROUP BY cited.key`;
  const byKey = new Map(rows.map((row) => [row.key, Number(row.sessions)]));
  return new Map(howToIds.map((id) => [id, byKey.get(howToAtomKey(id)) ?? 0]));
}

/** The page a person acts on, with its Space, or a 404. */
export async function findHowToForCurate(
  prisma: Db,
  args: { workspaceId: string; howToId: string }
): Promise<{ id: string; spaceId: string; status: HowToStatus }> {
  const row = await prisma.howTo.findFirst({
    where: { id: args.howToId, workspaceId: args.workspaceId },
    select: { id: true, spaceId: true, status: true },
  });
  if (!row || row.status === HowToStatus.ARCHIVED) {
    throw new AppError('How-to not found', 404);
  }
  return row;
}

/**
 * A person puts a prior version back. It is a new version that copies the
 * old one, so the version it replaces stays one click away too.
 */
export async function revertHowTo(
  db: Db,
  args: { howToId: string; version: number; userId: string }
): Promise<void> {
  await inTransaction(db, async (tx) => {
    const howTo = await tx.howTo.findUniqueOrThrow({
      where: { id: args.howToId },
    });
    const target = await tx.howToRevision.findUnique({
      where: { howToId_version: { howToId: howTo.id, version: args.version } },
    });
    if (!target || target.status !== HowToRevisionStatus.LIVE) {
      throw new AppError('Only a version that was live can be put back', 400);
    }
    if (target.version === howTo.version) {
      throw new AppError('That version is the live one already', 400);
    }
    const latest = await tx.howToRevision.findFirstOrThrow({
      where: { howToId: howTo.id },
      orderBy: { version: 'desc' },
    });
    const version = latest.version + 1;
    const text = {
      title: target.title,
      whenToUse: target.whenToUse,
      body: target.body,
    };
    await tx.howToRevision.create({
      data: {
        howToId: howTo.id,
        workspaceId: howTo.workspaceId,
        version,
        ...text,
        status: HowToRevisionStatus.LIVE,
        baseVersion: howTo.version,
        revertOf: target.version,
        authorKind: HowToAuthorKind.PERSON,
        authorUserId: args.userId,
      },
    });
    await tx.howTo.update({
      where: { id: howTo.id },
      data: { ...text, version, status: HowToStatus.ACTIVE },
    });
  });
}

/** A move into a Space that already has a page with this title. 409. */
class HowToTitleTakenError extends AppError {
  constructor(removed = false) {
    super(
      removed
        ? 'A how-to with this title was removed from that Space, so this one cannot move there. Approve it in its own Space, or decline it.'
        : 'That Space already has a how-to with this title. Approve this one in its own Space, or decline it.',
      409
    );
  }
}

/**
 * A person lets a held edit through: it becomes the version agents get.
 *
 * With `spaceId`, the page moves to that Space in the same write (Review's
 * Space picker). The caller has asked `knowledge.curate` of
 * both Spaces; this keeps the one rule the database also keeps, one title per
 * Space, as a 409 a person can read instead of a constraint error.
 */
export async function approveHowToRevision(
  db: Db,
  args: {
    howToId: string;
    version: number;
    userId: string;
    spaceId?: string;
  }
): Promise<void> {
  await inTransaction(db, async (tx) => {
    const revision = await heldRevision(tx, args.howToId, args.version);
    const howTo = await tx.howTo.findUniqueOrThrow({
      where: { id: args.howToId },
    });
    // An edit made on a version the page has since left would put the older
    // text back over the newer one without anyone seeing it.
    if (revision.baseVersion !== howTo.version) {
      throw new AppError(
        `This edit was made on version ${revision.baseVersion} and the page is now on version ${howTo.version}. Decline it; the agent can redo it on the current page.`,
        409
      );
    }
    const moveTo =
      args.spaceId && args.spaceId !== howTo.spaceId ? args.spaceId : null;
    // A removed page stays removed: approving a waiting edit must not
    // flip it back to active without someone choosing to restore it.
    if (howTo.status === HowToStatus.ARCHIVED) {
      throw new AppError(
        'This page was removed, so its waiting edit can no longer go live. Restore the page first if you want it back.',
        409
      );
    }
    if (moveTo) await assertTitleFreeIn(tx, howTo, moveTo);
    await decideHeld(tx, revision.id, HowToRevisionStatus.LIVE, args.userId);
    try {
      await tx.howTo.update({
        where: { id: args.howToId },
        data: {
          title: revision.title,
          whenToUse: revision.whenToUse,
          body: revision.body,
          version: revision.version,
          status: HowToStatus.ACTIVE,
          ...(moveTo ? { spaceId: moveTo } : {}),
        },
      });
    } catch (error) {
      // An agent saved the same title into that Space after the check above.
      if (
        moveTo &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new HowToTitleTakenError();
      }
      throw error;
    }
  });
}

/** The target Space has no page under this title, live, waiting or removed. */
async function assertTitleFreeIn(
  tx: Prisma.TransactionClient,
  howTo: { workspaceId: string; titleKey: string },
  spaceId: string
): Promise<void> {
  const clash = await tx.howTo.findUnique({
    where: {
      workspaceId_spaceId_titleKey: {
        workspaceId: howTo.workspaceId,
        spaceId,
        titleKey: howTo.titleKey,
      },
    },
    select: { status: true },
  });
  if (clash) {
    throw new HowToTitleTakenError(clash.status === HowToStatus.ARCHIVED);
  }
}

/**
 * A person declines a held edit. When nothing was ever live, the page goes
 * with it; an agent's later save of that title starts it again (`saveOnce`).
 * `archived` says it went, so the caller does not answer with a page that is
 * gone.
 */
export async function rejectHowToRevision(
  db: Db,
  args: { howToId: string; version: number; userId: string }
): Promise<{ archived: boolean }> {
  return inTransaction(db, async (tx) => {
    const revision = await heldRevision(tx, args.howToId, args.version);
    await decideHeld(
      tx,
      revision.id,
      HowToRevisionStatus.REJECTED,
      args.userId
    );
    const howTo = await tx.howTo.findUniqueOrThrow({
      where: { id: args.howToId },
    });
    const stillHeld = await tx.howToRevision.count({
      where: { howToId: howTo.id, status: HowToRevisionStatus.HELD },
    });
    if (howTo.status !== HowToStatus.PENDING || stillHeld > 0) {
      return { archived: false };
    }
    await tx.howTo.update({
      where: { id: howTo.id },
      data: { status: HowToStatus.ARCHIVED },
    });
    return { archived: true };
  });
}

/**
 * HELD -> LIVE or REJECTED, conditionally. `heldRevision` reads the status
 * first, but two people deciding the same edit at once can both pass that read
 * and both write; zero rows here means the other one decided it first.
 */
async function decideHeld(
  tx: Prisma.TransactionClient,
  revisionId: string,
  status: typeof HowToRevisionStatus.LIVE | typeof HowToRevisionStatus.REJECTED,
  userId: string
): Promise<void> {
  const decided = await tx.howToRevision.updateMany({
    where: { id: revisionId, status: HowToRevisionStatus.HELD },
    data: { status, decidedById: userId, decidedAt: new Date() },
  });
  if (decided.count === 0) {
    throw new AppError(
      'This edit was already decided. Refresh to see where the page is now.',
      409
    );
  }
}

async function heldRevision(
  tx: Prisma.TransactionClient,
  howToId: string,
  version: number
): Promise<{
  id: string;
  version: number;
  baseVersion: number;
  title: string;
  whenToUse: string;
  body: string;
}> {
  const revision = await tx.howToRevision.findUnique({
    where: { howToId_version: { howToId, version } },
  });
  if (!revision || revision.status !== HowToRevisionStatus.HELD) {
    throw new AppError('That version is not waiting for anyone', 400);
  }
  return revision;
}

/**
 * A person removes the page. Agents stop seeing it and cannot save its title.
 * Edits still waiting on it are declined with it, so Review stops offering
 * them and none can be approved onto a page nobody restored.
 */
export async function archiveHowTo(
  prisma: Db,
  args: { howToId: string; userId?: string }
): Promise<void> {
  await inTransaction(prisma, async (tx) => {
    await tx.howTo.update({
      where: { id: args.howToId },
      data: { status: HowToStatus.ARCHIVED },
    });
    await tx.howToRevision.updateMany({
      where: { howToId: args.howToId, status: HowToRevisionStatus.HELD },
      data: {
        status: HowToRevisionStatus.REJECTED,
        decidedById: args.userId ?? null,
        decidedAt: new Date(),
      },
    });
  });
}
