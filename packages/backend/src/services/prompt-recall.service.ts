// Which rules a prompt recall picks, with nothing recorded.
//
// Two callers share it so they cannot drift apart:
//   - `POST /context/session-bundle`, the agent's prompt hook, which serves
//     the picks and then records them (the served-set log, the retrieval touch,
//     its counters). The recording lives in that handler, never here.
//   - `POST /workspaces/:workspaceId/context/recall-preview`, the app's typing
//     preview, which shows the picks and records nothing.
//
// Reads only: the workspace's budget, the rules the agent already read from the
// repo's own file, the asker's doc access and the ranking itself. Whether the
// ranking may pay a model (the query embed, the reader) is the caller's choice,
// passed in `paidEmbed` and `rerankMode`.

import { ContextScopeLevel } from '@prisma/client';

import {
  CONTEXT_DEFAULT_CHAR_BUDGET,
  clampContextCharBudget,
  resolveBundleDeadlineMs,
} from '@/lib/constants/context-budget';
import { hookUnrankedHelpKinds } from '@/lib/kg/help-kind';
import type { OrdinalAssigner } from '@/lib/types/knowledge-graph';
import { prisma } from '@/lib/utils/db';
import { withoutMetrics } from '@/lib/utils/metrics.util';
import { resolveContextScope } from '@/services/context-scope-resolver';
import type {
  InjectedAtomKind,
  KnowledgeContextResult,
  RerankMode,
} from '@/services/knowledge-graph.service';
import {
  nativeRuleAtomIds,
  parseHostAgent,
} from '@/services/native-rules.service';
import { serviceRegistry } from '@/services/service-registry';
import { assessRecallSignal } from '@/utils/recall-signal';

/**
 * The most ranked rules one hook recall pushes into the agent. With no reader
 * to drop what does not apply, the count is what bounds the junk: replayed on
 * 2,275 real prompts at cosine 0.35, three a recall served 1.3 rules on average
 * with 44% of them junk, and nothing on 82% of prompts where nothing applied.
 * Always-on directives are not counted.
 */
export const HOOK_MAX_RANKED_ATOMS = 3;
/** Move C: a lookup answers with the fact that names the term, or two, never a bundle. */
export const LOOKUP_MAX_RANKED_ATOMS = 2;

/**
 * The char budget one bundle may fill: the workspace manager's cap is
 * authoritative, and a client-supplied budget can only shrink it further.
 */
export async function resolveBundleBudget(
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

/** One prompt recall, once its scope, budget and query are known. */
export interface PromptRecallAsk {
  workspaceId: string;
  userId: string;
  spaceId: string | null;
  repoBindingId: string | null;
  originUrl?: string;
  /** The coding agent asking (`parseHostAgent`); its own rules file is skipped. */
  agent: unknown;
  /** The attachment-stripped text ranked on (`assessRecallSignal`). */
  queryText: string;
  /** A low-signal turn: the always-on block alone. */
  relevanceSuppressed: boolean;
  charBudget: number;
  /** False on a later prompt, so standing rules land once. */
  includeAlwaysInject: boolean;
  /** The prompt hook's recall, which serves only what the reader passed. */
  requireReaderVerdict: boolean;
  /** What this session's agent already holds; null on a first prompt. */
  served: Promise<readonly string[] | null>;
  /** How long the ranking may take, counted from when its reads are in. */
  deadlineMs: number;
  rerankMode: RerankMode;
  /** `never`: no paid query embed (see `buildContextForRun`). */
  paidEmbed?: 'never';
  /** Numbers the picks `[#n]`; absent renders them unnumbered. */
  assignOrdinals?: OrdinalAssigner;
  citationPrompt?: string;
  conversation?: string;
  lookupTerms?: string[];
  anchorPath?: string;
  /** The tool pull's lean block. */
  pull: boolean;
  fileOnlyReads: boolean;
  /** The tool pull asked for only what is tied to the file, on any tool. */
  fileOnly?: boolean;
}

/** The picks, and the two sets they were made without. */
export interface PromptRecallPick {
  result: KnowledgeContextResult;
  /** This session's served set, as read; null on a first prompt. */
  served: readonly string[] | null;
  /** Rules the agent read from the repo's own rules file at start. */
  nativeRules: readonly string[];
  /** When the ranking started, after the reads: the hook's latency line. */
  rankStartedAt: number;
}

/**
 * Rank the workspace's knowledge for one prompt. Writes nothing: the caller
 * that serves the picks records them.
 */
export async function pickPromptRecall(
  ask: PromptRecallAsk
): Promise<PromptRecallPick> {
  const kg = serviceRegistry.getKnowledgeGraphService();
  const [served, nativeRules, principal] = await Promise.all([
    ask.served,
    nativeRuleAtomIds(prisma, {
      workspaceId: ask.workspaceId,
      agent: parseHostAgent(ask.agent),
      repoBindingId: ask.repoBindingId,
      originUrl: ask.originUrl,
    }),
    // The doc ACL for the asker. Read beside the two above rather than after
    // them: what the agent already holds is the rank's input, so the rank
    // waits for it, and every read before the rank is time the hook's wait
    // does not get back.
    kg.resolveTransportPrincipal({
      userId: ask.userId,
      // This bundle IS the agent's prompt.
      audience: 'model',
    }),
  ]);
  // What the agent already holds: this session's served set (1a) and the
  // rules it read from the repo's own file at start (1b).
  const agentAlreadyHas = [...(served ?? []), ...nativeRules];
  const rankStartedAt = Date.now();
  const result = await kg.buildContextForRun({
    workspaceId: ask.workspaceId,
    spaceId: ask.spaceId,
    deadlineAt: rankStartedAt + ask.deadlineMs,
    requireReaderVerdict: ask.requireReaderVerdict,
    rerankMode: ask.rerankMode,
    ...(ask.paidEmbed ? { paidEmbed: ask.paidEmbed } : {}),
    maxRankedAtoms:
      ask.lookupTerms !== undefined
        ? LOOKUP_MAX_RANKED_ATOMS
        : HOOK_MAX_RANKED_ATOMS,
    // On a lookup, only facts that contain a term.
    lookupTerms: ask.lookupTerms,
    conversation: ask.conversation,
    queryHint: ask.queryText,
    // The whole budget: the person's preferences and the how-to list take
    // what this leaves (`extrasBeside`), never the other way round.
    charBudget: ask.charBudget,
    // Recall this person's own personal preferences too (mirrors the bearer path).
    principal,
    relevanceSuppressed: ask.relevanceSuppressed,
    includeAlwaysInject: ask.includeAlwaysInject,
    // The ranked slots go to atoms the agent does not already have.
    excludeAtomIds: agentAlreadyHas.length > 0 ? agentAlreadyHas : undefined,
    // Process advice and style take none of them.
    unrankedHelpKinds: hookUnrankedHelpKinds(),
    anchorPath: ask.anchorPath,
    pull: ask.pull,
    fileOnlyReads: ask.fileOnlyReads,
    fileOnly: ask.fileOnly,
    assignOrdinals: ask.assignOrdinals,
    citationPrompt: ask.citationPrompt,
  });
  return { result, served, nativeRules, rankStartedAt };
}

/** The most rules a preview names; `total` counts the rest. */
export const RECALL_PREVIEW_MAX_RULES = 8;

/** One rule the agent will be reminded of, as the app's preview lists it. */
export interface RecallPreviewRule {
  id: string;
  /** Short label, no markdown, at most 80 characters. */
  title: string;
  /** The rule's text as stored. */
  text: string;
  kind: InjectedAtomKind;
  /** `workspace`: every project gets it; `project`: this folder's Space only. */
  scope: 'workspace' | 'project';
  /** A standing rule, sent at the start of every session whatever is asked. */
  alwaysOn: boolean;
}

export interface RecallPreview {
  rules: RecallPreviewRule[];
  /** Every rule the recall picked, `rules` and the ones past the cap. */
  total: number;
  /** The recall would send only standing rules: too few words to rank on. */
  lowSignal: boolean;
}

/** What the app sends: the words typed, the folder's git remote, the agent. */
export interface RecallPreviewAsk {
  workspaceId: string;
  userId: string;
  taskContext: string;
  originUrl?: string;
  agent?: string;
}

/** Numbers nothing, reads nothing: the `[#n]` width is still reserved. */
const unnumbered: OrdinalAssigner = async (atomIds) => atomIds.map(() => 0);

/**
 * The picks a session's first prompt would get for `taskContext`, with nothing
 * recorded and nothing paid for. The same selection as
 * `POST /context/session-bundle` (`pickPromptRecall`), asked as a first prompt
 * in a new session, except:
 *   - the reader (`KG_RERANK_MODE`, an LLM call) does not run, so when the
 *     hook runs it live the order and abstentions can differ;
 *   - the query embed is not paid for (`paidEmbed: 'never'`): the local
 *     edition's model is free and embeds as usual, the hosted model answers
 *     from the query cache or leaves the semantic arm empty;
 *   - no served-set row, no retrieval touch, no ordinals, no counters
 *     (`withoutMetrics`), and the person's own preferences and the how-to list
 *     are not part of it.
 */
export async function previewPromptRecall(
  ask: RecallPreviewAsk
): Promise<RecallPreview> {
  const signal = assessRecallSignal(ask.taskContext);
  const [charBudget, scope] = await Promise.all([
    resolveBundleBudget(ask.workspaceId, undefined),
    resolveContextScope({
      workspaceId: ask.workspaceId,
      userId: ask.userId,
      originUrl: ask.originUrl,
      access: 'read',
    }),
  ]);
  const { result } = await withoutMetrics(() =>
    pickPromptRecall({
      workspaceId: ask.workspaceId,
      userId: ask.userId,
      spaceId: scope.resolvedSpaceId,
      repoBindingId: scope.resolvedRepoBindingId,
      originUrl: ask.originUrl,
      agent: ask.agent,
      queryText: signal.queryText,
      relevanceSuppressed: signal.lowSignal,
      charBudget,
      includeAlwaysInject: true,
      requireReaderVerdict: true,
      served: Promise.resolve(null),
      deadlineMs: resolveBundleDeadlineMs(undefined),
      rerankMode: 'off',
      paidEmbed: 'never',
      // Reserves the `[#n]` width as the hook's numbered block does, so the
      // budget fits the same rules.
      assignOrdinals: unnumbered,
      pull: false,
      fileOnlyReads: false,
      fileOnly: false,
    })
  );
  const atoms = (result.atoms ?? []).slice(0, RECALL_PREVIEW_MAX_RULES);
  const ids = atoms.map((atom) => atom.id);
  const scopeOf = await scopeLevels(ask.workspaceId, ids);
  const alwaysOn = new Set(
    result.atomIds.filter((_, i) => result.selectionScores?.[i] === -1)
  );
  return {
    rules: atoms.map((atom) => ({
      id: atom.id,
      title: atom.title,
      text: atom.body,
      kind: atom.kind,
      scope: scopeOf.get(atom.id) ?? 'workspace',
      alwaysOn: alwaysOn.has(atom.id),
    })),
    total: result.atomIds.length,
    lowSignal: signal.lowSignal,
  };
}

/** Each rule's reach, read off its row: a convention or a fact. */
async function scopeLevels(
  workspaceId: string,
  ids: readonly string[]
): Promise<Map<string, 'workspace' | 'project'>> {
  if (ids.length === 0) return new Map();
  const where = { workspaceId, id: { in: [...ids] } };
  const select = { id: true, scopeLevel: true } as const;
  const [conventions, facts] = await Promise.all([
    prisma.convention.findMany({ where, select }),
    prisma.fact.findMany({ where, select }),
  ]);
  return new Map(
    [...conventions, ...facts].map((row) => [
      row.id,
      row.scopeLevel === ContextScopeLevel.PROJECT ? 'project' : 'workspace',
    ])
  );
}
