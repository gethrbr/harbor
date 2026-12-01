// The `/context/*` endpoints a bare `claude` (terminal) or the Claude Code IDE
// extension calls directly, with no MCP server in the path.
//
//   POST /context/session-bundle - the eager first-prompt read: rank the
//     workspace's knowledge graph against the prompt and return the
//     `<knowledge_graph>` block.
//   POST /context/session-report - close the loop: reinforce the atoms the
//     server recorded as served to this Claude Code `sessionId`.
//
// Auth: both reuse `resolveMcpProxyIdentity`, which takes `workspaceId` from
// the token claim only (never a request field) and rejects a non-mcp or
// missing-workspace token. There is no `x-mcp-secret` gate: the pasted
// workspace-scoped MCP JWT is the credential. These handlers therefore mount
// before the secret gate and before `apiAuthMiddleware` (see routes/index.ts).
//
// Reinforcement is server-authoritative: `session-bundle` records the served
// atomIds in the session-retrieval log keyed by `(workspaceId, userId,
// sessionId)`, and `session-report` reinforces only that recorded served set.
// The client never supplies atomIds to reinforce, which closes a
// within-workspace poisoning (IDOR) vector.

import { createHash } from 'node:crypto';

import { isProviderAvailable } from '@harbor/ai';
import type { Request, Response } from 'express';

import {
  howToTitlesFor,
  type HowToIndexItem,
} from '@/controllers/how-to-proxy.controller';
import {
  CITATION_PROMPT_HOOK,
  CITATION_PROMPT_PULL,
  HOOK_SENTINEL_NAME,
  CONTEXT_DEFAULT_CHAR_BUDGET,
  clampContextCharBudget,
  resolveBundleDeadlineMs,
} from '@/lib/constants/context-budget';
import { KG_CORRECTION_MODEL } from '@/lib/constants/kg-models';
import { besideBlock } from '@/lib/how-to/how-to-text';
import {
  ACTION_FIT_COMMAND_CHARS,
  ACTION_FIT_MAX_RULES,
  fitActionRules,
} from '@/lib/kg/action-fit';
import {
  ACTION_QUERIES,
  ACTION_RULES_TTL_MS,
  GUARDED_ACTIONS,
  isGuardedAction,
  pickActionRules,
  type ActionRule,
} from '@/lib/kg/action-guard-rules';
import { extrasBeside } from '@/lib/kg/bundle-extras';
import { CLI_HOOK_SURFACE } from '@/lib/kg/citation-return-leg';
import { hookUnrankedHelpKinds } from '@/lib/kg/help-kind';
import {
  inferredScopeNote,
  withInferredScopeNote,
} from '@/lib/kg/inferred-scope-note';
import { modelTransportMasker } from '@/lib/kg/model-transport-mask';
import { reinforcesOnUse } from '@/lib/kg/reinforce-on-use';
import { deriveRetrievalRanks } from '@/lib/kg/retrieval-rank';
import {
  markSessionRestored,
  readSessionRestoreMark,
} from '@/lib/kg/session-restore-mark';
import { workspacePii } from '@/lib/kg/workspace-people';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { counter, histogram } from '@/lib/utils/metrics.util';
import { resolveMcpProxyIdentity } from '@/middleware/mcp-proxy-identity';
import { fileAgentWrongFlags } from '@/services/agent-wrong-flag.service';
import { collectCitationObservations } from '@/services/citation-observation.service';
import {
  resolveContextScope,
  withheldSpaceName,
} from '@/services/context-scope-resolver';
import {
  learnsFromCorrections,
  queueCorrectionRead,
} from '@/services/correction-rule.service';
import {
  rerankModeForHookRecall,
  type KnowledgeContextResult,
} from '@/services/knowledge-graph.service';
import { computeLoopMetrics } from '@/services/loop-metrics.service';
import {
  nativeRuleAtomIds,
  parseHostAgent,
} from '@/services/native-rules.service';
import {
  preferenceLinesForServe,
  withPreferences,
} from '@/services/personal-preferences.service';
import { serviceRegistry } from '@/services/service-registry';
import {
  citationPromptShown,
  parseCitedOrdinals,
  parseMcpServedCitations,
  parseWrongFlags,
  recordSessionCitation,
  type WrongFlag,
} from '@/services/session-citation.service';
import type { SessionRetrievalSource } from '@/services/session-retrieval-log.service';
import {
  appendSessionRetrieval,
  bridgeSessionCaptures,
  drainSessionReport,
  parseSubagentServed,
  readSessionServedSet,
  recordSubagentServes,
  sessionOrdinalAssigner,
} from '@/services/session-retrieval-log.service';
import { assessRecallSignal } from '@/utils/recall-signal';

// `CLI_HOOK_SURFACE` MOVED to `lib/kg/citation-return-leg.ts`,
// and it moved to sit beside the fact that depends on it: this surface is never
// asked to cite (the `citationPrompt: undefined` below), so every screen that
// renders a citation count for it must render ` - not asked` rather than `0`.
// The label was a constant here and the fact was a comment there; a reader
// renaming one had no way to see the other.

/**
 * One line of the user-visible injection receipt.
 */
interface BundleReceiptEntry {
  /** The `[#n]` the atom rendered with, or `null` when it rendered unnumbered. */
  readonly n: number | null;
  readonly title: string;
  readonly kind: string;
  /** `via GitHub · acme/api#312`. Absent for anything not connector-sourced. */
  readonly source?: string;
}

/**
 * Pair the display metadata the bundle already produced with the ordinals the
 * agent will see, so the hook can print what arrived instead of a count.
 *
 * Derived, never re-queried. `result.atoms` is `buildInjectedAtomMeta` and
 * `result.ordinals` is parallel to `result.atomIds`; both come from the same
 * `finalSelected` array in the same order, so they cannot disagree with what
 * was served.
 *
 * Walk `atoms` and index `ordinals`, never the reverse. `atoms` is capped at
 * `INJECTED_ATOM_META_LIMIT` and `ordinals` is not, so the arrays are aligned
 * only up to the cap. Iterating `ordinals` would run past the end of `atoms`.
 *
 * Returns `undefined`, not `[]`, when there is nothing to show: a `[]` would
 * claim a bundle arrived with no rules, which cannot happen (a bundle with no
 * atoms is a 204).
 */
/** The receipt fields that carry atom text or a source handle. */
const RECEIPT_TEXT_FIELDS = ['title', 'source'] as const;

/**
 * The Space this repo's rules come from when the person
 * is not in it, URI-encoded, so the hook can say so on the line
 * (`session-context.mjs`, `notInSpaceOf`). A header and not a body field
 * because the commonest answer for such a person is a 204, which has no body:
 * workspace-wide items are often all there is.
 *
 * Not exported: every `export const` in this file is a handler, and
 * `every-token-surface-is-entitled.test.ts` reads them as such. The tests spell
 * the name out, which is also what pins the wire name the hook reads.
 */
const NOT_IN_SPACE_HEADER = 'X-Harbor-Not-In-Space';

/**
 * TEAM_WEEK_ONE #11: on the 204 for a file Read that named nothing while the
 * text search found facts (`fileNearby`). The hook's cold-start pause counts
 * empty answers to tell a graph that knows nothing about this repo from one that
 * does, and a Read now answers only with what is tied to the file, so this says
 * which empty this is. Sent only to a hook that asked (`fileOnlyReads`).
 */
const NEARBY_HEADER = 'X-Harbor-Nearby';

/**
 * The most ranked rules one hook recall pushes into the agent. With no reader
 * to drop what does not apply, the count is what bounds the junk: replayed on
 * 2,275 real prompts at cosine 0.35, three a recall served 1.3 rules on average
 * with 44% of them junk, and nothing on 82% of prompts where nothing applied.
 * Always-on directives are not counted.
 */
const HOOK_MAX_RANKED_ATOMS = 3;
/** Move C: a lookup answers with the fact that names the term, or two, never a bundle. */
const LOOKUP_MAX_RANKED_ATOMS = 2;
const LOOKUP_MAX_TERMS = 3;
const LOOKUP_TERM_MAX_CHARS = 64;

/**
 * The lookup terms a pull request carries, validated: strings of a bounded
 * length, at most three, only on the pull surface. Anything else is treated as
 * no lookup, so a malformed client gets the ordinary pull.
 */
function lookupTermsFor(
  source: SessionRetrievalSource,
  raw: unknown
): string[] | undefined {
  if (source !== 'TOOL_CONTEXT' || !Array.isArray(raw)) return undefined;
  const terms = raw
    .filter(
      (t): t is string =>
        typeof t === 'string' &&
        t.trim().length > 0 &&
        t.length <= LOOKUP_TERM_MAX_CHARS
    )
    .map((t) => t.trim())
    .slice(0, LOOKUP_MAX_TERMS);
  return terms.length > 0 ? terms : undefined;
}

/**
 * A thin prompt is searched together with the turn before it.
 * `KG_THIN_PROMPT_SEARCH=off` answers the prompt alone. Read per call.
 */
function isThinPromptSearchEnabled(): boolean {
  return process.env.KG_THIN_PROMPT_SEARCH !== 'off';
}

/**
 * What a thin prompt ("continue", "ok so what now") is searched with: the
 * prompt, then the turn before it without its two speaker labels, as the
 * hook's `turnWords` strips them. `user` and `assistant` are words rules often
 * mention and would match on every such prompt.
 *
 * Searched like any prompt, under the same floors, the cap of three and the
 * no-repeat rule. When nothing clears them the answer is a 204, so a turn where
 * nothing applies stays silent. It uses the last two turns (the hook's
 * `readPreviousTurn`).
 */
function searchTextForThinPrompt(prompt: string, conversation: string): string {
  return `${prompt}\n${conversation.replace(/^(?:User|Assistant): /gm, '')}`;
}

export function buildBundleReceipt(
  result: Pick<KnowledgeContextResult, 'atoms' | 'ordinals'>
): BundleReceiptEntry[] | undefined {
  const atoms = result.atoms;
  if (!atoms || atoms.length === 0) return undefined;
  const ordinals = result.ordinals;
  return atoms.map((atom, i) => {
    const ordinal = ordinals?.[i];
    return {
      // `0` is `CITATION_ORDINAL_UNNUMBERED` - the atom rendered without a
      // `[#n]`, so printing "1" here would show the user a handle that does not
      // exist in the block the model read.
      n: typeof ordinal === 'number' && ordinal > 0 ? ordinal : null,
      title: atom.title,
      kind: atom.kind,
      ...(atom.source ? { source: atom.source } : {}),
    };
  });
}

/**
 * Answer with the person's own preferences when the workspace has nothing to
 * serve, and say whether it did. Before this every
 * empty branch was a bare 204, so a person who keeps preferences and whose
 * prompt matched no shared rule started the session without them.
 *
 * Counted on its OWN metric. Every caller has already counted the request
 * once on `kg.context.bundle` with the state that says what the SHARED rules served
 * (`empty`, `restore_empty`, ...), and that state stays true when the person's
 * preferences ride alone. A second `kg.context.bundle` state here counted one
 * request twice and inflated any dashboard that adds the states up.
 */
async function respondWithPreferencesOnly(
  res: Response,
  workspaceId: string,
  preferences: string | null
): Promise<boolean> {
  if (!preferences) return false;
  counter('kg.context.preferences_only');
  // Masked like every block on this route: see `postSessionBundle`.
  const masker = await modelTransportMasker(workspaceId);
  const block = masker.text(preferences);
  res.status(200).json({
    success: true,
    block,
    chars: block.length,
    atomIds: [],
  });
  return true;
}

/**
 * The char budget one bundle may fill: the workspace manager's cap is
 * authoritative, and a client-supplied budget can only shrink it further.
 */
async function resolveBundleBudget(
  workspaceId: string,
  charBudget: unknown
): Promise<number> {
  const workspaceRow = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { contextCharBudget: true },
  });
  const clientCap =
    typeof charBudget === 'number' &&
    Number.isFinite(charBudget) &&
    charBudget > 0
      ? Math.floor(charBudget)
      : Number.POSITIVE_INFINITY;
  return clampContextCharBudget(
    Math.min(
      workspaceRow?.contextCharBudget ?? CONTEXT_DEFAULT_CHAR_BUDGET,
      clientCap
    )
  );
}

/** A served-set key as `servedLine` prints it and the hook's regex reads it. */
const TOOL_SERVED_KEY = /^[A-Za-z0-9_.#-]{1,128}$/;
/** Keys read per recall; a session opens one MCP transport, rarely more. */
const MAX_TOOL_SERVED_KEYS = 8;

/**
 * The hook's `toolServedKeys`, kept to well-formed strings other than the
 * session's own id. Anything else is dropped, never an error: an older or
 * odd client still gets its recall.
 */
function parseToolServedKeys(value: unknown, sessionId: string): string[] {
  if (!Array.isArray(value)) return [];
  const keys = new Set<string>();
  for (const key of value) {
    if (typeof key !== 'string' || !TOOL_SERVED_KEY.test(key)) continue;
    if (key === sessionId) continue;
    keys.add(key);
    if (keys.size === MAX_TOOL_SERVED_KEYS) break;
  }
  return [...keys];
}

/**
 * The atoms this session's agent still holds, for a
 * mid-session recall to leave out. Everything served, unless a restore marked
 * a compaction: then the atoms that restore re-sent and whatever was served
 * after it. An unreadable mark is no mark, which excludes everything served.
 *
 * `toolServedKeys` are the session's own `harbor_get_knowledge` served sets,
 * which the MCP transport keys by its `Mcp-Session-Id`, not by this session's
 * id. Read under the same restore mark: a compaction takes what a tool call
 * served as well.
 */
async function heldSinceLastRestore(
  owner: {
    workspaceId: string;
    userId: string;
    sessionId: string;
  },
  toolServedKeys: readonly string[] = []
): Promise<string[]> {
  const mark = await readSessionRestoreMark(owner).catch((error: unknown) => {
    logger.warn('[context] restore mark unreadable; excluding all served', {
      workspaceId: owner.workspaceId,
      sessionId: owner.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  });
  const since = mark ? { servedAfter: mark.at } : {};
  const [served, ...toolServed] = await Promise.all([
    readSessionServedSet(prisma, { ...owner, ...since }),
    ...toolServedKeys.map((sessionId) =>
      readSessionServedSet(prisma, { ...owner, sessionId, ...since })
    ),
  ]);
  const fromTools = toolServed.flatMap((set) => set.atomIds);
  return mark || fromTools.length > 0
    ? [...new Set([...(mark?.atomIds ?? []), ...served.atomIds, ...fromTools])]
    : served.atomIds;
}

/**
 * Re-serve a session its own served set after the host compacted it away.
 *
 * It never 204s a session that was served something. The only empty answers are
 * *this session was never served anything* (so there is nothing to lose) and
 * *everything it was served has since been revoked or hidden from this person*
 * (so there is nothing we may return).
 *
 * It does not call `appendSessionRetrieval`: a restore re-renders a bundle
 * already logged, priced (`blockChars`) and awaiting reinforcement, so a second
 * row would double-count the serve and its characters and inflate the loop
 * metrics.
 *
 * It does not call `recordSuccessfulInjection` either. That +0.01 retrieval
 * touch rewards an atom for being selected, which happened once, on the
 * original serve.
 */
async function restoreSessionBundle(
  res: Response,
  args: {
    workspaceId: string;
    userId: string;
    sessionId: string;
    charBudget: unknown;
    /** The prompt that noticed the compaction; the reader judges against it. */
    taskContext: string;
    /** The turn before it, for the reader only. */
    conversation: string | undefined;
    /** Epoch ms the hook stops waiting. */
    deadlineAt: number;
    /**
     * The person's preference lines: the compaction took them too. Resolves
     * `[]` when this serve carries none.
     */
    preferenceLinesFor: (about: string) => Promise<readonly string[]>;
  }
): Promise<void> {
  const { workspaceId, userId, sessionId } = args;
  try {
    const resolvedBudget = await resolveBundleBudget(
      workspaceId,
      args.charBudget
    );
    const [served, preferenceLines] = await Promise.all([
      readSessionServedSet(prisma, { workspaceId, userId, sessionId }),
      args.preferenceLinesFor(args.taskContext),
    ]);
    // The compaction took the title list too.
    const howToItems = await howToTitlesFor({
      workspaceId,
      userId,
      spaceId: served.spaceId,
    });
    // The extras in what a restored block of `rulesChars` leaves (`extrasBeside`).
    const extrasAfter = (
      rulesChars: number
    ): { preferences: string | null; howTos: string | null } => {
      const fitted = extrasBeside({
        budget: resolvedBudget,
        rulesChars,
        preferenceLines,
        howToItems,
      });
      if (fitted.howTos) counter('kg.howto.index_shown');
      return fitted;
    };
    if (served.atomIds.length === 0) {
      // Nothing was ever served to this session, so a compaction took nothing
      // from it. The hook gates on its own `deliveredAt` before asking, so this
      // is the rare disagreement between the two records rather than the norm.
      counter('kg.context.bundle', { state: 'restore_unserved' });
      const alone = extrasAfter(0);
      const extras = besideBlock(alone.howTos ?? '', alone.preferences) || null;
      if (await respondWithPreferencesOnly(res, workspaceId, extras)) {
        return;
      }
      res.status(204).end();
      return;
    }

    const kg = serviceRegistry.getKnowledgeGraphService();
    const result = await kg.restoreServedContext({
      workspaceId,
      spaceId: served.spaceId,
      atomIds: served.atomIds,
      ordinals: served.ordinals,
      // The whole budget; the preferences and the how-to list take what the
      // restored rules leave, as on the first prompt.
      charBudget: resolvedBudget,
      principal: await kg.resolveTransportPrincipal({
        userId,
        // The restored block is prompt text for the CLI's agent.
        audience: 'model',
      }),
      // The same instruction the original bundle carried, on the same
      // deterministic per-session arm - so a restored block asks for citations
      // if and only if the block it is replacing did.
      citationPrompt: citationPromptShown(sessionId)
        ? CITATION_PROMPT_HOOK
        : undefined,
      query: assessRecallSignal(args.taskContext).queryText,
      conversation: args.conversation,
      deadlineAt: args.deadlineAt,
    });

    // What the agent holds from here on is this block
    // and nothing older, so later deltas may bring back the rest.
    await markSessionRestored(
      { workspaceId, userId, sessionId },
      { at: Date.now(), atomIds: result.atomIds }
    ).catch((error: unknown) => {
      logger.warn('[context] restore mark not written; deltas exclude all', {
        workspaceId,
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    });

    const { preferences, howTos } = extrasAfter(result.chars);
    const extras = besideBlock(howTos ?? '', preferences) || null;
    if (result.atomIds.length === 0) {
      // Served once, restorable never: every atom has been revoked, deleted or
      // put out of this person's reach since, or the reader passed none of it.
      // Counted separately from `restore_unserved` because they want opposite
      // investigations, and the reader's share apart from the ACL's.
      counter('kg.context.bundle', {
        state: result.readerDropped ? 'restore_judged_empty' : 'restore_empty',
      });
      if (await respondWithPreferencesOnly(res, workspaceId, extras)) {
        return;
      }
      res.status(204).end();
      return;
    }

    logger.info('[context] session-bundle: restored after compaction', {
      workspaceId,
      sessionId,
      served: served.atomIds.length,
      restored: result.atomIds.length,
      readerDropped: result.readerDropped ?? null,
      chars: result.chars,
    });
    counter('kg.context.bundle', { state: 'restored' });
    // Masked for the same reason as the served bundle: see `postSessionBundle`.
    const masker = await modelTransportMasker(workspaceId);
    res.status(200).json({
      success: true,
      block: masker.text(
        withPreferences(besideBlock(result.block, howTos), preferences)
      ),
      chars: result.chars + (extras?.length ?? 0),
      atomIds: result.atomIds,
      receipt: masker.deep(buildBundleReceipt(result), RECEIPT_TEXT_FIELDS),
    });
  } catch (error: unknown) {
    logger.error('[context] session-bundle restore failed', {
      workspaceId,
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    res
      .status(500)
      .json({ success: false, error: 'Failed to restore session bundle' });
  }
}

/**
 * POST /context/session-bundle: eager first-prompt ranked recall for a bare-CLI
 * / IDE session.
 *
 * Body: `{ taskContext: string, sessionId: string, originUrl?: string, cwd?: string }`
 *   - `taskContext`: the user's first prompt (the BM25/semantic ranking key).
 *   - `sessionId`: the Claude Code session id; the served-set is keyed to it
 *                     so `session-report` can later reinforce it. Required.
 *   - `originUrl`: the repo's git remote; drives space scope. The
 *                     hook has already gated on a local allowlist, so an unrelated
 *                     repo never reaches here.
 *   - `conversation`: optional, the previous user message and the start of
 *                     the reply, so the reader can tell what a follow-up means.
 *   - `thinPrompt`: optional, the prompt is too thin to search by itself, so
 *                     it is searched with `conversation`.
 *   - `cwd`: informational only (scope resolves from `originUrl`).
 *
 * Response:
 *   - `200 { success, block, chars, atomIds, receipt? }` - ranked
 *     `<knowledge_graph>` block (space-scoped when bound, workspace-only when
 *     unbound). The hook adds the outer `<prior_knowledge>` wrapper. `receipt` is the same served set sized for one terminal line, so
 *     the developer can see what reached their agent - see `buildBundleReceipt`.
 *   - `204 No Content` - genuinely nothing to inject: the low-signal gate
 *     suppressed the prompt, or the ranked block came back empty, and the
 *     person keeps no preferences. When they keep some, the same cases answer
 *     200 with those alone (`atomIds: []`, no receipt).
 */
export const postSessionBundle = async (
  req: Request,
  res: Response
): Promise<void> => {
  const identity = await resolveMcpProxyIdentity(req, res);
  if (!identity) return; // resolveMcpProxyIdentity already wrote 401/403

  const {
    taskContext,
    sessionId,
    originUrl,
    charBudget,
    includeAlwaysInject,
    toolContext,
    toolPath,
    lookupTerms,
    fileOnlyReads,
    restore,
    conversation,
    thinPrompt,
    agent,
    toolServedKeys,
  } = (req.body ?? {}) as {
    taskContext?: unknown;
    // The repo-relative (or `~/`) path of the file the
    // pull hook saw the agent touch. Read only with `toolContext`; the rules
    // anchored to it (`lib/kg/path-anchors.ts`) lead the bundle. Scope and
    // budget are untouched, so a client cannot widen its access by naming a
    // path. An older CLI sends none.
    toolPath?: unknown;
    // The identifier-grade names the agent just searched the repo for
    // (`rg PLAN_COST_CEILING`). Read only with `toolContext`. The bundle is then
    // only facts whose body contains one of them, at most two: a lookup wants
    // the exact answer or nothing. An older CLI sends none.
    lookupTerms?: unknown;
    // The hook answers a file Read with only the rules tied to the file, and reads `X-Harbor-Nearby` on the empty answer. An
    // older CLI sends none and keeps the text pull on a Read.
    fileOnlyReads?: unknown;
    // The hook found the prompt too thin to search by
    // itself ("continue") and sent the turn before it to search with. See
    // `searchTextForThinPrompt`. An older CLI sends none.
    thinPrompt?: unknown;
    // Which coding agent the hook runs under, so the
    // rules it already read from the repo's own file are not sent back. An
    // older CLI sends none, and then nothing is skipped.
    agent?: unknown;
    // The served-set keys of this session's own `harbor_get_knowledge` calls,
    // read by the hook off the `harbor-served:` line of each answer in the
    // transcript. A mid-session recall leaves out what those calls served
    // too. Read for this person only, so a key names nothing of anyone
    // else's. An older CLI sends none.
    toolServedKeys?: unknown;
    // The turn before this prompt, which the hook reads off the transcript,
    // secrets redacted there. It reaches the reader, and on a thin prompt
    // retrieval too, so its words land in the row's `queryTokens` the way a
    // prompt's do. The text itself is never logged or stored. A non-string is
    // ignored, as an older hook sends none.
    conversation?: unknown;
    sessionId?: unknown;
    originUrl?: unknown;
    cwd?: unknown;
    charBudget?: unknown;
    // Re-serve this session's own served set instead of
    // ranking a fresh query. Set by the hook's post-compaction repair, whose
    // prompt is a thin continuation the ranker can do nothing with.
    restore?: unknown;
    // The pull side (`session-toolcontext.mjs`) sets this. It changes only how
    // the retrieval row is labelled, never scope, ranking or budget, so a
    // client cannot widen its own access by lying about it. See
    // `SessionRetrievalSource` for why the two surfaces must not share a label.
    toolContext?: unknown;
    // Always-on rules land ONCE on the first prompt; the per-turn delta path
    // (turns 2..N) sends `false` so standing directives don't re-inject on a
    // topic shift. Absent/non-boolean → true (the first-prompt default).
    includeAlwaysInject?: unknown;
  };

  // An empty `taskContext` is a legitimate request. Cursor cannot inject
  // context from its prompt event, so `session-context.mjs` runs recall on
  // `sessionStart`, before there is a prompt, and asks for the repo-scoped
  // always-on bundle with `taskContext: ''`. Rejecting it would fail the first
  // read, write no marker, and so disable reinforcement, citation and the
  // compaction repair for the whole session.
  //
  // Nothing downstream needs the guard: `assessRecallSignal('')` returns
  // `{lowSignal: true, reason: 'thin-text'}`, which sets `relevanceSuppressed`
  // below and yields the always-on-only block, or a 204 when there is none.
  if (typeof taskContext !== 'string') {
    res.status(400).json({
      success: false,
      error: 'taskContext must be a string',
    });
    return;
  }
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
    res
      .status(400)
      .json({ success: false, error: 'sessionId must be a non-empty string' });
    return;
  }
  if (originUrl !== undefined && typeof originUrl !== 'string') {
    res
      .status(400)
      .json({ success: false, error: 'originUrl must be a string' });
    return;
  }

  const { workspaceId, userId } = identity;
  // One surface, two callers - see `SessionRetrievalSource`.
  const retrievalSource: SessionRetrievalSource =
    toolContext === true ? 'TOOL_CONTEXT' : 'SESSION_BUNDLE';

  // The compaction repair asks a different question from the ranked path.
  // The ranked path answers "what is relevant to this prompt". After a host
  // compacts a session away, the prompt that notices is usually a thin
  // continuation, so the floor admits nothing. The better question is "what
  // was this agent holding", and the served-set log knows.
  //
  // Handled before the budget and scope ladder, because it needs none of it:
  // the scope, the atoms and the numbers all come off rows this server wrote
  // for this session.
  //
  // The person's own preferences ride where the workspace's standing rules do: once
  // at the start of a session and again after a compaction took them. Not on
  // the tool pull, and not on a delta turn.
  //
  // They sit inside the budget, after the shared rules: the rules are ranked on
  // the whole budget and the preferences, then the how-to list, take what is
  // left (`extrasBeside`). The manager's `contextCharBudget` and the client's
  // `charBudget` stay the cap on what the agent receives.
  //
  // Only preferences that share a word with what the person asked are served,
  // at most three. A restore asks with its prompt alone, because the turn
  // before it is a long reply that shares a word with nearly every preference.
  const servesPreferences =
    retrievalSource === 'SESSION_BUNDLE' && includeAlwaysInject !== false;
  const preferenceLinesFor = (prompt: string): Promise<readonly string[]> =>
    servesPreferences
      ? preferenceLinesForServe(identity, {
          prompt,
          originUrl: typeof originUrl === 'string' ? originUrl : undefined,
        })
      : Promise.resolve([]);

  if (restore === true) {
    await restoreSessionBundle(res, {
      workspaceId,
      userId,
      sessionId,
      charBudget,
      taskContext,
      conversation: typeof conversation === 'string' ? conversation : undefined,
      deadlineAt: Date.now() + resolveBundleDeadlineMs(req.body),
      preferenceLinesFor,
    });
    return;
  }

  try {
    // Low-signal gate. An attachment-only or too-thin prompt has no rankable
    // signal, so a bare "hi" or an image-only turn does not blast the graph.
    // `queryText` is the attachment-stripped text we rank on. A standing
    // always-on rule must still reach the model on such a turn, so we suppress
    // the ranked recall (relevanceSuppressed) and let buildContextForRun return
    // the in-scope always-on block only (or empty, which is a 204 below).
    //
    // A thin prompt the hook sent with the turn before it
    // is searched with that turn. Not on the tool pull, and never on a repair,
    // which returned above.
    const turnBefore =
      thinPrompt === true &&
      retrievalSource === 'SESSION_BUNDLE' &&
      typeof conversation === 'string' &&
      conversation.trim() !== '' &&
      isThinPromptSearchEnabled()
        ? conversation
        : undefined;
    if (turnBefore !== undefined) {
      counter('kg.context.bundle', { state: 'thin_prompt' });
    }
    const signal = assessRecallSignal(
      turnBefore === undefined
        ? taskContext
        : searchTextForThinPrompt(taskContext, turnBefore)
    );
    const relevanceSuppressed = signal.lowSignal;
    if (relevanceSuppressed) {
      counter('kg.context.bundle', { state: `low_signal:${signal.reason}` });
    }

    // Budget: the workspace manager's cap is authoritative; a client-supplied budget can only shrink it further.
    const resolvedBudget = await resolveBundleBudget(workspaceId, charBudget);
    // Started here so the read overlaps the scope resolution and the ranking
    // below; sized after the ranking, from what the rules block left.
    const preferencesPending = preferenceLinesFor(taskContext);
    // A mid-session recall (the per-turn delta and the tool pull, the two
    // callers that send `includeAlwaysInject: false`) never re-sends what this
    // session already holds. Turn-1-shaped calls are left alone: a first prompt
    // has nothing served yet, and an older CLI's post-compaction repair re-ranks
    // here instead of sending `restore`, so it must still be able to bring back
    // what the compaction took.
    //
    // After a compaction the agent holds only what the restore re-sent and what
    // came after it, so that is all it excludes (`session-restore-mark.ts`).
    const servedPending =
      includeAlwaysInject === false
        ? heldSinceLastRestore(
            { workspaceId, userId, sessionId },
            parseToolServedKeys(toolServedKeys, sessionId)
          )
        : null;

    // Scope: the shared ladder (`context-scope-resolver.ts`). The CLI carries
    // no spaceId; scope resolves from originUrl→RepoBinding, with
    // the person's only Space as the final rung.
    const scope = await resolveContextScope({
      workspaceId,
      userId,
      originUrl: typeof originUrl === 'string' ? originUrl : undefined,
      access: 'read',
    });
    const { resolvedSpaceId, resolutionSource, resolvedRepoBindingId } = scope;
    // Set before any of the answers below, the 204 included.
    const notInSpace = await withheldSpaceName(workspaceId, scope);
    if (notInSpace) {
      res.setHeader(NOT_IN_SPACE_HEADER, encodeURIComponent(notInSpace));
    }

    logger.info('[context] session-bundle: scope resolution', {
      workspaceId,
      resolutionSource,
      resolvedSpaceId: resolvedSpaceId ?? null,
      hadOriginUrl: typeof originUrl === 'string' && originUrl.length > 0,
      // The repo axis, logged beside the scope axis because the two
      // disagree on purpose: an unbound repo is identified here and resolves its
      // Space further down the ladder.
      identifiedRepo: Boolean(resolvedRepoBindingId),
    });

    const kg = serviceRegistry.getKnowledgeGraphService();
    // The title list rides where the preferences do, once at the
    // start of a session. Started before the reads below so it overlaps them.
    const howTosPending: Promise<readonly HowToIndexItem[]> = servesPreferences
      ? howToTitlesFor({ workspaceId, userId, spaceId: resolvedSpaceId })
      : Promise.resolve([]);
    const [served, nativeRules, principal] = await Promise.all([
      servedPending,
      nativeRuleAtomIds(prisma, {
        workspaceId,
        agent: parseHostAgent(agent),
        repoBindingId: resolvedRepoBindingId,
        originUrl: typeof originUrl === 'string' ? originUrl : undefined,
      }),
      // The doc ACL for the asker. Read beside the three
      // above rather than after them: what the agent already holds is the
      // rank's input, so the rank waits for it, and every read before the
      // rank is time the hook's wait does not get back.
      kg.resolveTransportPrincipal({
        userId,
        // This bundle IS the agent's prompt.
        audience: 'model',
      }),
    ]);
    // What the agent already holds: this session's served set (1a) and the
    // rules it read from the repo's own file at start (1b).
    const agentAlreadyHas = [...(served ?? []), ...nativeRules];
    // Move C: a lookup's terms, read once for the slot count and the filter.
    const lookup = lookupTermsFor(retrievalSource, lookupTerms);
    const bundleStartedAt = Date.now();
    const result: KnowledgeContextResult = await kg.buildContextForRun({
      workspaceId,
      spaceId: resolvedSpaceId,
      deadlineAt: bundleStartedAt + resolveBundleDeadlineMs(req.body),
      // A prompt recall serves what the reader passed or nothing. The tool pull
      // runs under the reader's floor on purpose, so it keeps the fusion order.
      requireReaderVerdict: retrievalSource === 'SESSION_BUNDLE',
      // Live on the first prompt, measured on later ones.
      rerankMode: rerankModeForHookRecall(
        retrievalSource === 'TOOL_CONTEXT'
          ? 'pull'
          : includeAlwaysInject === false
            ? 'delta'
            : 'first',
        workspaceId
      ),
      maxRankedAtoms:
        lookup !== undefined ? LOOKUP_MAX_RANKED_ATOMS : HOOK_MAX_RANKED_ATOMS,
      // On a lookup, only facts that contain a term.
      lookupTerms: lookup,
      // On a thin prompt the turn before it is already in the query, so the
      // reader reads it there and not twice.
      conversation:
        turnBefore === undefined && typeof conversation === 'string'
          ? conversation
          : undefined,
      queryHint: signal.queryText,
      // The whole budget: the person's preferences and the how-to list take
      // what this leaves (`extrasBeside`), never the other way round.
      charBudget: resolvedBudget,
      // Recall this person's own personal preferences too (mirrors the bearer path).
      principal,
      // Low-signal turn → ranked recall suppressed, always-on block returned alone.
      relevanceSuppressed,
      // Delta turns (turns 2..N) send false so standing directives inject once.
      includeAlwaysInject:
        typeof includeAlwaysInject === 'boolean' ? includeAlwaysInject : true,
      // The ranked slots go to atoms the agent does not already have.
      excludeAtomIds: agentAlreadyHas.length > 0 ? agentAlreadyHas : undefined,
      // Process advice and style take none of them.
      unrankedHelpKinds: hookUnrankedHelpKinds(),
      // On the pull, the rules anchored to this file come first.
      anchorPath:
        retrievalSource === 'TOOL_CONTEXT' &&
        typeof toolPath === 'string' &&
        toolPath.length > 0 &&
        toolPath.length <= 1024
          ? toolPath
          : undefined,
      // The pull's block renders lean and is priced as it renders, so a fact
      // fits its 700 chars. Wording only; scope and ranking are untouched.
      pull: retrievalSource === 'TOOL_CONTEXT',
      fileOnlyReads:
        retrievalSource === 'TOOL_CONTEXT' && fileOnlyReads === true,
      // Number the served atoms `[#n]` so the agent can name back which ones it
      // applied. Continues this session's numbering, so an atom re-served on a
      // later prompt keeps its number. The row written below carries the same
      // numbers (the assigner only reads; the caller owns the write).
      assignOrdinals: sessionOrdinalAssigner(prisma, {
        workspaceId,
        userId,
        sessionId,
      }),
      // Asks the agent (`CITATION_PROMPT_HOOK`) to end its final message with
      // `harbor-applied: #3 #7` so the hook can scrape which atoms it applied.
      // Without it the citation rate cannot be measured on this surface, since
      // `CITATION_PROMPT_TOOL` does not work here: `postContextCitation` drops
      // any call with no MCP session id, and the CLI's hook has none.
      //
      // `citationPromptShown` is the same deterministic hash the report path
      // stamps `promptShown` with, so the serve and the report agree.
      // `KG_CITATION_PROMPT=on` asks every session; unset splits sessions 50/50.
      //
      // The pull gets the line without the `Harbor:` sentence, so a fact fits
      // its 700 chars (`CITATION_PROMPT_PULL`).
      citationPrompt: citationPromptShown(sessionId)
        ? retrievalSource === 'TOOL_CONTEXT'
          ? CITATION_PROMPT_PULL
          : CITATION_PROMPT_HOOK
        : undefined,
    });

    // The server's share of hook latency. Read the p95 off this line before
    // moving the client timeout.
    const bundleMs = Date.now() - bundleStartedAt;
    histogram('kg.context.bundle_ms', bundleMs, { surface: 'cli-hook' });
    // The person's preferences and the how-to list, in what the rules left.
    const { preferences, howTos } = extrasBeside({
      budget: resolvedBudget,
      rulesChars: result.chars,
      preferenceLines: await preferencesPending,
      howToItems: await howTosPending,
    });
    if (howTos) counter('kg.howto.index_shown');
    // What the preferences add to the string this route emits, so the cost
    // column below stays "measured on the exact string we emitted".
    // …and the how-to list, which is in that string too.
    const extras = besideBlock(howTos ?? '', preferences);
    const preferenceChars = extras.length;
    logger.info('[context] session-bundle timing', {
      workspaceId,
      durationMs: bundleMs,
      queryChars: signal.queryText.length,
      atomCount: result.atomIds.length,
      // Searched with the turn before a thin prompt.
      thinPrompt: turnBefore !== undefined,
      // How many atoms this session already held, so the
      // re-send pass line can be read off the log. `null` on turn 1.
      excludedServed: served ? served.length : null,
      // Rules left out because the agent read them from
      // the repo's own rules file. The "0 CLAUDE.md lines" pass line reads this.
      excludedNativeRules: nativeRules.length,
    });

    if (result.atomIds.length === 0) {
      // Valid token, but the floor admitted nothing → genuinely nothing to inject.
      // Still persist a scope-only row so a relevance-gated 204 session can
      // anchor a later `record_learning` to its resolved repo scope instead of
      // falling back to workspace. The row persists on a workspace-only session
      // too, because `queryTokens` carries it past the empty-touch early
      // return, so a recall that served nothing still leaves a record.
      void appendSessionRetrieval(prisma, {
        workspaceId,
        userId,
        spaceId: resolvedSpaceId ?? undefined,
        // On the EMPTY row too. A repo whose sessions recall and
        // are served nothing is the most interesting row the fleet table has; it
        // is also this repo's coverage denominator.
        repoBindingId: resolvedRepoBindingId,
        sessionId,
        // This surface is the CLI/IDE hook, and it always has a key (Claude
        // Code hands its hooks a `session_id` on stdin). Labelling it lets
        // `attributionCoverage` tell it apart from an unlabelled pull.
        surface: CLI_HOOK_SURFACE,
        source: retrievalSource,
        atomIds: [],
        queryTokens: result.queryTokens,
        // A measured zero: this branch ran the bundle and it rendered nothing.
        // Those recalls are free, and a per-bundle average that dropped them
        // would price the loop off its non-empty half.
        blockChars: result.chars + preferenceChars,
        // The row that turns *"harbor sent nothing"* into *"harbor was asked
        // nothing worth answering"*. Undefined here means we genuinely tried and
        // found nothing; a value means the turn gate or the caller declined on
        // purpose, and `/insights` must not count that as a miss.
        suppressedReason: result.suppressedReason,
        rerankShadow: result.rerankShadow,
      });
      counter('kg.context.bundle', {
        state: resolvedSpaceId ? 'empty' : 'no_project_empty',
      });
      if (result.fileNearby) res.setHeader(NEARBY_HEADER, '1');
      if (await respondWithPreferencesOnly(res, workspaceId, extras || null)) {
        return;
      }
      res.status(204).end();
      return;
    }

    // Record the served-set server-side, keyed to this person + session, so
    // `session-report` reinforces exactly what we served (never client atomIds).
    // Carries the resolved space (T5b) so a mid-session capture scopes to the repo.
    void appendSessionRetrieval(prisma, {
      workspaceId,
      userId,
      spaceId: resolvedSpaceId ?? undefined,
      // This surface is the CLI/IDE hook, which reads the git remote
      // itself and sends it, so it is the one place the repo is never
      // self-reported by a model. It is where per-repo coverage should read
      // highest, and a low number here means the hook stopped sending an origin.
      repoBindingId: resolvedRepoBindingId,
      sessionId,
      surface: CLI_HOOK_SURFACE,
      source: retrievalSource,
      atomIds: result.atomIds,
      // The `[#n]` the block just rendered. Without this the numbers the agent
      // read resolve to nothing on the way back.
      ordinals: result.ordinals,
      // Where each atom placed. Persists `selectionScores` as a rank so the
      // pooled prior does not read the always-on prefix as rank 1.
      ranks: deriveRetrievalRanks(
        result.selectionScores,
        result.atomIds.length
      ),
      // What this bundle was ranked on, on the non-empty path too: an atom
      // served and left uncited by an agent that was reading is a question
      // about the query.
      queryTokens: result.queryTokens,
      // What this bundle cost, measured on the exact string we emitted.
      // This is the largest bundle harbor sends and the only one that lands in
      // an agent's context without the agent asking for it, so it is the row the
      // cost stat is mostly made of.
      blockChars: result.chars + preferenceChars,
      // On the non-empty path too, and this is the case an
      // `atomIds.length === 0` heuristic would have missed entirely: a declined
      // turn still delivers its standing always-on block, so it arrives here
      // with atoms on it and was still refused ranked recall.
      suppressedReason: result.suppressedReason,
      rerankShadow: result.rerankShadow,
    });

    // The tiny windowed retrieval touch (+0.01), same as the bearer path.
    void kg
      .recordSuccessfulInjection({
        workspaceId,
        spaceId: resolvedSpaceId ?? undefined,
        atomIds: result.atomIds,
      })
      .catch(() => {});

    counter('kg.context.bundle', { state: 'served' });
    // This block IS the CLI agent's prompt, so people's names, emails and the
    // other identifiers `modelTransportMasker` covers must not leave in the
    // clear. The receipt is masked too, so the real name is not printed beside
    // the masked block.
    // Fails closed: a read of the workspace's people that throws is a 500, never an unmasked 200.
    const masker = await modelTransportMasker(workspaceId);
    // Composed before masking, never after: the note carries a Space name,
    // which is prose a person wrote and routinely carries a person's name.
    const scopeNote = await inferredScopeNote(
      prisma,
      workspaceId,
      resolvedSpaceId,
      resolutionSource
    );
    res.status(200).json({
      success: true,
      block: masker.text(
        withPreferences(
          besideBlock(withInferredScopeNote(result.block, scopeNote), howTos),
          preferences
        )
      ),
      chars: result.chars + preferenceChars,
      atomIds: result.atomIds,
      // The pull hook injects an anchored block without its token-overlap
      // filter: the anchor already says the rule is about this file. Absent
      // when nothing was anchored, so an older reader sees the shape it knows.
      ...(result.anchoredAtomIds && result.anchoredAtomIds.length > 0
        ? { anchoredAtomIds: result.anchoredAtomIds }
        : {}),
      receipt: masker.deep(buildBundleReceipt(result), RECEIPT_TEXT_FIELDS),
    });
  } catch (error: unknown) {
    logger.error('[context] session-bundle failed', {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    res
      .status(500)
      .json({ success: false, error: 'Failed to build session bundle' });
  }
};

/**
 * POST /context/session-report: close the loop. Reinforces the atoms
 * the server recorded as served to this `sessionId` (drain the session-retrieval
 * log → `reinforceFromSessionUsage`, +0.02, the same primitive free-chat close
 * uses). Server-authoritative: the client sends `{ sessionId }` only; any
 * `atomIds` in the body are ignored.
 *
 * Idempotent: the drain deletes on read, so a replayed report reinforces nothing
 * (`reinforced: 0`). This is what lets the next-session drain and the
 * best-effort `SessionEnd` report both fire without double-counting.
 *
 * Optionally carries `citedOrdinals: number[]`, the `[#n]` numbers the agent
 * said it applied (the bare-CLI hook scrapes them from the transcript). Still
 * no atomIds from the client: an ordinal resolves only against the rows this
 * same call just drained, so there is nothing to forge. Citations are recorded,
 * not acted on.
 *
 * Optionally carries `learningRefs: string[]`, the `lrn_` ids this session's
 * `record_learning` calls got back, scraped from the same transcript read. This
 * is the only place both ids are in one request: the client logs recall under
 * Claude Code's `session_id` while `record_learning` arrives over MCP keyed by
 * the transport.
 *
 * Optionally carries `mcpServed: [{ sessionKey, ordinals }]`: the `[#n]`
 * numbers the agent named in its final message that the hook's transcript
 * scrape attributed to a `harbor_get_knowledge` block, under the
 * `Mcp-Session-Id` that block printed as its `harbor-served:` line. Each key
 * resolves as `/context/citation` resolves an `applied:` list: against the
 * served rows the server wrote for that key and this token's user, so a key the
 * user never owned resolves to nothing. Still no atomIds from the client.
 *
 * Optionally carries `subagentServed: [{ agentId, ordinals, chars? }]`, one per
 * subagent this session's hook handed its blocks
 * to at `SubagentStart`. Each becomes a `SUBAGENT` served row, its ordinals
 * resolved against this session's own history and the row written pre-drained,
 * so it is counted as served and never reinforced twice.
 *
 * Optionally carries `noiseOrdinals: number[]` and
 * `wrongFlags: [{ ordinal, reason }]`, the `noise:` and `wrong:` parts of the
 * agent's `harbor-applied:` line. They resolve against the same rows as
 * `citedOrdinals` and are stored on the session's citation row; nothing acts
 * on them yet.
 */
export const postSessionReport = async (
  req: Request,
  res: Response
): Promise<void> => {
  const identity = await resolveMcpProxyIdentity(req, res);
  if (!identity) return; // resolveMcpProxyIdentity already wrote 401/403

  // `sessionId` + the optional `citedOrdinals` + the optional `learningRefs`.
  // We deliberately do not read any `atomIds` the caller might send -
  // reinforcement is driven purely by the server's served-set, and a citation
  // names a NUMBER we issued, not an atom. `learningRefs` are the same kind of
  // handle: ids the SERVER minted and handed back, so there is nothing to forge
  // beyond naming a chunk that is already in the caller's own workspace.
  const {
    sessionId,
    citedOrdinals,
    learningRefs,
    scraperSentinels,
    interim,
    mcpServed: rawMcpServed,
    subagentServed: rawSubagentServed,
    noiseOrdinals: rawNoiseOrdinals,
    wrongFlags: rawWrongFlags,
  } = (req.body ?? {}) as {
    sessionId?: unknown;
    citedOrdinals?: unknown;
    learningRefs?: unknown;
    scraperSentinels?: unknown;
    interim?: unknown;
    mcpServed?: unknown;
    subagentServed?: unknown;
    noiseOrdinals?: unknown;
    wrongFlags?: unknown;
  };
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
    res
      .status(400)
      .json({ success: false, error: 'sessionId must be a non-empty string' });
    return;
  }
  const cited = parseCitedOrdinals(citedOrdinals);
  // Null when the client sent no such field; a client that predates it looks
  // exactly like one whose agent cited no tool-served number.
  const mcpServed = parseMcpServedCitations(rawMcpServed);
  // The subagents this session handed its blocks to, from
  // disk, since the last report that landed. Null on a client that predates it.
  const subagentServed = parseSubagentServed(rawSubagentServed);
  // The `noise:` and `wrong:` parts of the agent's
  // `harbor-applied:` line. Absent on every client older than it.
  const noiseOrdinals = parseCitedOrdinals(rawNoiseOrdinals) ?? [];
  const wrongFlags = parseWrongFlags(rawWrongFlags) ?? [];

  // An interim report rides a turn boundary, not a close.
  //
  // Codex has no session-end event, so `providers/codex.ts` runs the report hook
  // on `Stop`, which fires every turn. Those calls do the reinforcement half of
  // the job (the drain is idempotent, so a mid-session drain is free) and carry
  // no `citedOrdinals`: the session is still running. The measurement is left
  // to the path that closes the books, the next session's drain.
  //
  // It changes one thing here, a counter. An absent `citedOrdinals` normally
  // trips `no_cited_field`, which detects clients that never send it. An interim
  // report says it is not the close, so counting it as a stale client would bury
  // the real signal under one row per Codex turn. Reinforcement, the bridge and
  // the drain run as for any other report.
  //
  // A current CLI sends a full report at the end of every turn, on every host,
  // because Claude Code cancels a SessionEnd hook past about 1.5 s. Those reports
  // are cumulative, and `recordSessionCitation` merges each into the session's
  // one `HOOK_SCRAPE` row (`MERGED_SURFACES`), so a turn-end report does not
  // re-count the session.
  const interimReport = interim === true;

  // Can this client see the sentinel we asked for?
  //
  // A `[]` means two things the wire cannot tell apart: the agent cited nothing
  // (a real zero, which the citation rate is made of), or this client scrapes
  // for a string the server does not send. A fabricated zero is worse than a
  // missing one, because it biases the metric while looking like data.
  //
  // Only the empty case is gated. A client that returned ordinals has proved it
  // can read the sentinel, so an old client's real citations still land and only
  // its ambiguous zeros are held back. The gate lifts as clients update.
  //
  // An absent declaration is trusted. Treating "didn't say" as "can't read it"
  // would withhold every zero from clients that predate the field, leaving
  // only citing sessions in the rate and biasing it up. So the gate fires only
  // on positive evidence: the client declared what it can read and the sentinel
  // we ask for is not on the list. The cost is that such an old client can
  // still file one fabricated zero.
  const declared = Array.isArray(scraperSentinels)
    ? scraperSentinels.filter((s): s is string => typeof s === 'string')
    : null;
  const clientSeesSentinel =
    declared === null ? true : declared.includes(HOOK_SENTINEL_NAME);

  const { workspaceId, userId } = identity;

  try {
    // Always userId-scoped: a person can only ever drain + reinforce their
    // OWN session's served-set. `atomIds` is what this call drained (empty on a
    // replay - that is the idempotency); `rows` is the session's WHOLE served-set
    // history, which is what an ordinal resolves against.
    const { atomIds, spaceId, rows } = await drainSessionReport(prisma, {
      workspaceId,
      userId,
      sessionId,
    });

    // Resolve BEFORE reinforcement so a slow manifest write can't leave the
    // citation unrecorded - and inside this call, so resolution cannot race the
    // `drainedAt` stamp the drain just wrote.
    let citedCount = 0;
    // The atoms the agent named, for the confidence update below.
    let citedAtomIds: readonly string[] = [];
    // The facts it called out of date, resolved, for 4a's pairs below.
    let flaggedWrong: readonly WrongFlag[] = [];
    // A report that drained nothing and cited nothing carries no new
    // information, so it must not write a row; otherwise a retried drain files
    // duplicate zeroes into the denominator. A replay that does carry citations
    // still writes: the agent may have cited since the last close.
    const carriesInformation =
      atomIds.length > 0 ||
      (cited?.length ?? 0) > 0 ||
      noiseOrdinals.length > 0 ||
      wrongFlags.length > 0;
    // An EMPTY report from a client that cannot prove it reads the
    // current sentinel is no information, and no information must stay absent.
    const trustworthyZero = (cited?.length ?? 0) > 0 || clientSeesSentinel;
    if (cited !== null && carriesInformation && trustworthyZero) {
      const resolved = await recordSessionCitation(prisma, {
        workspaceId,
        userId,
        spaceId,
        sessionId,
        surface: 'HOOK_SCRAPE',
        citedOrdinals: cited,
        noiseOrdinals,
        wrongFlags,
        rows,
      });
      citedCount = resolved?.citedAtomIds.length ?? 0;
      citedAtomIds = resolved?.citedAtomIds ?? [];
      flaggedWrong = resolved?.wrongFlags ?? [];
    } else if (cited !== null && !trustworthyZero && atomIds.length > 0) {
      // The new drop path: we drained (and deleted) a served set, and declined
      // the zero that came with it. Counted rather than silent - this
      // is the number that says how much of the denominator is being withheld
      // for client staleness, and it must fall to ~0 as the fleet upgrades.
      counter('kg.citation.dropped', {
        workspaceId,
        reason: 'client_sentinel_stale',
      });
    } else if (atomIds.length > 0 && interimReport) {
      // The turn-boundary case. Reinforcement happened; measurement is
      // deferred to the real close, which is a different fact from a leak and
      // gets a different name. It should track Codex turn volume - if it ever
      // dwarfs `kg.context.report`, the drain has stopped closing those sessions
      // and their citations are being lost rather than deferred.
      counter('kg.citation.deferred', {
        workspaceId,
        reason: 'interim_report',
      });
    } else if (atomIds.length > 0) {
      // A served set was drained and deleted, and the client sent no
      // `citedOrdinals`, so this session can never enter the denominator. That
      // is a denominator leak, not a no-op: the sessions it drops are the ones
      // whose client could not answer, which biases the rate up. This counter is
      // the detector for any client that does not send `citedOrdinals`.
      counter('kg.citation.dropped', { workspaceId, reason: 'no_cited_field' });
    }

    // The tool-served numbers, each under the
    // key its block printed. `recordSessionCitation` reads that key's rows
    // scoped to this token's user, so a forged or foreign key resolves to no
    // served set and writes nothing (counted there as `no_served_set`). Before
    // reinforcement for the same reason the hook's own citation is.
    let mcpCitedCount = 0;
    const mcpJoinKeys: string[] = [];
    for (const entry of mcpServed ?? []) {
      const resolved = await recordSessionCitation(prisma, {
        workspaceId,
        userId,
        sessionId: entry.sessionKey,
        surface: 'HOOK_SCRAPE',
        citedOrdinals: entry.ordinals,
      });
      if (resolved === null) continue;
      mcpCitedCount += resolved.citedAtomIds.length;
      mcpJoinKeys.push(entry.sessionKey);
      counter('kg.citation.mcp_served', {
        workspaceId,
        state: resolved.citedAtomIds.length > 0 ? 'cited' : 'unresolved',
      });
    }

    // One `SUBAGENT` row per subagent served, resolved against the same
    // history a citation resolves against, so an ordinal this session was never
    // issued names nothing. Pre-drained: the parent's rows carry the reinforcement.
    const subagentRows =
      subagentServed !== null && subagentServed.length > 0
        ? await recordSubagentServes(prisma, {
            workspaceId,
            userId,
            sessionId,
            spaceId,
            surface: CLI_HOOK_SURFACE,
            rows,
            serves: subagentServed,
          })
        : 0;

    // A workspace under `reinforcesOnUse` reinforces
    // only what the agent cited; every other workspace reinforces everything
    // the session was served, as before.
    const onUse = reinforcesOnUse(workspaceId);
    const reinforced = onUse ? citedAtomIds : atomIds;
    if (!onUse && atomIds.length > 0 && citationPromptShown(sessionId)) {
      // The shadow the trial is read against: on a session that was asked to
      // cite, how many of the reinforcements this close pays went to atoms
      // nobody named. Counted, never acted on.
      const named = new Set(citedAtomIds);
      const unnamed = atomIds.filter((id) => !named.has(id)).length;
      counter(
        'kg.reinforce.on_use_shadow',
        { state: 'kept' },
        atomIds.length - unnamed
      );
      counter('kg.reinforce.on_use_shadow', { state: 'withheld' }, unnamed);
    }
    if (reinforced.length > 0) {
      // `reinforceFromSessionUsage` is fully best-effort internally (never
      // throws), so a hiccup can't turn this into a misleading 500-after-drain.
      await serviceRegistry
        .getKnowledgeGraphService()
        .reinforceFromSessionUsage({
          workspaceId,
          ...(spaceId ? { spaceId } : {}),
          atomIds: [...reinforced],
        });
    }

    // Bind this session's captures to the id its recall was logged under.
    //
    // It runs on every report, including the ones that drained nothing. A
    // session that recorded a learning and was then killed reaches here through
    // the next session's drain with an empty served set, and its captures would
    // otherwise stay unattributable.
    //
    // Not gated on `carriesInformation` above: that gate stops a replayed drain
    // filing duplicate zeroes into the citation denominator. A bridge writes no
    // measurement row (it fills a NULL, once), so the gate would only lose the
    // stamp.
    const bridged = Array.isArray(learningRefs)
      ? await bridgeSessionCaptures(prisma, {
          workspaceId,
          sessionId,
          learningRefs: learningRefs.filter(
            (ref): ref is string => typeof ref === 'string'
          ),
        })
      : null;

    counter('kg.context.report', {
      state: atomIds.length > 0 ? 'reinforced' : 'noop',
    });
    res.status(200).json({
      success: true,
      reinforced: reinforced.length,
      cited: citedCount,
      // Present only when the client sent `mcpServed`, so an older client's
      // response shape is unchanged.
      ...(mcpServed !== null ? { mcpCited: mcpCitedCount } : {}),
      // Present only when the client sent `subagentServed`, for the same reason.
      ...(subagentServed !== null ? { subagentServes: subagentRows } : {}),
      // Echoed so a client - and the gate - can see what the bridge did with
      // what it sent. Absent when the caller sent no refs, which is a different
      // fact from "sent refs, bridged none".
      ...(bridged ? { bridged: bridged.stamped } : {}),
    });

    // Join this session now, rather than waiting for the nightly job.
    //
    // `citation_observations` is the source of every number on `/knowledge`.
    // This is the same join with the same idempotent upserts as the nightly
    // pass, which remains the backstop.
    //
    // It runs after `res.json` and is deliberately not awaited: a measurement
    // must never cost a serve, and the report's own work (drain, reinforce,
    // bridge) is already done and answered. A failure here only delays a
    // number, so it logs and stops.
    if (carriesInformation) {
      void collectCitationObservations(prisma, {
        session: { workspaceId, sessionId },
      }).catch((error: unknown) => {
        logger.warn('[context] session-end observation join failed', {
          workspaceId,
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    // A fact the agent called out of date is
    // disputed from the next prompt on. After the reply for the same reason as
    // the join above, and it never throws.
    if (flaggedWrong.length > 0) {
      void fileAgentWrongFlags(prisma, {
        workspaceId,
        userId,
        sessionId,
        flags: flaggedWrong,
      });
    }
    // The MCP sessions this report just labelled get the same join, under
    // their own keys: that is what makes each of them a session that "reported
    // back" on the page instead of one that never did.
    for (const mcpSessionKey of mcpJoinKeys) {
      void collectCitationObservations(prisma, {
        session: { workspaceId, sessionId: mcpSessionKey },
      }).catch((error: unknown) => {
        logger.warn('[context] session-end observation join failed', {
          workspaceId,
          sessionId: mcpSessionKey,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  } catch (error: unknown) {
    logger.error('[context] session-report failed', {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ success: false, error: 'Failed to report session' });
  }
};

/**
 * GET /context/loop-metrics: the four numbers `harbor doctor` prints.
 *
 * Same inline MCP-bearer auth as the two endpoints above, and the same reason:
 * the caller is a hook or a CLI holding a pasted workspace-scoped token, with no
 * cloud session and no CSRF cookie. `workspaceId` and `userId` come from the
 * claim only - a caller cannot ask about somebody else's loop.
 *
 * Query:
 *   - `originUrl` - optional; narrows to the space this repo is bound to, via
 *                    the same scope ladder recall itself uses. Unbound or absent
 *                    so workspace-wide, and the response says which by returning
 *                    `spaceId`.
 *   - `windowDays` - optional; defaults to 7, capped at 365.
 *
 * It returns PAIRS, never rates. See the service's header: a percentage with
 * no denominator is a number that cannot be disbelieved, which is the failure
 * the loop-quality spec is written against.
 */
export const getLoopMetrics = async (
  req: Request,
  res: Response
): Promise<void> => {
  const identity = await resolveMcpProxyIdentity(
    req,
    res,
    // A person checking, not the agent working: Get started's session step
    // counts this bump, and `doctor` is what it tells a stuck person to run.
    { countsAsUse: false }
  );
  if (!identity) return; // resolveMcpProxyIdentity already wrote 401/403

  const { workspaceId, userId } = identity;
  const originUrl =
    typeof req.query.originUrl === 'string' ? req.query.originUrl : undefined;
  const windowDaysRaw =
    typeof req.query.windowDays === 'string'
      ? Number.parseInt(req.query.windowDays, 10)
      : undefined;

  try {
    // Resolve scope through the SAME ladder recall uses. Deriving it any other
    // way here would mean `doctor` could report on a scope no recall ever ran
    // in - a measurement of something that does not happen.
    const scope = originUrl
      ? await resolveContextScope({
          workspaceId,
          userId,
          originUrl,
          access: 'read',
        })
      : { resolvedSpaceId: null };

    const [metrics, notInSpace] = await Promise.all([
      computeLoopMetrics({
        workspaceId,
        userId,
        spaceId: scope.resolvedSpaceId,
        ...(Number.isFinite(windowDaysRaw)
          ? { windowDays: windowDaysRaw }
          : {}),
      }),
      // TEAM_WEEK_ONE #1: `doctor` says which Space is off for this person.
      withheldSpaceName(workspaceId, scope),
    ]);

    res.status(200).json({
      success: true,
      data: { ...metrics, ...(notInSpace ? { notInSpace } : {}) },
    });
  } catch (error: unknown) {
    logger.error('[context] loop-metrics failed', {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    res
      .status(500)
      .json({ success: false, error: 'Failed to compute loop metrics' });
  }
};

/**
 * `POST /context/correction`. The prompt hook sends the
 * correction a person just typed with the agent's last answer; the server
 * answers at once and reads it after the response (`correction-rule.service`).
 *
 * 202 queued, 204 when the workspace has the setting off (the hook cannot know
 * and nothing is logged), 400 on a malformed body, 401/403 from the identity
 * resolver, 403 for a restricted client, 409 when the queue is full (or this
 * workspace holds its share of it). An absent `answer` is accepted for
 * older hooks; the read skips it. `knowledge.capture` at workspace level
 * is asserted here: the read ends in a capture on the caller's behalf, so the
 * caller must be someone who may capture.
 */
const CORRECTION_SAID_MAX = 4_000;
const CORRECTION_ANSWER_MAX = 8_000;
const CORRECTION_AGENT_MAX = 40;

export const postCorrection = async (
  req: Request,
  res: Response
): Promise<void> => {
  const identity = await resolveMcpProxyIdentity(req, res);
  if (!identity) return; // resolveMcpProxyIdentity already wrote 401/403
  // Security #106: LOCAL tokens only. Only Harbor's own prompt
  // hook posts here, and the read vouches for `said` as words the person
  // typed. A restricted client (a PUBLIC bearer) runs no hook and types
  // nothing for the person.
  if (identity.profile !== 'LOCAL') {
    res.status(403).json({
      success: false,
      error: 'This endpoint is not available to this MCP client',
    });
    return;
  }

  const { sessionId, originUrl, agent, said, answer } = (req.body ?? {}) as {
    sessionId?: unknown;
    originUrl?: unknown;
    agent?: unknown;
    said?: unknown;
    answer?: unknown;
  };
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    res
      .status(400)
      .json({ success: false, error: 'sessionId must be a non-empty string' });
    return;
  }
  if (typeof said !== 'string' || said.trim() === '') {
    res
      .status(400)
      .json({ success: false, error: 'said must be a non-empty string' });
    return;
  }
  if (said.length > CORRECTION_SAID_MAX) {
    res.status(400).json({
      success: false,
      error: `said must be at most ${CORRECTION_SAID_MAX} characters`,
    });
    return;
  }
  if (answer !== undefined && typeof answer !== 'string') {
    res.status(400).json({ success: false, error: 'answer must be a string' });
    return;
  }
  if (originUrl !== undefined && typeof originUrl !== 'string') {
    res
      .status(400)
      .json({ success: false, error: 'originUrl must be a string' });
    return;
  }

  const { workspaceId, userId } = identity;

  // No key for the model that reads corrections (the local edition runs
  // keyless by design): nothing to read with, so nothing is queued. The agent
  // still records a correction itself, as its MCP instructions tell it to.
  if (
    !isProviderAvailable(KG_CORRECTION_MODEL.provider) ||
    !(await learnsFromCorrections(workspaceId))
  ) {
    res.status(204).end();
    return;
  }

  const queued = queueCorrectionRead({
    workspaceId,
    userId,
    sessionId,
    originUrl: typeof originUrl === 'string' ? originUrl : undefined,
    agent:
      typeof agent === 'string'
        ? agent.slice(0, CORRECTION_AGENT_MAX)
        : undefined,
    said,
    answer:
      typeof answer === 'string' && answer.trim() !== ''
        ? answer.slice(-CORRECTION_ANSWER_MAX)
        : null,
  });
  if (queued === 'dropped') {
    res.status(409).json({
      success: false,
      error:
        'Harbor is reading too many corrections right now; this one was not read.',
    });
    return;
  }
  res.status(202).json({ success: true, queued: true });
};

/** One answer per person, Space and action, reused for `ACTION_RULES_TTL_MS`. */
const actionRulesCache = new Map<string, { at: number; rules: ActionRule[] }>();
const ACTION_RULES_CACHE_MAX = 500;

/** For tests: forget every cached answer. */
export function clearActionRulesCache(): void {
  actionRulesCache.clear();
}

/**
 * `GET /context/action-rules?action=<action>&originUrl=...` - the workspace's rules that govern
 * this action, for the CLI to show when an agent is about to take it.
 *
 * The CLI decides "this call
 * deploys / pushes / sends ..." on the machine and sends only the action's name: the command
 * itself never travels. The rules come BY LABEL (`actionGuardRules`), written once per rule by
 * the action-guard sweep, with no ranking that could drop one. Until a workspace's first
 * sweep, `spend` keeps its first design (a fixed-query recall and the "asks a person"
 * picker), so a deploy of this code changes nothing before the labels exist.
 *
 * Each rule carries its `mode` (`ask`, `never`, `step`) and the `names` it is about; the
 * machine keeps those whose names are in the call. The answer is cached per person, Space and
 * action, so a run of sessions costs one manifest read.
 */
export const getActionRules = async (
  req: Request,
  res: Response
): Promise<void> => {
  const identity = await resolveMcpProxyIdentity(req, res);
  if (!identity) return;
  const action = req.query.action;
  if (!isGuardedAction(action)) {
    res.status(400).json({
      success: false,
      error: `Unknown action. Send one of: ${GUARDED_ACTIONS.join(', ')}.`,
    });
    return;
  }
  const originUrl =
    typeof req.query.originUrl === 'string' ? req.query.originUrl : undefined;
  const { workspaceId, userId } = identity;
  try {
    const scope = await resolveContextScope({
      workspaceId,
      userId,
      originUrl,
      access: 'read',
    });
    const spaceId = scope.resolvedSpaceId ?? null;
    const key = `${workspaceId}:${userId}:${spaceId ?? '-'}:${action}`;
    const hit = actionRulesCache.get(key);
    if (hit && Date.now() - hit.at < ACTION_RULES_TTL_MS) {
      res.json({ success: true, data: hit.rules, cached: true });
      return;
    }

    const kg = serviceRegistry.getKnowledgeGraphService();
    const principal = await kg.resolveTransportPrincipal({
      userId,
      audience: 'model',
    });
    const byLabel = await kg.actionGuardRules({
      workspaceId,
      spaceId,
      principal,
      action,
    });
    let picked: ActionRule[] = byLabel.rules.map((r) => ({
      id: r.id,
      text: r.body,
      mode: r.mode,
      names: r.names,
    }));
    let via: 'label' | 'recall' = 'label';
    if (!byLabel.labelled && action === 'spend') {
      via = 'recall';
      const workspaceRow = await prisma.workspace.findUnique({
        where: { id: workspaceId },
        select: { contextCharBudget: true },
      });
      const result = await kg.buildContextForRun({
        workspaceId,
        spaceId,
        queryHint: ACTION_QUERIES.spend,
        charBudget: clampContextCharBudget(
          workspaceRow?.contextCharBudget ?? CONTEXT_DEFAULT_CHAR_BUDGET
        ),
        principal,
        maxAtoms: 8,
      });
      picked = pickActionRules(result.atoms ?? []);
    }
    // The rule text reaches the agent's model and the person's prompt, so it is masked like
    // every other model-bound string.
    const masker = await modelTransportMasker(workspaceId);
    const rules = masker.rows(picked, ['text']);

    if (actionRulesCache.size >= ACTION_RULES_CACHE_MAX)
      actionRulesCache.clear();
    actionRulesCache.set(key, { at: Date.now(), rules });
    logger.info('[context] action-rules', {
      workspaceId,
      action,
      spaceId,
      via,
      served: rules.map((r) => r.id),
    });
    res.json({ success: true, data: rules });
  } catch (error: unknown) {
    logger.error('[context] action-rules failed', {
      workspaceId,
      action,
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({
      success: false,
      error:
        'Harbor could not read the rules for this action. The command was not stopped.',
    });
  }
};

/** One fit answer per person, Space, action, rule set and command, reused for ten minutes. */
const actionFitCache = new Map<string, { at: number; ids: string[] }>();
const ACTION_FIT_CACHE_MAX = 500;
const ACTION_FIT_TTL_MS = 10 * 60 * 1000;
/** Both looks share this; the CLI gives up a little later and shows nothing. */
const ACTION_FIT_DEADLINE_MS = 2_500;

/** For tests: forget every cached fit answer. */
export function clearActionFitCache(): void {
  actionFitCache.clear();
}

/**
 * `POST /context/action-fit` with `{ action, command, cwd?, ruleIds, originUrl? }`: which of
 * the rules the machine is about to show apply to this exact call.
 *
 * The machine has the action's rules from
 * `GET /context/action-rules`; a label alone is often wrong for the call. Here a
 * model reads the call beside each rule (`fitActionRules`, two looks).
 *
 * The command travels here, and only here. The CLI redacts credentials and cuts it to
 * 2,000 characters first; names and emails are masked before the model sees it (the egress
 * rule). It is not stored: only its hash keys the cache, and the log names the rule ids.
 *
 * Only rules the caller may read, judged from the server's own text. The ids are matched
 * against `actionGuardRules` for the caller's Space; an id outside it is dropped, so a caller
 * cannot have any other text judged or echoed. A workspace with no labels yet (the `spend`
 * recall fallback) is not judged: its ids come back as sent.
 *
 * Answers `{ data: string[] }`, the ids that apply. On a model error or the deadline, a 503:
 * the machine shows nothing for this call and never stops it.
 */
export const postActionFit = async (
  req: Request,
  res: Response
): Promise<void> => {
  const identity = await resolveMcpProxyIdentity(req, res);
  if (!identity) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const { action, command, cwd, ruleIds, originUrl } = body;
  if (!isGuardedAction(action)) {
    res.status(400).json({
      success: false,
      error: `Unknown action. Send one of: ${GUARDED_ACTIONS.join(', ')}.`,
    });
    return;
  }
  if (
    typeof command !== 'string' ||
    command.trim() === '' ||
    !Array.isArray(ruleIds) ||
    !ruleIds.every((id) => typeof id === 'string')
  ) {
    res.status(400).json({
      success: false,
      error: 'Send the command as text and ruleIds as a list of rule ids.',
    });
    return;
  }
  const wanted = [...new Set(ruleIds as string[])].slice(
    0,
    ACTION_FIT_MAX_RULES
  );
  const call = command.slice(0, ACTION_FIT_COMMAND_CHARS);
  const { workspaceId, userId } = identity;
  try {
    const scope = await resolveContextScope({
      workspaceId,
      userId,
      originUrl: typeof originUrl === 'string' ? originUrl : undefined,
      access: 'read',
    });
    const spaceId = scope.resolvedSpaceId ?? null;
    const hash = createHash('sha256')
      .update(`${action}\n${wanted.join(',')}\n${call}`)
      .digest('hex')
      .slice(0, 32);
    const key = `${workspaceId}:${userId}:${spaceId ?? '-'}:${hash}`;
    const hit = actionFitCache.get(key);
    if (hit && Date.now() - hit.at < ACTION_FIT_TTL_MS) {
      res.json({ success: true, data: hit.ids, cached: true });
      return;
    }

    const kg = serviceRegistry.getKnowledgeGraphService();
    const principal = await kg.resolveTransportPrincipal({
      userId,
      audience: 'model',
    });
    const { rules, labelled } = await kg.actionGuardRules({
      workspaceId,
      spaceId,
      principal,
      action,
    });
    let ids: string[];
    if (!labelled) {
      ids = wanted;
    } else {
      const want = new Set(wanted);
      const candidates = rules.filter((r) => want.has(r.id));
      ids = await fitActionRules({
        action,
        command: call,
        cwd: typeof cwd === 'string' ? cwd.slice(0, 300) : undefined,
        rules: candidates.map((r) => ({ id: r.id, body: r.body })),
        pii: await workspacePii(workspaceId),
        meter: { workspaceId, userId, feature: 'kg_rerank' },
        signal: AbortSignal.timeout(ACTION_FIT_DEADLINE_MS),
      });
    }

    if (actionFitCache.size >= ACTION_FIT_CACHE_MAX) actionFitCache.clear();
    actionFitCache.set(key, { at: Date.now(), ids });
    logger.info('[context] action-fit', {
      workspaceId,
      action,
      spaceId,
      judged: labelled,
      sent: wanted.length,
      apply: ids,
    });
    res.json({ success: true, data: ids });
  } catch (error: unknown) {
    logger.warn('[context] action-fit failed', {
      workspaceId,
      action,
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(503).json({
      success: false,
      error:
        'Harbor could not check which rules fit this call, so it showed none. The command was not stopped.',
    });
  }
};
