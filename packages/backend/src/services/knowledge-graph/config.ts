// Retrieval knobs: the defaults, and the environment variables that tune them.

import {
  KG_DEFAULT_COSINE_FLOOR,
  KG_DEFAULT_FUSION_COSINE_MIN,
  KG_EMBEDDING_MODEL,
  kgDefaultCosineBarFor,
} from '@/lib/kg/embedding-model';

const LOCAL_EMBEDDING_MODEL_ID = 'local/all-MiniLM-L6-v2';

/**
 * BM25 retrieval knobs shared by {@link KnowledgeGraphService.searchSpace}
 * and {@link KnowledgeGraphService.buildContextForRun}, tuned against the eval
 * set; `DEFAULT_BM25_CONFIG` holds the
 * defaults. The eval-runner overrides via its `--body-boost` / `--tags-boost`
 * / `--fuzzy` / `--prefix` flags to sweep variants.
 */
export interface BM25RetrievalConfig {
  bodyBoost: number;
  tagsBoost: number;
  fuzzy: number;
  prefix: boolean;
}

/**
 * Retrieval defaults tuned on an eval run.
 * - Body outweighs tags 4:1: tags converge on a small shared vocabulary, while
 *   body text carries the distinguishing terms.
 * - `fuzzy = 0`: on short technical queries, fuzzy matches turn off-topic
 *   negatives into weak hits above the cutoff.
 * - `prefix = false`: prefix expansion on common stems (`rout`, `manag`,
 *   `creat`) floods negatives with generic matches.
 */
export const DEFAULT_BM25_CONFIG: BM25RetrievalConfig = {
  bodyBoost: 4,
  tagsBoost: 1,
  fuzzy: 0,
  prefix: false,
};

/**
 * Known limitation: BM25 and category-match are intent-blind. A query like
 * `"not Zustand"` or `"avoid Zustand"` still scores high against `ka_conv_zustand`
 * because the negation token carries no semantic weight in the lexical match, and
 * the semantic arm does not robustly encode negation either. Treat negation
 * queries as untrusted and expect false positives on the negated entity.
 */
/** Absolute floor for ingestion dedup - catch garbage even when the top hit is weak. */
export const MIN_SEARCH_SCORE = 5;

/**
 * IDF-weighted coverage floor for the injection path (`buildContextForRun`).
 *
 * A weak BM25 hit (an off-topic query sharing a few common terms) would otherwise
 * survive and be injected. The gate is on idf-weighted coverage
 * (`idfWeightedCoverage`), not raw BM25 (which grows with corpus size) and not
 * plain coverage (which cannot tell "safari"+"401" from common-term noise).
 * 0.2 is recall-first: the lowest value that removes off-topic noise. Raising it
 * sheds sparse genuine matches; harder calls are left to rerank. Env-overridable.
 */
export const MIN_INJECTION_COVERAGE = Number(
  process.env.KG_MIN_INJECTION_COVERAGE ?? 0.2
);

/**
 * Composite injection gate on top of the coverage floor.
 *
 * A short chatter message leaves only a few distinctive terms after stopwording.
 * If just one of them is in-corpus, any atom containing that stem clears a purely
 * ratio-based floor (1 matched term of 3 is about 0.25 coverage). So a candidate
 * must also match at least min(MIN_INJECTION_MATCHED_TERMS, queryTerms.length)
 * distinct query terms: a one-word query passes on its single match, but a query
 * with two or more distinctive terms needs two independent matches. There is no
 * single-term dominance escape: one matched stem is not evidence of relevance.
 * Env-overridable.
 */
export const MIN_INJECTION_MATCHED_TERMS = Number(
  process.env.KG_MIN_INJECTION_MATCHED_TERMS ?? 2
);

/**
 * Guard for the one-term-query exception above. A query like "what to send?"
 * stopwords down to the single term `send`, which is the residue of a sentence,
 * not a deliberate lookup like "oauth". The discriminator is the term's corpus
 * frequency, not the raw message length (some clients pre-strip stopwords and send
 * only the surviving token). A single query term appearing in more than
 * SINGLE_TERM_RESIDUE_MAX_DF docs is a scattershot match and blocks injection,
 * while a rare deliberate lookup ("oauth", df <= 2), bare or inside a question,
 * still recalls its focused atoms.
 */
export const SINGLE_TERM_RESIDUE_MAX_DF = Number(
  process.env.KG_SINGLE_TERM_RESIDUE_MAX_DF ?? 2
);

/**
 * Graph-expansion tuning.
 *
 * On by default; set `KG_GRAPH_EXPANSION_ENABLED=false` to disable. It is
 * self-limiting: the top `KG_EXPAND_SEED_COUNT` lexical candidates seed a 1-hop
 * walk, and each neighbor enters the pool at
 * `seedScore × KG_EXPAND_DECAY × edge.weight × ownTrust`, strictly below its seed,
 * so it only claims a slot the lexical hits left empty. A seed whose degree
 * reaches `KG_EXPAND_HUB_MIN` (or the corpus p99, if higher) is a god node and is
 * not expanded through. All env-overridable.
 */
export const KG_EXPAND_SEED_COUNT = Number(
  process.env.KG_EXPAND_SEED_COUNT ?? 6
);
export const KG_EXPAND_DECAY = Number(process.env.KG_EXPAND_DECAY ?? 0.5);
export const KG_EXPAND_HUB_MIN = Number(process.env.KG_EXPAND_HUB_MIN ?? 50);

/**
 * Two further bounds on expansion. A discount bounds a neighbour's rank, but
 * nothing bounds the neighbourhood's size or asks whether the seed deserves to be one.
 *
 * `KG_EXPAND_MAX_PER_SEED`: how many neighbours one seed may contribute. 3 matches
 * the per-type allowance in `KG_TYPE_BUDGETS`, so expansion can fill a type's slots
 * but never define the bundle.
 *
 * `KG_EXPAND_MIN_SEED_RELEVANCE`: the relevance an atom must have earned before it
 * may pull others in. Default `2 × MIN_INJECTION_COVERAGE`. Both are read at call
 * time so an A/B can vary them per run.
 */
export const getExpandMaxPerSeed = (): number =>
  Number(process.env.KG_EXPAND_MAX_PER_SEED ?? 3);
export const getExpandMinSeedRelevance = (): number =>
  Number(
    process.env.KG_EXPAND_MIN_SEED_RELEVANCE ?? MIN_INJECTION_COVERAGE * 2
  );

/**
 * Semantic (embedding) retrieval.
 *
 * Two arms: the semantic arm (cosine >= `KG_COSINE_FLOOR` over prose atoms with a
 * current-model vector) unioned with the exact-distinctive lexical arm. Both feed
 * the same pipeline (scope, trust, decay, budget, cap).
 *
 * On by default; `KG_SEMANTIC_RETRIEVAL_ENABLED=false` is the kill switch and the
 * lexical A/B baseline, read at call time. On an embed outage (or an atom with no
 * or stale vector) the semantic arm contributes nothing: an outage degrades to
 * silence, not lexical noise.
 */
export const isSemanticRetrievalEnabled = (): boolean =>
  process.env.KG_SEMANTIC_RETRIEVAL_ENABLED !== 'false';

/**
 * Cross-encoder rerank mode. `off` | `shadow` | `live`.
 *
 * Defaults to `off`, so the reranker changes no ranking until it is measured. The
 * offline eval runs the corpus without embeddings (the jest `@harbor/ai` mock
 * returns `[]` from `embedText`), so it cannot score the semantic arm the reranker
 * exists to fix. `shadow` pays the call, logs how far it disagrees with the current
 * order, and changes nothing.
 */
export const getRerankMode = (): RerankMode => {
  const raw = (process.env.KG_RERANK_MODE ?? 'off').toLowerCase();
  return raw === 'live' || raw === 'shadow' ? raw : 'off';
};

export type RerankMode = 'off' | 'shadow' | 'live';

/** Which hook recall is asking: the first prompt, a later one, or a tool pull. */
export type HookRecallKind = 'first' | 'delta' | 'pull';

/**
 * The reader on a hook recall.
 *
 * `KG_RERANK_MODE=first_prompt` runs it live on a session's first prompt and
 * nowhere else, except in shadow on later prompts for the workspaces named in
 * `KG_RERANK_SHADOW_WORKSPACES` (comma-separated ids). `every_prompt` runs it live
 * on later prompts too, and still not on a tool pull, which is the agent's own
 * search. Any other value keeps one mode for every call. Every caller that does not
 * ask through here (MCP, the agent API, scripts) reads `getRerankMode()`, which
 * treats both values as `off`.
 */
export const rerankModeForHookRecall = (
  kind: HookRecallKind,
  workspaceId: string
): RerankMode => {
  const raw = (process.env.KG_RERANK_MODE ?? 'off').trim().toLowerCase();
  if (raw === 'every_prompt') return kind === 'pull' ? 'off' : 'live';
  if (raw !== 'first_prompt') return getRerankMode();
  if (kind === 'first') return 'live';
  if (kind !== 'delta') return 'off';
  const shadowed = (process.env.KG_RERANK_SHADOW_WORKSPACES ?? '')
    .split(',')
    .map((id) => id.trim());
  return shadowed.includes(workspaceId) ? 'shadow' : 'off';
};

/**
 * The abstention bar on the reranker's 0-10 scale. `null`, the default, keeps the
 * rerank stage a pure reorder.
 *
 * With a bar, `live` drops every candidate the reader scored below it and every
 * candidate past the judged head, because nothing vouched for those. A bundle left
 * with nothing is served as always-on only. `shadow` drops nothing and records how
 * many it would have dropped. Read per call; a blank, a non-number or anything
 * outside (0, 10] disables abstention.
 */
export const getRerankAbstainBelow = (): number | null => {
  const raw = process.env.KG_RERANK_ABSTAIN_BELOW?.trim();
  if (!raw) return null;
  const bar = Number(raw);
  return Number.isFinite(bar) && bar > 0 && bar <= 10 ? bar : null;
};

/**
 * How much of the governance factor survives on the reranked path.
 *
 * The score is `relevance × staleness × confidence`, and that second pair swings
 * far more than the top candidates' cosine does, so multiplying them would order
 * the bundle by tenure, not relevance. On the reranked path governance is
 * compressed to a tiebreaker: `1 - b·(1 - raw)` maps the raw factor into
 * `[1 - 0.763b, 1]`, a 1.13× band at `b = 0.15`. A floor-stale atom still loses to
 * a fresh one at equal relevance, but cannot beat an atom that is more relevant.
 */
export const getRerankGovernanceBand = (): number =>
  Number(process.env.KG_RERANK_GOVERNANCE_BAND ?? 0.15);
/**
 * The default is the embedding model's own (`KG_DEFAULT_COSINE_FLOOR`), for a turn
 * that compared `rulesCompared` rules (`kgDefaultCosineBarFor`). A set
 * `KG_COSINE_FLOOR` is used as it is, whatever the brain size.
 */
export const getCosineFloor = (rulesCompared?: number): number =>
  process.env.KG_COSINE_FLOOR === undefined
    ? kgDefaultCosineBarFor(KG_DEFAULT_COSINE_FLOOR, rulesCompared)
    : Number(process.env.KG_COSINE_FLOOR);
export const getDistinctiveMaxDf = (): number =>
  Number(process.env.KG_DISTINCTIVE_MAX_DF ?? SINGLE_TERM_RESIDUE_MAX_DF);

/**
 * Rank fusion of the two arms. Cosine between a short query and a long document is
 * structurally depressed, so on a short turn the semantic arm is often silent and
 * only IDF coverage survives. Fusing by rank is invariant to corpus size and query
 * length. The knobs shape the fusion input:
 *  - `KG_RANK_FUSION_ENABLED`: kill switch; `=false` restores `max(cos, coverage)`.
 *  - `KG_FUSION_COSINE_MIN`: the low backstop the semantic arm is read at when
 *    fusing. Not a relevance bar; it only keeps the bottom of a large cosine
 *    ranking out of the rank list.
 *  - `KG_FUSION_LIST_SIZE`: how many atoms each arm may nominate (top-k per
 *    retriever).
 */
export const isRankFusionEnabled = (): boolean =>
  process.env.KG_RANK_FUSION_ENABLED !== 'false';
/**
 * This is still an absolute cosine bar and carries the query-length weakness. Its
 * job is only to decide whether an atom may enter the semantic rank list, not to
 * order anything, and it sits low enough that most short turns clear it.
 *
 * 0.35 is a trade, not a knee: hand-labelled chatter tops out at 0.386 while short
 * substantive turns start at 0.361, so the two classes overlap and no value
 * separates them. At 0.30 chatter gains a voice; at 0.40 only about a quarter of
 * 1-3-term turns get a semantic arm. Deciding "is this turn a question at all"
 * belongs to the turn gate, not to this bar. Those numbers are on OpenAI's scale;
 * the local model has its own default (`KG_DEFAULT_FUSION_COSINE_MIN`), lowered on a
 * small brain the same way as the floor (`kgDefaultCosineBarFor`).
 */
export const getFusionCosineMin = (rulesCompared?: number): number =>
  process.env.KG_FUSION_COSINE_MIN === undefined
    ? kgDefaultCosineBarFor(KG_DEFAULT_FUSION_COSINE_MIN, rulesCompared)
    : Number(process.env.KG_FUSION_COSINE_MIN);
/**
 * The bar the semantic arm is read at by fused recall and by both search paths
 * (`searchWorkspace`, `searchSpace`). `Math.min` so an operator who raises
 * `KG_FUSION_COSINE_MIN` above the floor cannot accidentally narrow recall.
 *
 * Search uses this lower bar rather than `getCosineFloor()` because every search
 * is a question somebody chose to ask, so the chatter case the 0.35 trade guards
 * against does not reach it. `rulesCompared` is how many rules the arm scores
 * (`kgDefaultCosineBarFor`); without it the bars are the full-brain ones.
 */
export const getCosineReadFloor = (rulesCompared?: number): number =>
  Math.min(getCosineFloor(rulesCompared), getFusionCosineMin(rulesCompared));

/**
 * Local edition: gated fusion. Whether a turn is answered stays the cosine bar on its
 * best rule (`getCosineFloor`), so a turn no rule is close to stays silent as before.
 * What an answered turn serves is the meaning ranking and the keyword (BM25) ranking
 * fused with equal weight, over every rule either one reaches, not only the rules that
 * clear the bar or match two rare words.
 *
 * Why: with all-MiniLM-L6-v2, a rule a task needs often sits well under the bar
 * ("Add PwnedCheck to Security" against "descriptions must stay concise and neutral").
 * On 108 merged pull requests from 15 public repos, the needed rule was served on 43
 * instead of 30, and on the 2,275 real prompts silence where nothing applies stayed at
 * 72% while the best rule was served on 33% instead of 28%.
 * Off with `KG_LOCAL_GATED_FUSION=false`; never on for the hosted model, whose bars
 * were measured for the cascade.
 */
export const isLocalGatedFusionEnabled = (): boolean =>
  KG_EMBEDDING_MODEL === LOCAL_EMBEDDING_MODEL_ID &&
  process.env.KG_LOCAL_GATED_FUSION !== 'false';
/**
 * Local edition, with gated fusion: the agreement gate. A turn whose best rule stays
 * under the bar is still answered when one of the keyword ranking's best
 * `topHits` hits is a rule the meaning arm reads within `below` of the bar: two
 * rankings that point at the same rule are evidence a single weak cosine is not.
 *
 * Why: on a small brain (one repo's agent file, 15 to 90 rules) the needed rule's
 * cosine to a task often sits just under the size-aware bar, so the turn went silent.
 * Measured through the prompt hook, replayed in process
 * (`__tests__/recall-bench/recall-replay.bench.ts`): the needed rule was served on 49
 * of 108 public pull requests instead of 44, and on 32 of 113 in a second set of 15
 * repos instead of 20. On the 2,275 real prompts, silence where nothing applies went
 * from 67% to 66%, and from 66-67% to 60-65% on brains of 20, 40 and 80 of their rules.
 * A looser bar buys the same answers only by giving up that silence (15% at 40 rules).
 * `below` 0.20 kept the first two numbers and dropped the 40-rule silence to 39%.
 *
 * Off with `KG_LOCAL_AGREEMENT_GATE=false`; null whenever gated fusion is off.
 */
export const getLocalAgreementGate = (): {
  below: number;
  topHits: number;
} | null =>
  process.env.KG_LOCAL_AGREEMENT_GATE === 'false'
    ? null
    : {
        below: Number(process.env.KG_LOCAL_AGREE_BELOW ?? 0.15),
        topHits: Number(process.env.KG_LOCAL_AGREE_TOP_HITS ?? 3),
      };
/**
 * The cosine a rule needs to enter the meaning ranking on an answered turn under gated
 * fusion. Low on purpose: it only keeps unrelated rules out of the list. Whether the turn
 * is answered at all is decided by the bar.
 */
export const getLocalFusedReadFloor = (): number =>
  Number(process.env.KG_LOCAL_FUSED_READ_FLOOR ?? 0.1);
export const getFusionListSize = (): number =>
  Number(process.env.KG_FUSION_LIST_SIZE ?? 25);
/**
 * The semantic arm's say, relative to the lexical arm's 1.0.
 *
 * Equal weight is an ASSUMPTION, and it is the one that failed first. At
 * 1.0 the A/B against cited atoms went 66.7% → 52.9% served: fusion pulled the
 * known-good atom into the top 8 more often (93.1% → 96.6%) and then lost the
 * 2–3 bundle slots to newcomers the semantic arm had nominated. The arms are not
 * equally trustworthy on this corpus - a lexical hit means the atom uses the
 * query's own rare words, while a 0.35 cosine on a short query is barely above
 * the noise floor of the whole pool.
 */
/**
 * The default fusion weight for the semantic arm. Equal weight loses against real
 * data: on atoms agents actually cited, the sweep was monotone upward from `w = 1`
 * and putting the lexical arm first was clearly worse. A 0.35 cosine on a short
 * query orders better than the lexical arm at its best, because IDF coverage
 * saturates and BM25 rewards an atom that merely quotes the question.
 *
 * Above about 1.4 this degenerates to a cascade: a lexical rank-1 contributes
 * `1/(k+1) ≈ 0.0164`, so it only outranks a semantic rank-`j` while
 * `w < 0.0164 × (k + listSize)`. It stays a dial for live ramps. Identifiers score
 * high on both arms, so letting the semantic arm lead costs nothing there.
 */
const SEMANTIC_LEADS = 1000;
export const getFusionSemanticWeight = (): number =>
  Number(process.env.KG_FUSION_SEMANTIC_WEIGHT ?? SEMANTIC_LEADS);

/**
 * Corroboration in the exact-distinctive arm.
 *
 * A term in exactly one document is maximally distinctive: right for an
 * identifier, wrong for a word that occurs once by accident ("reply" matching an
 * atom about "replies"). So the arm requires corroboration.
 * `KG_MIN_DISTINCTIVE_MATCHES`: how many distinct distinctive terms an atom must
 * match (2). `KG_DISTINCTIVE_SOLO_COVERAGE`: the escape hatch a single match must
 * clear instead, since a one-word lookup (`zustand`) has one distinctive term; see
 * `getDistinctiveSoloCoverage`. Both are read at call time.
 */
export const getMinDistinctiveMatches = (): number =>
  Number(process.env.KG_MIN_DISTINCTIVE_MATCHES ?? 2);

/**
 * The corpus-relative half of `distinctiveMaxDf`.
 *
 * A term is specific if it concentrates in a small share of the brain, not if it
 * appears in at most N documents. 0.15 sits between the two measured cases:
 * `prisma` is about 7% of documents (specific) while generic verbs like `run` sit
 * near 40%. The absolute `distinctiveMaxDf` is kept alongside it as the
 * small-corpus floor, since on a 10-atom brain 15% is less than two documents.
 */
export const getDistinctiveMaxDfRatio = (): number =>
  Number(process.env.KG_DISTINCTIVE_MAX_DF_RATIO ?? 0.15);

/**
 * The lower bound on a topic term.
 *
 * A term matched by one document is a homonym lottery and needs corroboration; a
 * term matched by a cluster of them is a word the corpus is demonstrably about, and
 * matching it is evidence on its own. Below this df a single match still needs
 * corroboration; above it (and under `getDistinctiveMaxDfRatio`) it does not. 3 is
 * the smallest value that means "more than a pair".
 */
export const getTopicTermMinDf = (): number =>
  Number(process.env.KG_TOPIC_TERM_MIN_DF ?? 3);
/**
 * The share of the answerable query one distinctive match must exceed to stand
 * without corroboration. Strictly greater, so 0.5 means "a majority" and `1`
 * disables the escape hatch.
 *
 * A bare lookup matches nearly all of the query's idf mass. Real work turns do not
 * ride the solo path: they corroborate with a second distinctive term or match the
 * query's whole answerable vocabulary. The bar removes atoms that chatter matched
 * on one common word (`ok go on` and `go`). It does not fix "thanks that worked":
 * `work` is the only answerable term there, so matching it is full coverage.
 */
export const getDistinctiveSoloCoverage = (): number =>
  Number(process.env.KG_DISTINCTIVE_SOLO_COVERAGE ?? 0.5);

/**
 * The share of the answerable query an atom must carry to be worth interrupting a
 * conversation that is already running. Default 0 (off); set
 * `KG_MID_SESSION_MIN_ANSWERABLE_COVERAGE=0.5` to enable.
 *
 * It keys on position, which is free and already on the wire. A first recall is a
 * cold start, so a wrong guess is cheap; a mid-session recall guesses that the
 * topic moved while the model already has the conversation. It ships off because
 * knowledge is atomic: the more topics a query names, the less of its idf mass any
 * one atom can carry, so a majority bar removes atoms from the richest queries.
 */
export const getMidSessionMinAnswerableCoverage = (): number =>
  Number(process.env.KG_MID_SESSION_MIN_ANSWERABLE_COVERAGE ?? 0);

/**
 * Process-local query-embedding cache (mirrors `contradiction.service.ts`'s
 * semantic-narrow cache). A recall embeds the intent query ONCE; the atom
 * vectors are already resident (persisted at capture / by the backfill),
 * so steady-state a recall makes at most one embed call, and repeat turns with
 * the same query make zero. Keyed by the raw trimmed query - bounded by FIFO
 * eviction. Process-local by design (no shared store); each backend warms its
 * own within the first calls.
 */
const QUERY_EMBED_CACHE_MAX = 2000;
export const queryEmbedCache = new Map<string, number[]>();
export function queryEmbedCacheGet(query: string): number[] | undefined {
  return queryEmbedCache.get(query);
}
export function queryEmbedCacheSet(query: string, vec: number[]): void {
  // FIFO eviction: Map preserves insertion order, so the first key is oldest.
  if (queryEmbedCache.size >= QUERY_EMBED_CACHE_MAX) {
    const oldest = queryEmbedCache.keys().next().value;
    if (oldest !== undefined) queryEmbedCache.delete(oldest);
  }
  queryEmbedCache.set(query, vec);
}

/**
 * Hybrid retrieval-touch tuning.
 *
 * Retrieval is not real usage, so it must not move ranking the way a successful
 * outcome does. `recordSuccessfulInjection` applies a tiny confidence nudge, and
 * only once per `RETRIEVAL_TOUCH_WINDOW_MS` per atom: a stateless, multi-instance
 * safe dedupe (keyed on the atom's own `lastAccessedAt`) that collapses the
 * near-simultaneous session-start retrieval paths into one touch. The real
 * confidence gain (+0.05 on tag-overlap, -0.02 decay on miss) is earned at outcome
 * time in `reinforceFromCompletion`.
 */
export const RETRIEVAL_TOUCH = 0.01;
export const RETRIEVAL_TOUCH_WINDOW_MS = Number(
  process.env.KG_RETRIEVAL_TOUCH_WINDOW_MS ?? 5 * 60 * 1000
);

/**
 * Staleness expiry tier. `stalenessFactor` floors at 0.3 so a relevant-but-cold
 * atom keeps ranking. The floor holds only while the atom was reinforced within
 * `STALENESS_EXPIRY_WEEKS`; past that it erodes linearly to 0 over the next
 * `STALENESS_EXPIRY_RAMP_WEEKS`, so a cold, unused atom ranks down (and, with the
 * decay clock keyed on the same recency, gets pruned). It keys on reinforcement,
 * not injection, so injecting a stale atom cannot refresh its own floor.
 * Env-overridable.
 */
export const STALENESS_EXPIRY_WEEKS = Number(
  process.env.KG_STALENESS_EXPIRY_WEEKS ?? 8
);
export const STALENESS_EXPIRY_RAMP_WEEKS = Number(
  process.env.KG_STALENESS_EXPIRY_RAMP_WEEKS ?? 8
);

/**
 * Looser floor for paraphrase clustering at convention emergence time
 * (`findSimilarConventions({mode: 'emergence'})`). Same lexical signal - looser
 * threshold to admit rewordings of the same rule. Value subject to
 * eval-runner tuning; start at 2 and tighten if precision tanks.
 */
export const MIN_EMERGENCE_SCORE = 2;

/** Results below this fraction of the top score are dropped. */
export const RELATIVE_SCORE_THRESHOLD = 0.35;

/**
 * Minimum coverage of the query a search result must carry.
 *
 * Coverage is a fraction of the query, so a 2-term query can only score 0.0, 0.5
 * or 1.0. A bar of 0.6 would silently demand that both terms appear, and a
 * two-term query that matched many atoms on one term would return nothing. 0.5
 * admits those. Lower bars barely move recall, and at 0.2 precision collapses.
 * The chatter negatives enter through the solo-match escape, not through this bar.
 */
export const MIN_QUERY_COVERAGE = 0.5;

/**
 * Always-on recall caps: a curated few short directives, never a wall of policy.
 * They bound the standing-rule block so it cannot crowd out ranked recall or the
 * char budget even if a workspace over-pins.
 *
 * This is the only ceiling on standing rules. `selectAlwaysOnAtoms` breaks when it
 * hits either bound, so a workspace that pins twelve rules injects five and is told
 * nothing; `previewRepoContext` therefore publishes the pinned count beside the
 * injected one.
 */
export const ALWAYS_ON_MAX_RULES = 5;
export const ALWAYS_ON_MAX_CHARS = 800;
