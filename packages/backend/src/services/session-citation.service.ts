import { createHash } from 'node:crypto';

import { Prisma, type PrismaClient } from '@prisma/client';

import logger from '@/lib/utils/logger';
import { counter } from '@/lib/utils/metrics.util';
import { storableLine } from '@/lib/utils/storable-line';

import { isSessionCaptureEnabled } from './session-retrieval-log.service';

// The return leg. The server numbers what it serves (`[#7]` in front of each
// fact); the agent names the numbers it used; we resolve them back to atom ids
// against the server's own served-set row for that session. An ordinal is
// meaningless outside that row, so no client-supplied atom id is ever trusted.
// This only records `served` vs `cited`; it does not change reinforcement.

/**
 * Which transport carried the citation back.
 *
 * `MCP_TOOL` and `HOOK_SCRAPE` are client reports: an agent we cannot see names
 * the numbers it used, and the gap between what it sent and what resolved
 * (`droppedCount`) is a health signal about that client. The webapp and Slack
 * surfaces are the server's own reading of an answer it just rendered, so
 * `droppedCount` is structurally 0 there and means nothing.
 *
 * `surface` is a plain `String` column, so this union is the only definition.
 */
export const CITATION_SURFACES = [
  'MCP_TOOL',
  'HOOK_SCRAPE',
  'WEBAPP_ASK',
  'WEBAPP_AGENT',
  // The same server-side reading as `WEBAPP_ASK` (so `droppedCount` is 0 here
  // too), reported through a different transport. Kept separate so the Slack
  // surface is countable on its own.
  'SLACK_ASK',
] as const;

export type CitationSurface = (typeof CITATION_SURFACES)[number];

/** Is this stored `surface` string one we know how to report on? */
export function isCitationSurface(value: string): value is CitationSurface {
  return (CITATION_SURFACES as readonly string[]).includes(value);
}

/**
 * Ceiling on how many ordinals one report may carry. A session can serve at most
 * `CITATION_ORDINAL_MAX` (99) distinct numbered atoms, so anything past that is
 * noise or probing; we truncate rather than reject so a chatty client still
 * contributes its first N citations.
 */
export const MAX_CITED_ORDINALS = 100;

/** A served-set row, reduced to the two parallel arrays resolution needs. */
interface ServedRow {
  readonly atomIds: readonly string[];
  readonly ordinals: readonly number[];
}

interface OrdinalIndex {
  /** ordinal → atomId, for ordinals that map to exactly one atom. */
  readonly byOrdinal: ReadonlyMap<number, string>;
  /** Ordinals seen against two different atoms - dropped, never guessed. */
  readonly ambiguous: ReadonlySet<number>;
  /** Every atom id the server recorded as served this session (de-duplicated). */
  readonly servedAtomIds: readonly string[];
}

/**
 * Build the ordinal → atom lookup from a session's served-set rows.
 *
 * Rows whose `ordinals` length doesn't match their `atomIds` carry no usable
 * numbering (pre-Phase-1 rows, or a partial write) and are skipped WHOLE -
 * pairing by index across a mismatch would resolve `#7` to whichever atom
 * happens to sit at that offset, which is worse than resolving nothing.
 *
 * `servedAtomIds` still counts atoms from those un-numbered rows: they were
 * genuinely served, they just aren't citable.
 */
export function buildOrdinalIndex(rows: readonly ServedRow[]): OrdinalIndex {
  const byOrdinal = new Map<number, string>();
  const ambiguous = new Set<number>();
  const served = new Set<string>();

  for (const row of rows) {
    for (const id of row.atomIds) served.add(id);
    if (row.ordinals.length !== row.atomIds.length) continue;
    for (let i = 0; i < row.atomIds.length; i++) {
      const ordinal = row.ordinals[i];
      if (!Number.isInteger(ordinal) || ordinal <= 0) continue; // unnumbered
      const atomId = row.atomIds[i];
      const existing = byOrdinal.get(ordinal);
      if (existing === undefined) {
        byOrdinal.set(ordinal, atomId);
      } else if (existing !== atomId) {
        // Two atoms wearing one number: a concurrent-bundle race that
        // `assignSessionOrdinals` couldn't serialize. Drop it - a citation we
        // can't attribute is not a citation.
        ambiguous.add(ordinal);
      }
    }
  }
  for (const ordinal of ambiguous) byOrdinal.delete(ordinal);

  return { byOrdinal, ambiguous, servedAtomIds: [...served] };
}

interface ResolvedCitations {
  /** ⊆ servedAtomIds, de-duplicated, in the order the client cited them. */
  readonly citedAtomIds: string[];
  /** How many ordinals the client sent, before resolution. */
  readonly rawCount: number;
  /** rawCount − citedAtomIds.length. */
  readonly droppedCount: number;
  /** Per-reason drop tallies, for the counters. */
  readonly drops: Readonly<Record<CitationDropReason, number>>;
}

/** A recorded report: its citations, and the `wrong:` flags it resolved. */
interface RecordedCitations extends ResolvedCitations {
  readonly wrongFlags: readonly WrongFlag[];
}

type CitationDropReason =
  | 'unknown_ordinal'
  | 'ambiguous'
  | 'out_of_range'
  | 'duplicate';

/**
 * Resolve the ordinals a client cited into atom ids, against one session's
 * index. Anything that doesn't resolve is DROPPED AND COUNTED - never guessed,
 * and never surfaced as an error to the caller (a citation is telemetry riding
 * a request that has its own job to do).
 */
export function resolveCitedOrdinals(
  cited: readonly number[],
  index: OrdinalIndex
): ResolvedCitations {
  const drops: Record<CitationDropReason, number> = {
    unknown_ordinal: 0,
    ambiguous: 0,
    out_of_range: 0,
    duplicate: 0,
  };
  const citedAtomIds: string[] = [];
  const seen = new Set<string>();

  for (const raw of cited) {
    if (!Number.isInteger(raw) || raw <= 0) {
      drops.out_of_range++;
      continue;
    }
    if (index.ambiguous.has(raw)) {
      drops.ambiguous++;
      continue;
    }
    const atomId = index.byOrdinal.get(raw);
    if (atomId === undefined) {
      // The number was never issued in this session - a hallucinated citation,
      // a stale number from a previous session, or a `#3` the model lifted from
      // an issue title. All the same thing here: unresolvable.
      drops.unknown_ordinal++;
      continue;
    }
    if (seen.has(atomId)) {
      drops.duplicate++;
      continue;
    }
    seen.add(atomId);
    citedAtomIds.push(atomId);
  }

  return {
    citedAtomIds,
    rawCount: cited.length,
    droppedCount: cited.length - citedAtomIds.length,
    drops,
  };
}

/**
 * Normalize whatever arrived on the wire into a bounded array of positive
 * integers. Returns `null` when the field was absent or not an array - the
 * "this request carried no citation" answer, distinct from "it carried an empty
 * one" (which is a real datapoint: the agent reported and cited nothing).
 */
export function parseCitedOrdinals(value: unknown): number[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) return null;
  return value
    .slice(0, MAX_CITED_ORDINALS)
    .map((v) => (typeof v === 'number' ? Math.floor(v) : Number.NaN));
}

// The agent's other two answers: `noise: #1` (did not apply, or the agent
// already had it) and `wrong: #5 why` (out of date). They arrive as `harbor_*`
// tool arguments and resolve against the served set exactly as a citation
// does. They are only stored here.

/** One `wrong:` entry as the client sent it. */
interface WrongFlagInput {
  readonly ordinal: number;
  readonly reason: string;
}

/** One `wrong:` entry resolved to the atom it names, as the row stores it. */
export interface WrongFlag {
  readonly atomId: string;
  readonly reason: string;
}

/** Ceiling on `wrong:` entries per report; a session serves at most 99 facts. */
export const MAX_WRONG_FLAGS = 20;

/**
 * The agent's one line, kept to what fits a /review row. It is asked for one
 * line, so anything longer is a paste, and a paste is the transcript we never
 * keep.
 */
export const MAX_WRONG_REASON_CHARS = 160;

/**
 * Normalize the `wrongFlags` field into `{ ordinal, reason }` entries. `null`
 * when absent or not an array, the same "carried none" answer as
 * `parseCitedOrdinals`. Entries without a positive integer ordinal are
 * dropped; a missing reason is kept as `''`, since the number alone still
 * says the fact is out of date.
 */
export function parseWrongFlags(value: unknown): WrongFlagInput[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) return null;
  const out: WrongFlagInput[] = [];
  for (const raw of value) {
    if (out.length >= MAX_WRONG_FLAGS) break;
    if (raw === null || typeof raw !== 'object') continue;
    const { ordinal, reason } = raw as { ordinal?: unknown; reason?: unknown };
    if (
      typeof ordinal !== 'number' ||
      !Number.isInteger(ordinal) ||
      ordinal <= 0
    )
      continue;
    out.push({ ordinal, reason: typeof reason === 'string' ? reason : '' });
  }
  return out;
}

/**
 * The reason as it may be stored: one line, no credentials, no email
 * addresses, capped. It is shown on /review, so it gets the same
 * scrub as text that leaves for Sentry.
 */
function storableReason(reason: string): string {
  return storableLine(reason, MAX_WRONG_REASON_CHARS);
}

/**
 * Resolve `wrong:` entries against one session's index. An entry whose number
 * does not resolve is dropped, as a citation's is; one atom flagged twice
 * keeps its last non-empty reason.
 */
function resolveWrongFlags(
  flags: readonly WrongFlagInput[],
  index: OrdinalIndex
): WrongFlag[] {
  const byAtom = new Map<string, string>();
  for (const flag of flags) {
    if (index.ambiguous.has(flag.ordinal)) continue;
    const atomId = index.byOrdinal.get(flag.ordinal);
    if (atomId === undefined) continue;
    const reason = storableReason(flag.reason);
    if (!byAtom.has(atomId) || reason !== '') byAtom.set(atomId, reason);
  }
  return [...byAtom].map(([atomId, reason]) => ({ atomId, reason }));
}

/** A stored `wrongFlags` value read back; anything malformed is skipped. */
function readWrongFlags(value: Prisma.JsonValue | null): WrongFlag[] {
  if (!Array.isArray(value)) return [];
  const out: WrongFlag[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry))
      continue;
    const { atomId, reason } = entry;
    if (typeof atomId !== 'string') continue;
    out.push({ atomId, reason: typeof reason === 'string' ? reason : '' });
  }
  return out;
}

/** Earlier flags, then later ones; a later non-empty reason replaces. */
function mergeWrongFlags(
  earlier: readonly WrongFlag[],
  later: readonly WrongFlag[]
): WrongFlag[] {
  const byAtom = new Map(earlier.map((f) => [f.atomId, f.reason]));
  for (const flag of later) {
    if (!byAtom.has(flag.atomId) || flag.reason !== '')
      byAtom.set(flag.atomId, flag.reason);
  }
  return [...byAtom].map(([atomId, reason]) => ({ atomId, reason }));
}

/** The column value: `null` for no flags, so an empty list costs no JSON. */
function wrongFlagsColumn(
  flags: readonly WrongFlag[]
): Prisma.InputJsonValue | typeof Prisma.DbNull {
  if (flags.length === 0) return Prisma.DbNull;
  return flags.map(({ atomId, reason }) => ({ atomId, reason }));
}

/**
 * One MCP served set the hook scrape cited
 * into, by the key the block printed (`harbor-served: <Mcp-Session-Id>`).
 */
interface McpServedCitation {
  readonly sessionKey: string;
  readonly ordinals: number[];
}

/** Ceiling on served sets per report: one Claude Code session rarely has two. */
export const MAX_MCP_SERVED_KEYS = 8;

/**
 * The shape rule every session key already meets (`mcp-proxy-identity.ts`
 * `SESSION_KEY_PATTERN`). An entry that fails it is dropped, never truncated to
 * fit, and cannot reach a query.
 */
const MCP_SERVED_KEY_PATTERN = /^[A-Za-z0-9_.#-]{1,128}$/;

/**
 * Normalize the `mcpServed` field. `null` when absent or not an array, the
 * same "this request carried none" answer `parseCitedOrdinals` gives. Entries
 * that are not `{ sessionKey, ordinals[] }` with a well-formed key are dropped;
 * the ordinals inside go through `parseCitedOrdinals` so resolution treats
 * them exactly as it treats the hook's own.
 */
export function parseMcpServedCitations(
  value: unknown
): McpServedCitation[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) return null;
  const out: McpServedCitation[] = [];
  for (const raw of value) {
    if (out.length >= MAX_MCP_SERVED_KEYS) break;
    if (raw === null || typeof raw !== 'object') continue;
    const { sessionKey, ordinals } = raw as {
      sessionKey?: unknown;
      ordinals?: unknown;
    };
    if (
      typeof sessionKey !== 'string' ||
      !MCP_SERVED_KEY_PATTERN.test(sessionKey)
    )
      continue;
    const parsed = parseCitedOrdinals(ordinals);
    if (parsed === null || parsed.length === 0) continue;
    out.push({ sessionKey, ordinals: parsed });
  }
  return out;
}

/**
 * Deterministic A/B bucket for the "name what you applied" instruction line.
 *
 * The hash can be recomputed at report time from the sessionId alone, and both
 * arms run concurrently in one deployment, so the comparison is not confounded
 * by rollout windows.
 *
 * `KG_CITATION_PROMPT=off` forces every session into the control arm (no line);
 * `=on` forces every session into the treatment arm. Absent means the 50/50
 * split.
 */
export function citationPromptShown(sessionId: string | null): boolean {
  const mode = process.env.KG_CITATION_PROMPT;
  if (mode === 'off') return false;
  if (mode === 'on') return true;
  return citationPromptHashArm(sessionId);
}

/**
 * The 50/50 split alone, with the env flag not consulted.
 *
 * It lets a windowed metric reconstruct the arm a past row was served under.
 * `citationPromptShown` answers "what would we do for this session right now",
 * which is wrong at report time once the flag changes. Use
 * {@link citationPromptShownAt} for a row; use `citationPromptShown` for a
 * decision you are about to make. The arm must be one function, or serve and
 * report disagree about which sessions were asked.
 */
export function citationPromptHashArm(sessionId: string | null): boolean {
  if (!sessionId) return false;
  const digest = createHash('sha256').update(sessionId).digest();
  return (digest[0] & 1) === 1;
}

/**
 * When the deployment set `KG_CITATION_PROMPT=on`. From this instant the flag
 * forces the instruction on for every session; before it, the 50/50 hash decided.
 *
 * The hash is a pure function of `sessionId`, so {@link citationPromptHashArm}
 * reconstructs any earlier row exactly. This constant and the deployed flag
 * must change together: neither can be checked from the other.
 */
export const CITATION_PROMPT_FORCED_AT = new Date('2026-08-27T00:00:00.000Z');

/**
 * Was the session that received this row shown the instruction line?
 *
 * A bundle is numbered whenever the serve has a session key, but the "name what
 * you applied" line ships only to the treatment arm. A rate that counts the
 * numbered-but-never-asked half has a structurally zero numerator in its
 * denominator, so it must ask this first.
 *
 * Post-boundary rows read the env rather than hardcoding `true`, so turning the
 * flag off makes this tell the truth on the next request.
 */
export function citationPromptShownAt(
  sessionId: string | null,
  occurredAt: Date
): boolean {
  return occurredAt.getTime() >= CITATION_PROMPT_FORCED_AT.getTime()
    ? citationPromptShown(sessionId)
    : citationPromptHashArm(sessionId);
}

/**
 * Surfaces whose every report carries the session's full set of citations, so
 * each report replaces the last instead of adding to it.
 *
 * `HOOK_SCRAPE` scrapes the session's entire transcript at the end of every
 * turn. One row per report would count a citation once per turn in every
 * reader that sums `citedAtomIds`, so a session keeps one row and each report
 * merges into it. `MCP_TOOL` is not here: each tool call names only what that
 * call applied, so its rows add up. Readers fold rows per session with
 * {@link foldCitationsBySession}.
 */
const MERGED_SURFACES: ReadonlySet<CitationSurface> = new Set<CitationSurface>([
  'HOOK_SCRAPE',
]);

/** One `session_citations` row, as `recordSessionCitation` resolved it. */
interface CitationRowData {
  readonly workspaceId: string;
  readonly userId: string | null;
  readonly spaceId: string | null;
  readonly sessionId: string;
  readonly servedAtomIds: string[];
  readonly citedAtomIds: string[];
  readonly citedRawCount: number;
  readonly droppedCount: number;
  readonly noiseAtomIds: string[];
  readonly wrongFlags: WrongFlag[];
  readonly surface: CitationSurface;
  readonly promptShown: boolean;
}

/** A resolved report as `sessionCitation.create` takes it. */
function createData(
  data: CitationRowData
): Prisma.SessionCitationUncheckedCreateInput {
  return { ...data, wrongFlags: wrongFlagsColumn(data.wrongFlags) };
}

/** `a` then whatever `b` adds, each id once, first-seen order kept. */
function unionInOrder(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])];
}

/** The two fields a reader that counts citations needs from a row. */
interface SessionCitedRow {
  readonly sessionId: string;
  readonly citedAtomIds: readonly string[];
}

/**
 * Citation rows folded to one per session, its cited atoms the union of that
 * session's rows. Rows must come from one workspace: the session id is the key.
 *
 * Every reader that counts citations goes through this. A session can hold
 * several rows: older `HOOK_SCRAPE` rows (one per report), an `MCP_TOOL` row
 * per tool call, and both surfaces when a rule was cited through each. Summing
 * rows would count one citation once per row. Folded, a rule cited in one
 * session counts once, and a rule cited in forty sessions counts forty.
 */
export function foldCitationsBySession(
  rows: readonly SessionCitedRow[]
): SessionCitedRow[] {
  const bySession = new Map<string, string[]>();
  for (const row of rows) {
    const earlier = bySession.get(row.sessionId) ?? [];
    bySession.set(row.sessionId, unionInOrder(earlier, row.citedAtomIds));
  }
  return [...bySession].map(([sessionId, citedAtomIds]) => ({
    sessionId,
    citedAtomIds,
  }));
}

/**
 * Write one resolved report: a new row, or on a `MERGED_SURFACES` surface the
 * session's existing row with this report folded in.
 *
 * The merge keeps the union of what was served, cited and called noise, the
 * wrong flags by atom (a later reason replaces), and the larger of the two raw
 * and dropped counts: every report on a merged surface is cumulative,
 * so the newest one is the most complete, and a union never loses a citation an
 * earlier report carried (a transcript that a host rewrote shorter, say).
 * `occurredAt` moves to now, so a long session stays in the windows that read
 * it while it is still reporting.
 */
async function writeCitationRow(
  prisma: PrismaClient,
  data: CitationRowData
): Promise<void> {
  if (!MERGED_SURFACES.has(data.surface)) {
    await prisma.sessionCitation.create({ data: createData(data) });
    return;
  }
  await prisma.$transaction(async (tx) => {
    // Two reports of one session do arrive together: the last turn's Stop
    // and the SessionEnd right behind it. Without the lock both would find no
    // row and create one each. Same lock idiom as the knowledge graph's scope
    // writer, and `$executeRaw` for the same reason: `pg_advisory_xact_lock`
    // returns SQL void, which `$queryRaw` cannot deserialize.
    const lockKey = `session-citation:${data.workspaceId}:${data.sessionId}:${data.surface}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
    const existing = await tx.sessionCitation.findFirst({
      where: {
        workspaceId: data.workspaceId,
        sessionId: data.sessionId,
        surface: data.surface,
      },
      orderBy: { occurredAt: 'desc' },
      select: {
        id: true,
        userId: true,
        spaceId: true,
        servedAtomIds: true,
        citedAtomIds: true,
        citedRawCount: true,
        droppedCount: true,
        noiseAtomIds: true,
        wrongFlags: true,
      },
    });
    if (!existing) {
      await tx.sessionCitation.create({ data: createData(data) });
      return;
    }
    await tx.sessionCitation.update({
      where: { id: existing.id },
      data: {
        userId: existing.userId ?? data.userId,
        spaceId: existing.spaceId ?? data.spaceId,
        servedAtomIds: unionInOrder(existing.servedAtomIds, data.servedAtomIds),
        citedAtomIds: unionInOrder(existing.citedAtomIds, data.citedAtomIds),
        citedRawCount: Math.max(existing.citedRawCount, data.citedRawCount),
        droppedCount: Math.max(existing.droppedCount, data.droppedCount),
        noiseAtomIds: unionInOrder(existing.noiseAtomIds, data.noiseAtomIds),
        wrongFlags: wrongFlagsColumn(
          mergeWrongFlags(readWrongFlags(existing.wrongFlags), data.wrongFlags)
        ),
        occurredAt: new Date(),
      },
    });
  });
}

interface RecordCitationInput {
  readonly workspaceId: string;
  readonly userId?: string | null;
  readonly spaceId?: string | null;
  readonly sessionId: string;
  readonly surface: CitationSurface;
  /** Raw ordinals as sent by the client. */
  readonly citedOrdinals: readonly number[];
  /** The ordinals on the agent's `noise:` list. */
  readonly noiseOrdinals?: readonly number[];
  /** The agent's `wrong:` entries. */
  readonly wrongFlags?: readonly WrongFlagInput[];
  /**
   * The served-set rows to resolve against. REQUIRED on the drain path: the
   * report handler must pass the rows the drain returned, because by the time
   * it could re-query them they are already deleted (drain-on-read). Omit only
   * on the live mid-session path, where nothing has been drained and a
   * read-only query sees the truth.
   */
  readonly rows?: readonly ServedRow[];
}

/**
 * Persist one citation report. Never throws, never blocks its caller - a
 * citation is telemetry riding a request whose real job is something else.
 *
 * Returns the resolution so the caller can put counts in its response, or
 * `null` when nothing was recorded (feature off, no session, or the session had
 * no served-set to resolve against).
 */
export async function recordSessionCitation(
  prisma: PrismaClient,
  input: RecordCitationInput
): Promise<RecordedCitations | null> {
  if (!isSessionCaptureEnabled()) return null;
  const { workspaceId, sessionId, surface, citedOrdinals } = input;

  counter('kg.citation.received', { workspaceId, surface });

  try {
    // The drain path hands us its rows so resolution can't race the `drainedAt`
    // stamp it just wrote. The live path reads without draining, so the served-set
    // stays for the close path to reinforce. This read does not filter
    // `drainedAt`: an ordinal names what the agent was shown, even after a
    // mid-session close consumed the row.
    const rows =
      input.rows ??
      (await prisma.sessionRetrievalLog.findMany({
        where:
          input.userId == null
            ? { workspaceId, sessionId }
            : { workspaceId, userId: input.userId, sessionId },
        select: { atomIds: true, ordinals: true },
      }));

    const index = buildOrdinalIndex(rows);
    if (index.servedAtomIds.length === 0) {
      // Nothing was served to this session (or it already closed). There is no
      // denominator, so a row here would be noise in the rate.
      counter('kg.citation.dropped', { workspaceId, reason: 'no_served_set' });
      return null;
    }

    const resolved = resolveCitedOrdinals(citedOrdinals, index);

    for (const [reason, n] of Object.entries(resolved.drops)) {
      if (n > 0) counter('kg.citation.dropped', { workspaceId, reason });
    }
    if (index.ambiguous.size > 0) {
      counter('kg.citation.ambiguous', { workspaceId });
    }
    counter('kg.citation.resolved', {
      workspaceId,
      surface,
      state: resolved.citedAtomIds.length > 0 ? 'cited' : 'empty',
    });

    // Resolved apart from the citation, so their misses never reach the drop
    // counters above: those size the applied leg, and stay about it alone.
    const noiseAtomIds = resolveCitedOrdinals(
      input.noiseOrdinals ?? [],
      index
    ).citedAtomIds;
    const wrongFlags = resolveWrongFlags(input.wrongFlags ?? [], index);
    if (noiseAtomIds.length > 0) {
      counter(
        'kg.citation.agent_verdict',
        { surface, kind: 'noise' },
        noiseAtomIds.length
      );
    }
    if (wrongFlags.length > 0) {
      counter(
        'kg.citation.agent_verdict',
        { surface, kind: 'wrong' },
        wrongFlags.length
      );
    }

    await writeCitationRow(prisma, {
      workspaceId,
      userId: input.userId ?? null,
      spaceId: input.spaceId ?? null,
      sessionId,
      servedAtomIds: [...index.servedAtomIds],
      citedAtomIds: resolved.citedAtomIds,
      citedRawCount: resolved.rawCount,
      droppedCount: resolved.droppedCount,
      noiseAtomIds,
      wrongFlags,
      surface,
      promptShown: citationPromptShown(sessionId),
    });

    logger.info('[citation] recorded', {
      workspaceId,
      sessionId,
      surface,
      served: index.servedAtomIds.length,
      cited: resolved.citedAtomIds.length,
      dropped: resolved.droppedCount,
      noise: noiseAtomIds.length,
      wrong: wrongFlags.length,
    });
    return { ...resolved, wrongFlags };
  } catch (err) {
    // Counted, not silent: a citation loop that quietly stops working looks
    // exactly like agents that stopped citing.
    counter('kg.citation.dropped', { workspaceId, reason: 'write_failed' });
    logger.warn('[citation] record failed (non-blocking)', {
      workspaceId,
      sessionId,
      error: err instanceof Error ? err.message : 'unknown',
    });
    return null;
  }
}
