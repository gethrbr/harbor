/**
 * Harbor Handoffs: a note a person's own agent wrote, so their next
 * session (in any agent, on any machine) picks up where this one stopped.
 *
 * Status, not knowledge. Nothing here is a learning: no staging row, no Review row, no recall.
 *
 * Only the author and the addressee read it, people with manage rights included: every query is keyed on the
 * caller's `userId`. A third person asking by id gets 404, not 403, so the answer does not
 * say the row exists.
 *
 * Stored as written, minus secrets and email addresses. The controller masks names on the way out.
 */
import type { Handoff, Prisma } from '@prisma/client';

import { prisma } from '@/lib/utils/db';
import { scrubEmails } from '@/lib/utils/scrub-emails';
import { redactSecretsInString } from '@/lib/utils/secret-patterns';
import { storableLine } from '@/lib/utils/storable-line';
import { editionPeople } from '@/services/edition-people';
import { normalizeOriginUrl } from '@/utils/origin-url';

/** A handoff to yourself is offered for three days: a weekend, plus a day. */
export const HANDOFF_OFFER_MS = 72 * 60 * 60 * 1000;
/** Rows are deleted this long after they were written, picked or not. */
export const HANDOFF_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const HANDOFF_GOAL_MAX = 200;
/** Codex cuts hook context past about 2,500 tokens, so the whole note stays well under it. */
export const HANDOFF_NOTE_MAX = 6000;
export const HANDOFF_DAILY_MAX = 50;
/** At most this many are offered at a session's start: the rest are noise. */
const HANDOFF_OFFER_LIMIT = 3;
const MAX_PATHS = 50;
const BRANCH_MAX = 200;
const SHA_MAX = 64;
const LABEL_MAX = 40;
const SESSION_MAX = 120;

/** What git said on the machine when the note was saved. Read by the hook, not the agent. */
export interface HandoffGitState {
  readonly dirty: readonly string[];
  /** Commits on this branch the remote does not have; `null` when there is no upstream. */
  readonly unpushed: number | null;
}

interface SaveHandoffInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly originUrl: string;
  readonly branch?: string | null;
  readonly headSha?: string | null;
  readonly vendor?: string | null;
  readonly sessionId?: string | null;
  readonly goal: string;
  readonly note: string;
  readonly gitState?: HandoffGitState | null;
  /** `@dana`, `dana`, `Dana Cohen` or an email. Omit, or name yourself, for a handoff to you. */
  readonly to?: string | null;
}

/** A handoff row with the people on it, as the reads below return it. */
export type HandoffWithPeople = Handoff & {
  readonly user: {
    readonly id: string;
    readonly name: string | null;
    readonly email: string;
  };
  readonly toUser: {
    readonly id: string;
    readonly name: string | null;
    readonly email: string;
  } | null;
};

const PEOPLE = {
  user: { select: { id: true, name: true, email: true } },
  toUser: { select: { id: true, name: true, email: true } },
} as const;

/** What a save did: the row, and the other person it went to (with the notice's fate). */
interface SaveHandoffResult {
  readonly handoff: HandoffWithPeople;
  readonly recipient: {
    readonly userId: string;
    /** As the sender's own session may see it: masked by the controller before it leaves. */
    readonly displayName: string;
    readonly notified: boolean;
  } | null;
}

/** A refusal the controller turns into a 4xx with this exact message. */
export class HandoffError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 422 | 429
  ) {
    super(message);
    this.name = 'HandoffError';
  }
}

/** Multi-line text as it may be stored: no credentials, no email addresses, capped. */
function storableNote(text: string): string {
  const clean = scrubEmails(redactSecretsInString(text.trim()).text);
  return clean.length <= HANDOFF_NOTE_MAX
    ? clean
    : `${clean.slice(0, HANDOFF_NOTE_MAX - 1)}…`;
}

function label(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed.slice(0, max);
}

/**
 * Branch, commit and vendor reach the next agent's context unmasked, so each is held to
 * the characters it can really have, and anything else is stored as unknown. A caller
 * using the API directly could otherwise put a closing tag or an instruction in a
 * "branch" and step out of the note's frame.
 */
const GIT_REF = /^[A-Za-z0-9._/+@#-]+$/;
const GIT_SHA = /^[0-9a-fA-F]{4,64}$/;
const VENDOR = /^[A-Za-z0-9][A-Za-z0-9 ._()-]*$/;

function matching(
  value: string | null | undefined,
  max: number,
  pattern: RegExp
): string | null {
  const kept = label(value, max);
  return kept !== null && pattern.test(kept) ? kept : null;
}

export function storableBranch(
  value: string | null | undefined
): string | null {
  return matching(value, BRANCH_MAX, GIT_REF);
}

export function storableSha(value: string | null | undefined): string | null {
  return matching(value, SHA_MAX, GIT_SHA);
}

export function storableVendor(
  value: string | null | undefined
): string | null {
  return matching(value, LABEL_MAX, VENDOR);
}

function storableGitState(
  state: HandoffGitState | null | undefined
): Prisma.InputJsonValue | undefined {
  if (!state) return undefined;
  return {
    dirty: state.dirty
      .slice(0, MAX_PATHS)
      .map((path) => storableLine(path, 300))
      .filter((path) => path !== ''),
    unpushed: state.unpushed,
  };
}

/** How a person is named to someone who knows them: their name, else their email. */
export function displayNameOf(person: {
  readonly name: string | null;
  readonly email: string;
}): string {
  const name = person.name?.trim();
  return name ? name : person.email;
}

/** `harbor` from `github.com/acme/harbor`. */
export function repoNameOf(repo: string): string {
  const parts = repo.split('/').filter((part) => part !== '');
  return parts[parts.length - 1] ?? repo;
}

/**
 * Who `to` names in this workspace. An email matches exactly; a word matches a person's first
 * name, full name or email local part, case-insensitively. Exactly one match wins.
 *
 * The refusals never list people: this answer goes back into the sender's agent.
 */
async function resolveRecipient(
  workspaceId: string,
  callerId: string,
  to: string
): Promise<{ readonly userId: string; readonly displayName: string } | 'self'> {
  const wanted = to.trim().replace(/^@/, '').trim().toLowerCase();
  if (wanted === '') {
    throw new HandoffError('Name the person to hand it to', 400);
  }
  const people = await editionPeople().people([workspaceId], {
    isBlocked: false,
    isAIEmployee: false,
  });
  const isEmail = wanted.includes('@');
  const matches = people
    .map((person) => person.user)
    .filter((user) => {
      const email = user.email.toLowerCase();
      if (isEmail) return email === wanted;
      const name = (user.name ?? '').trim().toLowerCase();
      const first = name.split(/\s+/)[0] ?? '';
      const local = email.split('@')[0] ?? '';
      return name === wanted || first === wanted || local === wanted;
    });
  // `to` names the caller among others: "handoff @dana" from Dana is to herself.
  if (matches.some((user) => user.id === callerId) && matches.length === 1) {
    return 'self';
  }
  const others = matches.filter((user) => user.id !== callerId);
  if (others.length === 0) {
    throw new HandoffError(
      `Nobody in this workspace matches "${storableLine(to, 60)}". Use their email address.`,
      // 422, not 404: the hooks read a bare 404 as "this server has no handoffs yet".
      422
    );
  }
  if (others.length > 1) {
    throw new HandoffError(
      `${others.length} people match "${storableLine(to, 60)}". Use their email address instead.`,
      409
    );
  }
  const [only] = others;
  return { userId: only.id, displayName: displayNameOf(only) };
}

/**
 * Save a handoff, to yourself or to a different person. A second save from the same session to the
 * same person retires the first one, so "handoff" typed twice offers the newer note only.
 */
export async function saveHandoff(
  input: SaveHandoffInput,
  now: Date = new Date()
): Promise<SaveHandoffResult> {
  const repo = normalizeOriginUrl(input.originUrl);
  if (repo === '') {
    throw new HandoffError(
      'originUrl must name the git repo the work is in',
      400
    );
  }
  const goal = storableLine(input.goal, HANDOFF_GOAL_MAX);
  if (goal === '') {
    throw new HandoffError('goal must be a non-empty line', 400);
  }
  const note = storableNote(input.note);
  if (note === '') {
    throw new HandoffError('note must not be empty', 400);
  }

  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const savedToday = await prisma.handoff.count({
    where: {
      workspaceId: input.workspaceId,
      userId: input.userId,
      createdAt: { gte: dayAgo },
    },
  });
  if (savedToday >= HANDOFF_DAILY_MAX) {
    throw new HandoffError(
      `You saved ${HANDOFF_DAILY_MAX} handoffs in the last 24 hours, which is the limit. Pick up or wait for an older one to age out.`,
      429
    );
  }

  const to = label(input.to, 320);
  const resolved =
    to === null
      ? 'self'
      : await resolveRecipient(input.workspaceId, input.userId, to);
  const toUserId = resolved === 'self' ? null : resolved.userId;

  const sessionId = label(input.sessionId, SESSION_MAX);
  const vendor = storableVendor(input.vendor);
  const row = await prisma.$transaction(async (tx) => {
    if (sessionId !== null) {
      await tx.handoff.updateMany({
        where: {
          workspaceId: input.workspaceId,
          userId: input.userId,
          toUserId,
          sessionId,
          vendor,
          pickedAt: null,
          cancelledAt: null,
          offerUntil: { gt: now },
        },
        data: { offerUntil: now },
      });
    }
    return tx.handoff.create({
      include: PEOPLE,
      data: {
        workspaceId: input.workspaceId,
        userId: input.userId,
        toUserId,
        repo,
        branch: storableBranch(input.branch),
        headSha: storableSha(input.headSha),
        vendor,
        sessionId,
        goal,
        note,
        gitState: storableGitState(input.gitState),
        // The same clock as `offerUntil` and the daily cap, so the three always agree.
        createdAt: now,
        offerUntil: new Date(now.getTime() + HANDOFF_OFFER_MS),
      },
    });
  });
  return { handoff: row, recipient: null };
}

interface WaitingHandoffsInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly originUrl: string;
  /** The asking session, so a session is never offered the note it wrote itself. */
  readonly sessionId?: string | null;
}

/**
 * The handoffs on offer to the caller in this repo, newest first: their own and those a
 * person handed them, on any branch. A handoff is about the repo's work, not the branch the
 * session sat on, so there is no branch filter.
 */
export async function waitingHandoffs(
  input: WaitingHandoffsInput,
  now: Date = new Date()
): Promise<HandoffWithPeople[]> {
  const repo = normalizeOriginUrl(input.originUrl);
  if (repo === '') return [];
  const sessionId = label(input.sessionId, SESSION_MAX);
  return prisma.handoff.findMany({
    include: PEOPLE,
    where: {
      workspaceId: input.workspaceId,
      repo,
      pickedAt: null,
      cancelledAt: null,
      offerUntil: { gt: now },
      OR: [
        {
          userId: input.userId,
          toUserId: null,
          ...(sessionId !== null && {
            OR: [{ sessionId: null }, { sessionId: { not: sessionId } }],
          }),
        },
        { toUserId: input.userId },
      ],
    },
    orderBy: { createdAt: 'desc' },
    take: HANDOFF_OFFER_LIMIT,
  });
}

/**
 * Mark a handoff picked up and return it. Picking one already picked returns it again (the
 * person may load it in a second agent), keeping the first pick's time.
 */
export async function pickHandoff(
  input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly id: string;
    readonly vendor?: string | null;
  },
  now: Date = new Date()
): Promise<HandoffWithPeople> {
  const found = await prisma.handoff.findFirst({
    include: PEOPLE,
    where: {
      id: input.id,
      workspaceId: input.workspaceId,
      OR: [
        { userId: input.userId, toUserId: null },
        { toUserId: input.userId },
      ],
    },
  });
  if (!found) {
    throw new HandoffError('No handoff for you has that id', 404);
  }
  if (found.cancelledAt !== null) {
    throw new HandoffError(
      'Its author withdrew that handoff, so there is nothing to pick up. Ask them where it stands.',
      404
    );
  }
  if (found.pickedAt !== null) return found;
  // Conditional on still unpicked, so two agents picking at once both get the note and the
  // first pick's time and agent stay.
  await prisma.handoff.updateMany({
    where: { id: found.id, pickedAt: null },
    data: {
      pickedAt: now,
      pickedByUserId: input.userId,
      pickedVendor: storableVendor(input.vendor),
    },
  });
  return prisma.handoff.findUniqueOrThrow({
    where: { id: found.id },
    include: PEOPLE,
  });
}

/**
 * The author withdraws a handoff nobody has picked up yet. Anyone else, or a row that does not
 * exist, gets the same 404.
 */
export async function cancelHandoff(
  input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly id: string;
  },
  now: Date = new Date()
): Promise<HandoffWithPeople> {
  const found = await prisma.handoff.findFirst({
    where: {
      id: input.id,
      workspaceId: input.workspaceId,
      userId: input.userId,
    },
  });
  if (!found) {
    throw new HandoffError('No handoff of yours has that id', 404);
  }
  if (found.pickedAt !== null) {
    throw new HandoffError(
      'It was already picked up, so it can no longer be withdrawn.',
      409
    );
  }
  if (found.cancelledAt === null) {
    const { count } = await prisma.handoff.updateMany({
      where: { id: found.id, pickedAt: null, cancelledAt: null },
      data: { cancelledAt: now },
    });
    if (count === 0) {
      const latest = await prisma.handoff.findUnique({
        where: { id: found.id },
        select: { pickedAt: true },
      });
      if (latest?.pickedAt !== null && latest?.pickedAt !== undefined) {
        throw new HandoffError(
          'It was already picked up, so it can no longer be withdrawn.',
          409
        );
      }
    }
  }
  return prisma.handoff.findUniqueOrThrow({
    where: { id: found.id },
    include: PEOPLE,
  });
}

export type HandoffBox = 'mine' | 'to-me';

/**
 * The `/handoffs` page: the ones you wrote, or the ones handed to you. Real text, because the
 * reader is the person themself in their own browser.
 */
export async function handoffsForPage(input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly box: HandoffBox;
}): Promise<HandoffWithPeople[]> {
  return prisma.handoff.findMany({
    include: PEOPLE,
    where: {
      workspaceId: input.workspaceId,
      ...(input.box === 'mine'
        ? { userId: input.userId }
        : { toUserId: input.userId }),
    },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
}

/** The nightly purge: rows older than {@link HANDOFF_RETENTION_MS}, picked or not. */
export async function purgeOldHandoffs(
  now: Date = new Date()
): Promise<number> {
  const { count } = await prisma.handoff.deleteMany({
    where: {
      createdAt: { lt: new Date(now.getTime() - HANDOFF_RETENTION_MS) },
    },
  });
  return count;
}

/** The caller's latest handoffs, written by them or handed to them, picked or not. */
export async function recentHandoffs(input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly limit?: number;
}): Promise<HandoffWithPeople[]> {
  return prisma.handoff.findMany({
    include: PEOPLE,
    where: {
      workspaceId: input.workspaceId,
      OR: [{ userId: input.userId }, { toUserId: input.userId }],
    },
    orderBy: { createdAt: 'desc' },
    take: Math.min(Math.max(input.limit ?? 20, 1), 50),
  });
}
