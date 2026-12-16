// The rules one chat got, and whether anything says the agent broke them.
//
// "Rules it got": the conventions Harbor put into the chat's agent sessions,
// read from the served sets (`session_retrieval_logs`, 7 days, unioned with
// the 180-day `retrieval_query_samples` archive, deduplicated by row id).
// Facts are knowledge, not rules, and are left out; so are the person's own
// preferences, which are sent as a header and not as served atoms.
//
// Each rule gets one of three marks. None is a guess presented as a fact:
//
//   - broke: a record says the agent went against it in this chat:
//       * a guard fire in one of the chat's sessions on a guardrail made from
//         this rule (`guardrails.conventionId`), not one the person let through
//         with `harbor allow-once`;
//       * a correction Harbor captured in the chat after the rule was sent,
//         that names the rule in its evidence or shares most of its words.
//         Word sharing is a likeness, so the row says "looks like".
//   - ok ("No problem seen"): the rule has a guardrail that was in place
//     while the chat ran, so every command or file the agent touched was
//     checked against it, and it never fired. That check could have failed.
//   - unchecked: nothing could have caught a break. Silence is not a pass.
//
// The agent's own "harbor-applied" line is reported beside the mark but never
// sets it: it is the agent grading itself.
//
// The local signals (the Changes panel's file-rule flags and guard stops
// still on the machine) live in the app, not here; each rule carries its
// guard keys so the app can add them.
//
// Each rule also says which of the asked sessions got it (`sessions`, so the
// app can tell which agent received it), the words of the ask it matched
// (`matched`, from the served row's own query tokens), and the chat it was
// learned in (`learnedIn`: the capture its review item came from), so a rule
// one agent learned can be shown arriving in another agent's chat.
//
// Reads only. The caller's own sessions only.

import {
  type GuardrailMode,
  type PrismaClient,
  type Prisma,
} from '@prisma/client';

import { visibleScopeArms } from '@/lib/authz/knowledge-scope';
import { CONVENTION_ATOM_PREFIX } from '@/lib/kg/atom-keys';
import { trimBodyForAudit } from '@/services/context-event.service';
import { defaultTokenize } from '@/services/knowledge-graph/text';

/** At most this many rules are listed, the most sent first. */
export const SESSION_RULES_MAX = 50;
/** Served rows read per chat. A chat with more is cut, and says so. */
const SERVED_ROWS_MAX = 2_000;
/** A rule's text as the row shows it. */
const RULE_TEXT_MAX = 240;
/** A correction's words as the reason shows them. */
const CORRECTION_TEXT_MAX = 160;
/** Undone captures: the person took them back, so they say nothing. */
const UNDONE_DISCARDS = ['user', 'revoked'];

/** A correction "looks like" a rule when they share at least this many words... */
const LIKE_MIN_SHARED = 3;
/** ...and those are at least this share of the shorter one's words. */
const LIKE_MIN_SHARE = 0.6;

export type SessionRuleStatus = 'broke' | 'ok' | 'unchecked';

export type SessionRuleSignal =
  | {
      readonly kind: 'guard';
      readonly at: string;
      /** The mode the guard was in on the machine: BLOCK and HOLD stopped it. */
      readonly mode: GuardrailMode;
      /** The program the agent ran, never its arguments. */
      readonly program: string;
    }
  | {
      readonly kind: 'correction';
      readonly at: string;
      /** What Harbor wrote down from the person's correction, cut short. */
      readonly text: string;
      /** True when the capture named this rule; false when only the words match. */
      readonly named: boolean;
    };

export interface SessionRule {
  /** `ka_conv_<id>`, the id the served set holds. */
  readonly atomId: string;
  readonly conventionId: string;
  readonly text: string;
  /** Sent to every session by design. */
  readonly alwaysOn: boolean;
  /** How many times the chat's sessions got it. */
  readonly timesSent: number;
  /** The first time any of the chat's sessions got it, ISO. */
  readonly firstSentAt: string;
  /**
   * The first time each session got it, ISO, keyed by session id. A chat that
   * moved agents sends the same rule to each, so each send can list it.
   */
  readonly firstSentAtBySession: Readonly<Record<string, string>>;
  readonly status: SessionRuleStatus;
  /** What the mark rests on: the break records, or empty. */
  readonly signals: readonly SessionRuleSignal[];
  /** For `ok`: the check that ran. Null otherwise. */
  readonly checkedBy: 'guard' | null;
  /**
   * The guard's names for this rule: guardrail ids and the matcher's own id,
   * the one the machine writes on a stop and a file flag. Empty when the rule
   * has no guardrail.
   */
  readonly guardKeys: readonly string[];
  /** What the agent itself said about it at the end, never the mark's basis. */
  readonly agentSaid: 'applied' | 'not-relevant' | 'out-of-date' | null;
  /** Which of the asked sessions got it, in the order asked. */
  readonly sessions: readonly string[];
  /**
   * Why it was picked the first time it was sent: the words of the ask it
   * shares (from the served row's query tokens, at most three). Empty for an
   * always-on rule, a serve with no tokens, or one ranked on other words.
   */
  readonly matched: readonly string[];
  /** The chat it was learned in, when Harbor caught it from one of yours. */
  readonly learnedIn: RuleOrigin | null;
}

/** Where a rule came from: the agent session a capture of yours was made in. */
export interface RuleOrigin {
  /** The agent-side session id (the chat's own), else the MCP key it was filed under. */
  readonly sessionId: string;
  /** When Harbor caught it. */
  readonly at: string;
}

export interface SessionRules {
  readonly rules: readonly SessionRule[];
  /** More rules were sent than are listed, or the served read was cut. */
  readonly truncated: boolean;
}

export interface SessionRulesCaller {
  readonly workspaceId: string;
  readonly userId: string;
  readonly readableSpaceIds: string[];
}

type SessionRulesDb = Pick<
  PrismaClient,
  | 'sessionRetrievalLog'
  | 'retrievalQuerySample'
  | 'convention'
  | 'guardrail'
  | 'guardrailFire'
  | 'stagedMemoryChunk'
  | 'sessionCitation'
>;

/** At most this many words of the ask are named as why a rule was sent. */
const MATCHED_MAX = 3;

interface ServedRow {
  readonly id: string;
  readonly atomIds: string[];
  readonly occurredAt: Date;
  readonly surface: string | null;
  readonly blockChars: number | null;
  readonly sessionId?: string | null;
  readonly queryTokens?: string[];
}

interface Sent {
  times: number;
  first: Date;
  last: Date;
  sessions: Set<string>;
  /** The first time each session got it. */
  firstBySession: Map<string, Date>;
  /** The query tokens of the first serve that held it. */
  firstTokens: readonly string[];
}

/** In-app and Slack Ask answer a person, not an agent session. */
const isAskSurface = (surface: string | null): boolean =>
  surface !== null && surface.endsWith('-ask');

/** The words two texts are compared on: lowercased, no stopwords, no repeats. */
export function ruleWords(text: string): Set<string> {
  return new Set(defaultTokenize(text));
}

/**
 * Whether a correction reads like a rule: most of the shorter one's words are
 * in the other. A likeness, never proof; exported for its test.
 */
export function looksLike(rule: string, correction: string): boolean {
  const a = ruleWords(rule);
  const b = ruleWords(correction);
  if (a.size === 0 || b.size === 0) return false;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return (
    shared >= LIKE_MIN_SHARED &&
    shared / Math.min(a.size, b.size) >= LIKE_MIN_SHARE
  );
}

/** The atom ids a capture's evidence names, from `{ atomIds?: string[] }`. */
function evidenceAtomIds(evidence: Prisma.JsonValue | null): Set<string> {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    return new Set();
  }
  const ids = (evidence as Record<string, unknown>).atomIds;
  if (!Array.isArray(ids)) return new Set();
  return new Set(ids.filter((id): id is string => typeof id === 'string'));
}

/** The matcher's own id, which the machine names a rule by. */
function matcherKey(matcher: Prisma.JsonValue): string | null {
  if (!matcher || typeof matcher !== 'object' || Array.isArray(matcher)) {
    return null;
  }
  const id = (matcher as Record<string, unknown>).id;
  return typeof id === 'string' && id !== '' ? id : null;
}

/** The mode in force on the machine: its own weaker mode when it set one. */
function effectiveMode(fire: {
  mode: GuardrailMode;
  localMode: GuardrailMode | null;
}): GuardrailMode {
  return fire.localMode ?? fire.mode;
}

/** Every served row of the chat's sessions, live and archived, once each. */
async function readServed(
  db: SessionRulesDb,
  caller: SessionRulesCaller,
  sessionIds: readonly string[]
): Promise<{ rows: ServedRow[]; truncated: boolean }> {
  const where = {
    workspaceId: caller.workspaceId,
    sessionId: { in: [...sessionIds] },
    // The caller's own sessions. A row with no person (an older hook) still
    // counts: its session id is the chat's own, which the caller named.
    AND: [
      { OR: [{ userId: caller.userId }, { userId: null }] },
      {
        OR: [{ spaceId: null }, { spaceId: { in: caller.readableSpaceIds } }],
      },
    ],
  };
  const select = {
    id: true,
    atomIds: true,
    occurredAt: true,
    surface: true,
    blockChars: true,
    sessionId: true,
    queryTokens: true,
  } as const;
  const [live, archived] = await Promise.all([
    db.sessionRetrievalLog.findMany({
      where,
      select,
      orderBy: { occurredAt: 'asc' },
      take: SERVED_ROWS_MAX,
    }),
    db.retrievalQuerySample.findMany({
      where,
      select,
      orderBy: { occurredAt: 'asc' },
      take: SERVED_ROWS_MAX,
    }),
  ]);
  const byId = new Map<string, ServedRow>();
  for (const row of [...live, ...archived]) byId.set(row.id, row);
  return {
    rows: [...byId.values()],
    truncated:
      live.length >= SERVED_ROWS_MAX || archived.length >= SERVED_ROWS_MAX,
  };
}

/** How often, and when, each convention reached the chat. */
function sentByConvention(rows: readonly ServedRow[]): Map<string, Sent> {
  const sent = new Map<string, Sent>();
  for (const row of rows) {
    // A serve that put nothing in context, or answered a person, is no delivery.
    if (row.blockChars === 0 || isAskSurface(row.surface)) continue;
    for (const atomId of new Set(row.atomIds)) {
      if (!atomId.startsWith(CONVENTION_ATOM_PREFIX)) continue;
      const id = atomId.slice(CONVENTION_ATOM_PREFIX.length);
      const was = sent.get(id);
      if (!was) {
        sent.set(id, {
          times: 1,
          first: row.occurredAt,
          last: row.occurredAt,
          sessions: new Set(row.sessionId ? [row.sessionId] : []),
          firstBySession: new Map(
            row.sessionId ? [[row.sessionId, row.occurredAt]] : []
          ),
          firstTokens: row.queryTokens ?? [],
        });
        continue;
      }
      was.times += 1;
      if (row.sessionId) {
        was.sessions.add(row.sessionId);
        const seen = was.firstBySession.get(row.sessionId);
        if (!seen || row.occurredAt < seen) {
          was.firstBySession.set(row.sessionId, row.occurredAt);
        }
      }
      if (row.occurredAt < was.first) {
        was.first = row.occurredAt;
        was.firstTokens = row.queryTokens ?? [];
      }
      if (row.occurredAt > was.last) was.last = row.occurredAt;
    }
  }
  return sent;
}

/**
 * The words of the ask a rule shares, in the ask's order: why it was picked.
 * Exported for its test.
 */
export function matchedWords(
  rule: string,
  queryTokens: readonly string[]
): string[] {
  const words = ruleWords(rule);
  const out: string[] = [];
  for (const token of queryTokens) {
    if (out.length >= MATCHED_MAX) break;
    // A number ("2026", "12") or a two-letter scrap ("md") is in the ask and the
    // rule by chance; shown as the reason, it reads as a match on nothing.
    if (token.length < 3 || /^\d+$/.test(token)) continue;
    if (words.has(token) && !out.includes(token)) out.push(token);
  }
  return out;
}

/**
 * The chat each rule was learned in: the caller's own capture that became the
 * rule's review item (`conventions.recommendationId`). A rule written by hand,
 * or learned from someone else's chat, has none.
 */
export async function ruleOrigins(
  db: Pick<PrismaClient, 'convention' | 'stagedMemoryChunk'>,
  caller: SessionRulesCaller,
  conventionIds: readonly string[],
  known?: ReadonlyMap<string, string | null>
): Promise<Map<string, RuleOrigin>> {
  const origins = new Map<string, RuleOrigin>();
  if (conventionIds.length === 0) return origins;
  const recommendationOf =
    known ??
    new Map(
      (
        await db.convention.findMany({
          where: {
            id: { in: [...conventionIds] },
            workspaceId: caller.workspaceId,
            OR: visibleScopeArms(caller.readableSpaceIds, {
              multiTarget: true,
            }),
          },
          select: { id: true, recommendationId: true },
        })
      ).map((row) => [row.id, row.recommendationId] as const)
    );
  const recommendationIds = [
    ...new Set(
      [...recommendationOf.values()].filter(
        (id): id is string => typeof id === 'string' && id !== ''
      )
    ),
  ];
  if (recommendationIds.length === 0) return origins;
  const chunks = await db.stagedMemoryChunk.findMany({
    where: {
      workspaceId: caller.workspaceId,
      userId: caller.userId,
      recommendationId: { in: recommendationIds },
    },
    select: {
      recommendationId: true,
      agentSessionId: true,
      sourceSessionId: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'asc' },
  });
  const firstOf = new Map<string, RuleOrigin>();
  for (const chunk of chunks) {
    const key = chunk.recommendationId;
    if (!key || firstOf.has(key)) continue;
    const sessionId = chunk.agentSessionId ?? chunk.sourceSessionId;
    if (!sessionId) continue;
    firstOf.set(key, { sessionId, at: chunk.createdAt.toISOString() });
  }
  for (const [conventionId, recommendationId] of recommendationOf) {
    const origin = recommendationId ? firstOf.get(recommendationId) : undefined;
    if (origin) origins.set(conventionId, origin);
  }
  return origins;
}

/** The agent's own end-of-chat word on each atom, newest report last. */
async function agentWords(
  db: SessionRulesDb,
  caller: SessionRulesCaller,
  sessionIds: readonly string[]
): Promise<Map<string, NonNullable<SessionRule['agentSaid']>>> {
  const reports = await db.sessionCitation.findMany({
    where: {
      workspaceId: caller.workspaceId,
      sessionId: { in: [...sessionIds] },
      OR: [{ userId: caller.userId }, { userId: null }],
    },
    select: {
      citedAtomIds: true,
      noiseAtomIds: true,
      wrongFlags: true,
    },
    orderBy: { occurredAt: 'asc' },
  });
  const said = new Map<string, NonNullable<SessionRule['agentSaid']>>();
  for (const report of reports) {
    for (const id of report.citedAtomIds) said.set(id, 'applied');
    for (const id of report.noiseAtomIds) said.set(id, 'not-relevant');
    if (Array.isArray(report.wrongFlags)) {
      for (const flag of report.wrongFlags) {
        if (flag && typeof flag === 'object' && !Array.isArray(flag)) {
          const atomId = (flag as Record<string, unknown>).atomId;
          if (typeof atomId === 'string') said.set(atomId, 'out-of-date');
        }
      }
    }
  }
  return said;
}

/**
 * The rules a chat's agent sessions got, most sent first, each marked broke,
 * ok or unchecked with what the mark rests on.
 */
export async function listSessionRules(
  db: SessionRulesDb,
  caller: SessionRulesCaller,
  sessionIds: readonly string[]
): Promise<SessionRules> {
  if (sessionIds.length === 0) return { rules: [], truncated: false };
  const served = await readServed(db, caller, sessionIds);
  const sent = sentByConvention(served.rows);
  if (sent.size === 0) return { rules: [], truncated: served.truncated };

  const ids = [...sent.keys()];
  const conventions = await db.convention.findMany({
    where: {
      id: { in: ids },
      workspaceId: caller.workspaceId,
      OR: visibleScopeArms(caller.readableSpaceIds, { multiTarget: true }),
    },
    select: {
      id: true,
      body: true,
      alwaysInject: true,
      createdAt: true,
      recommendationId: true,
    },
  });
  const ordered = conventions
    .map((row) => ({ row, sent: sent.get(row.id)! }))
    .sort(
      (a, b) =>
        b.sent.times - a.sent.times ||
        a.sent.first.getTime() - b.sent.first.getTime()
    );
  const listed = ordered.slice(0, SESSION_RULES_MAX);
  const listedIds = listed.map((entry) => entry.row.id);

  const [guardrails, chunks, said, origins] = await Promise.all([
    db.guardrail.findMany({
      where: {
        workspaceId: caller.workspaceId,
        conventionId: { in: listedIds },
      },
      select: {
        id: true,
        conventionId: true,
        matcher: true,
        createdAt: true,
      },
    }),
    db.stagedMemoryChunk.findMany({
      where: {
        workspaceId: caller.workspaceId,
        userId: caller.userId,
        AND: [
          {
            OR: [
              { sourceSessionId: { in: [...sessionIds] } },
              { agentSessionId: { in: [...sessionIds] } },
            ],
          },
          {
            OR: [
              { discardMode: null },
              { discardMode: { notIn: UNDONE_DISCARDS } },
            ],
          },
        ],
      },
      select: { content: true, evidence: true, createdAt: true },
    }),
    agentWords(db, caller, sessionIds),
    ruleOrigins(
      db,
      caller,
      listedIds,
      new Map(listed.map(({ row }) => [row.id, row.recommendationId ?? null]))
    ),
  ]);

  const guardsByRule = new Map<string, typeof guardrails>();
  for (const guard of guardrails) {
    if (!guard.conventionId) continue;
    const list = guardsByRule.get(guard.conventionId) ?? [];
    list.push(guard);
    guardsByRule.set(guard.conventionId, list);
  }
  const fires =
    guardrails.length === 0
      ? []
      : await db.guardrailFire.findMany({
          where: {
            workspaceId: caller.workspaceId,
            sessionId: { in: [...sessionIds] },
            guardrailId: { in: guardrails.map((guard) => guard.id) },
            // Let through by the person with `harbor allow-once`: their call.
            exceptionReason: null,
            // A leak is noted after the call ran, not a choice the agent made.
            via: { not: 'leak' },
          },
          select: {
            guardrailId: true,
            mode: true,
            localMode: true,
            program: true,
            firedAt: true,
          },
          orderBy: { firedAt: 'asc' },
        });

  const rules = listed.map(({ row, sent: delivery }): SessionRule => {
    const atomId = `${CONVENTION_ATOM_PREFIX}${row.id}`;
    const text = trimBodyForAudit(row.body, RULE_TEXT_MAX) ?? 'Rule';
    const guards = guardsByRule.get(row.id) ?? [];
    const guardIds = new Set(guards.map((guard) => guard.id));
    const signals: SessionRuleSignal[] = [];

    for (const fire of fires) {
      if (!fire.guardrailId || !guardIds.has(fire.guardrailId)) continue;
      signals.push({
        kind: 'guard',
        at: fire.firedAt.toISOString(),
        mode: effectiveMode(fire),
        program: fire.program,
      });
    }
    for (const chunk of chunks) {
      // Before the rule reached the chat, or before the rule existed (the
      // correction that made it), a correction cannot be a break of it.
      if (chunk.createdAt <= delivery.first) continue;
      if (chunk.createdAt <= row.createdAt) continue;
      const evidence = evidenceAtomIds(chunk.evidence);
      const named = evidence.has(atomId) || evidence.has(row.id);
      if (!named && !looksLike(row.body, chunk.content)) continue;
      signals.push({
        kind: 'correction',
        at: chunk.createdAt.toISOString(),
        text: trimBodyForAudit(chunk.content, CORRECTION_TEXT_MAX) ?? '',
        named,
      });
    }

    // The guard watched the chat only if it was in place while the chat ran.
    const guarded = guards.some((guard) => guard.createdAt <= delivery.last);
    const status: SessionRuleStatus =
      signals.length > 0 ? 'broke' : guarded ? 'ok' : 'unchecked';
    const guardKeys = new Set<string>();
    for (const guard of guards) {
      guardKeys.add(guard.id);
      const key = matcherKey(guard.matcher);
      if (key) guardKeys.add(key);
    }
    return {
      atomId,
      conventionId: row.id,
      text,
      alwaysOn: row.alwaysInject,
      timesSent: delivery.times,
      firstSentAt: delivery.first.toISOString(),
      firstSentAtBySession: Object.fromEntries(
        [...delivery.firstBySession].map(([id, first]) => [
          id,
          first.toISOString(),
        ])
      ),
      status,
      signals,
      checkedBy: status === 'ok' ? 'guard' : null,
      guardKeys: [...guardKeys],
      agentSaid: said.get(atomId) ?? null,
      sessions: sessionIds.filter((id) => delivery.sessions.has(id)),
      matched: row.alwaysInject
        ? []
        : matchedWords(row.body, delivery.firstTokens),
      learnedIn: origins.get(row.id) ?? null,
    };
  });

  return {
    rules,
    truncated: served.truncated || ordered.length > listed.length,
  };
}
