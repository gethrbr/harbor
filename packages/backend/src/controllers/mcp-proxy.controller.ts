import { Request, Response } from 'express';

import {
  howToIndexForFirstSearch,
  serveHowToPage,
} from '@/controllers/how-to-proxy.controller';
import {
  CITATION_ORDINAL_UNNUMBERED,
  CITATION_PROMPT_TOOL,
  CITATION_PROMPT_TOOL_OR_FINAL,
  citationPromptWithServedKey,
} from '@/lib/constants/context-budget';
import { besideBlock } from '@/lib/how-to/how-to-text';
import {
  inferredScopeNote,
  withInferredScopeNote,
} from '@/lib/kg/inferred-scope-note';
import { modelTransportMasker } from '@/lib/kg/model-transport-mask';
import { deriveRetrievalRanks } from '@/lib/kg/retrieval-rank';
import { isTerminalAgentClient } from '@/lib/kg/surface-transport';
import {
  WIDEN_RECALL_FLOOR,
  searchWiderRecall,
  withWidenedScores,
} from '@/lib/kg/widen-recall';
import { isPlainClient, type McpProfile } from '@/lib/mcp/mcp-profile';
import { plainReply } from '@/lib/mcp/plain-reply';
import { EPISODIC_ATOM_TYPES } from '@/lib/types/knowledge-graph';
import {
  attributionSurface,
  type AttributionSurfaceInput,
} from '@/lib/utils/attribution-surface';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { counter, histogram } from '@/lib/utils/metrics.util';
// The source-ref parsers and access resolvers live in
// `services/source-ref.service.ts`, the only place that access check exists.
import { resolveMcpProxyIdentity } from '@/middleware/mcp-proxy-identity';
import { fileAgentWrongFlags } from '@/services/agent-wrong-flag.service';
import { resolveContextScope } from '@/services/context-scope-resolver';
import { editionPeople } from '@/services/edition-people';
import type { KnowledgeContextResult } from '@/services/knowledge-graph.service';
import { appendWiderRecall } from '@/services/knowledge-graph.service';
import {
  hostAgentForMcpClient,
  nativeRuleAtomIds,
} from '@/services/native-rules.service';
import {
  preferencesForServe,
  withPreferences,
} from '@/services/personal-preferences.service';
import { serviceRegistry } from '@/services/service-registry';
import {
  citationPromptShown,
  parseCitedOrdinals,
  parseWrongFlags,
  recordSessionCitation,
} from '@/services/session-citation.service';
import {
  appendSessionRetrieval,
  readSessionServedSet,
  sessionOrdinalAssigner,
} from '@/services/session-retrieval-log.service';

/**
 * The citation header a keyed `get_knowledge`
 * serve carries. A terminal agent with a hook (`claude-code`) is asked for the
 * final-message form as well and told which served set its numbers belong to,
 * so the hook's transcript scrape can file them under this key. An unkeyed
 * terminal serve gets the tool-only line, whichever arm `KG_CITATION_PROMPT`
 * forces: there is no served set for a key to name, so the key is never
 * printed alone.
 *
 * Every other client gets no line at all. It is not offered the `applied`
 * argument the line asks for (`offersAppliedArg` in the MCP server's
 * `lib/citation.ts`), because a plugin directory can refuse a tool input that
 * only measures us and a tool answer that asks for telemetry.
 *
 * A plain client gets no line either, whatever it calls itself: the client name is
 * its own word, so who minted the token is what we trust, and that is asked
 * first.
 */
function citationPromptFor(
  identity: AttributionSurfaceInput & {
    readonly profile: McpProfile;
    readonly provider?: string | null;
    readonly sessionKey: string | null;
  }
): string | undefined {
  if (isPlainClient(identity)) return undefined;
  if (!isTerminalAgentClient(attributionSurface(identity))) return undefined;
  if (identity.sessionKey === null) return CITATION_PROMPT_TOOL;
  return citationPromptWithServedKey(
    CITATION_PROMPT_TOOL_OR_FINAL,
    identity.sessionKey
  );
}

/**
 * The most ranked facts one `get_knowledge` serves; always-on directives do not
 * count. A guard rather than a cut: the 2,000-char budget normally keeps an MCP
 * serve at 5 or fewer, and this holds that line if the budget or the line
 * width changes.
 */
const MCP_MAX_RANKED_ATOMS = 5;

/**
 * How long a fact served to this session stays out of its next
 * `get_knowledge`. Time-bound, unlike the hook's no-repeat rule: the hook
 * learns of a compaction from its restore and lets what it took come back, and
 * an MCP session sends no such signal, so after the window a re-ask is
 * answered in full again.
 */
const MCP_RESEND_WINDOW_MS = 30 * 60 * 1000;

/** What one `get_knowledge` block may cost, ranked facts and title list alike. */
const MCP_CHAR_BUDGET = 2000;

/**
 * Full KG retrieval for MCP consumers. Resolves the space scope through the
 * shared ladder (explicit Space → origin binding → …), then runs BM25 (with
 * context) or top-K by confidence (session start) against the knowledge graph.
 */
export const getKnowledgeProxy = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const identity = await resolveMcpProxyIdentity(req, res);
    if (!identity) return;
    const { workspaceId, agentId, userId } = identity;

    // `harbor_get_knowledge` sends `spaceId` (a Space) or nothing and lets
    // `originUrl` resolve it.
    const { taskContext, spaceId, originUrl, howTo } = req.body as {
      taskContext?: string;
      spaceId?: string;
      originUrl?: string;
      /** A how-to's title: answer with that page, not a search. */
      howTo?: unknown;
    };

    logger.info('[mcp-proxy] getKnowledgeProxy START', {
      workspaceId,
      userId,
      agentId,
      taskContext: taskContext?.slice(0, 80),
      spaceId,
    });

    const kg = serviceRegistry.getKnowledgeGraphService();

    const hotCacheKey = userId
      ? `user_${userId}`
      : agentId
        ? `agent_${agentId}`
        : null;
    const hotCacheContent = hotCacheKey
      ? await kg.readHotCache(workspaceId, hotCacheKey)
      : null;

    logger.info('[mcp-proxy] getKnowledgeProxy: hotCache', {
      cacheKey: hotCacheKey,
      hasContent: !!hotCacheContent,
    });

    // ONE ladder, owned by `context-scope-resolver`: an explicit Space, then
    // the origin binding, is what scopes a recall.
    const { resolvedSpaceId, resolutionSource, resolvedRepoBindingId } =
      await resolveContextScope({
        workspaceId,
        userId,
        spaceId: typeof spaceId === 'string' ? spaceId : undefined,
        originUrl: typeof originUrl === 'string' ? originUrl : undefined,
        // THIS is the surface rung 1.5 exists for. `originUrl` above is an
        // optional TOOL ARGUMENT: the stdio bridge fills it from the git remote,
        // but over the remote HTTP transport every CLI/IDE agent reaches us
        // without one unless the model thought to pass it - measured 25 of 27
        // calls in prod. Without this flag those calls are answered by the two
        // repo-blind rungs, and a session in one repo is served (and files its
        // captures into) another repo's Space.
        adoptRecentRepo: true,
        access: 'read',
      });

    // Opened by title. Same identity, same Space ladder, same
    // session numbering and served row as the search below, so a page is
    // cited exactly like a fact; nothing else of the search runs.
    if (typeof howTo === 'string' && howTo.trim().length > 0) {
      await serveHowToPage(res, {
        identity,
        title: howTo.trim().slice(0, 200),
        resolvedSpaceId,
        resolvedRepoBindingId,
        citationPrompt: citationPromptShown(identity.sessionKey)
          ? citationPromptFor(identity)
          : undefined,
      });
      return;
    }

    const hasQuery = Boolean(taskContext && taskContext.trim());
    const resolvedPath = hasQuery
      ? resolvedSpaceId
        ? 'buildContextForRun'
        : 'buildContextForRun (no spaceId, workspace-only)'
      : 'getTopAtomsByConfidence (no context)';
    logger.info('[mcp-proxy] getKnowledgeProxy: scope resolution', {
      resolvedSpaceId,
      resolutionSource,
      path: resolvedPath,
    });

    let result: {
      block: string;
      chars: number;
      atomIds: string[];
      ordinals?: number[];
      /** Set by the query-driven branch; the contextless branch ran
       *  no query and so records none, which is the honest reading. */
      queryTokens?: string[];
      /** Same split: the ranked branch scores its atoms, the contextless
       *  `getTopAtomsByConfidence` branch ranks nothing and leaves this absent,
       *  which `deriveRetrievalRanks` turns into an empty `ranks` array. */
      selectionScores?: number[];
      /** Why the ranked half was declined. Same split again: only
       *  `buildContextForRun` runs the turn gate, so the contextless branch
       *  leaves this absent, which is correct: it declined nothing. */
      suppressedReason?: KnowledgeContextResult['suppressedReason'];
      rerankShadow?: KnowledgeContextResult['rerankShadow'];
      /** 3b - the scoped pass's own dispute read, reused by the widening. */
      openDisputes?: KnowledgeContextResult['openDisputes'];
    };

    // What this session was served in the window is left out of this answer and the widened pass below. Keyed sessions only, and
    // the query path only: the contextless branch ranks nothing to leave out.
    // A Claude Code session over stdio is keyed by its own session id
    // (`cli-session-bridge.ts`), so what its hook served counts too.
    //
    // On this door too: the rules a Claude Code agent already read from the
    // repo's own CLAUDE.md are left out, since the hook's skip does not reach
    // here. Only for a call that named its repo: a repo
    // adopted from a recent recall (`adoptRecentRepo`) is a guess, and a guess
    // must send more, never less.
    const namedOrigin =
      typeof originUrl === 'string' && originUrl.trim() !== ''
        ? originUrl
        : undefined;
    const [recentlyServed, nativeRules] = hasQuery
      ? await Promise.all([
          identity.sessionKey
            ? readSessionServedSet(prisma, {
                workspaceId,
                userId,
                sessionId: identity.sessionKey,
                servedAfter: Date.now() - MCP_RESEND_WINDOW_MS,
              }).then((set) => set.atomIds)
            : Promise.resolve([]),
          namedOrigin
            ? nativeRuleAtomIds(prisma, {
                workspaceId,
                agent: hostAgentForMcpClient(attributionSurface(identity)),
                repoBindingId: resolvedRepoBindingId,
                originUrl: namedOrigin,
              })
            : Promise.resolve([]),
        ])
      : [[], []];
    const agentAlreadyHas = [...new Set([...recentlyServed, ...nativeRules])];

    // The title list for an agent with no Harbor hook to carry
    // it (`howToIndexForFirstSearch`). Read before this call's own serve is
    // logged below, and not at all once the window above holds a serve.
    const howToListPending =
      hasQuery && identity.sessionKey && recentlyServed.length === 0
        ? howToIndexForFirstSearch({
            workspaceId,
            userId,
            sessionId: identity.sessionKey,
            spaceId: resolvedSpaceId,
            budget: MCP_CHAR_BUDGET,
            plain: isPlainClient(identity),
          })
        : Promise.resolve(null);

    // 2 of 17 prod calls hung past 300 s and
    // returned in seconds on retry, and nothing server-side timed either pass.
    const scopedStartedAt = Date.now();

    if (hasQuery) {
      // Query-driven on both branches. `spaceId` may be null (no space resolved);
      // buildContextForRun then ranks the workspace standing rules against the
      // query under the coverage floor.
      // So a query with no space surfaces relevant conventions or nothing,
      // never a confidence-ranked rule unrelated to the message.
      result = await kg.buildContextForRun({
        workspaceId,
        spaceId: resolvedSpaceId,
        queryHint: taskContext?.trim(),
        charBudget: MCP_CHAR_BUDGET,
        // Recall this user's own personal preferences.
        // The doc ACL for the asker.
        principal: await kg.resolveTransportPrincipal({
          userId,
          // MCP - bound for a context window.
          audience: 'model',
        }),
        // Number the served atoms `[#n]` so the agent
        // can name back which ones it applied. Keyed sessions only: the
        // served-set row below is what an ordinal resolves against, and it is
        // only keyed when a session key resolved. Numbering a bundle we never
        // log would hand the agent an address that resolves to nothing.
        //
        // A session has a key from the token's session claim or from the `Mcp-Session-Id`
        // the MCP server forwards, so Claude Code, Codex and Cursor sessions
        // are numbered. No key means no numbering.
        assignOrdinals: sessionOrdinalAssigner(prisma, {
          workspaceId,
          userId: identity.userId,
          sessionId: identity.sessionKey,
        }),
        // Ask for the citation, on the treatment half of sessions. TOOL
        // text: this caller has `harbor_*` tools, so `applied:[3,7]` rides a
        // call it already makes. No-ops without a session key (no assigner).
        // A terminal agent with a hook is also
        // asked for the final-message form, and told which served set its
        // numbers belong to, so the hook scrape files them under this key.
        citationPrompt: citationPromptShown(identity.sessionKey)
          ? citationPromptFor(identity)
          : undefined,
        maxRankedAtoms: MCP_MAX_RANKED_ATOMS,
        excludeAtomIds:
          agentAlreadyHas.length > 0 ? agentAlreadyHas : undefined,
      });
      if (!resolvedSpaceId && result.atomIds.length === 0) {
        counter('kg.inject.get_knowledge', { state: 'no_project_empty' });
      }
    } else {
      // A contextless session (no query). Surface standing rules
      // (convention / Fact) only - a high-confidence past task
      // or doc with no topic to match against is noise, not context.
      result = await kg.getTopAtomsByConfidence({
        workspaceId,
        spaceId: resolvedSpaceId,
        charBudget: MCP_CHAR_BUDGET,
        excludeTypes: [...EPISODIC_ATOM_TYPES],
        // Surface this user's preferences on the contextless path too.
      });
    }

    const scopedMs = Date.now() - scopedStartedAt;
    histogram('kg.context.bundle_ms', scopedMs, {
      surface: 'mcp',
      pass: 'scoped',
    });
    logger.info('[mcp-proxy] getKnowledgeProxy: result', {
      hasBlock: !!result.block,
      chars: result.chars,
      atomCount: result.atomIds.length,
      atomIds: result.atomIds,
      durationMs: scopedMs,
      queryChars: taskContext?.trim().length ?? 0,
    });

    // ── The widened pass ───────────────────────────
    //
    // Everything below reads `servedAtomIds` / `servedOrdinals` / `block`
    // rather than `result.*`, because from here on one serve may have come from
    // two retrieval passes and the served-set row has to describe BOTH. A second
    // row would double-count every per-serve measurement downstream, and an
    // ordinal only resolves against the row that carries it - so a widened atom
    // logged separately would render a `[#n]` the citation path cannot resolve.
    let block = result.block;
    let servedAtomIds = result.atomIds;
    let servedOrdinals = result.ordinals;
    let servedScores = result.selectionScores;
    let blockChars = result.chars;
    let widenedCount = 0;

    if (hasQuery && result.atomIds.length < WIDEN_RECALL_FLOOR) {
      const widenStartedAt = Date.now();
      try {
        const principal = await kg.resolveTransportPrincipal({
          userId,
          audience: 'model',
        });
        const spaceIds = await editionPeople().readableSpaceIds(userId, {
          workspaceId,
        });

        const { fresh, candidates } = await searchWiderRecall({
          kg,
          workspaceId,
          query: (taskContext ?? '').trim(),
          spaceIds,
          principal,
          alreadyServed: [...result.atomIds, ...agentAlreadyHas],
          openDisputes: result.openDisputes,
        });

        if (fresh.length > 0) {
          // The SAME assigner the scoped pass used, not a second call to
          // `assignSessionOrdinals`: it returns undefined when no session
          // resolved, which is the rule that keeps the server from handing an
          // agent a `[#n]` that resolves against no row. Numbering the widened
          // half by a different door is how that rule would come to have an
          // exception.
          const assigner = sessionOrdinalAssigner(prisma, {
            workspaceId,
            userId: identity.userId,
            sessionId: identity.sessionKey,
          });
          // The scoped half's numbers are
          // not in the served-set log yet, because this serve's one row is
          // written below, after both halves. Without them the assigner reads
          // the ledger the scoped pass read and hands the widened atoms the
          // scoped atoms' numbers, so one `[#n]` names two facts.
          const extraOrdinals = assigner
            ? await assigner(
                fresh.map((row) => row.id),
                { atomIds: result.atomIds, ordinals: result.ordinals ?? [] }
              )
            : fresh.map(() => CITATION_ORDINAL_UNNUMBERED);
          const ordinalById = new Map(
            fresh.map((row, i) => [row.id, extraOrdinals[i]])
          );

          block = appendWiderRecall(block, fresh, ordinalById);
          blockChars = block.length;
          servedAtomIds = [...result.atomIds, ...fresh.map((row) => row.id)];
          widenedCount = fresh.length;

          // `absent ≠ []` - the rule `deriveRetrievalRanks` states one file
          // over. A base half whose ordinals do not pair with its atoms carries
          // no usable pairing, and appending to it would attach one atom's number
          // to another's row. Log the serve unnumbered rather than mis-numbered.
          const baseOrdinals =
            result.atomIds.length === 0
              ? []
              : result.ordinals?.length === result.atomIds.length
                ? result.ordinals
                : undefined;
          servedOrdinals = baseOrdinals
            ? [...baseOrdinals, ...extraOrdinals]
            : undefined;

          servedScores = withWidenedScores(result, fresh.length);
        }

        const widenMs = Date.now() - widenStartedAt;
        histogram('kg.context.bundle_ms', widenMs, {
          surface: 'mcp',
          pass: 'widened',
        });
        logger.info('[mcp-proxy] getKnowledgeProxy: widened recall', {
          scopedAtoms: result.atomIds.length,
          spaceCount: spaceIds.length,
          candidates,
          served: widenedCount,
          durationMs: widenMs,
        });
      } catch (error) {
        // Swallowed on purpose, and this is the one place in this handler
        // where that is right. The widening is strictly additive: a recall that
        // already succeeded must not fail because an optional second pass did.
        logger.warn('[mcp-proxy] getKnowledgeProxy: widening failed', {
          error: error instanceof Error ? error.message : 'unknown',
        });
      }
    }

    const servedAtoms = servedAtomIds.length > 0;

    if (servedAtoms) {
      void kg
        .recordSuccessfulInjection({
          workspaceId,
          spaceId: resolvedSpaceId ?? undefined,
          atomIds: servedAtomIds,
        })
        .catch(() => {});
    }

    // The asker's own preferences ride this pull too, so
    // a client with no hooks (tool-only recall) still reads them. Counted in
    // the cost column below, because they are in the string it measures.
    // Under the hook's 2d rule, only the ones that share a
    // word with what was asked, at most three. The contextless call asks
    // nothing, so it gets none.
    const preferences = await preferencesForServe(identity, undefined, {
      prompt: taskContext?.trim() ?? '',
      originUrl: typeof originUrl === 'string' ? originUrl : undefined,
    });
    blockChars += preferences?.length ?? 0;
    const howToList = await howToListPending;
    blockChars += howToList?.length ?? 0;

    // Capture this mid-session retrieval so its atoms reach end-of-session
    // reinforcement, not just the weak touch above. Flag-gated inside the
    // service.
    //
    // Written even when `atomIds` is empty: a `get_knowledge` that found nothing
    // is the most informative empty bundle there is. `appendSessionRetrieval`
    // still no-ops when there is no query (the contextless branch).
    //
    // Written whether or not a session resolved: keyed and numbered when one
    // did, unkeyed and un-numbered when not. Unkeyed rows keep
    // `attributionCoverage` honest, since it needs a denominator.
    void appendSessionRetrieval(prisma, {
      workspaceId,
      userId: identity.userId,
      sessionId: identity.sessionKey,
      surface: attributionSurface(identity),
      // Scope rides the served path only, and the asymmetry is deliberate.
      // Carry the resolved Space so an MCP capture anchors to the repo scope
      // (mirrors the CLI session-bundle path). Putting scope on an empty row
      // would give `resolveSessionCaptureScope` a scope for sessions that
      // resolve none, silently moving a mid-session `record_learning` off the
      // workspace and onto this repo's space: a capture change made by a
      // measurement row, which the bearer path also refuses. These rows exist
      // to be counted, not to re-anchor writes.
      ...(servedAtoms ? { spaceId: resolvedSpaceId ?? undefined } : {}),
      // The repo rides both paths, the deliberate opposite of the line above
      // it. Scope is withheld there because `resolveSessionCaptureScope` reads
      // `spaceId`; nothing reads `repoBindingId` outside the fleet metrics, so
      // withholding it would buy no safety and would cost the denominator: an
      // empty serve on a repo is a recall that ran there, and the row is the
      // only evidence it did. If anything resolves capture scope from the repo
      // column, this line and the one above it must change together.
      repoBindingId: resolvedRepoBindingId,
      source: 'GET_KNOWLEDGE',
      atomIds: servedAtomIds,
      // The `[#n]` the block just rendered - the handle a citation resolves
      // against. Absent on the contextless `getTopAtomsByConfidence` branch,
      // which renders unnumbered.
      ordinals: servedOrdinals,
      // Where each atom placed, from the `selectionScores` this path
      // already computed. Empty on the contextless `getTopAtomsByConfidence`
      // branch, which ranks nothing.
      ranks: deriveRetrievalRanks(servedScores, servedAtomIds.length),
      // What was asked. On the empty branch this is the ENTIRE content
      // of the row, and the only reason it is worth writing.
      queryTokens: result.queryTokens,
      // WT - what the block cost the caller's context. `0` on the empty branch
      // is a measured zero, not a missing measurement.
      blockChars,
      // …and why the empty branch was empty, when it was on purpose. Same
      // argument as `queryTokens` one line up: on that branch this is most of
      // what the row is for.
      suppressedReason: result.suppressedReason,
      rerankShadow: result.rerankShadow,
    });

    const withMemory = hotCacheContent
      ? `## Agent Memory\n${hotCacheContent}\n\n${block}`
      : block;
    // Composed before masking, never after: the note carries a Space name.
    // The title list sits where the hook puts it: after the workspace's facts,
    // before the person's own preferences.
    // No note for a plain client: it has no repo to bind, and on an empty search
    // the note would be the whole reply, so "nothing matched" would never
    // reach anyone.
    const composedBlock = withPreferences(
      besideBlock(
        withInferredScopeNote(
          withMemory,
          isPlainClient(identity)
            ? null
            : await inferredScopeNote(
                prisma,
                workspaceId,
                resolvedSpaceId,
                resolutionSource
              )
        ),
        howToList
      ),
      preferences
    );
    const contextBlock = isPlainClient(identity)
      ? plainReply(composedBlock)
      : composedBlock;

    // A rendered block rather than rows, which makes this the easy shape: one
    // pass over the whole string, no field list to keep in step with a schema.
    const getKnowledgeMasker = await modelTransportMasker(workspaceId);

    res.json({
      success: true,
      context: getKnowledgeMasker.text(contextBlock),
      atomIds: servedAtomIds,
      chars: blockChars,
    });
  } catch (error) {
    logger.error('[mcp-proxy] getKnowledgeProxy failed', {
      error: error instanceof Error ? error.message : 'unknown',
    });
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Internal server error',
    });
  }
};

/**
 * POST /v1/mcp-proxy/context/citation: the MCP half of
 * the return leg.
 *
 * Body: `{ applied: number[], noise?: number[], wrong?: { ordinal, reason }[] }`
 * the `[#n]` ordinals the agent named on a `harbor_*` tool call it was
 * already making. Later work added the hook's other two answers
 * (4a): `noise` (did not need it) and `wrong` (out of date, with why), so an
 * agent with no hook can say them too. A `wrong` with a reason files a
 * disputed pair, as the hook's does. Nothing else: the session is the
 * MCP transport's own (`identity.sessionKey`), and an ordinal only resolves
 * against the server's own served-set rows for that session (by construction:
 * there is no atom id on the wire to filter).
 *
 * This is transport plumbing, not the dedicated citation TOOL the design rules out:
 * the agent never calls this, it rides a tool call it makes anyway. A tool the
 * model must remember to call has the worst possible compliance profile, and
 * the citation counts exist to find out whether we'd ever need one.
 *
 * Read-only - it must never drain. Unlike `/context/session-report` this
 * fires MID-session; draining the served-set here would delete the very rows the
 * close path reinforces from, turning a passive measurement into a silent
 * behavior change. It reads, resolves, and writes one `SessionCitation`.
 *
 * Always `204` on success (including "nothing resolved"): a citation must never
 * be able to fail the tool call carrying it.
 */
export const postContextCitation = async (
  req: Request,
  res: Response
): Promise<void> => {
  const identity = await resolveMcpProxyIdentity(req, res);
  if (!identity) return; // resolveMcpProxyIdentity already wrote 401/403

  const { applied, noise, wrong } = (req.body ?? {}) as {
    applied?: unknown;
    noise?: unknown;
    wrong?: unknown;
  };
  const cited = parseCitedOrdinals(applied);
  if (cited === null) {
    res
      .status(400)
      .json({ success: false, error: 'applied must be an array of numbers' });
    return;
  }
  const noiseOrdinals = parseCitedOrdinals(noise) ?? [];
  const wrongFlags = parseWrongFlags(wrong) ?? [];

  // Keyed sessions only. A caller with no resolvable session key (stdio, an
  // autonomous run, an MCP client that echoes no `Mcp-Session-Id`, or the bare
  // CLI whose token carries a jti that is not the Claude Code session_id its
  // recall was logged under) has no served set this could resolve against. The
  // CLI's citations ride the SessionEnd hook instead, which knows the right
  // session id. An ordinal resolved against the wrong session would invent a
  // citation, so this no-ops rather than guessing. `no_session_claim` counts
  // the genuinely unkeyed clients.
  if (!identity.sessionKey) {
    counter('kg.citation.dropped', {
      workspaceId: identity.workspaceId,
      reason: 'no_session_claim',
    });
    res.status(204).send();
    return;
  }

  // Awaited for back-pressure, but its failure can never surface: the service
  // is contractually non-throwing and this catch makes the endpoint independent
  // of that promise. A completed task must not 500 because the citation riding
  // it hit a dead database.
  try {
    const resolved = await recordSessionCitation(prisma, {
      workspaceId: identity.workspaceId,
      userId: identity.userId,
      sessionId: identity.sessionKey,
      // `SessionCitation.surface` is the citation MECHANISM ('MCP_TOOL' vs
      // 'HOOK_SCRAPE'), not the client. The client rides the served-set row's
      // own `surface` column, which is the one `attributionCoverage` splits on.
      surface: 'MCP_TOOL',
      citedOrdinals: cited,
      noiseOrdinals,
      wrongFlags,
    });
    // As `/context/session-report` does it: a fact the
    // agent called out of date is disputed from the next serve on. Not awaited,
    // and it never throws.
    if (resolved && resolved.wrongFlags.length > 0) {
      void fileAgentWrongFlags(prisma, {
        workspaceId: identity.workspaceId,
        userId: identity.userId,
        sessionId: identity.sessionKey,
        flags: resolved.wrongFlags,
      });
    }
  } catch (error: unknown) {
    counter('kg.citation.dropped', {
      workspaceId: identity.workspaceId,
      reason: 'endpoint_error',
    });
    logger.warn('[mcp-proxy] citation record threw (non-blocking)', {
      workspaceId: identity.workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  res.status(204).send();
};
