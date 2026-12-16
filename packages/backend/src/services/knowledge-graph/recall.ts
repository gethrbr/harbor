// The recall pipeline: from a prompt to the ranked context block an agent receives.

import { type PrismaClient } from '@prisma/client';

import { CITATION_ORDINAL_RESERVE } from '@/lib/constants/context-budget';
import { billedPersonOf, type RecallPrincipal } from '@/lib/kg/atom-acl';
import { KG_EMBEDDING_MODEL } from '@/lib/kg/embedding-model';
import {
  buildAdjacency,
  computeHubThreshold,
  expandFromSeeds,
} from '@/lib/kg/graph-adjacency';
import { type HelpKind } from '@/lib/kg/help-kind';
import {
  anchoredAtoms,
  factsNamingFile,
  lookupTermRegExp,
} from '@/lib/kg/path-anchors';
import { rankBy, reciprocalRankFusion } from '@/lib/kg/rank-fusion';
import {
  RERANK_MIN_BUDGET_MS,
  RERANK_RENDER_MARGIN_MS,
  RERANK_TIMEOUT_MS,
  RERANK_PAUSED,
  RERANK_TOP_N,
  rerankCandidates,
} from '@/lib/kg/rerank';
import { cardOf } from '@/lib/kg/rule-card';
import {
  assessTurnGate,
  isSemanticallySilentTurn,
  type TurnGateReason,
} from '@/lib/kg/turn-gate';
import { workspacePii } from '@/lib/kg/workspace-people';
import {
  KG_LIMITS,
  KG_TYPE_BUDGETS,
  PROSE_ATOM_TYPES,
  isLegacySkillAtom,
  SHORT_ATOM_TYPES,
  type AtomType,
  type Edge,
  type ManifestEntry,
  type DisputedRule,
  type OrdinalAssigner,
  isSeedAtom,
  hasInjectableContent,
  classifyTaskContext,
} from '@/lib/types/knowledge-graph';
import logger from '@/lib/utils/logger';
import { counter, histogram } from '@/lib/utils/metrics.util';

import { getCachedAtomSuppression } from '../citation-prior.service';
import {
  DEFAULT_BM25_CONFIG,
  MIN_INJECTION_COVERAGE,
  MIN_INJECTION_MATCHED_TERMS,
  SINGLE_TERM_RESIDUE_MAX_DF,
  KG_EXPAND_SEED_COUNT,
  KG_EXPAND_DECAY,
  KG_EXPAND_HUB_MIN,
  getExpandMaxPerSeed,
  getExpandMinSeedRelevance,
  isSemanticRetrievalEnabled,
  getRerankMode,
  getRerankAbstainBelow,
  getRerankGovernanceBand,
  getCosineFloor,
  getDistinctiveMaxDf,
  isRankFusionEnabled,
  getCosineReadFloor,
  getFusionListSize,
  getFusionSemanticWeight,
  isLocalGatedFusionEnabled,
  getLocalAgreementGate,
  getLocalFusedReadFloor,
  getMinDistinctiveMatches,
  getDistinctiveMaxDfRatio,
  getTopicTermMinDf,
  getDistinctiveSoloCoverage,
  getMidSessionMinAnswerableCoverage,
} from './config';
import type { BM25RetrievalConfig, RerankMode } from './config';
import { FILE_READ_QUERY } from './render';
import { buildInjectedAtomMeta } from './results';
import type { PrismaLike } from './storage';
import {
  sanitizeQueryHint,
  buildMiniSearchOptions,
  stripTrailingDigits,
  stemmedTokenize,
  computeQueryTermIdf,
  idfWeightedCoverage,
  stalenessFactor,
  confidenceFactor,
  rankingConfidence,
  governedScore,
  SUPPRESSED_READ_TOP,
  SUPPRESSED_KEEP_AT,
  atomSuppressionEnabled,
  defaultTokenize,
} from './text';
import type { KnowledgeContextResult, RerankShadowObservation } from './types';
import type { KnowledgeGraphService } from '../knowledge-graph.service';

/**
 * Build the pre-run KG context. Queries both workspace manifest
 * (conventions, `Fact` rows, memory-chunks) and space manifest
 * (tasks, docs, user-activity, run-outcomes) with dual scoring:
 *   - Short atoms (convention, `Fact`): category-match + confidence
 *   - Long atoms (everything else): BM25 + staleness
 * Applies scope filtering, cross-manifest edge injection, type-diversity
 * caps, and renders grouped output.
 */
export async function buildContextForRun(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    /**
     * `null` = no space resolved (a free chat in an unbound repo, or a
     * multi-access user with no disambiguating signal). The candidate pool is then
     * workspace atoms only (standing rules: convention, `Fact`, which are
     * rankable by query without a space); no episodic space atoms are loaded. The
     * relevance floor still arbitrates, so an off-topic or meta message injects
     * nothing instead of a topic-blind dump.
     */
    spaceId: string | null;
    queryHint?: string;
    charBudget: number;
    prisma?: PrismaLike;
    retrieval?: Partial<BM25RetrievalConfig>;
    /** Injectable uniform RNG for Thompson exploration; defaults to
     * `Math.random`. Only consumed when exploration draws an evidence-bearing
     * atom (so the eval, with empty-ledger fixtures, never touches it). */
    rng?: () => number;
    /*
     * There is no per-author filter in this chain: `evaluateScopeTags` reads a
     * surviving `scope:user:` tag as allow (see `scope-tags.ts`), so everything an atom
     * carries is workspace knowledge. Kept as a marker for readers asking "can
     * anyone else see my personal notes?"
     */
    /** Always-on rules - force-include in-scope standing directives (bypassing
     * the relevance floor) on this recall. Default true. The per-turn delta path
     * passes false so a standing rule lands ONCE on the first prompt and is not
     * re-injected on every topic shift. */
    includeAlwaysInject?: boolean;
    /**
     * Low-signal or relevance-suppressed turn (a bare "hi", an attachment-only prompt):
     * skip ranked recall and return only the in-scope always-on block, so a standing
     * directive reaches the model on turn 1 even when the prompt has no rankable signal.
     */
    relevanceSuppressed?: boolean;
    /**
     * Number the selected atoms so the agent can name them back (`[#7]` ... "applied
     * #7"). Build it with `sessionOrdinalAssigner(prisma, { workspaceId, userId,
     * sessionId })`.
     *
     * A callback rather than a `sessionId`: ordinals are allocated against the
     * served-set log, whose row the caller owns and writes. Passing the session in here
     * would mean moving session logging into the ranking service, or rendering the
     * block twice. Omitted, the block renders without ordinals. The returned `ordinals`
     * are only half the loop: a caller must also persist them.
     */
    assignOrdinals?: OrdinalAssigner;
    /**
     * The one-line instruction asking the agent to
     * name what it applied. Surface-specific (`CITATION_PROMPT_TOOL` /
     * `CITATION_PROMPT_HOOK`), because the two surfaces have different return
     * channels; the caller picks, and gates on `citationPromptShown(sessionId)`
     * so the A/B arm is recomputable at report time from the session id alone.
     *
     * Ignored unless the bundle actually renders numbers - a "name the numbers"
     * line above an unnumbered block is pure cost.
     */
    citationPrompt?: string;
    /**
     * Who this bundle is being built FOR. Required: the
     * injected block is read by a human through an agent, so it is a recall
     * surface like any other and must not carry a doc they cannot open.
     *
     */
    principal: RecallPrincipal;
    /**
     * Epoch ms by which the caller must have its answer. The reader is the one stage
     * that waits on a vendor, so it is the one stage that spends only what is left and
     * steps aside under `RERANK_MIN_BUDGET_MS`. Absent means the reader's own
     * `RERANK_TIMEOUT_MS` is the only cap, which is what MCP clients get.
     */
    deadlineAt?: number;
    /**
     * Serve no ranked atoms when the reader was due to judge them and could not (it
     * timed out, or the deadline left it no time). Only the always-on block ships. Set
     * by the CLI hook's prompt recall, where the unjudged fusion order was the junk.
     * The tool-context pull leaves it unset, because its short deadline skips the
     * reader by design. No effect unless the reader is `live` with an abstention bar,
     * so `KG_RERANK_MODE=off` still turns the whole stage off.
     */
    requireReaderVerdict?: boolean;
    /**
     * The reader's mode for this call, from `rerankModeForHookRecall`.
     * Absent reads `KG_RERANK_MODE`, which is what every other surface gets.
     */
    rerankMode?: RerankMode;
    /**
     * `never`: the query embed is not paid for; the semantic arm reads the
     * query-embed cache or stays empty, as on an embed outage. A model that runs
     * on this machine is free and still embeds. Set by the app's recall preview,
     * which asks on every pause in typing. Absent embeds as usual.
     */
    paidEmbed?: 'never';
    /**
     * Serve at most this many atoms, always-on first. Set only by the agent
     * API (`POST /context/agent/recall`), whose caller asks for a count. The
     * cap is applied to the final selection BEFORE render, so the block, the
     * ids and the `atoms` metadata all describe the same served set. Absent
     * leaves every other surface byte-identical.
     */
    maxAtoms?: number;
    /**
     * Serve at most this many ranked atoms; always-on directives do not count.
     * Set by the CLI hook's recalls, which push into every prompt with no
     * reader to drop what does not apply, so the count is what bounds the junk. Absent keeps `INJECTION_TOTAL_CAP`.
     */
    maxRankedAtoms?: number;
    /**
     * The turn before this prompt, for the reader only: it reads it to understand what
     * a follow-up refers to. Retrieval never sees it, and nothing here stores or logs
     * it. See `RerankOptions.conversation`. A thin prompt's turn is searched with
     * instead, and its caller sends it in `queryHint`, not here.
     */
    conversation?: string;
    /**
     * Atoms the agent already holds, either served
     * earlier in this session or read from the repo's own rules file at start.
     * They still rank, pass the gates and seed expansion, so the turn is judged
     * on the whole corpus as before; none of them is picked, so the ranked
     * slots go to what the agent has not seen. Set by the CLI hook's bundle
     * route.
     * Always-on selection ignores it: a standing rule a person pinned is the
     * strongest channel there is, and it lands once anyway.
     */
    excludeAtomIds?: readonly string[];
    /**
     * The repo-relative path (or `~/` path) of the file
     * the agent is touching, from the pull hook's `toolPath`. The rules anchored
     * to it (`lib/kg/path-anchors.ts`) enter the pool ahead of everything the
     * text search ranked, whether or not that search found them. Absent on a
     * prompt recall.
     */
    anchorPath?: string;
    /**
     * The identifier-grade names the agent just searched the repo for. When present the
     * candidate pool is only the atoms whose body contains one of them: no text
     * ranking, no semantic arm, so a lookup gets the exact answer or nothing. The usual
     * filters (already held, help kind, suppression) still apply.
     */
    lookupTerms?: readonly string[];
    /**
     * The tool pull asked (`session-toolcontext.mjs`), so the block renders
     * lean, as the act channel's does, and is priced as it renders. The hook
     * puts its own lead line above the block, and the session's prompt blocks
     * already carried the trust lead and the recall offer. Changes the wording
     * around the facts only, never which facts may be picked.
     */
    pull?: boolean;
    /**
     * The hook can take a file Read answered with only what
     * is tied to the file (`fileOnlyReads` on the request, CLI 0.6.10 on). An
     * older hook counts every empty answer toward its cold-start pause, which
     * then skips the next ten files, edits included, so it keeps the text pull.
     */
    fileOnlyReads?: boolean;
    /**
     * The hook asked for only what is tied to the file whatever the tool: an
     * edit after the turn's share of text-matched rules is answered as a Read is.
     */
    fileOnly?: boolean;
    /**
     * Help kinds that take none of the ranked slots.
     * Like `excludeAtomIds`, an atom of one of these kinds still ranks, gates
     * and seeds expansion; it is only never picked. The hook passes
     * `hookUnrankedHelpKinds()`; the MCP search passes nothing and still finds
     * them. Always-on selection ignores it, so a person can pin one.
     */
    unrankedHelpKinds?: ReadonlySet<HelpKind>;
  }
): Promise<KnowledgeContextResult> {
  const {
    workspaceId,
    spaceId,
    charBudget,
    prisma,
    queryHint: rawQueryHint,
    principal,
    assignOrdinals,
    deadlineAt,
    requireReaderVerdict = false,
    maxAtoms,
    maxRankedAtoms,
    conversation,
  } = args;
  const agentAlreadyHas = new Set(args.excludeAtomIds ?? []);
  // `maxAtoms` applied at every exit that renders atoms, not just the ranked
  // one: an always-on-only turn must honour the caller's count too.
  const capped = <T>(atoms: T[]): T[] =>
    maxAtoms === undefined ? atoms : atoms.slice(0, maxAtoms);
  // The prompt is meaningless without numbers to point at, so it lives or dies
  // with the assigner - one condition, the same one that drives the `[#n]`
  // prefix and the char reservation, so the three can never get out of step.
  const citationPrompt = assignOrdinals ? args.citationPrompt : undefined;
  // When this bundle will carry `[#n]` prefixes, charge
  // a FIXED width per line during selection. The selection loop needs each
  // line's width while it is still deciding which atoms make the bundle, but
  // ordinals are assigned to the selected set, which doesn't exist yet.
  // Charging the widest ordinal over-reserves by one char for single digits:
  // the bundle under-fills, never overruns.
  const ordinalReserve = assignOrdinals ? CITATION_ORDINAL_RESERVE : 0;
  // Query hygiene: strip scratch paths / path boilerplate BEFORE the hint
  // becomes the BM25 query and the chat-path taskTags. `rawQueryHint` is
  // kept solely to distinguish "caller sent no hint" (recency fallback OK)
  // from "hint was pure noise" (inject nothing).
  const queryHint = rawQueryHint ? sanitizeQueryHint(rawQueryHint) : undefined;
  // The terms BM25 scores, recorded so an empty or badly ranked bundle can be re-run
  // offline and classified. Seeded here, above the early returns, because the bundles
  // worth explaining are the ones that come back empty; re-derived once `query` is
  // final, since an issue-derived or recency-fallback query is what really ran.
  // `withQuery` reads the variable at call time, which keeps the two in step.
  let queryTokens = queryHint ? defaultTokenize(queryHint) : [];
  // The rerank verdict, seeded here for the same reason as `queryTokens`: `withQuery`
  // reads it at call time, so the three return sites below the rerank (legacy
  // fallback, no-hits, normal serve) all carry it without three copies of the same
  // spread. Return sites above the rerank leave it undefined, which is the honest
  // answer for a turn that never reached the stage.
  let rerankShadow: RerankShadowObservation | undefined;
  // What a shadow reader scored under the bar. Intersected with the served ids at
  // return, because selection decides what was served after the verdict.
  let rerankWouldDrop: ReadonlySet<string> | undefined;
  // Set once the disputes are read, so every return after that carries
  // the map and a widening in the same request reuses it.
  let openDisputes: Map<string, DisputedRule> | undefined;
  // A file Read that named nothing while the text search found facts.
  let fileNearby = false;
  const withQuery = (r: KnowledgeContextResult): KnowledgeContextResult => ({
    ...r,
    ...(fileNearby && r.atomIds.length === 0 ? { fileNearby: true } : {}),
    queryTokens,
    ...(openDisputes ? { openDisputes } : {}),
    ...(rerankShadow
      ? {
          rerankShadow: rerankWouldDrop
            ? {
                ...rerankShadow,
                dropped: r.atomIds.filter((id) => rerankWouldDrop?.has(id)),
              }
            : rerankShadow,
        }
      : {}),
  });
  // The turn gate. Asked here, above every early return and beside the tokens it
  // counts, because it is a question about the turn rather than any atom: is this a
  // person asking something, or the harness talking to itself? The relevance floors
  // downstream score candidates against a query and cannot answer it. It reads the
  // same `queryTokens` the row persists, and `rawQueryHint` rather than the
  // sanitized one, because `sanitizeQueryHint` strips the harness markers (`toolu_…`).
  const turnGate = assessTurnGate({
    text: rawQueryHint,
    tokens: queryTokens,
    hasQuery: Boolean(rawQueryHint?.trim()),
  });
  const retrieval: BM25RetrievalConfig = {
    ...DEFAULT_BM25_CONFIG,
    ...(args.retrieval ?? {}),
  };
  // Metric label coercion: `spaceId` may be null (no-space path).
  const spaceTag = spaceId ?? 'none';
  const startedAt = Date.now();

  logger.info('[kg] buildContextForRun START', {
    workspaceId,
    spaceId,
    queryHint: queryHint?.slice(0, 80),
    charBudget,
  });

  // Load both manifests in parallel. When no space resolved, skip the space
  // manifest: the candidate pool is workspace-only. Recall reads from PG (the
  // `*ForRecall` loaders), not the async object-store mirror, so an embedding backfill or write
  // is visible to the next recall with no DR lag.
  const [wsLoaded, projLoaded, disputes] = await Promise.all([
    this.loadWorkspaceManifestForRecall(workspaceId, principal).catch(
      () => null
    ),
    spaceId
      ? this.loadManifestForRecall(workspaceId, spaceId, principal).catch(
          () => null
        )
      : Promise.resolve(null),
    // Beside the load, not after it, so the mark costs no latency. A
    // failed read marks nothing and serves the rules as before.
    this.readOpenDisputes(
      workspaceId,
      principal,
      spaceId ? [spaceId] : []
    ).catch((error: unknown) => {
      logger.warn('[kg] open disputes read failed; serving unmarked', {
        workspaceId,
        error: error instanceof Error ? error.message : String(error),
      });
      return new Map<string, DisputedRule>();
    }),
  ]);
  openDisputes = disputes;
  // A copy per disputed atom: the snapshot's own entries are shared by every
  // recall for 30 minutes and must never carry one request's marks.
  const markDisputed = <T extends ManifestEntry>(atoms: T[]): T[] =>
    disputes.size === 0
      ? atoms
      : atoms.map((a) => {
          const disputed = disputes.get(a.id);
          return disputed ? { ...a, disputed } : a;
        });

  // Corpus hygiene: drop demo/sample/test atoms before they can enter
  // any candidate pool, so they never rank into a real run's injection.
  const wsAtoms = markDisputed(
    (wsLoaded?.manifest.atoms ?? []).filter((a) => !isSeedAtom(a))
  );
  const projAtoms = markDisputed(
    (projLoaded?.manifest.atoms ?? []).filter((a) => !isSeedAtom(a))
  );

  logger.info('[kg] Step 1: manifests loaded', {
    wsAtomCount: wsAtoms.length,
    projAtomCount: projAtoms.length,
    disputed: disputes.size,
    wsTypes: this.countByType(wsAtoms),
    projTypes: this.countByType(projAtoms),
  });

  if (wsAtoms.length === 0 && projAtoms.length === 0) {
    logger.info(
      '[kg] buildContextForRun → EMPTY (no atoms in either manifest)'
    );
    counter('kg.inject.calls', { spaceId: spaceTag, state: 'empty' });
    return withQuery({ block: '', chars: 0, atomIds: [] });
  }

  // Scope-filter the workspace atoms.
  const scopedWsAtoms = this.filterWorkspaceAtomsByScope(wsAtoms, {
    workspaceId,
    spaceId: spaceId ?? undefined,
  });

  logger.info('[kg] Step 1.5: scope filter', {
    before: wsAtoms.length,
    after: scopedWsAtoms.length,
    rejected: wsAtoms.length - scopedWsAtoms.length,
    scopeChain: { workspaceId, spaceId },
  });

  // Always-on rules: standing directives that force-inject in scope on every session,
  // bypassing the relevance floor below. `includeAlwaysInject` is false on the
  // per-turn delta path (they land once, on the first prompt). Isolation is already
  // applied: they went through `filterWorkspaceAtomsByScope` like every other atom.
  const includeAlwaysInject = args.includeAlwaysInject ?? true;
  /**
   * Is this a first recall, or an interruption of a conversation already in flight?
   * Derived rather than added to the wire, because a new field would need a CLI
   * release before a server fix could take effect.
   *
   * `includeAlwaysInject: false` means "not turn 1". Both mid-session surfaces set it
   * (the per-turn delta and the tool-context pull); the first-prompt read and the
   * post-compaction `restore` (which re-delivers the turn-1 bundle) omit it. That is
   * the partition this cut wants. It is a coupling: a future caller that sets the flag
   * false for another reason inherits the stricter bar, and should get an explicit
   * request field instead.
   */
  const midSessionRecall = args.includeAlwaysInject === false;
  const midSessionMinAnswerableCoverage = getMidSessionMinAnswerableCoverage();
  const alwaysOnAtoms = includeAlwaysInject
    ? this.selectAlwaysOnAtoms(scopedWsAtoms, ordinalReserve)
    : [];

  if (alwaysOnAtoms.length > 0) {
    logger.info('[kg] Step 1.6: always-on rules selected', {
      count: alwaysOnAtoms.length,
      ids: alwaysOnAtoms.map((a) => a.id),
    });
  }

  // A relevance-suppressed turn (low-signal prompt) injects the always-on block only,
  // with no ranked recall, so a bare "hi" on turn 1 still delivers a standing
  // directive. An empty always-on set means genuinely nothing (caller 204s). The turn
  // gate joins this branch rather than adding a second exit: both reach the same
  // verdict, and two exits would mean two renderers and two counters. It is a closure
  // because the semantic-silence cut, further down, shares it.
  const serveAlwaysOnOnly = async (
    gateState: TurnGateReason | 'low-signal',
    gated: boolean
  ): Promise<KnowledgeContextResult> => {
    if (alwaysOnAtoms.length === 0) {
      counter('kg.inject.calls', {
        spaceId: spaceTag,
        state: 'suppressed-empty',
      });
      logger.info('[kg] Step 5.5: ranked recall suppressed, nothing to serve', {
        reason: gateState,
        queryTerms: queryTokens.length,
      });
      return withQuery({
        block: '',
        chars: 0,
        atomIds: [],
        suppressedReason: gateState,
      });
    }
    counter('kg.inject.calls', {
      spaceId: spaceTag,
      state: 'always-on-only',
    });
    if (gated) {
      counter('kg.turn_gate.suppressed', {
        spaceId: spaceTag,
        reason: gateState,
      });
    }
    // The line the falsifier reads. Earlier gates were asserted this way
    // (against the server's own log rather than a replay), because a gate that
    // fires for a reason nobody can name is indistinguishable from a bug.
    logger.info('[kg] Step 5.5: ranked recall suppressed, always-on only', {
      reason: gateState,
      queryTerms: queryTokens.length,
      alwaysOn: alwaysOnAtoms.length,
    });
    // Carried on the NON-empty exit too, and that is the whole reason this
    // is a field rather than a `atomIds.length === 0` inference downstream. A
    // gated turn still delivers its standing always-on block, so this row goes
    // out with atoms on it and was still refused ranked recall.
    return withQuery({
      ...(await this.renderAlwaysOnOnly(
        capped(alwaysOnAtoms),
        assignOrdinals,
        citationPrompt
      )),
      suppressedReason: gateState,
    });
  };

  if (args.relevanceSuppressed || turnGate.suppressRanked) {
    return serveAlwaysOnOnly(
      turnGate.reason ?? 'low-signal',
      turnGate.suppressRanked
    );
  }

  // Always-on rules are standing policy delivered on the first prompt. Keep every
  // always-on atom out of the ranked candidate pool, not just the ones prepended, so
  // a per-turn delta (includeAlwaysInject:false) never re-surfaces one mid-session.
  // On turn 1 the prepend re-adds the selected set. The content floor below drops
  // atoms with no body: they cannot inform the model or be cited, so they only waste
  // a slot. See `hasInjectableContent`.
  const rankableWsAtoms = scopedWsAtoms.filter(
    (a) => a.alwaysInject !== true && hasInjectableContent(a)
  );

  // Split into short and long atoms, and build the query.
  const shortAtoms = rankableWsAtoms.filter((a) =>
    (SHORT_ATOM_TYPES as readonly string[]).includes(a.type)
  );
  const longWsAtoms = rankableWsAtoms.filter(
    (a) => !(SHORT_ATOM_TYPES as readonly string[]).includes(a.type)
  );
  const longAtoms: ManifestEntry[] = [
    ...longWsAtoms,
    // Content floor, space side - the `"Doc · Untitled"` rows came from
    // here (empty docs ingested verbatim from the editor).
    ...projAtoms.filter((a) => !a.reverted && hasInjectableContent(a)),
  ].filter((a) => !isLegacySkillAtom(a));

  let query = queryHint ?? '';
  let taskTags: string[] = [];
  if (queryHint) {
    taskTags = defaultTokenize(queryHint)
      .map((t) => this.normalizeTag(t))
      .filter(Boolean);
  }
  // `query` is settled as a real query here: the caller's hint.
  // Recorded before the recency fallback below on purpose: those tags
  // are a substitute for the absence of a query, so recording them would file a
  // row reading "we were asked about X and served nothing" when nobody asked
  // about X, and that row would land in the very sample that gets classified.
  queryTokens = defaultTokenize(query);

  // Recency-tag fallback only when the caller sent no hint at all (the hint-less
  // prepare-task flow). A hint that sanitized to '' was pure noise (e.g. a screenshot
  // temp path); fabricating a query from recent atoms' tags would inject context the
  // message never asked for.
  if (!query.trim() && !rawQueryHint?.trim()) {
    const allLive = [...rankableWsAtoms, ...projAtoms].filter(
      (a) => !a.reverted
    );
    query = allLive
      .slice()
      .sort(
        (a, b) =>
          new Date(b.lastAccessedAt).getTime() -
          new Date(a.lastAccessedAt).getTime()
      )
      .slice(0, 5)
      .flatMap((a) => a.tags)
      .join(' ');
  }

  // Derive the read-side task-class (work-type × area) from the resolved
  // query, so ranking can condition `trust` on situational win-rate. Cheap +
  // deterministic; harmless when the outcome-ranking flag is off (ignored).
  const taskClass = classifyTaskContext({ query });
  // The exploration RNG (defaults to Math.random; injectable for tests).
  const rng = args.rng ?? Math.random;

  // Semantic retrieval config, resolved once per
  // recall (call-time env read; default ON, `=false` forces the lexical
  // baseline for the eval A/B / kill-switch).
  // The rules the semantic arm compares: prose atoms with a current-model vector. Their
  // count sizes the cosine bars (`kgDefaultCosineBarFor`).
  const rulesCompared = [...shortAtoms, ...longAtoms].filter(
    (a) =>
      !a.reverted &&
      (PROSE_ATOM_TYPES as readonly string[]).includes(a.type) &&
      Array.isArray(a.embedding) &&
      a.embedding.length > 0 &&
      a.embeddingModel === KG_EMBEDDING_MODEL
  ).length;
  const cosineFloor = getCosineFloor(rulesCompared);
  const distinctiveMaxDf = getDistinctiveMaxDf();
  // Migration gate: the two-arm path only engages once the corpus is embedded (at
  // least one prose atom carries a current-model vector). An un-embedded brain (before
  // the backfill runs, or a unit-test corpus with no vectors) falls through to the
  // lexical path. On an embedded brain a query-embed outage still degrades to silence
  // (the exact-distinctive arm), because the corpus-embedded check is independent of
  // the per-turn query embed.
  const corpusIsEmbedded = rulesCompared > 0;
  // A lookup never runs the embedding arm. The term is the whole
  // relevance test, and the arm would cost the pull's 800 ms deadline.
  const lookupMode = (args.lookupTerms?.length ?? 0) > 0;
  // A file read does not take the text pull either: it answers with what is tied to
  // the file, so a ranking of its text would be thrown away. An Edit or a Write keeps
  // the text pull, since most useful topic matches came from edits and writes. Only
  // for a hook that asked for it (`fileOnlyReads`): an older one pauses on empty
  // answers.
  // An edit is answered the same way once the hook has had its share of
  // text-matched rules for the turn (`fileOnly`).
  const filePull =
    args.pull === true &&
    !lookupMode &&
    (args.fileOnly === true ||
      (args.fileOnlyReads === true &&
        FILE_READ_QUERY.test(rawQueryHint ?? '')));
  const semanticEnabled =
    !lookupMode &&
    !filePull &&
    isSemanticRetrievalEnabled() &&
    !!query.trim() &&
    corpusIsEmbedded;
  // When fusing, the semantic arm is READ at the low backstop so
  // its ORDERING survives on a short turn; the 0.40 floor keeps its exact
  // meaning on the non-fusion path. The search paths read at the same bar
  // (`getCosineReadFloor`), so the two cannot drift apart again.
  const rankFusionEnabled = semanticEnabled && isRankFusionEnabled();
  // Local gated fusion (`isLocalGatedFusionEnabled`): the arm is read low so an
  // answered turn can rank every rule it reaches; a turn the bar does not open keeps
  // today's read bar (`fusedReadBar`, applied where the arm inputs are built).
  const gatedFusion = rankFusionEnabled && isLocalGatedFusionEnabled();
  const fusedReadBar = rankFusionEnabled
    ? getCosineReadFloor(rulesCompared)
    : cosineFloor;
  const semanticReadFloor = gatedFusion
    ? Math.min(getLocalFusedReadFloor(), fusedReadBar)
    : fusedReadBar;

  logger.info('[kg] Step 2: split & query', {
    shortAtomCount: shortAtoms.length,
    longAtomCount: longAtoms.length,
    query: query.slice(0, 120),
    taskTags,
    taskClass,
  });

  // Score short atoms (category match plus confidence).
  const shortCandidates = this.scoreByTagOverlap(
    shortAtoms,
    taskTags,
    taskClass,
    rng
  );

  logger.info('[kg] Step 3: short atom scoring', {
    candidates: shortCandidates.length,
    top3: shortCandidates.slice(0, 3).map((c) => ({
      id: c.entry.id,
      type: c.entry.type,
      score: Math.round(c.score * 1000) / 1000,
      body: c.entry.body.slice(0, 60),
    })),
  });

  // Density-robust relevance floor. Tokenize the candidate corpus once and compute
  // per-query-term IDF, so the coverage gate below credits matches on rare terms
  // (safari/401) over common-term noise. Doc terms include the atom's content tags and
  // query terms include `taskTags`, so label-matched atoms earn coverage credit and
  // the floor applies to every short-atom signal path (tag overlap, category match,
  // BM25).
  const contentTagsOf = (a: { tags: string[] }): string[] =>
    a.tags
      .filter((t) => !t.startsWith('scope:'))
      .map((t) => stripTrailingDigits(t));
  const queryTerms = [
    ...new Set([
      ...stemmedTokenize(query),
      ...taskTags.map((t) => stripTrailingDigits(t)),
    ]),
  ];
  const corpusDocTerms = new Map<string, Set<string>>();
  for (const a of [...longAtoms, ...shortAtoms]) {
    if (!corpusDocTerms.has(a.id)) {
      corpusDocTerms.set(
        a.id,
        new Set([...stemmedTokenize(a.body), ...contentTagsOf(a)])
      );
    }
  }
  // Document frequency, computed ONCE and shared by the residue guard, the
  // distinctive filter and coverage, so they cannot disagree about what
  // "rare" means.
  const dfByTerm = new Map<string, number>();
  for (const term of queryTerms) {
    let df = 0;
    for (const docTerms of corpusDocTerms.values()) {
      if (docTerms.has(term)) df += 1;
    }
    dfByTerm.set(term, df);
  }
  /**
   * The query terms the corpus could POSSIBLY match. A `df = 0` term is
   * unmatchable by construction, so it cannot corroborate anything and cannot
   * discriminate between two atoms.
   */
  const inCorpusQueryTerms = queryTerms.filter(
    (t) => (dfByTerm.get(t) ?? 0) > 0
  );
  const corpusSize = corpusDocTerms.size || 1;
  const distinctiveMaxDfRatio = getDistinctiveMaxDfRatio();
  const idfByTerm = computeQueryTermIdf(
    [...corpusDocTerms.values()],
    queryTerms
  );
  const docTermsFor = (entry: ManifestEntry): Set<string> =>
    corpusDocTerms.get(entry.id) ??
    new Set([...stemmedTokenize(entry.body), ...contentTagsOf(entry)]);
  /**
   * The relevance floor: weighted over every query term, so a query that mostly
   * missed the corpus scores low. Do not remove the `df = 0` terms from this one:
   * they are what makes "some unrelated widget question" read as 0.13 rather than 1.0.
   */
  const coverageFor = (entry: ManifestEntry): number =>
    idfWeightedCoverage(queryTerms, idfByTerm, docTermsFor(entry));
  /**
   * The same coverage over only the answerable part of the query.
   *
   * `computeQueryTermIdf` gives a `df = 0` term the largest idf in the query, so an
   * unmatchable word takes the biggest share of the denominator. That is right for
   * "is this query about our corpus at all" (above) and wrong for "did this atom carry
   * what the query asked about", which is what the single-distinctive-match escape
   * hatch asks. Example: in "how do we handle prisma", `handl` is in no atom and
   * would hold coverage under the solo bar, vetoing a Prisma convention; over the
   * answerable half (`prisma` alone) it scores 1.0. Fails closed on an empty term
   * list, which `idfWeightedCoverage` would score a vacuous 1.
   */
  const answerableCoverageFor = (entry: ManifestEntry): number =>
    inCorpusQueryTerms.length === 0
      ? 0
      : idfWeightedCoverage(inCorpusQueryTerms, idfByTerm, docTermsFor(entry));
  // Composite gate: the ratio floor alone lets a single in-corpus
  // common stem clear it on short chatter queries ("backend is working
  // with nodemon" → `work` matched "demo of WORKING software"; "main
  // tree" → `tree` matched a React-DOM testing gotcha). Require
  // min(MIN_INJECTION_MATCHED_TERMS, queryTerms.length) distinct matches:
  // one-word queries pass on their single match, everything else needs two.
  const requiredMatches = Math.min(
    MIN_INJECTION_MATCHED_TERMS,
    Math.max(1, queryTerms.length)
  );
  /**
   * Topic terms, the one case where a single match is evidence.
   *
   * The composite gate demands two matched terms because a single-term dominance
   * escape would let a 2-word residue ("main tree") put `tree` over the bar and
   * inject an unrelated atom. Coverage cannot tell the cases apart; corpus support
   * can. `tree` is a hapax matched once by accident. `prisma` sits in a meaningful
   * cluster of documents while still being far from generic. Bounded on both sides:
   *   - below `KG_TOPIC_TERM_MIN_DF`: a coincidence, still needs corroboration;
   *   - above `distinctiveMaxDfRatio`: corpus-generic, no signal (`run`, `build`).
   */
  const topicTermMinDf = getTopicTermMinDf();
  const topicQueryTerms = new Set<string>(
    inCorpusQueryTerms.filter((t) => {
      const df = dfByTerm.get(t) ?? 0;
      return df >= topicTermMinDf && df / corpusSize <= distinctiveMaxDfRatio;
    })
  );
  // A single generic query term is chatter, not a lookup: block injection when the
  // lone term is corpus-generic (df > SINGLE_TERM_RESIDUE_MAX_DF). Rarity, not raw
  // message length, is the discriminator: a bare "oauth" lookup is rare and still
  // recalls, while "so lets fix" leaves `fix`, which stays silent. It counts the raw
  // query terms, not the in-corpus ones, so "handle prisma" is not a one-word message.
  const singleTermResidueBlocked = ((): boolean => {
    if (queryTerms.length !== 1) return false;
    return (dfByTerm.get(queryTerms[0]) ?? 0) > SINGLE_TERM_RESIDUE_MAX_DF;
  })();
  const passesCoverageFloor = (entry: ManifestEntry): boolean => {
    if (singleTermResidueBlocked) return false;
    // No shared vocabulary at all, so silence, explicitly. See the note on
    // `inCorpusQueryTerms`: an empty term list makes coverage vacuously 1.
    if (inCorpusQueryTerms.length === 0) return false;
    const cov = coverageFor(entry);
    if (cov < MIN_INJECTION_COVERAGE) return false;
    /**
     * Mid-session, carrying a MINORITY of the query is not enough.
     * Applied to every admission on this path and not only to the solo escape
     * hatch below, because the turn that motivated it cleared `requiredMatches`
     * honestly: *"we must be stricter with the injection and not throwing
     * useless junk into the session"* matched `inject` + `session`, two real
     * terms, and the atom still carried a minority of what the sentence was
     * about. `getMidSessionMinAnswerableCoverage`.
     */
    if (
      midSessionRecall &&
      midSessionMinAnswerableCoverage > 0 &&
      answerableCoverageFor(entry) <= midSessionMinAnswerableCoverage
    ) {
      return false;
    }
    const docTerms = docTermsFor(entry);
    let matched = 0;
    let matchedTopicTerm = false;
    for (const term of inCorpusQueryTerms) {
      if (!docTerms.has(term)) continue;
      matched += 1;
      if (topicQueryTerms.has(term)) matchedTopicTerm = true;
      if (matched >= requiredMatches) return true;
    }
    // One matched TOPIC term stands on its own. See `topicQueryTerms`:
    // this is the narrow band where the corpus is demonstrably about the word,
    // and it is the difference between "handle prisma" (recall) and "main
    // tree" (silence), which nothing else here can tell apart.
    return matched > 0 && matchedTopicTerm;
  };

  // The exact-distinctive lexical arm. Only distinctive query terms (corpus df <=
  // `distinctiveMaxDf`) fire it, so identifiers and rare symptom terms (safari/401,
  // task keys, file paths) count while generic tokens (new/create/files/app) cannot.
  // It degrades to silence on a generic turn when the semantic arm is empty.
  // Distinctiveness is a share of the corpus, not a document count; the absolute
  // count is kept as the small-corpus floor.
  const distinctiveQueryTerms = new Set<string>(
    inCorpusQueryTerms.filter((t) => {
      const df = dfByTerm.get(t) ?? 0;
      return df <= distinctiveMaxDf || df / corpusSize <= distinctiveMaxDfRatio;
    })
  );
  // `KG_DEBUG_RANK=1` - the per-TERM admission facts. Every gate below is a
  // function of `df` against a corpus that changes size, so the query's terms
  // are what decides whether an atom can be admitted at all.
  if (process.env.KG_DEBUG_RANK === '1') {
    logger.info('[kg] 🔬 query terms', {
      corpusSize,
      distinctiveMaxDf,
      distinctiveMaxDfRatio,
      topicTermMinDf,
      requiredMatches,
      terms: queryTerms.map((t) => {
        const df = dfByTerm.get(t) ?? 0;
        return {
          t,
          df,
          share: Math.round((df / corpusSize) * 1000) / 1000,
          idf: Math.round((idfByTerm.get(t) ?? 0) * 1000) / 1000,
          topic: topicQueryTerms.has(t),
          distinctive:
            df > 0 &&
            (df <= distinctiveMaxDf ||
              df / corpusSize <= distinctiveMaxDfRatio),
        };
      }),
    });
  }
  // Corroboration. Counting rather than short-circuiting on the first
  // hit matters: `df = 1` marks a term as rare, not as *meant*, and
  // one rare stem shared by accident (`repli` ← the word "replies") is enough
  // to serve a stale atom on a prompt with no topical content.
  const minDistinctiveMatches = getMinDistinctiveMatches();
  const distinctiveSoloCoverage = getDistinctiveSoloCoverage();
  const countDistinctiveMatches = (entry: ManifestEntry): number => {
    if (distinctiveQueryTerms.size === 0) return 0;
    const dt = docTermsFor(entry);
    let matched = 0;
    for (const term of distinctiveQueryTerms) if (dt.has(term)) matched += 1;
    return matched;
  };
  const matchesDistinctiveTerms = (entry: ManifestEntry): boolean => {
    const matched = countDistinctiveMatches(entry);
    if (matched === 0) return false;
    if (matched >= minDistinctiveMatches) return true;
    // A single distinctive match survives only by carrying the query. A bare deliberate
    // lookup ("zustand") matches nearly all of the query's answerable idf mass; an
    // accidental homonym inside a long prompt cannot. Measured over the answerable
    // half, because a word the corpus has never seen is not evidence against a match.
    // Strictly greater, with a majority default (0.5): half the query is not
    // corroboration, so `lets continue` (exactly 0.5 on two equal-weight terms) fails.
    return answerableCoverageFor(entry) > distinctiveSoloCoverage;
  };

  // The semantic arm (cosine >= floor over prose atoms with a current-model vector).
  // Computed once here and consumed by the two-arm override below. Empty when
  // semantic retrieval is off or on an embed outage, in which case the turn rides the
  // exact-distinctive arm only.
  let semanticCosine = new Map<string, number>();
  /** Best cosine any atom reached for this turn (floor ignored) - the turn
   *  gate's feature, and 0 when the semantic arm never ran. */
  let semanticMaxCosine = 0;
  /** Did the semantic arm actually compare anything? See `SemanticArmResult`. */
  let semanticScored = false;
  if (semanticEnabled) {
    const prosePool = [...shortAtoms, ...longAtoms].filter(
      (a) =>
        !a.reverted && (PROSE_ATOM_TYPES as readonly string[]).includes(a.type)
    );
    const semanticArm = await this.computeSemanticCosines(
      query,
      prosePool,
      semanticReadFloor,
      workspaceId,
      {
        deadlineAt,
        billedTo: billedPersonOf(principal),
        ...(args.paidEmbed ? { paidEmbed: args.paidEmbed } : {}),
      }
    );
    semanticCosine = semanticArm.cosines;
    semanticMaxCosine = semanticArm.maxCosine;
    semanticScored = semanticArm.scored;
    logger.info('[kg] semantic arm', {
      prosePool: prosePool.length,
      aboveFloor: semanticCosine.size,
      maxCosine: Math.round(semanticMaxCosine * 1000) / 1000,
      floor: semanticReadFloor,
      fusion: rankFusionEnabled,
      distinctiveTerms: distinctiveQueryTerms.size,
      // The two halves of this stage's cost, separated: `embedMs` is a network
      // round trip no task size changes, `cosineMs` is in-process CPU that one does.
      embedMs: semanticArm.embedMs,
      cosineMs: semanticArm.cosineMs,
    });

    // The semantic-silence cut. The corpus was compared against this turn and nothing
    // came close, so serve the standing directives and stop. It has to be asked here
    // rather than beside the other cuts, and the position is the cost: the manifests
    // are loaded and the query embedded before we decide to say nothing. That is
    // unavoidable because the feature is the corpus comparison, and it is why the cheap
    // structural cut stays where it is. `MIN_TURN_MAX_COSINE` carries the measurement.
    if (
      isSemanticallySilentTurn({
        scored: semanticScored,
        maxCosine: semanticMaxCosine,
      })
    ) {
      return serveAlwaysOnOnly('no-semantic-signal', true);
    }
    // `KG_DEBUG_RANK=1`: where the cosine distribution actually sits for
    // this query. `aboveFloor: 0` cannot tell "the corpus has nothing about
    // this" from "every match landed just under the bar", and those call for
    // opposite fixes. Run with `KG_COSINE_FLOOR=0` to read the raw shape.
    if (process.env.KG_DEBUG_RANK === '1') {
      const cosines = [...semanticCosine.values()].sort((a, b) => b - a);
      const mean =
        cosines.reduce((s, c) => s + c, 0) / Math.max(1, cosines.length);
      const sd = Math.sqrt(
        cosines.reduce((s, c) => s + (c - mean) ** 2, 0) /
          Math.max(1, cosines.length)
      );
      const r3 = (n: number): number => Math.round(n * 1000) / 1000;
      logger.info('[kg] 🔬 cosine distribution', {
        queryTerms: queryTerms.length,
        scored: cosines.length,
        mean: r3(mean),
        sd: r3(sd),
        median: r3(cosines[Math.floor(cosines.length / 2)] ?? 0),
        // How far the best match stands out from this query's OWN pool. A
        // length-invariant quantity, unlike the absolute cosine it replaces.
        topZ: sd > 0 ? r3(((cosines[0] ?? 0) - mean) / sd) : 0,
        max: r3(cosines[0] ?? 0),
        top10: cosines.slice(0, 10).map((c) => Math.round(c * 1000) / 1000),
        atOrAbove: {
          '0.30': cosines.filter((c) => c >= 0.3).length,
          '0.35': cosines.filter((c) => c >= 0.35).length,
          '0.40': cosines.filter((c) => c >= 0.4).length,
          '0.45': cosines.filter((c) => c >= 0.45).length,
        },
      });
    }
  }

  // BM25 scoring on all atoms (long and short indexed together).
  //
  // `relevance` is the pre-governance arm score (`max(cosine, coverage)`) that let
  // this atom into the room, carried alongside the governed score so expansion can
  // ask whether the atom earned the right to seed without re-deriving it. Absent on
  // the BM25-only path, which has no comparable quantity.
  type Scored = {
    entry: ManifestEntry;
    score: number;
    relevance?: number;
  };
  let longCandidates: Scored[] = [];
  const shortBm25Scores = new Map<string, number>();
  // Gated fusion: the turn is answered when its best rule clears the bar, and then the
  // keyword ranking takes every BM25 hit, not only those past the coverage floor.
  let gateOpen = gatedFusion && semanticMaxCosine >= cosineFloor;
  const openBm25Scores = new Map<string, number>();
  /** The keyword ranking's best hits, best first: the agreement gate reads them. */
  const bm25TopIds: string[] = [];

  if (query.trim() && (longAtoms.length > 0 || shortAtoms.length > 0)) {
    const mergedIndex = this.getOrBuildMergedIndex(
      workspaceId,
      spaceId,
      wsLoaded,
      projLoaded,
      principal
    );
    const rawHits = mergedIndex.search(
      query,
      buildMiniSearchOptions(retrieval)
    );

    const longById = new Map(longAtoms.map((a) => [a.id, a]));
    const shortById = new Map(
      shortAtoms.map((a) => [a.id, a as ManifestEntry])
    );
    const cutoff = 50;
    for (const hit of rawHits.slice(0, cutoff)) {
      const hitId = hit.id as string;
      const rawScore = hit.score as number;
      openBm25Scores.set(hitId, rawScore);
      bm25TopIds.push(hitId);
      const longEntry = longById.get(hitId);
      if (longEntry) {
        if (longEntry.reverted || longEntry.confidence < 0.3) continue;
        // Density-robust relevance floor. A weak BM25 hit (an off-topic
        // query sharing only a few common terms) would otherwise survive and,
        // after per-pool normalization below, be promoted to score 1.0 and
        // injected. IDF-weighted coverage is corpus-size-invariant (unlike a
        // raw BM25 floor) AND credits rare-term matches (unlike plain
        // coverage). See MIN_INJECTION_COVERAGE.
        if (!passesCoverageFloor(longEntry)) continue;
        const staleness = stalenessFactor(longEntry);
        // Fold the atom's quality into the long-atom score so
        // reinforcement/decay and earned outcome trust reorder results
        // (gently: relevance still leads). `rankingConfidence` returns the
        // outcome-trust lower bound, or a Thompson draw, when the atom has
        // evidence + the flags are on, else `confidence` verbatim.
        longCandidates.push({
          entry: longEntry,
          score:
            rawScore *
            staleness *
            confidenceFactor(rankingConfidence(longEntry, taskClass, rng)),
        });
        continue;
      }
      const shortEntry = shortById.get(hitId);
      if (shortEntry && !shortEntry.reverted && shortEntry.confidence >= 0.3) {
        // Same coverage floor for the short-atom BM25 bonus. The tag- and
        // category-match signals (computed elsewhere) are unaffected.
        if (!passesCoverageFloor(shortEntry)) continue;
        const staleness = stalenessFactor(shortEntry);
        shortBm25Scores.set(hitId, rawScore * staleness);
      }
    }
    longCandidates.sort((a, b) => b.score - a.score);
  }

  logger.info('[kg] Step 4: BM25 scoring', {
    longCandidates: longCandidates.length,
    shortBm25Hits: shortBm25Scores.size,
    top5Long: longCandidates.slice(0, 5).map((c) => ({
      id: c.entry.id,
      type: c.entry.type,
      score: Math.round(c.score * 1000) / 1000,
      body: c.entry.body.slice(0, 60),
    })),
  });

  // Cross-manifest edge injection.
  let virtualEdges: Map<string, Edge[]> = this.computeCrossManifestEdges(
    shortCandidates.map((c) => c.entry),
    longCandidates.map((c) => c.entry)
  );

  logger.info('[kg] Step 4.5: cross-manifest edges', {
    virtualEdgeCount: virtualEdges.size,
    bridgedAtoms: [...virtualEdges.entries()].map(([id, edges]) => ({
      id,
      connections: edges.length,
    })),
  });

  // Merge both pools with a quality floor for short atoms. A short atom passes if it
  // has any positive signal: tag overlap (score > 0.3 fallback baseline), a BM25 body
  // match, or a category match with the query. Without the floor, 0.3-fallback
  // conventions fill budget slots with noise.
  const maxShort = shortCandidates.reduce((m, c) => Math.max(m, c.score), 0);
  const maxLong = longCandidates.reduce((m, c) => Math.max(m, c.score), 0);
  const maxShortBm25 =
    shortBm25Scores.size > 0 ? Math.max(...shortBm25Scores.values()) : 0;

  const queryCatSet = new Set(query.trim() ? this.classifyQuery(query) : []);

  // Quality floor: only include short atoms with positive signal. Merging off-topic
  // baseline conventions would fabricate context for nonsense queries (any prompt
  // would get the same top-baseline conventions). When the graph is genuinely cold
  // the right answer is empty, not invented.
  const shortMerged: Scored[] = [];
  for (const c of shortCandidates) {
    const hasTagOverlap = c.score > 0.3 * c.entry.confidence;
    const hasBm25Hit = shortBm25Scores.has(c.entry.id);
    const contentTags = c.entry.tags.filter((t) => !t.startsWith('scope:'));
    const hasCategoryMatch =
      queryCatSet.size > 0 && contentTags.some((t) => queryCatSet.has(t));
    if (!(hasTagOverlap || hasBm25Hit || hasCategoryMatch)) continue;

    // Gate the tag-overlap-only path with the IDF-coverage floor: a single common-stem
    // overlap ("demo", "messag") would otherwise inject an off-topic convention. Tags
    // count toward coverage (see corpusDocTerms), so a label-matched atom still passes.
    // BM25 entries are floored upstream. Category match stays exempt: it is a curated
    // intent-class signal, not raw token overlap, and a "dropdown menu" query needs it
    // to reach a Radix atom whose body stems barely overlap.
    const tagOverlapIsOnlySignal =
      hasTagOverlap && !hasBm25Hit && !hasCategoryMatch;
    if (tagOverlapIsOnlySignal && query.trim() && !passesCoverageFloor(c.entry))
      continue;

    const normalizedTag = maxShort > 0 ? c.score / maxShort : 0;
    const bm25Raw = shortBm25Scores.get(c.entry.id);
    let score = normalizedTag;
    if (bm25Raw !== undefined && maxShortBm25 > 0) {
      score = Math.max(normalizedTag, bm25Raw / maxShortBm25);
    }
    if (hasCategoryMatch) {
      score *= 1.5;
    }
    // Relevance-led ordering. The tag-overlap score is binary (any
    // overlap → 1.0×confidence×staleness), so ordering among passing short
    // atoms was confidence-led, not relevance-led. Scale by IDF-weighted
    // coverage (2× spread) so the atom matching the query's distinctive
    // mass outranks a marginal-but-confident one when budget is tight.
    if (query.trim()) {
      score *= 0.5 + 0.5 * Math.min(1, coverageFor(c.entry));
    }
    shortMerged.push({ entry: c.entry, score });
  }

  let allCandidates: Scored[] = [
    ...shortMerged,
    ...longCandidates.map((c) => ({
      entry: c.entry,
      score: maxLong > 0 ? c.score / maxLong : 0,
    })),
  ];
  /**
   * Atoms that entered the pool through graph expansion rather than through a gate.
   * Read after selection so a bundle made entirely of expansion can be refused (see
   * the guard after selection).
   */
  const expansionIds = new Set<string>();

  // The agreement gate: a turn the bar left shut is still answered when the keyword
  // ranking's best hits include a rule the semantic arm also reads near the bar
  // (`getLocalAgreementGate`).
  const agreement = gatedFusion && !gateOpen ? getLocalAgreementGate() : null;
  if (agreement) {
    gateOpen = bm25TopIds
      .slice(0, agreement.topHits)
      .some(
        (id) => (semanticCosine.get(id) ?? 0) >= cosineFloor - agreement.below
      );
  }

  // Two-arm override. When semantic retrieval is on, replace the BM25-derived
  // candidate set with the union of the semantic arm (cosine >= floor) and the
  // exact-distinctive lexical arm. It is a clean override, not interleaved with the
  // BM25 tuning, so the flag-off path is untouched and the [0,1] semantic scores are
  // not crushed by BM25-scale per-pool normalization. Both arms still flow through
  // the same pipeline below.
  if (semanticEnabled) {
    const twoArm: Scored[] = [];
    /**
     * `KG_DEBUG_RANK=1` - the per-arm decomposition, off by default.
     *
     * A wrong bundle raises one question: what did this atom score on each
     * arm, and what beat it. Without this the arms have to be rebuilt by
     * hand from a `top5` line. The components are right here; logging them
     * costs a flag.
     */
    const debugRank = process.env.KG_DEBUG_RANK === '1';
    const debugRows: Array<{
      id: string;
      type: string;
      cos: number;
      lex: number;
      bm25: number;
      score: number;
      body: string;
    }> = [];
    /**
     * Each atom's arm inputs, collected once. Fusion ranks the arms independently, so
     * it cannot fold `max(cos, coverage)` when reading them: the two orderings would
     * be gone by the time anything could compare them.
     *
     * `bm25` mixes two scales on purpose: `shortBm25Scores` is `raw × staleness` and a
     * long candidate's is `raw × staleness × confidenceFactor`. It only orders the
     * lexical arm against itself, never across arms.
     */
    const longBm25ById = new Map(
      longCandidates.map((c) => [c.entry.id, c.score])
    );
    const armInputs: Array<{
      entry: ManifestEntry;
      cos: number;
      lexScore: number;
      bm25: number;
      /**
       * `staleness × confidenceFactor(rankingConfidence)`, sampled ONCE.
       * `rankingConfidence` can be a Thompson DRAW, so re-deriving it per
       * use would score the same atom differently in two places in one turn.
       */
      gov: number;
    }> = [];
    for (const entry of [...shortAtoms, ...longAtoms]) {
      if (entry.reverted || entry.confidence < 0.3) continue;
      const readCos = semanticCosine.get(entry.id) ?? 0; // ≥ read floor, else 0
      // Gated fusion reads the arm low; a turn the bar did not open keeps today's bar.
      const cos =
        gatedFusion && !gateOpen && readCos < fusedReadBar ? 0 : readCos;
      const lexicalDistinctive =
        passesCoverageFloor(entry) && matchesDistinctiveTerms(entry);
      const lexScore = lexicalDistinctive ? Math.min(1, coverageFor(entry)) : 0;
      const bm25 = gateOpen
        ? (openBm25Scores.get(entry.id) ?? 0)
        : (shortBm25Scores.get(entry.id) ?? longBm25ById.get(entry.id) ?? 0);
      // On an answered gated-fusion turn a keyword hit alone is enough to be ranked.
      const relevance = Math.max(
        cos,
        lexScore,
        gateOpen && bm25 > 0 ? 1e-6 : 0
      );
      if (debugRank && (relevance > 0 || bm25 > 0))
        debugRows.push({
          id: entry.id,
          type: entry.type,
          cos: Math.round(cos * 1000) / 1000,
          lex: Math.round(lexScore * 1000) / 1000,
          bm25: Math.round(bm25 * 1000) / 1000,
          // Filled from the REAL candidate list below, once it exists. A
          // decomposition that prints a score the ranker did not use is worse
          // than none - it reads as evidence.
          score: 0,
          body: entry.body.slice(0, 70).replace(/\s+/g, ' '),
        });
      if (relevance <= 0) continue; // neither arm cleared → drop (silence)
      armInputs.push({
        entry,
        cos,
        lexScore,
        bm25,
        gov: governedScore(entry, 1, taskClass, rng),
      });
    }

    // Fuse the two arms by RANK. Each nominates at most
    // `KG_FUSION_LIST_SIZE`; an atom absent from a list is not penalised,
    // which is what lets a convention the lexical arm cannot see (it shares
    // no distinctive term) win on the semantic ordering alone.
    const listSize = getFusionListSize();
    // Governance is applied inside each arm's ordering, not on top of the fused score:
    // RRF is flat while `staleness × confidenceFactor` spans several times its range,
    // so multiplying would make governance the primary sort key. Ranking each arm by
    // `armScore × gov` keeps decay and trust load-bearing. The semantic arm is read at
    // the lower fusion bar, but only turns that already had lexical signal get the
    // widened band `[min, floor)`; atoms at or above the original floor enter as usual.
    const hasLexicalAnchor = armInputs.some((a) => a.lexScore > 0);
    const semanticRanked = rankFusionEnabled
      ? rankBy(
          armInputs.filter(
            (a) =>
              a.cos > 0 &&
              (gateOpen || hasLexicalAnchor || a.cos >= cosineFloor)
          ),
          (a) => a.entry.id,
          (a) => a.cos * a.gov
        ).slice(0, listSize)
      : [];

    // Nothing from the semantic arm means nothing to fuse, so the non-fusion path runs
    // untouched. Fusing a single list would only re-order it by the lexical arm's BM25
    // instead of coverage, which churns bundles on turns fusion has nothing to say
    // about (a different order packs differently inside the char budget). Falling
    // through keeps the off/on diff meaning one thing: what the semantic arm added.
    if (rankFusionEnabled && semanticRanked.length > 0) {
      // The lexical arm nominates by BM25 where the BM25 stage scored it. Coverage
      // saturates (a dozen atoms routinely share one value), so ordering by it hands the
      // position to a tie-break rather than a signal. Atoms the BM25 cutoff never reached
      // fall back to coverage and sort behind every BM25-scored one. Keeping this
      // ordering fixed is what lets the fusion weight be tuned on its own: never tune one
      // KG relevance knob alone.
      // On an answered gated-fusion turn every BM25 hit is nominated and the two arms
      // weigh the same (`isLocalGatedFusionEnabled` carries the measurement).
      const lexicalRanked = rankBy(
        armInputs.filter((a) => a.lexScore > 0 || (gateOpen && a.bm25 > 0)),
        (a) => a.entry.id,
        (a) => (a.bm25 > 0 ? a.bm25 : a.lexScore) * a.gov
      ).slice(0, listSize);
      const fused = reciprocalRankFusion([
        {
          ids: semanticRanked,
          weight: gateOpen ? 1 : getFusionSemanticWeight(),
        },
        { ids: lexicalRanked },
      ]);
      const inputById = new Map(armInputs.map((a) => [a.entry.id, a]));
      for (const [id, fusedScore] of fused) {
        const input = inputById.get(id);
        if (!input) continue;
        twoArm.push({
          entry: input.entry,
          // Already governed - see the comment on `semanticRanked`.
          score: fusedScore,
          // `relevance` keeps its arm-native meaning. The expansion seed bar reads it
          // (`KG_EXPAND_MIN_SEED_RELEVANCE`), and feeding it a fused score would silently
          // re-tune a knob nobody asked to move.
          relevance: Math.max(input.cos, input.lexScore),
        });
      }
    } else {
      for (const input of armInputs) {
        // Re-apply the original floor. `armInputs` was built against the widened read
        // floor, so without this clamp an atom in `[min, floor)` would reach the bundle
        // through the non-fusion path, which fusion declined to admit it through. A no-op
        // when the flag is off, because the read floor and the floor are then the same.
        const cos = input.cos >= cosineFloor ? input.cos : 0;
        const relevance = Math.max(cos, input.lexScore);
        if (relevance <= 0) continue;
        // The shared moat ranking layer. Same
        // `relevance × staleness × confidenceFactor(rankingConfidence)` as
        // before, single-sourced in `governedScore` so Engine B matches.
        twoArm.push({
          entry: input.entry,
          score: governedScore(input.entry, relevance, taskClass, rng),
          relevance,
        });
      }
    }
    twoArm.sort((a, b) => b.score - a.score);
    allCandidates = twoArm;
    const isShort = (e: ManifestEntry): boolean =>
      (SHORT_ATOM_TYPES as readonly string[]).includes(e.type);
    virtualEdges = this.computeCrossManifestEdges(
      twoArm.filter((c) => isShort(c.entry)).map((c) => c.entry),
      twoArm.filter((c) => !isShort(c.entry)).map((c) => c.entry)
    );
    if (debugRank) {
      const shipped = new Map(twoArm.map((c) => [c.entry.id, c.score]));
      for (const row of debugRows)
        row.score = Math.round((shipped.get(row.id) ?? 0) * 1000) / 1000;
      const byScore = debugRows.slice().sort((a, b) => b.score - a.score);
      const byBm25 = debugRows.slice().sort((a, b) => b.bm25 - a.bm25);
      const byCos = debugRows.slice().sort((a, b) => b.cos - a.cos);
      logger.info('[kg] 🔬 Step 5.5: arm decomposition', {
        scored: debugRows.length,
        admitted: twoArm.length,
        // The full candidate ORDER, ids only - a binary "was it in the top 8"
        // cannot see a ranking change that moved an atom from 12th to 3rd.
        rankedIds: twoArm.map((c) => c.entry.id),
        topByScore: byScore.slice(0, 8),
        topByBm25: byBm25.slice(0, 8),
        topByCos: byCos.slice(0, 8),
      });
    }
    logger.info('[kg] Step 5.5: semantic two-arm override', {
      fusion: rankFusionEnabled,
      candidates: twoArm.length,
      top5: twoArm.slice(0, 5).map((c) => ({
        id: c.entry.id,
        type: c.entry.type,
        score: Math.round(c.score * 1000) / 1000,
        semantic: semanticCosine.has(c.entry.id),
        body: c.entry.body.slice(0, 60),
      })),
    });
  }

  // A lookup is answered only by the facts that name the term. The agent searched
  // the repo for an identifier; a fact whose body contains it is the workspace's answer
  // to that search, and nothing else is. The ranked pool is replaced, not boosted: a
  // lookup wants the exact answer or nothing.
  if (lookupMode) {
    const terms = (args.lookupTerms ?? []).map(lookupTermRegExp);
    const before = allCandidates.length;
    allCandidates = rankableWsAtoms
      .filter(
        (entry) =>
          !agentAlreadyHas.has(entry.id) &&
          terms.some((re) => re.test(entry.body))
      )
      .map((entry) => ({
        entry,
        score: governedScore(entry, 1, taskClass, rng),
        relevance: 1,
      }));
    logger.info('[kg] Step 5.6: lookup terms', {
      terms: args.lookupTerms,
      rankedBefore: before,
      matched: allCandidates.length,
    });
    counter(
      'kg.inject.lookup',
      {
        spaceId: spaceTag,
        state: allCandidates.length === 0 ? 'no-match' : 'matched',
      },
      1
    );
  }

  // Rules anchored to the file the agent is touching come first. Cursor, Copilot,
  // Claude Code and Windsurf deliver a rule by the file it names, so a rule about
  // `nav-main.tsx` can reach the agent that way. When a file has anchored rules the
  // ranked pool is replaced by them, and they skip the two filters that exist because
  // the prompt channel cannot judge relevance. A file read with no anchored rule gets
  // no text pull: it answers with the facts that name the file (`factsNamingFile`).
  const anchoredIds = new Set<string>();
  if (args.anchorPath || filePull) {
    const hits = args.anchorPath
      ? anchoredAtoms(rankableWsAtoms, args.anchorPath).filter(
          (atom) => !agentAlreadyHas.has(atom.id)
        )
      : [];
    if (hits.length === 0 && filePull) {
      const before = allCandidates.length;
      const named = factsNamingFile(rankableWsAtoms, {
        path: args.anchorPath,
        text: rawQueryHint ?? '',
        maxDf: getDistinctiveMaxDf(),
        minNames: MIN_INJECTION_MATCHED_TERMS,
        held: (entry) => agentAlreadyHas.has(entry.id),
        score: (entry) => governedScore(entry, 1, taskClass, rng),
      });
      allCandidates = named.picked.map(({ fact, score }) => ({
        entry: fact,
        score,
        relevance: 1,
      }));
      fileNearby = before > 0;
      logger.info('[kg] Step 5.7: named by the file', {
        path: args.anchorPath ?? null,
        ownName: named.ownName,
        names: named.names,
        rankedBefore: before,
        matched: allCandidates.length,
      });
      counter('kg.inject.file_named', {
        spaceId: spaceTag,
        state: allCandidates.length === 0 ? 'no-match' : 'matched',
      });
    }
    if (hits.length > 0) {
      const before = allCandidates.length;
      allCandidates = hits.map((entry) => {
        anchoredIds.add(entry.id);
        return {
          entry,
          score: governedScore(entry, 1, taskClass, rng),
          relevance: 1,
        };
      });
      logger.info('[kg] Step 5.7: path anchors', {
        path: args.anchorPath,
        anchored: hits.length,
        rankedBefore: before,
        ids: hits.map((h) => h.id),
      });
      counter('kg.inject.anchored', { spaceId: spaceTag }, hits.length);
    }
  }
  /** An answer the client asked for by file or by term, not a speculative pull. */
  const actMode = lookupMode || anchoredIds.size > 0;
  /**
   * Render and price without the trust lead and the recall offer. Priced in full, they
   * and the citation line take most of the pull's 700 chars before any fact, so a
   * file pull without an anchored rule could keep no fact over about 120 chars.
   */
  const lean = actMode || args.pull === true;

  /**
   * Usage-earned suppression: drop atoms whose own citation record says they earn
   * nothing. See `fitAtomSuppression` for the fit.
   *
   * Placed before selection so a freed slot is refilled: `charBudget` is spent
   * best-first over what remains. Always-on atoms never reach `allCandidates`. If
   * every candidate is suppressed the bundle falls through to always-on only.
   * `KG_ATOM_SUPPRESSION=off` is the kill switch. The fit is per atom and blind to the
   * query, and a dropped atom is never served on the prompt path again, so a
   * suppressed atom in the top `SUPPRESSED_READ_TOP` goes to the reader and is served
   * only if it scores `SUPPRESSED_KEEP_AT` or more (never without a live verdict).
   */
  const rerankMode = args.rerankMode ?? getRerankMode();
  /** Suppressed or held atoms kept for the reader to judge. */
  const toReader = new Set<string>();
  /** How many of `toReader` the process-and-style hold sent. */
  let helpKindToReader = 0;
  const suppressionDb = prisma ?? this.prisma;
  if (
    atomSuppressionEnabled() &&
    suppressionDb &&
    'citationObservation' in suppressionDb &&
    allCandidates.length > 0
  ) {
    try {
      // Same documented widening as `shadowRankByCitationPrior`: `PrismaLike`
      // is the narrow shape this service asks callers for, and the guard above
      // establishes that the real client owning the table is behind it.
      const suppressed = await getCachedAtomSuppression(
        suppressionDb as unknown as PrismaClient,
        workspaceId
      );
      if (suppressed.size > 0) {
        const before = allCandidates.length;
        if (rerankMode === 'live' && query.trim()) {
          const best = allCandidates
            .slice()
            .sort((a, b) => b.score - a.score)
            .slice(0, SUPPRESSED_READ_TOP);
          for (const c of best) {
            if (suppressed.has(c.entry.id) && !anchoredIds.has(c.entry.id)) {
              toReader.add(c.entry.id);
            }
          }
        }
        allCandidates = allCandidates.filter(
          (c) =>
            !suppressed.has(c.entry.id) ||
            anchoredIds.has(c.entry.id) ||
            toReader.has(c.entry.id)
        );
        const dropped = before - allCandidates.length;
        if (dropped > 0 || toReader.size > 0) {
          logger.info('[kg] usage-earned suppression', {
            workspaceId,
            fittedAtoms: suppressed.size,
            candidatesBefore: before,
            dropped,
            ...(toReader.size > 0 ? { toReader: [...toReader] } : {}),
          });
        }
        if (dropped > 0) {
          counter('kg.inject.atom_suppressed', {
            spaceId: spaceTag,
            state: allCandidates.length === 0 ? 'emptied' : 'filtered',
          });
        }
      }
    } catch (err) {
      // Fail OPEN. A suppression set is an optimisation; losing it must never
      // cost a recall, so a DB blip degrades to the unfiltered ranking.
      logger.warn(
        '[kg] usage-earned suppression unavailable, serving unfiltered',
        {
          workspaceId,
          err: err instanceof Error ? err.message : String(err),
        }
      );
    }
  }

  if (allCandidates.length === 0) {
    // No ranked candidate cleared the floor. In-scope always-on rules still
    // inject (they bypass the floor); otherwise genuinely nothing.
    if (alwaysOnAtoms.length > 0) {
      counter('kg.inject.calls', {
        spaceId: spaceTag,
        state: 'always-on-only',
      });
      return withQuery(
        await this.renderAlwaysOnOnly(
          capped(alwaysOnAtoms),
          assignOrdinals,
          citationPrompt
        )
      );
    }
    counter('kg.inject.calls', { spaceId: spaceTag, state: 'no-hits' });
    return withQuery({ block: '', chars: 0, atomIds: [] });
  }

  // Graph expansion (flag-gated). The graph bonus in selection only re-weights atoms
  // already retrieved lexically. Here we walk 1 hop from the strongest lexical seeds
  // and let their edge-neighbors enter the pool at a discount; they still face
  // `rankingConfidence`, KG_TYPE_BUDGETS, INJECTION_TOTAL_CAP and the char budget.
  // Bounds: only asserted edges, at most `KG_EXPAND_MAX_PER_SEED` per seed, and a seed
  // must clear `KG_EXPAND_MIN_SEED_RELEVANCE`. Never on a file read.
  if (
    process.env.KG_GRAPH_EXPANSION_ENABLED !== 'false' &&
    !filePull &&
    query.trim()
  ) {
    // Walk the full in-scope pool (not just candidates) so expansion can reach atoms
    // lexical retrieval never surfaced. Reverted atoms are already gone. The pool must
    // obey the same corpus hygiene as the ranked pool: always-on rules (prepended
    // separately) and empty-bodied atoms (`hasInjectableContent`) are dropped before
    // anything is scored, otherwise a walk could re-admit an always-on rule as a
    // "recalled" neighbour and render it twice, or spend a slot on an atom with no body.
    const pool = [
      ...rankableWsAtoms,
      ...projAtoms.filter((a) => hasInjectableContent(a)),
    ].filter((a) => !a.reverted);
    const graph = buildAdjacency(pool);
    const hubThreshold = computeHubThreshold(graph.degree, KG_EXPAND_HUB_MIN);
    const ranked = allCandidates.slice().sort((a, b) => b.score - a.score);
    // The seed bar is read off `relevance` (what the atom earned from the query), not
    // off `score`, which staleness and confidence have already multiplied into a
    // different scale. On the BM25-only path (`semanticEnabled` false) there is no
    // relevance, and `score` is pool-normalized so the top candidate is 1.0 by
    // construction; that path falls back to `score`, so its top candidate clears
    // the default bar.
    const minSeedRelevance = getExpandMinSeedRelevance();
    const strongEnough = (c: Scored): boolean =>
      (c.relevance ?? c.score) >= minSeedRelevance;
    const eligibleSeeds = ranked.filter(strongEnough);
    const seeds = eligibleSeeds
      .slice(0, KG_EXPAND_SEED_COUNT)
      .map((c) => ({ id: c.entry.id, score: c.score }));
    const excludeIds = new Set(allCandidates.map((c) => c.entry.id));
    const expanded = expandFromSeeds({
      seeds,
      graph,
      hubThreshold,
      excludeIds,
      decay: KG_EXPAND_DECAY,
      maxPerSeed: getExpandMaxPerSeed(),
      // Restated here rather than left to the pool above: `isEligible` is the
      // guard that travels WITH the walk, so widening the pool later cannot
      // quietly re-open the hole the pool filter just closed.
      isEligible: (e) =>
        !e.reverted &&
        e.confidence >= 0.3 &&
        e.alwaysInject !== true &&
        hasInjectableContent(e),
      // Fold the neighbor's own earned quality in: outcome-trust via rankingConfidence,
      // mapped by confidenceFactor, times staleness. Same machinery as the long-atom
      // lexical path.
      neighborQuality: (e) =>
        confidenceFactor(rankingConfidence(e, taskClass, rng)) *
        stalenessFactor(e),
    });
    for (const cand of expanded) {
      allCandidates.push({ entry: cand.entry, score: cand.score });
      expansionIds.add(cand.entry.id);
    }
    const seedsBlocked = ranked.length - eligibleSeeds.length;
    logger.info('[kg] Step 5.9: graph-expansion', {
      poolSize: pool.length,
      seeds: seeds.length,
      seedsBlockedByRelevance: seedsBlocked,
      hubThreshold,
      expanded: expanded.length,
      added: expanded.map((c) => ({
        id: c.entry.id,
        via: c.viaSeedId,
        edge: c.edgeType,
        score: Math.round(c.score * 1000) / 1000,
      })),
    });
    counter('kg.inject.expansion', {
      spaceId: spaceTag,
      state: expanded.length > 0 ? 'hit' : 'empty',
    });
    if (seedsBlocked > 0) {
      counter('kg.inject.expansion_blocked', {
        spaceId: spaceTag,
        reason: 'weak_seed',
      });
    }
    histogram('kg.inject.expansion_added', expanded.length, {
      spaceId: spaceTag,
    });
  }

  // What the agent already holds leaves here, after every arm, gate and expansion has
  // judged the turn on the whole corpus, and before the reader and the slots. Taking
  // it out of the pool instead would change the turn itself: a held atom often
  // anchors it lexically and moves the term statistics, and without it the two-arm
  // override can admit nothing new either.
  if (agentAlreadyHas.size > 0) {
    const before = allCandidates.length;
    allCandidates = allCandidates.filter(
      (c) => !agentAlreadyHas.has(c.entry.id)
    );
    logger.info('[kg] Step 5.92: the agent already holds these, not picked', {
      held: agentAlreadyHas.size,
      dropped: before - allCandidates.length,
    });
  }

  // Process advice and style leave at the same point and for the same reason: the
  // agent already works that way, or was going to follow the taste anyway. An
  // unlabelled atom stays. One among the turn's best few goes to the reader instead,
  // on the same terms as a suppressed atom above, since the label is per atom and
  // blind to the query. Junk advice does not clear `SUPPRESSED_KEEP_AT`. With no live
  // verdict it leaves.
  let helpKindHeld = 0;
  if (args.unrankedHelpKinds && args.unrankedHelpKinds.size > 0) {
    const unranked = args.unrankedHelpKinds;
    const before = allCandidates.length;
    const isUnranked = (c: Scored): boolean =>
      'helpKind' in c.entry &&
      !!c.entry.helpKind &&
      unranked.has(c.entry.helpKind);
    if (rerankMode === 'live' && query.trim()) {
      const best = allCandidates
        .slice()
        .sort((a, b) => b.score - a.score)
        .slice(0, SUPPRESSED_READ_TOP);
      for (const c of best) {
        if (isUnranked(c) && !anchoredIds.has(c.entry.id)) {
          toReader.add(c.entry.id);
          helpKindToReader += 1;
        }
      }
    }
    allCandidates = allCandidates.filter(
      (c) =>
        anchoredIds.has(c.entry.id) ||
        toReader.has(c.entry.id) ||
        !isUnranked(c)
    );
    helpKindHeld = before - allCandidates.length;
    if (helpKindHeld > 0) {
      logger.info('[kg] Step 5.93: process advice and style, not picked', {
        dropped: helpKindHeld,
      });
      counter('kg.inject.help_kind_held', { spaceId: spaceTag }, helpKindHeld);
    }
  }

  // ── Cross-encoder rerank ──
  // The only stage that adds discriminative signal: a bi-encoder never sees the query
  // and atom as a pair, so only a model reading both together can fix an order driven
  // by governance tenure. See `lib/kg/rerank.ts`. It reorders, never widens, so every
  // recall, ACL and scope decision stays upstream. A `null` result (timeout, 429,
  // partial reply) leaves `allCandidates` untouched.
  const abstainBelow = getRerankAbstainBelow();
  let rerankState: 'off' | 'miss' | 'shadow' | 'live' | 'deadline' | 'paused' =
    'off';
  /** The reader's live verdict, for the suppressed atoms it was asked about. */
  let liveVerdict: Map<string, number> | null = null;
  // Set when abstention dropped a candidate. The legacy rescue in selection reads it.
  let rerankAbstained = false;
  // A lone candidate has no order to change, so a reorder skips it. It can
  // still be the wrong topic, so abstention judges it.
  const rerankMinCandidates = abstainBelow === null ? 2 : 1;
  // What the reader may spend: its own cap, or what the caller has left after the
  // render margin, whichever is smaller. Under `RERANK_MIN_BUDGET_MS` the call cannot
  // finish and is not made; the fusion order ships, exactly as on a miss.
  const rerankBudgetMs =
    deadlineAt === undefined
      ? RERANK_TIMEOUT_MS
      : Math.min(
          RERANK_TIMEOUT_MS,
          deadlineAt - Date.now() - RERANK_RENDER_MARGIN_MS
        );
  if (
    rerankMode !== 'off' &&
    query.trim() &&
    allCandidates.length >= rerankMinCandidates &&
    rerankBudgetMs < RERANK_MIN_BUDGET_MS
  ) {
    rerankState = 'deadline';
    logger.info('[kg] Step 5.95: rerank skipped, deadline too close', {
      mode: rerankMode,
      budgetMs: rerankBudgetMs,
      candidates: allCandidates.length,
    });
  } else if (
    rerankMode !== 'off' &&
    query.trim() &&
    allCandidates.length >= rerankMinCandidates
  ) {
    const byScore = allCandidates.slice().sort((a, b) => b.score - a.score);
    const head = byScore.slice(0, RERANK_TOP_N);
    const rerankStartedAt = Date.now();
    // The meter and the people lookup are two DB reads the deadline must also cover,
    // so they run under the same signal as the model call.
    const rerankSignal = AbortSignal.timeout(rerankBudgetMs);
    const verdict = await rerankCandidates({
      query,
      conversation,
      candidates: head.map((c) => ({
        id: c.entry.id,
        type: c.entry.type,
        body: c.entry.body,
        card: cardOf(c.entry),
      })),
      meter: await this.rerankMeter(workspaceId, billedPersonOf(principal)),
      // Candidate bodies are atom text, which is where people get named
      // ("Sarah owns payments"). A bare context would have masked the client
      // addresses in them and sent people's names in the clear.
      pii: await workspacePii(workspaceId),
      signal: rerankSignal,
    });
    // The stage's wall clock, meter and people lookups included: what a
    // recall pays for the reader, and what a hook budget has to hold.
    const rerankMs = Date.now() - rerankStartedAt;
    // A pause is the spend gate's refusal (daily cap, Free budget). It keeps
    // the incumbent order like a miss, but it is not one: a miss withholds
    // the ranked atoms below when a verdict is required, a pause never does.
    const paused = verdict === RERANK_PAUSED;
    const relevance = paused ? null : verdict;
    rerankState = relevance ? rerankMode : paused ? 'paused' : 'miss';
    histogram('kg.rerank.ms', rerankMs, { state: rerankState });
    if (!relevance) {
      // A miss is recorded, not skipped. Left out, the shadow arm would only
      // ever describe the turns where the model answered, and a reranker that
      // times out on the slowest third of traffic would read as flawless.
      rerankShadow = { mode: paused ? 'paused' : 'miss' };
    }
    if (relevance) {
      const band = getRerankGovernanceBand();
      // Rank correlation against the incumbent order, so `shadow` reports how
      // much this WOULD have moved before anyone lets it move anything.
      const before = head.map((c) => c.entry.id);
      const after = head
        .slice()
        .sort(
          (a, b) =>
            (relevance.get(b.entry.id) ?? 0) - (relevance.get(a.entry.id) ?? 0)
        )
        .map((c) => c.entry.id);
      const topChanged = before[0] !== after[0];
      const displaced = before.filter((id, i) => after[i] !== id).length;
      // The verdict, on its way to the retrieval row. `before[0]` and `after[0]` are
      // candidate ids, not yet served ids: selection still has to place them under the
      // type-diversity caps and the char budget. A reader comparing the two picks must
      // intersect both with the row's `atomIds` first, because an atom that was not served
      // could not have been cited.
      rerankShadow = {
        mode: rerankMode,
        ...(before[0] ? { topBefore: before[0] } : {}),
        ...(after[0] ? { topAfter: after[0] } : {}),
        displaced,
      };
      if (rerankMode === 'live') {
        liveVerdict = relevance;
        for (const c of head) {
          const rel = relevance.get(c.entry.id);
          if (rel === undefined) continue;
          // Relevance leads, governance breaks ties: the inverse of the
          // default order, and the whole point of the rerank.
          const raw =
            stalenessFactor(c.entry) *
            confidenceFactor(rankingConfidence(c.entry, taskClass, rng));
          c.score = rel * (1 - band * (1 - raw));
        }
      }
      // ── Abstention ──
      // The reorder cannot keep a wrong-topic atom out of the bundle; it only moves it
      // down. With a bar set, what the reader scored below it is dropped, and so is
      // everything past the judged head. An emptied bundle is served as always-on only.
      // Only on a real verdict: a miss keeps the incumbent bundle, because an abstention
      // that could not read must not cost a recall.
      let abstained: number | undefined;
      if (abstainBelow !== null) {
        // Compared on the reader's own [0, 1] scale: `s / 10` against
        // `bar / 10` is exact at the boundary, `rel * 10` against `bar` is not.
        const bar = abstainBelow / 10;
        const drop = new Set(
          allCandidates
            .filter((c) => {
              // `relevance` holds exactly the judged head (a partial reply is
              // a miss, above), so no score means the candidate ranked past it.
              const rel = relevance.get(c.entry.id);
              return rel === undefined || rel < bar;
            })
            .map((c) => c.entry.id)
        );
        abstained = drop.size;
        rerankShadow = { ...rerankShadow, abstained };
        if (rerankMode === 'shadow') rerankWouldDrop = drop;
        const emptied = drop.size === allCandidates.length;
        if (rerankMode === 'live' && drop.size > 0) {
          allCandidates = allCandidates.filter((c) => !drop.has(c.entry.id));
          rerankAbstained = true;
        }
        counter('kg.rerank.abstained', {
          mode: rerankMode,
          state: drop.size === 0 ? 'none' : emptied ? 'emptied' : 'filtered',
        });
      }
      logger.info('[kg] Step 5.95: rerank', {
        mode: rerankMode,
        scored: relevance.size,
        topChanged,
        displaced,
        before: before.slice(0, 5),
        after: after.slice(0, 5),
        // Every candidate read, beside `scores` in the same order. With only
        // the top 5 named, a rule that missed could not be told apart from
        // one search never nominated, and those are opposite fixes.
        judged: before,
        // The reader's 0-10 per judged candidate, in incumbent order, so a
        // served or dropped atom can be checked against what it was given.
        scores: before.map(
          (id) => Math.round((relevance.get(id) ?? 0) * 100) / 10
        ),
        durationMs: rerankMs,
        ...(abstained === undefined ? {} : { abstainBelow, abstained }),
      });
    } else if (paused) {
      logger.info(
        '[kg] Step 5.95: rerank paused by the spend gate, serving fusion order',
        { durationMs: rerankMs }
      );
    } else {
      logger.warn('[kg] Step 5.95: rerank unavailable, keeping fusion order', {
        durationMs: rerankMs,
      });
    }
    counter('kg.rerank.calls', { state: rerankState });
  }

  // A suppressed or held atom kept for the reader is served only on its live
  // verdict, at `SUPPRESSED_KEEP_AT` or more. Under that, or with no verdict
  // (a miss, the deadline), it leaves as the filter would have removed it.
  if (toReader.size > 0) {
    const kept: Array<{ id: string; score: number }> = [];
    allCandidates = allCandidates.filter((c) => {
      if (!toReader.has(c.entry.id)) return true;
      const rel = liveVerdict?.get(c.entry.id);
      if (rel === undefined || rel < SUPPRESSED_KEEP_AT / 10) return false;
      kept.push({ id: c.entry.id, score: Math.round(rel * 100) / 10 });
      return true;
    });
    logger.info('[kg] usage-earned suppression, the reader on its top hits', {
      asked: toReader.size,
      helpKindAsked: helpKindToReader,
      kept,
      verdict: liveVerdict ? 'live' : rerankState,
    });
    counter(
      'kg.inject.suppressed_read',
      { spaceId: spaceTag, state: kept.length > 0 ? 'kept' : 'dropped' },
      toReader.size
    );
  }

  // No verdict, no ranked atoms, for callers that asked for it. Without this a
  // timeout would serve exactly what abstention exists to remove. Flagged as an
  // abstention so the legacy rescue does not refill the bundle with atoms nobody
  // read. A `paused` reader is not a missing verdict: the gate refused to pay for the
  // read, so the fusion order ships. A workspace over budget loses the reader, not recall.
  if (
    requireReaderVerdict &&
    rerankMode === 'live' &&
    abstainBelow !== null &&
    (rerankState === 'miss' || rerankState === 'deadline') &&
    allCandidates.length > 0
  ) {
    counter('kg.rerank.unjudged_withheld', { state: rerankState });
    logger.info('[kg] Step 5.95: no verdict, withholding ranked atoms', {
      state: rerankState,
      withheld: allCandidates.length,
    });
    allCandidates = [];
    rerankAbstained = true;
  }

  // Graph-bonus selection with type-diversity caps.
  const selected: ManifestEntry[] = [];
  /** Parallel to `selected`: the KG_CITED_ATOMS shadow re-rank input. */
  const selectedScores: number[] = [];
  const selectedIds = new Set<string>();
  const typeCounts = new Map<string, number>();
  // The always-on directives are prepended to `selected` at render time, so every
  // projection below prices them alongside the ranked picks: they are part of the
  // block being budgeted. `groupedBundleCost` covers the fences, the trust preamble
  // at its maximum, the citation instruction, the section headings and the bullets in
  // one measurement.
  const remaining = allCandidates.slice();
  let used = this.groupedBundleCost(
    alwaysOnAtoms,
    this.reservedOrdinals(alwaysOnAtoms, ordinalReserve),
    citationPrompt,
    remaining.map((c) => c.entry),
    lean
  );
  // Flips true when the selection loop stops because the next
  // best pick wouldn't fit charBudget (the "trimmed to fit budget" signal),
  // as opposed to running out of candidates or hitting type/total caps.
  let budgetExhausted = false;

  const rankedCap = Math.min(
    maxRankedAtoms ?? KG_LIMITS.INJECTION_TOTAL_CAP,
    KG_LIMITS.INJECTION_TOTAL_CAP
  );
  while (remaining.length > 0 && selected.length < rankedCap) {
    let bestIdx = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const c = remaining[i];
      const atomType = c.entry.type;
      const typeCap = KG_TYPE_BUDGETS[atomType as AtomType] ?? 3;
      if ((typeCounts.get(atomType) ?? 0) >= typeCap) continue;

      const persistedBonus = c.entry.edges.reduce(
        (acc, e) => acc + this.selectionEdgeBonus(e, selectedIds),
        0
      );
      const virtualBonus = (virtualEdges.get(c.entry.id) ?? []).reduce(
        (acc, e) => acc + this.selectionEdgeBonus(e, selectedIds),
        0
      );
      const adjusted = c.score * (1 + persistedBonus + virtualBonus);
      if (adjusted > bestScore) {
        bestScore = adjusted;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    const pick = remaining.splice(bestIdx, 1)[0];
    // Price the WHOLE block as it would render with this pick added, rather
    // than adding a per-line estimate to a running total: a pick that opens a
    // new section costs its heading too, and only the render knows that.
    const projection = [...alwaysOnAtoms, ...selected, pick.entry];
    const projected = this.groupedBundleCost(
      projection,
      this.reservedOrdinals(projection, ordinalReserve),
      citationPrompt,
      remaining.map((c) => c.entry),
      lean
    );
    // A rule anchored to the file the agent opened, or a fact that names the identifier
    // it grepped, is the answer the client asked for by path or by term, not a
    // speculative pull. The 700-char pull budget exists to keep the speculative channel
    // quiet and would drop the one anchored rule (its fixed render cost leaves no
    // room). These picks are bounded by `rankedCap` and the per-type caps instead.
    if (!actMode && projected > charBudget) {
      // Skip an oversized pick, do not abandon the bundle. A `break` here would return
      // nothing whenever the top-ranked atom renders longer than the whole budget,
      // because the loop would never look at candidate #2. `break` is only right as the
      // "trimmed to fit" signal once something is selected. Skipping keeps best-first
      // order (a cheaper atom is only taken because a dearer, better-ranked one could not
      // fit) and costs one extra iteration over an already bounded list.
      budgetExhausted = true;
      continue;
    }
    used = projected;
    selected.push(pick.entry);
    // The score selection ACTUALLY used (graph-bonus
    // adjusted, not `pick.score`), kept so the shadow re-rank below diffs
    // against the real ordering rather than a reconstruction of it.
    selectedScores.push(bestScore);
    selectedIds.add(pick.entry.id);
    typeCounts.set(pick.entry.type, (typeCounts.get(pick.entry.type) ?? 0) + 1);
  }

  // Expansion may never be the bundle. If the whole selection arrived by walking
  // edges, no atom cleared a relevance gate, so the bundle is a neighbourhood rather
  // than an answer: drop it and fall through to always-on. It should never fire
  // (best-first selection takes the seed before its neighbours); it is a structural
  // backstop, and a non-zero counter means an assumption above changed.
  let expansionOnlyBundleDropped = false;
  if (
    selected.length > 0 &&
    selected.every((atom) => expansionIds.has(atom.id))
  ) {
    expansionOnlyBundleDropped = true;
    logger.info('[kg] Step 6: selection was ENTIRELY expansion; dropping', {
      dropped: selected.length,
      alwaysOn: alwaysOnAtoms.length,
    });
    counter('kg.inject.expansion_blocked', {
      spaceId: spaceTag,
      reason: 'expansion_only_bundle',
    });
    selected.length = 0;
    selectedScores.length = 0;
    selectedIds.clear();
  }

  logger.info('[kg] Step 6: graph-bonus selection', {
    totalCandidates: allCandidates.length,
    selected: selected.length,
    expansionSelected: selected.filter((a) => expansionIds.has(a.id)).length,
    charsUsed: used,
    charBudget,
    typeCounts: Object.fromEntries(typeCounts),
    selectedAtoms: selected.map((a) => ({
      id: a.id,
      type: a.type,
      confidence: a.confidence,
      body: a.body.slice(0, 60),
    })),
  });

  // Legacy fallback: only when the merged path returned truly nothing, and the space
  // manifest might still rescue the turn. `spaceId &&` keeps the space-only path
  // unreachable on the no-space build. Never in semantic mode (un-floored space
  // BM25 would resurrect noise the two-arm gate filtered), never when always-on rules
  // are present (it returns its own block and would drop them), and never after
  // `expansionOnlyBundleDropped`: a drop is a decision, not a shortfall to top up.
  if (
    !semanticEnabled &&
    selected.length === 0 &&
    !expansionOnlyBundleDropped &&
    // …and `!rerankAbstained`, for the same reason: the reader said no to
    // what ranked, and un-floored space BM25 would answer that with atoms
    // nobody read.
    !rerankAbstained &&
    // …and not on a recall that left out what the agent already holds:
    // the legacy path cannot see that set, so it
    // would answer "nothing new" by re-sending it.
    agentAlreadyHas.size === 0 &&
    // …and not when the help-kind gate held process advice or style back: the legacy path
    // would hand the same kinds the slots.
    helpKindHeld === 0 &&
    // ...and not on a file read, which skips the semantic arm for the same reason it
    // has no use for a text match: what the file named, or nothing.
    !filePull &&
    alwaysOnAtoms.length === 0 &&
    projLoaded &&
    spaceId &&
    query.trim()
  ) {
    logger.info('[kg] → FALLBACK to legacy (0 atoms selected)');
    counter('kg.inject.calls', { spaceId, state: 'fallback' });
    return withQuery(
      await this.buildContextForRunLegacy({
        workspaceId,
        spaceId,
        queryHint,
        charBudget,
        prisma,
        retrieval: args.retrieval,
        rng,
        principal,
        // No always-on atoms reach this path, so every atom it serves is ranked.
        maxAtoms: maxAtoms ?? maxRankedAtoms,
      })
    );
  }

  // Prepend the always-on directives so they render in their own top section,
  // ahead of the ranked recall.
  const finalSelected = capped(
    alwaysOnAtoms.length > 0 ? [...alwaysOnAtoms, ...selected] : selected
  );

  if (finalSelected.length === 0) {
    counter('kg.inject.calls', { spaceId: spaceTag, state: 'no-hits' });
    return withQuery({ block: '', chars: 0, atomIds: [] });
  }

  // Render grouped output. Ordinals are allocated here, not a step earlier:
  // `finalSelected` is the first point at which the served set is fixed. Numbering
  // the candidate pool would burn ordinals on atoms that never ship and break the
  // rule that an atom keeps its number for the whole session.
  const finalAtomIds = finalSelected.map((a) => a.id);
  const ordinals = await this.resolveOrdinals(finalAtomIds, assignOrdinals);
  const block = this.renderGroupedOutput(
    finalSelected,
    this.ordinalMap(finalAtomIds, ordinals),
    citationPrompt,
    lean
  );

  // KG_CITED_ATOMS shadow re-rank. Deliberately placed
  // AFTER `block` is final: the guarantee that this cannot change what is
  // served is then structural rather than a promise, because there is nothing
  // left to change. Awaited (not fire-and-forget) so a slow prior shows up in
  // the latency number instead of hiding in the event loop.
  await this.shadowRankByCitationPrior({
    workspaceId,
    query,
    selected,
    selectedScores,
    prisma,
  });

  logger.info('[kg] buildContextForRun DONE', {
    atomsSelected: finalSelected.length,
    alwaysOnCount: alwaysOnAtoms.length,
    charsInjected: block.length,
    charBudget,
    ordinalsAssigned: ordinals?.filter((o) => o > 0).length ?? 0,
    latencyMs: Date.now() - startedAt,
    atomIds: finalAtomIds,
  });

  counter('kg.inject.calls', { spaceId: spaceTag, state: 'ok' });
  histogram('kg.inject.atoms_selected', finalSelected.length, {
    spaceId: spaceTag,
  });
  histogram('kg.inject.chars_injected', block.length, {
    spaceId: spaceTag,
  });
  histogram('kg.inject.latency_ms', Date.now() - startedAt, {
    spaceId: spaceTag,
  });

  return withQuery({
    block,
    chars: block.length,
    atomIds: finalAtomIds,
    ...(ordinals ? { ordinals } : {}),
    candidateCount: allCandidates.length,
    budgetExhausted,
    ...(anchoredIds.size > 0
      ? { anchoredAtomIds: finalAtomIds.filter((id) => anchoredIds.has(id)) }
      : {}),
    atoms: buildInjectedAtomMeta(finalSelected),
    // Parallel to `finalAtomIds`, which is `[...alwaysOnAtoms, ...selected]`
    // so the always-on prefix takes the `-1` sentinel and the rest reuse the
    // scores selection already computed. Read-only bookkeeping: it is built
    // from values the serve path had anyway, so it cannot alter what ships.
    selectionScores: [...alwaysOnAtoms.map(() => -1), ...selectedScores].slice(
      0,
      finalSelected.length
    ),
  });
}
