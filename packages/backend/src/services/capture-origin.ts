/**
 * Where a captured learning came from: its provenance class.
 *
 * Coding-agent captures are staged under a session id for a terminal, a repo and
 * a commit. The in-app Ask agent's `record_learning` is a different class: a
 * claim made in a conversation, staged by a model, with no repo or commit
 * behind it. Both write `RecommendationSourceType.CHAT`, so the column is the
 * durable signal and the session id prefix is an implementation detail of this
 * file. `sourceTypeForSession` is the only place the two meet. Do not re-derive
 * the class from a session id anywhere else.
 */

import { RecommendationSourceType } from '@prisma/client';

/**
 * The prefix that marks a staging session as an in-app Ask conversation.
 *
 * Deliberately not `chat_`: the CLI's own sessions are `chat_<uuid>`, so a
 * shorter prefix would swallow the very class this file separates.
 */
const ASK_SESSION_PREFIX = 'chat_conv_';

/**
 * The staging session id for an Ask conversation.
 *
 * Keyed on the conversation, never on the turn. The turn ledger mints a
 * fresh `chat_<uuid>` per turn, which is wrong for a learning: `list_learnings`
 * shows what this conversation recorded, `revoke_learning` has to reach a row
 * staged turns ago, and the approval path has no ledger and must stage under the
 * same session the chat proposed under.
 */
export function askSessionId(conversationId: string): string {
  return `${ASK_SESSION_PREFIX}${conversationId}`;
}

/** Whether a staging session belongs to an in-app Ask conversation. */
export function isAskSession(sessionId: string | null | undefined): boolean {
  return (
    typeof sessionId === 'string' && sessionId.startsWith(ASK_SESSION_PREFIX)
  );
}

/**
 * The provenance a proposal fanned out of this session should carry.
 *
 * Applied to the DIRECT capture path only, not to emergence. An
 * emergence proposal fires when several *distinct authors* have said the same
 * thing, so by construction there is corroboration from outside the
 * conversation that seeded it - the one property `ASK` exists to say is absent.
 * Labelling such a row from its seed would understate what fired it, so
 * `kg_emergence` keeps `CHAT`. If that ever changes, the honest fix is a value
 * of its own, not this function.
 */
export function sourceTypeForSession(
  sessionId: string | null | undefined
): RecommendationSourceType {
  if (isAskSession(sessionId)) return RecommendationSourceType.ASK;
  if (isSlackRememberSession(sessionId)) return RecommendationSourceType.SLACK;
  return RecommendationSourceType.CHAT;
}

/**
 * The prefix that marks a staging session as `/harbor remember` in Slack
 * (a person typing a rule into Slack on purpose).
 *
 * It stamps `SLACK`, the connector's class, because the provenance question
 * this module answers is WHERE the words came from, and they came from Slack.
 * Labelled `CHAT` they would read in /review as a coding agent's capture.
 */
export const SLACK_REMEMBER_SESSION_PREFIX = 'slack-remember:';

/**
 * One session per Slack account, so Undo (which `revokeLearning` scopes to a
 * session and its author) reaches every row this person saved from Slack.
 */
export function slackRememberSessionId(
  slackWorkspaceId: string,
  slackUserId: string
): string {
  return `${SLACK_REMEMBER_SESSION_PREFIX}${slackWorkspaceId}:${slackUserId}`;
}

/** Whether a staging session is `/harbor remember` in Slack. */
export function isSlackRememberSession(
  sessionId: string | null | undefined
): boolean {
  return (
    typeof sessionId === 'string' &&
    sessionId.startsWith(SLACK_REMEMBER_SESSION_PREFIX)
  );
}

/**
 * The link a proposal fanned out of this capture should open: the Slack
 * message a person saved, or nothing.
 *
 * Only on a Slack remember row, and only an `https` Slack address. The
 * evidence column is JSON that other doors write too, and `/review` renders
 * this as "Open in Slack": a link it names must be one this door built.
 */
export function sourceUrlForCapture(
  sessionId: string | null | undefined,
  evidence: unknown
): string | undefined {
  if (!isSlackRememberSession(sessionId)) return undefined;
  if (typeof evidence !== 'object' || evidence === null) return undefined;
  const raw = (evidence as { sourceUrl?: unknown }).sourceUrl;
  if (typeof raw !== 'string') return undefined;
  try {
    const url = new URL(raw);
    const isSlack =
      url.hostname === 'slack.com' || url.hostname.endsWith('.slack.com');
    return url.protocol === 'https:' && isSlack ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The prefix that marks a staging session as `harbor init`'s rules import:
 * one section of a committed CLAUDE.md / AGENTS.md, filed as proposals.
 *
 * A file wrote these rows, not the person who ran `init`. The import goes
 * through `captureLearning` under that person's id, so surfaces that read "who
 * captured this" (the review byline, `harbor doctor`, capture coverage, the live
 * sidebar push) use this prefix to tell the two apart.
 *
 * Unlike `ASK_SESSION_PREFIX` there is no column behind it: the session id is
 * the signal. Read it through `isRulesImportSession` / `rulesImportPath` (or
 * this constant, inside a query), not a second hand-written `'rules-import:'`.
 * The minting side is `rulesImportSessionId` in `repo-rules-import.service.ts`.
 */
export const RULES_IMPORT_SESSION_PREFIX = 'rules-import:';

/** Whether a staging session is `harbor init`'s rules import. */
export function isRulesImportSession(
  sessionId: string | null | undefined
): sessionId is string {
  return (
    typeof sessionId === 'string' &&
    sessionId.startsWith(RULES_IMPORT_SESSION_PREFIX)
  );
}

/** The `#<section>` suffix the minting side appends, anchored at the end. */
const RULES_IMPORT_SECTION_SUFFIX = /#\d+$/;

/**
 * The file a rules-import session read, e.g. `CLAUDE.md` out of
 * `rules-import:<bindingId>:CLAUDE.md#0`, or `null` for any other session.
 *
 * Parsed from both ends because only the ends are ours: the binding id is a
 * cuid (no `:`), so it runs to the first `:` after the prefix, and the section
 * is the last `#<digits>`. Everything between is the path, verbatim, so a path
 * holding a `:` or a `#` of its own still comes back whole.
 *
 * `null` on a malformed id rather than a guess: this string is rendered as
 * "from <path>", and a half-parsed one is a wrong citation.
 */
export function rulesImportPath(
  sessionId: string | null | undefined
): string | null {
  if (!isRulesImportSession(sessionId)) return null;
  const rest = sessionId.slice(RULES_IMPORT_SESSION_PREFIX.length);
  const colon = rest.indexOf(':');
  // No binding id, or no separator at all.
  if (colon <= 0) return null;
  const tail = rest.slice(colon + 1);
  const section = RULES_IMPORT_SECTION_SUFFIX.exec(tail);
  if (!section) return null;
  const path = tail.slice(0, section.index);
  return path.length > 0 ? path : null;
}
