// Text handling for recall: tokens, stop words, query hints, relevance and ranking factors.

import { STORED_FACT_ATOM_TYPE } from '@/lib/kg/stored-values';
import {
  KG_LIMITS,
  PROVISIONAL_CONFIDENCE_MULTIPLIER,
  type Edge,
  type ManifestEntry,
  type WorkspaceManifestEntry,
  ledgerTrustScore,
  ledgerThompsonSample,
} from '@/lib/types/knowledge-graph';
import { REDACTED, redactSecretsInString } from '@/lib/utils/secret-patterns';

import {
  MIN_SEARCH_SCORE,
  STALENESS_EXPIRY_WEEKS,
  STALENESS_EXPIRY_RAMP_WEEKS,
  MIN_EMERGENCE_SCORE,
  RELATIVE_SCORE_THRESHOLD,
  MIN_QUERY_COVERAGE,
} from './config';
import type { BM25RetrievalConfig } from './config';

interface Stemmer {
  stem: (word: string) => string;
}

export const PorterStemmer: Stemmer =
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- `natural` ships no types for this path
  require('natural/lib/natural/stemmers/porter_stemmer');

export const STOP_WORDS = new Set([
  'the',
  'a',
  'an',
  'and',
  'or',
  'but',
  'if',
  'then',
  'to',
  'of',
  'in',
  'on',
  'at',
  'for',
  'with',
  'as',
  'by',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'it',
  'this',
  'that',
  'from',
]);

/** Task-verbs dropped from title-derived tags - describe subject, not action. */
export const ISSUE_VERB_STOP = new Set([
  'fix',
  'add',
  'update',
  'create',
  'remove',
  'delete',
  'refactor',
  'improve',
  'implement',
]);

/** File-path segments too generic to keep as tags. */
export const FILE_PATH_NOISE = new Set([
  'index',
  'test',
  'spec',
  'src',
  'lib',
  'dist',
  'build',
  'node_modules',
  'tests',
]);

/**
 * Path-like substrings inside a free-text query hint: two or more segments
 * joined by `/` (or `\`), optionally `@`-mention-prefixed. Matches both
 * repo-relative mentions (`@guides/ops/setup.md`) and absolute
 * OS paths pasted by attachment flows (`/var/folders/…/image.png`).
 */
const QUERY_PATH_RE = /@?(?:[A-Za-z]:)?[\\/]?(?:[\w.~-]+[\\/])+[\w.~-]+/g;

/**
 * OS-scratch locations whose segments carry no recall signal (screenshot temp
 * dirs, tmpfs, device paths). Dropped wholesale, so a `/var/folders/…/
 * harbor-chat-xxx/image.png` attachment path cannot put `harbor` into the query
 * and pull an unrelated atom.
 */
const SCRATCH_PATH_RE = /^@?(?:\/private)?\/(?:var\/folders|tmp|dev|proc)\//;

/**
 * Query-hint path segments too generic to keep as query terms: `FILE_PATH_NOISE`
 * plus doc/workspace/home-dir framing segments that would otherwise match atoms
 * on pure boilerplate (`docs` → "design doc").
 */
const QUERY_PATH_NOISE = new Set([
  ...FILE_PATH_NOISE,
  'docs',
  'doc',
  'packages',
  'apps',
  'app',
  'assets',
  'public',
  'static',
  'images',
  'image',
  'files',
  'file',
  'users',
  'home',
  'desktop',
  'downloads',
  'var',
  'folders',
  'tmp',
  'private',
]);

/**
 * Sanitize a free-text `queryHint` before it feeds recall (BM25 query and the
 * chat-path `taskTags`). Secrets go first: the tokens are kept in the retrieval
 * log, and a key is never a recall term. They are dropped, not marked, since a
 * `redacted` token would match every atom that once held a key. Then, as in
 * `extractFileTags`: OS-scratch paths (`/var/folders/…`, `/tmp/…`) are dropped
 * wholesale, and any other path keeps its last two meaningful segments (extension
 * stripped, generic segments like `docs`/`src` dropped). Pure and exported for
 * tests. A non-empty raw hint that sanitizes to '' means "no recallable signal":
 * inject nothing, do not fall back to recency tags.
 */
export function sanitizeQueryHint(raw: string): string {
  if (!raw.trim()) return '';
  const withoutSecrets = redactSecretsInString(raw)
    .text.split(REDACTED)
    .join(' ');
  const replaced = withoutSecrets.replace(QUERY_PATH_RE, (match) => {
    if (SCRATCH_PATH_RE.test(match)) return ' ';
    const segments = match
      .replace(/^@/, '')
      .split(/[\\/]+/)
      .map((s, i, arr) =>
        i === arr.length - 1 ? s.replace(/\.[a-z0-9]+$/i, '') : s
      )
      .filter(
        (s) =>
          s.length > 1 &&
          !QUERY_PATH_NOISE.has(s.toLowerCase()) &&
          /[a-z]/i.test(s) &&
          // Hash-ish dir names (long, letters+digits mixed) carry no signal;
          // the digit requirement keeps real identifiers (`LandingChatScene`).
          !/^(?=.*\d)[a-z0-9]{16,}$/i.test(s)
      );
    return ` ${segments.slice(-2).join(' ')} `;
  });
  return replaced.replace(/\s+/g, ' ').trim();
}

// ─────────────────────────── module-private helpers ───────────────────────────

export function jaccard<T>(a: Set<T>, b: Set<T>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function dedupeByTriple(edges: Edge[]): Edge[] {
  const seen = new Map<string, Edge>();
  for (const e of edges) {
    const key = `${e.targetId}|${e.type}`;
    const prev = seen.get(key);
    if (!prev || e.weight > prev.weight) {
      seen.set(key, e);
    }
  }
  return [...seen.values()];
}

/**
 * Cap edges at `MAX_EDGES_PER_ATOM` while preserving per-type diversity. A plain
 * weight sort lets one dense signal crowd out the others (12 `same-tag` edges at
 * weight 1.0 and none of the other three types), and the graph view depends on
 * edge-type variety. Keep the top `PER_TYPE_CAP` edges of each type first, then
 * combine and trim the lowest-weight if the union still exceeds
 * `MAX_EDGES_PER_ATOM`.
 */
const PER_TYPE_CAP = 4;

export function capEdges(edges: Edge[]): Edge[] {
  if (edges.length <= KG_LIMITS.MAX_EDGES_PER_ATOM) return edges;
  const byType = new Map<Edge['type'], Edge[]>();
  for (const e of edges) {
    const bucket = byType.get(e.type);
    if (bucket) bucket.push(e);
    else byType.set(e.type, [e]);
  }
  const kept: Edge[] = [];
  for (const bucket of byType.values()) {
    bucket.sort((a, b) => b.weight - a.weight);
    for (const e of bucket.slice(0, PER_TYPE_CAP)) kept.push(e);
  }
  if (kept.length <= KG_LIMITS.MAX_EDGES_PER_ATOM) return kept;
  return kept
    .slice()
    .sort((a, b) => b.weight - a.weight)
    .slice(0, KG_LIMITS.MAX_EDGES_PER_ATOM);
}

export function applyEdgesBidirectionally(
  newEntry: ManifestEntry,
  peers: ManifestEntry[]
): ManifestEntry[] {
  const byId = new Map(peers.map((p) => [p.id, p]));
  for (const edge of newEntry.edges) {
    const target = byId.get(edge.targetId);
    if (!target) continue;
    const mirror: Edge = {
      targetId: newEntry.id,
      type: edge.type,
      weight: edge.weight,
      createdAt: edge.createdAt,
    };
    const updated = dedupeByTriple([...target.edges, mirror]);
    const capped = capEdges(updated);
    byId.set(target.id, { ...target, edges: capped });
  }
  return peers.map((p) => byId.get(p.id) ?? p);
}

export function applyWorkspaceBidirectionalEdges(
  newEntry: WorkspaceManifestEntry,
  peers: WorkspaceManifestEntry[]
): WorkspaceManifestEntry[] {
  const byId = new Map(peers.map((p) => [p.id, p]));
  for (const edge of newEntry.edges) {
    const target = byId.get(edge.targetId);
    if (!target) continue;
    const mirror: Edge = {
      targetId: newEntry.id,
      type: edge.type,
      weight: edge.weight,
      createdAt: edge.createdAt,
    };
    const updated = dedupeByTriple([...target.edges, mirror]);
    const capped = capEdges(updated);
    byId.set(target.id, { ...target, edges: capped });
  }
  return peers.map((p) => byId.get(p.id) ?? p);
}

export function isFileTag(tag: string): boolean {
  if (!tag) return false;
  return FILE_TAG_STEMS.has(PorterStemmer.stem(tag));
}

export function hasCooccurringTags(
  body: string,
  tags: string[],
  proximity = 120
): boolean {
  if (tags.length < 2) return false;
  for (let i = 0; i < tags.length; i++) {
    const aIdx = body.indexOf(tags[i]);
    if (aIdx === -1) continue;
    for (let j = 0; j < tags.length; j++) {
      if (i === j) continue;
      const bIdx = body.indexOf(tags[j]);
      if (bIdx === -1) continue;
      if (Math.abs(aIdx - bIdx) <= proximity) return true;
    }
  }
  return false;
}

export function buildMiniSearchOptions(cfg: BM25RetrievalConfig): {
  boost: { body: number; tagsText: number };
  fuzzy: number | false;
  prefix: boolean;
} {
  return {
    boost: { body: cfg.bodyBoost, tagsText: cfg.tagsBoost },
    fuzzy: cfg.fuzzy > 0 ? cfg.fuzzy : false,
    prefix: cfg.prefix,
  };
}

/**
 * Normalize version-suffixed tokens for the coverage layer only: `runbook2` to
 * `runbook`, `oauth2` to `oauth`. Versioned filenames are common in @-mentions
 * (`setup-runbook2.md`) and the suffixed token can never lexically match its
 * unsuffixed atom counterpart. Requires 3 or more leading letters so real
 * identifiers (`401`, `n1`, `es2022`, `k8s`) pass through. Not applied to the
 * MiniSearch index (`normalizeTag`): stored tags must stay byte-stable.
 */
export function stripTrailingDigits(token: string): string {
  return token.replace(/^([a-z]{3,})\d+$/, '$1');
}

export function stemmedTokenize(text: string): string[] {
  return defaultTokenize(text)
    .map((t) => PorterStemmer.stem(stripTrailingDigits(t)))
    .filter(Boolean);
}

export function queryTermCoverage(query: string, docBody: string): number {
  const queryTerms = stemmedTokenize(query);
  if (queryTerms.length === 0) return 1;
  const docTerms = new Set(stemmedTokenize(docBody));
  const matched = queryTerms.filter((t) => docTerms.has(t)).length;
  return matched / queryTerms.length;
}

/**
 * Corpus inverse-document-frequency for a set of query terms.
 * `idf(t) = ln(1 + N/(df+1))` - rare terms weigh more. Computed from the
 * candidate corpus so it is density-aware without being an absolute score.
 */
export function computeQueryTermIdf(
  corpusDocTermSets: ReadonlyArray<Set<string>>,
  queryTerms: readonly string[]
): Map<string, number> {
  const n = corpusDocTermSets.length || 1;
  const idf = new Map<string, number>();
  for (const term of queryTerms) {
    if (idf.has(term)) continue;
    let df = 0;
    for (const docTerms of corpusDocTermSets) if (docTerms.has(term)) df += 1;
    idf.set(term, Math.log(1 + n / (df + 1)));
  }
  return idf;
}

/**
 * IDF-weighted query-term coverage for the INJECTION relevance floor.
 *
 * Plain coverage (matched/total) can't tell a strong distinctive match from
 * weak common-term noise: "users logged out on Safari, 401 errors" matching an
 * atom on just "safari"+"401" is only 2/7 terms - yet those two are the whole
 * signal. Weighting each query term by its corpus IDF fixes that: a match on
 * rare terms (safari/401) scores HIGH coverage even when few, while an off-topic
 * query matching only common terms (update/data) scores LOW. Density-robust,
 * unlike an absolute BM25 floor (which silently over-gates small workspaces).
 */
export function idfWeightedCoverage(
  queryTerms: readonly string[],
  idfByTerm: Map<string, number>,
  docTerms: Set<string>
): number {
  if (queryTerms.length === 0) return 1;
  let matchedWeight = 0;
  let totalWeight = 0;
  for (const term of queryTerms) {
    const weight = idfByTerm.get(term) ?? 0;
    totalWeight += weight;
    if (docTerms.has(term)) matchedWeight += weight;
  }
  return totalWeight > 0 ? matchedWeight / totalWeight : 0;
}

export type RelevanceMode = 'ingestion' | 'emergence';

/**
 * The gate and the retriever must agree on what the document is.
 *
 * The MiniSearch index is built over two fields, `body` and `tagsText`, and tags
 * are scored (`tagsBoost: 1` in `DEFAULT_BM25_CONFIG`). If the coverage check read
 * `docBody` alone, BM25 could rank an atom highly because its tags matched and then
 * the gate would reject it because the body lacked those terms. Content tags only:
 * `scope:*` and `kind:*` are routing metadata, kept out of the index for the reason
 * recorded on `searchableTagsText`; letting them back in through the coverage
 * denominator would undo that.
 */
function coverageText(docBody: string, docTags: readonly string[]): string {
  const content = docTags.filter((t) => !t.includes(':'));
  return content.length ? `${docBody} ${content.join(' ')}` : docBody;
}

const LINK_IN_BODY = /\bhttps?:\/\/\S/i;

/**
 * An atom body as the search path reads it: one that carries a link also answers the
 * words "url" and "link". A memory holding an address says `https://...`, never
 * "url", so "url" was in no atom, took the largest idf in the query, and the
 * coverage gate dropped every candidate for "what the demo url". It goes in the
 * search gate, its idf (`buildSearchCoverageIdf`) and both search indexes, because
 * the gate and the retriever must agree on what the document says (see
 * `coverageText`). Search only: not in `coverageText` itself (which convention dedup
 * and emergence also read) and not in recall, where "link" is a common verb.
 */
export function searchableBody(body: string): string {
  return LINK_IN_BODY.test(body) ? `${body} url link` : body;
}

/**
 * Per-query IDF over the searched corpus, for the search path's coverage floor.
 *
 * `MIN_QUERY_COVERAGE = 0.6` is a hidden 100% bar on a two-term query: plain
 * coverage is `matched / total`, so a 2-term query can only score 0.0, 0.5 or 1.0,
 * and 0.5 < 0.6. Two words is the commonest shape a person types, and the gate
 * would silently demand that both terms appear verbatim, dropping every hit of a
 * query like `lint ceiling`. This is the defect `idfWeightedCoverage` was written
 * for ("a match on rare terms scores high coverage even when few, while an
 * off-topic query matching only common terms scores low"), so search uses it too.
 */
export function buildSearchCoverageIdf(
  entries: ReadonlyArray<{ readonly body: string; readonly tags: string[] }>,
  query: string
): Map<string, number> {
  const queryTerms = stemmedTokenize(query);
  if (queryTerms.length === 0) return new Map();
  const docTermSets = entries.map(
    (e) =>
      new Set(stemmedTokenize(coverageText(searchableBody(e.body), e.tags)))
  );
  return computeQueryTermIdf(docTermSets, queryTerms);
}

export function passesRelevanceGate(
  score: number,
  topScore: number,
  query: string,
  docBody: string,
  mode: RelevanceMode = 'ingestion',
  opts: {
    readonly docTags?: readonly string[];
    /**
     * Present only on the SEARCH path. Absent, the gate keeps plain coverage,
     * which is what ingestion dedup and emergence clustering were tuned on and
     * what their fixtures assert.
     */
    readonly idfByTerm?: Map<string, number>;
  } = {}
): boolean {
  const floor = mode === 'emergence' ? MIN_EMERGENCE_SCORE : MIN_SEARCH_SCORE;
  if (score < floor) return false;
  const text = coverageText(docBody, opts.docTags ?? []);
  const coverage = opts.idfByTerm
    ? idfWeightedCoverage(
        stemmedTokenize(query),
        opts.idfByTerm,
        new Set(stemmedTokenize(text))
      )
    : queryTermCoverage(query, text);
  if (coverage < MIN_QUERY_COVERAGE) return false;
  // Emergence mode counts every above-floor match as an independent vote, so
  // a single dominant match (e.g. a near-verbatim duplicate) must not gate
  // out the other paraphrases. Ingestion still uses the relative-score
  // filter to keep the convention-dedup helper's top-cluster discipline.
  if (mode === 'emergence') return true;
  const relativeScore = topScore > 0 ? score / topScore : 0;
  return relativeScore >= RELATIVE_SCORE_THRESHOLD;
}

/**
 * Ranking recency multiplier. The gentle ramp keys on `lastAccessedAt` (an injection
 * touch is a legitimate "recently relevant" signal). The 0.3 floor is
 * reinforcement-gated: it holds while the atom was reinforced within
 * `STALENESS_EXPIRY_WEEKS`, then erodes linearly to 0 over
 * `STALENESS_EXPIRY_RAMP_WEEKS`, so an atom injected often yet never used cannot
 * prop up its own floor. The expiry applies only when `reinforcedAt` (the atom's
 * `lastReinforcedAt`) is present: atoms written without it keep the flat 0.3 floor,
 * since keying expiry off `created` would demote relevant-but-old atoms. Decay still
 * falls back to `created` for them.
 */
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A standing rule does not age in ranking. A rule is no less true for sitting
 * unserved (a release procedure is correctly silent most weeks). Staleness would
 * take it to 0.3× after 7 weeks with no serve and to 0× at 16 weeks with no
 * reinforcement, and the candidates for one turn sit within a narrow cosine band
 * with only 25 reaching the reader, so a rule could never be nominated, and a rule
 * never nominated is never served, which is the only thing that would lift it.
 * Tasks, docs and run outcomes do go stale and keep the curve below.
 * `KG_STANDING_RULES_AGE=on` restores aging without a deploy.
 */
const STANDING_RULE_TYPES: ReadonlySet<string> = new Set([
  'convention',
  STORED_FACT_ATOM_TYPE,
]);

export function stalenessFactor(
  atom: Pick<ManifestEntry, 'type' | 'lastAccessedAt' | 'lastReinforcedAt'>
): number {
  if (
    STANDING_RULE_TYPES.has(atom.type) &&
    process.env.KG_STANDING_RULES_AGE !== 'on'
  ) {
    return 1;
  }
  const { lastAccessedAt, lastReinforcedAt: reinforcedAt } = atom;
  const weeks = (Date.now() - new Date(lastAccessedAt).getTime()) / WEEK_MS;
  const ramp = 1 - 0.1 * weeks;

  let floor = 0.3;
  if (reinforcedAt !== undefined) {
    const weeksSinceReinforced =
      (Date.now() - new Date(reinforcedAt).getTime()) / WEEK_MS;
    const overExpiry = weeksSinceReinforced - STALENESS_EXPIRY_WEEKS;
    if (overExpiry > 0) {
      floor = Math.max(0, 0.3 * (1 - overExpiry / STALENESS_EXPIRY_RAMP_WEEKS));
    }
  }

  return Math.max(floor, ramp);
}

/**
 * Gentle monotone confidence weight for the query-driven (long-atom) ranking.
 * Without it, long atoms would rank on `bm25 × staleness` with confidence used only
 * as a `< 0.3` gate, so reinforcement (+0.05) and decay (-0.05/wk) would maintain a
 * signal the serving path ignored. Confidence in [0.3, 0.95] maps to a [0.79, 0.985]
 * multiplier: a ~1.25× spread, enough to break near-ties yet too gentle to let a
 * high-confidence but weak atom override a strong BM25 signal. Relevance leads;
 * confidence only orders comparable hits. Short atoms fold confidence linearly via
 * `scoreByTagOverlap`.
 */
export function confidenceFactor(confidence: number): number {
  return 0.7 + 0.3 * confidence;
}

/**
 * The generalized "confidence" used by ranking: an atom's earned outcome `trust`
 * (Beta lower bound of its task-class win-rate via `ledgerTrustScore`) when it has
 * decided evidence and the feature is on, else the scalar `confidence` prior.
 * Gated by `KG_OUTCOME_RANKING_ENABLED` (default off). With the flag off, or on an
 * atom with no decided outcomes, it returns `entry.confidence` verbatim, so ranking
 * equals plain confidence ranking. With `KG_OUTCOME_EXPLORATION_ENABLED` also on,
 * the lower bound is replaced by a Thompson draw from the same Beta posterior
 * (`ledgerThompsonSample`), so under-tried atoms occasionally win a slot. The `rng`
 * is injectable and defaults to `Math.random`; empty-ledger atoms return `null`
 * from both estimators, so it is never invoked on cold data.
 */
export function rankingConfidence(
  entry: ManifestEntry,
  taskClass: string | undefined,
  rng: () => number = Math.random
): number {
  const base =
    process.env.KG_OUTCOME_RANKING_ENABLED === 'false'
      ? entry.confidence // default on; =false to disable
      : process.env.KG_OUTCOME_EXPLORATION_ENABLED !== 'false'
        ? (ledgerThompsonSample(
            entry.ledger,
            taskClass,
            entry.confidence,
            rng
          ) ?? entry.confidence)
        : (ledgerTrustScore(entry.ledger, taskClass, entry.confidence) ??
          entry.confidence);
  // An unproven, auto-inserted shared convention is recalled at a reduced weight until
  // it graduates (a genuine reinforcement). Off unless `KG_PROVISIONAL_RANKING=on`: a
  // rule graduates by being used, is used by being served, and is served by being
  // nominated, so marking it down at nomination is a loop. In Hybrid, the default,
  // that is most of a brain, and 0.7× is an 8% handicap in a narrow cosine band. The
  // reader still decides what is served, and the line says it is not yet reviewed.
  return entry.autoProvisional && process.env.KG_PROVISIONAL_RANKING === 'on'
    ? base * PROVISIONAL_CONFIDENCE_MULTIPLIER
    : base;
}

/**
 * The moat's ranking layer, shared so both retrieval engines apply it identically.
 * Folds a bounded [0,1] `relevance` (semantic cosine, or a normalized or coverage
 * lexical signal) through:
 *   - `stalenessFactor`: recency and decay (reinforcement-gated expiry), and
 *   - `confidenceFactor(rankingConfidence(...))`: earned outcome-trust plus the
 *     provisional `0.7×` multiplier for unproven auto-inserts.
 * This is the long-atom and two-arm formula `buildContextForRun` uses. Routing the
 * search engine's candidates through it keeps the invariant that both engines feed
 * the same moat.
 */
export function governedScore(
  entry: ManifestEntry,
  relevance: number,
  taskClass: string | undefined,
  rng: () => number = Math.random
): number {
  return (
    relevance *
    stalenessFactor(entry) *
    confidenceFactor(rankingConfidence(entry, taskClass, rng))
  );
}

export const STOPWORDS = new Set([
  // 2-letter function words (keep "ui","qa","ci","pr","db","ai","js","ts")
  'an',
  'as',
  'at',
  'be',
  'by',
  'do',
  'if',
  'in',
  'is',
  'it',
  'no',
  'of',
  'on',
  'or',
  'so',
  'to',
  'up',
  'we',
  // 3-letter
  'the',
  'and',
  'for',
  'are',
  'but',
  'not',
  'you',
  'all',
  'can',
  'has',
  'her',
  'was',
  'one',
  'our',
  'out',
  'had',
  'how',
  'its',
  'let',
  'may',
  'who',
  'did',
  'get',
  'got',
  'him',
  'his',
  'she',
  'too',
  'any',
  'few',
  'now',
  'own',
  'see',
  'set',
  'way',
  'try',
  'say',
  'yet',
  // 4-letter
  'that',
  'with',
  'have',
  'this',
  'will',
  'your',
  'from',
  'they',
  'been',
  'said',
  'each',
  'like',
  'into',
  'just',
  'over',
  'such',
  'take',
  'than',
  'them',
  'very',
  'some',
  'also',
  'here',
  'then',
  'what',
  'when',
  'only',
  'come',
  'made',
  'more',
  'most',
  'much',
  'must',
  'need',
  'want',
  'went',
  'were',
  'back',
  'even',
  'good',
  'work',
  'make',
  'both',
  'does',
  'done',
  // 5+ letter
  'which',
  'their',
  'about',
  'would',
  'could',
  'after',
  'where',
  'being',
  'these',
  'those',
  'there',
  'other',
  'still',
  'while',
  'every',
  'under',
  'never',
  'since',
  'might',
  'right',
  'think',
  'should',
  'really',
  'before',
  'currently',
  'already',
  /**
   * Inflections of the stopwords above, listed explicitly. The list is applied before
   * stemming (`stemmedTokenize` filters the raw surface form, then
   * `PorterStemmer.stem`), so `say` and `said` are dropped while `says` and `saying`
   * pass and stem to `sai`, readmitting it as a content term on both sides of the
   * match (the same tokenizer builds the MiniSearch index). Each form is one that
   * occurred in recorded retrieval logs. Generating inflections mechanically would
   * sweep up the `set` family, and `settings` is a product surface, not filler, so it
   * stays in. Adding a form removes it from the index as well as the query. Pinned by
   * `knowledge-graph.stopword-inflections.test.ts` in both directions.
   */
  'says',
  'saying',
  'works',
  'working',
  'worked',
  'needs',
  'needed',
  'needing',
  'gets',
  'getting',
  'makes',
  'making',
  'takes',
  'taking',
  'comes',
  'coming',
  'having',
  'doing',
  'trying',
  'thinking',
  'lets',
  'thats',
  'owns',
  'backs',
  'backed',
  'ones',
  'yours',
]);
// Conversational filler ("sure", "best", "totally") is deliberately not stopworded.
// As out-of-corpus (df=0) query terms they take max IDF weight in the coverage
// denominator: they measure how off-corpus a chatty message is, which keeps marginal
// single-stem matches under the injection floor. Stopwording them would loosen the
// floor and re-admit stem-collision noise ("landing-hero" matching `land`).

// Exported so a surface that ranks outside this file (the Ask endpoint) records
// the same `queryTokens` retrieval ranked on. A second tokenizer would make
// the split denominator compare two different token sets.
/**
 * The tag text that goes into the BM25 index, with metadata namespaces removed.
 *
 * A colon in a tag means the tag is metadata: content tags come from `normalizeTag`,
 * which cannot emit a colon, and only the namespaces appended by
 * `deriveConventionTags` (`scope:*`, `kind:*`) carry one. `defaultTokenize` splits
 * `scope:workspace` into `scope` and `workspace`, so without filtering every
 * workspace-scoped atom would BM25-match any query containing "workspace", and
 * `kind:convention` is the same bug. Only the index is filtered: `contentTagsOf` and
 * the tag-overlap scorers keep whole tag strings, and stripping there would change
 * edge topology and dedupe.
 */
/**
 * How far down a turn's ranking a suppressed atom may sit and still go to the
 * reader instead of being dropped. Three, the slots a hook prompt serves
 * (`HOOK_MAX_RANKED_ATOMS`): the cost measured was suppression removing one of
 * search's top 3, and each atom let through costs the reader one more line.
 */
export const SUPPRESSED_READ_TOP = 3;

/**
 * The reader score (0-10) a suppressed atom needs to be served anyway: the
 * rubric's "same subsystem and clearly applicable". Not the abstention bar (2),
 * which only removes the wrong topic: an atom whose own record says it is
 * rarely used has to be clearly right for this turn. On 122 prod prompts a
 * stand-in reader put 33% of the removed rules at 7 or more, against 46% of
 * what was served in their place.
 */
export const SUPPRESSED_KEEP_AT = 7;

/**
 * Kill switch for usage-earned suppression: `KG_ATOM_SUPPRESSION=off`.
 *
 * On by default, unlike the cuts in `turn-gate.ts`, which default off because each
 * cost measured recall for an unmeasured gain. Here the cost is bounded and known
 * (a small share of citations, counted pessimistically on a walk-forward) and the
 * gain is fewer injected characters at a lower dead-session rate. Read per call
 * rather than cached at module load, so the switch takes effect without a deploy.
 */
export function atomSuppressionEnabled(): boolean {
  return process.env.KG_ATOM_SUPPRESSION !== 'off';
}

export function searchableTagsText(tags: readonly string[]): string {
  return tags.filter((t) => !t.includes(':')).join(' ');
}

export function defaultTokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

/** The five curated intent classes. Order is the reported order. */
const CATEGORY_SIGNALS: ReadonlyArray<{
  stemmed: string;
  keywords: RegExp;
}> = [
  {
    stemmed: 'style',
    keywords:
      /\b(component|button|modal|dialog|dropdown|sidebar|layout|css|style|border|color|font|ui|frontend|react|design|theme|tailwind|radix|dark mode|spacing|padding|margin)\b/,
  },
  {
    stemmed: 'code',
    keywords:
      /\b(function|class|type|typescript|import|export|variable|const|let|async|await|promise|api|endpoint|service|controller|middleware|prisma|database|migration|schema|model|query|mutation|zustand|store|hook|server|express|auth)\b/,
  },
  {
    stemmed: 'test',
    keywords:
      /\b(test|spec|mock|coverage|jest|playwright|e2e|unit test|integration test|assert|expect)\b/,
  },
  {
    stemmed: 'tool',
    keywords:
      /\b(eslint|prettier|webpack|vite|docker|build|lint|prisma|migration|deploy|ci|cd|column|table|schema|index)\b/,
  },
  {
    stemmed: 'workflow',
    keywords:
      /\b(commit|branch|deploy|review|merge|pr|pull request|release|workflow|process)\b/,
  },
];

/**
 * Classify a query into zero or more of the five curated intent classes. Shared with
 * `KnowledgeGraphService.classifyQuery` (which delegates here) so the citation prior
 * can reuse it as the `queryClass` feature. One implementation, because a second
 * would drift and the prior's cells would mean different things at fit and serve
 * time. Safe to run over a recorded `queryTokens` array joined with spaces:
 * `defaultTokenize` lowercases and splits on non-alphanumerics but does not stem, so
 * the whole words and adjacent-word signals ("dark mode", "pull request") survive.
 * Stopword removal is the one lossy step, and none of the signal words is a stopword.
 */
export function classifyQueryText(query: string): string[] {
  const q = query.toLowerCase();
  const categories: string[] = [];
  for (const { stemmed, keywords } of CATEGORY_SIGNALS) {
    if (keywords.test(q)) {
      categories.push(stemmed);
    }
  }
  return categories;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Stemmed file-role tokens. `isFileTag` tests the Porter-stemmed form of the tag
 * against this set, so raw nouns like `service` (stem `servic`) classify correctly
 * whether the tag came from a pre-stemmed pipeline (`deriveTags`) or a raw caller.
 * The list covers Rust/Tauri (`runner`, `bind`, `command`, `transport`) and
 * frontend (`page`, `view`, `form`, `panel`, `modal`, `drawer`, `layout`) shapes
 * alongside the backend core.
 */
const FILE_TAG_STEMS = new Set<string>([
  'middlewar',
  'servic',
  'control',
  'compon',
  'rout',
  'hook',
  'util',
  'lib',
  'job',
  'handler',
  'provid',
  'adapt',
  'resolv',
  'worker',
  'factori',
  'helper',
  'modul',
  'runner',
  'runtim',
  'transport',
  'bind',
  'command',
  'migrat',
  'plugin',
  'endpoint',
  'page',
  'view',
  'form',
  'panel',
  'drawer',
  'modal',
  'layout',
  'repositori',
]);
