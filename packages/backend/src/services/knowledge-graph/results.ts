// What a recall reports about the atoms it served, and how a search describes its outcome.

import {
  STORED_FACT_ATOM_TYPE,
  STORED_FACT_ID_KEY,
} from '@/lib/kg/stored-values';
import {
  type AtomType,
  type ManifestEntry,
  type DisputedRule,
} from '@/lib/types/knowledge-graph';

import { readAtomReach } from '../scope-tags';
import { scrubForKgBlock } from './render';
import { INJECTED_ATOM_META_LIMIT } from './types';
import type {
  InjectedAtomKind,
  InjectedAtomMeta,
  RepoUncitedAtom,
} from './types';

export function injectedAtomKind(entry: ManifestEntry): InjectedAtomKind {
  switch (entry.type) {
    case 'convention':
      return entry.kind ?? 'CONVENTION';
    case STORED_FACT_ATOM_TYPE:
    case 'memory-chunk':
      return 'FACT';
    case 'run-outcome':
      return 'RUN_OUTCOME';
    default:
      return 'OTHER';
  }
}

export function injectedAtomTitle(entry: ManifestEntry): string {
  const raw = entry.body;
  const flat = raw.replace(/\s+/g, ' ').trim();
  return flat.length > 80 ? `${flat.slice(0, 79)}…` : flat;
}

/**
 * The provenance suffix for a receipt line, e.g. `via GitHub · acme/api#312`,
 * which tells a developer where a rule came from. It carries no URL: a terminal
 * receipt cannot be clicked, and a bare URL would push the readable part off the
 * screen. Fields are connector-supplied, so they are scrubbed with
 * `scrubForKgBlock`, the same fence `renderAtomLine` applies, so a newline cannot
 * start its own line in a terminal.
 */
export function injectedAtomSource(entry: ManifestEntry): string | undefined {
  const provenance = entry.provenance;
  if (provenance?.origin !== 'connector') return undefined;
  const displayName: Record<string, string> = {
    github: 'GitHub',
    gitlab: 'GitLab',
  };
  const raw =
    displayName[provenance.connectorId] ??
    provenance.connectorId.charAt(0).toUpperCase() +
      provenance.connectorId.slice(1);
  const source = scrubForKgBlock(raw).trim();
  if (source === '') return undefined;
  // The structured ref only. Unlike `renderCitation` this does not fall back to
  // parsing `sourceUrl`: a receipt with no ref still reads correctly as
  // `via GitHub`.
  const prRef = provenance.pr ? scrubForKgBlock(provenance.pr).trim() : '';
  return prRef === '' ? `via ${source}` : `via ${source} · ${prRef}`;
}

/**
 * Hydrate "served here, never cited here" into rows a verb can act on.
 *
 * The candidate ids come from the retrieval log, a record of the past; `scoped` is
 * what the real filter decided a moment ago. An atom since re-scoped, reverted or
 * redacted is in the first and not the second, so it is dropped silently. That
 * means `uncited.length` can be smaller than the measurement columns imply, so the
 * caller publishes both. Order is preserved from `scoped`.
 */
export function buildUncitedAtoms(
  scoped: readonly ManifestEntry[],
  candidateIds: readonly string[] | undefined
): RepoUncitedAtom[] {
  if (!candidateIds || candidateIds.length === 0) return [];
  const wanted = new Set(candidateIds);
  return scoped
    .filter((entry) => wanted.has(entry.id))
    .map((entry) => ({
      id: entry.id,
      title: injectedAtomTitle(entry),
      kind: injectedAtomKind(entry),
      type: entry.type,
      entity: uncitedAtomEntity(entry),
      reach: readAtomReach(entry.tags ?? []),
    }));
}

/**
 * The editable row behind an atom, or `null` when there is not one.
 *
 * **`fact` is deliberately included even though it can never take the
 * narrowing verb.** `Fact` has no `spaceIds` column (`schema.prisma`) -
 * reach is a set for two of the three rule-shaped entities - so a `Fact`
 * always classifies as single-target and the row offers *retire*. Excluding it
 * here would make it look like an atom with no owner instead of one whose model
 * has one target by construction.
 */
function uncitedAtomEntity(entry: ManifestEntry): RepoUncitedAtom['entity'] {
  switch (entry.type) {
    case 'convention':
      return { kind: 'convention', id: entry.conventionId };
    case STORED_FACT_ATOM_TYPE:
      return { kind: STORED_FACT_ATOM_TYPE, id: entry[STORED_FACT_ID_KEY] };
    default:
      return null;
  }
}

/** Shape one atom into receipt display metadata (V1.5). */
export function injectedAtomMeta(entry: ManifestEntry): InjectedAtomMeta {
  const source = injectedAtomSource(entry);
  return {
    title: injectedAtomTitle(entry),
    kind: injectedAtomKind(entry),
    id: entry.id,
    body: entry.body,
    confidence: entry.confidence,
    ...(source ? { source } : {}),
  };
}

/** Shape the top selected atoms into receipt display metadata (V1.5). */
export function buildInjectedAtomMeta(
  selected: readonly ManifestEntry[]
): InjectedAtomMeta[] {
  return selected.slice(0, INJECTED_ATOM_META_LIMIT).map(injectedAtomMeta);
}

export interface KnowledgeSearchResult {
  id: string;
  type: AtomType;
  tags: string[];
  body: string;
  confidence: number;
  lastAccessedAt: string;
  score: number;
  issueId?: string;
  agentRunId?: string | null;
  /** Set only when true. See {@link isAgentUnreviewed}. */
  agentUnreviewed?: true;
  /** Set by a widened recall on a rule under an open challenge. */
  disputed?: DisputedRule;
  /** The day a workspace fact was recorded. See {@link factAsOf}. */
  asOf?: string;
  /**
   * The atom as a recall's `atoms` list describes it, built by the same
   * `buildInjectedAtomMeta` shaping the scoped pass uses. Present only when the
   * search was asked for it (`withAtomMeta`): the agent API's widened recall
   * needs `kind` and `source`, which a search row does not otherwise carry.
   * `/search-knowledge` never asks, so its rows are unchanged.
   */
  atomMeta?: InjectedAtomMeta;
}

/**
 * A search result set that can say why it is empty. A bare `results: []` is
 * indistinguishable from "we hold nothing about this", and an agent would answer
 * "no" on data we do hold. The required fields make the compiler find every caller.
 *
 * Three empties, three sentences the surface must be able to say:
 *   corpusSize 0, redactedCount 0  → nothing is indexed here yet
 *   corpusSize 0, redactedCount >0 → "nothing you have access to"
 *   corpusSize >0                  → searched N, none matched
 */
export interface KnowledgeSearchOutcome {
  results: KnowledgeSearchResult[];
  /** Atoms in the searched scope that are visible to this principal. */
  corpusSize: number;
  /**
   * Atoms the doc ACL removed for this principal. Non-zero with an empty
   * `results` means the answer is "not for you", never "none exist".
   */
  redactedCount: number;
  /** Which arm produced `results`. `'none'` whenever `results` is empty. */
  matchedBy: 'lexical' | 'semantic' | 'both' | 'none';
}

/** An empty outcome for a scope that could not be loaded at all. */
export const EMPTY_SEARCH_OUTCOME: KnowledgeSearchOutcome = {
  results: [],
  corpusSize: 0,
  redactedCount: 0,
  matchedBy: 'none',
};

/** `'none'` whenever nothing came back - an empty set was matched by nothing. */
export function searchMatchedBy(
  total: number,
  fromSemantic: number
): KnowledgeSearchOutcome['matchedBy'] {
  if (total === 0) return 'none';
  if (fromSemantic === 0) return 'lexical';
  return fromSemantic === total ? 'semantic' : 'both';
}

/**
 * The sentence a surface should show when `results` is empty.
 *
 * An agent handed `[]` says "no". Handed "searched 43 indexed records, none
 * matched", it says "I couldn't find it", which is the true statement. Returns
 * `null` when there ARE results and no caveat is needed.
 */
export function describeSearchOutcome(
  outcome: KnowledgeSearchOutcome
): string | null {
  if (outcome.results.length > 0) return null;
  if (outcome.redactedCount > 0 && outcome.corpusSize === 0) {
    // An ACL-shaped empty is "not for you", never "none exist".
    return 'No results you have access to. Some knowledge in this scope exists but is restricted; this is NOT evidence that the information is absent.';
  }
  if (outcome.corpusSize === 0) {
    return 'Nothing is indexed in this scope yet, so this search could not have found anything. This is NOT evidence that the information is absent.';
  }
  return `Searched ${outcome.corpusSize} indexed record(s); none matched this query. An empty result is NOT evidence that the information is absent — try different wording, or a distinctive keyword/identifier rather than a full question.`;
}

/** Merge per-scope outcomes into one, for surfaces that fan out across scopes. */
export function mergeSearchOutcomes(
  outcomes: readonly KnowledgeSearchOutcome[],
  cap: number
): KnowledgeSearchOutcome {
  const merged = outcomes
    .flatMap((o) => o.results)
    .sort((a, b) => b.score - a.score);
  const seen = new Set<string>();
  const results: KnowledgeSearchResult[] = [];
  for (const r of merged) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    results.push(r);
    if (results.length >= cap) break;
  }
  const kinds = new Set(
    outcomes.filter((o) => o.matchedBy !== 'none').map((o) => o.matchedBy)
  );
  return {
    results,
    corpusSize: outcomes.reduce((s, o) => s + o.corpusSize, 0),
    redactedCount: outcomes.reduce((s, o) => s + o.redactedCount, 0),
    matchedBy:
      results.length === 0
        ? 'none'
        : kinds.size > 1 || kinds.has('both')
          ? 'both'
          : (([...kinds][0] ??
              'lexical') as KnowledgeSearchOutcome['matchedBy']),
  };
}
