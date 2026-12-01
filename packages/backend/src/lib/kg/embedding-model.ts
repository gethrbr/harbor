/**
 * The single embedding-model literal shared by the two knowledge-graph
 * subsystems that embed atom prose:
 *   1. semantic recall - `knowledge-graph.service.ts` (`embedAtomBody` /
 *      `embedAtomBodies` tag every persisted vector with it; `embedQuery` +
 *      `computeSemanticCosines` compare only same-model vectors), and
 *   2. the contradiction detector - `contradiction.service.ts` `scoreSemanticPool`.
 *
 * Kept as a local backend literal, not imported from `@harbor/ai`'s
 * `OPENAI_DEFAULT_EMBEDDING_MODEL`, so it survives the AI-package test auto-mock
 * (which returns empty embeddings, so an import would resolve to `undefined`).
 *
 * Both subsystems pin this value explicitly (pass it to `embedText` /
 * `embedTexts` and fold it into any vector-cache key) rather than relying on the
 * package default. A default bump then cannot silently mix or mislabel vectors
 * across the two independent caches.
 *
 * The local edition embeds on the machine itself, with no key and no network
 * (`@harbor/ai` `local-embeddings.ts`). Read once at load: the edition is fixed
 * for the life of a process (`config/edition.ts`). The same literal as the AI
 * package's `LOCAL_EMBEDDING_MODEL`, for the auto-mock reason above;
 * `embedding-model.test.ts` holds the two together.
 */
export const KG_EMBEDDING_MODEL =
  process.env.HARBOR_EDITION === 'local'
    ? 'local/all-MiniLM-L6-v2'
    : 'text-embedding-3-small';

/**
 * The semantic arm's cosine bars when `KG_COSINE_FLOOR` and `KG_FUSION_COSINE_MIN`
 * are not set. They belong to the model above: a cosine means something only on the
 * scale of the model that produced it, and all-MiniLM-L6-v2 scores the same
 * (prompt, rule) pair lower than OpenAI's model does.
 *
 * Local: 0.32 for both. On 2,275 real prompts with a reader's 0-10 labels, MiniLM at
 * 0.32 stays silent on 81% of the prompts where no rule applies, which is the trade
 * the hosted model runs at (OpenAI vectors at 0.35: 80%), and serves the best rule on 32% of
 * the others. At the hosted model's bars it served the best rule on 19% (0.40) to 27%
 * (0.35). On a 48-case retrieval set over 375 rules, through the prompt hook, it
 * finds a right rule for 36 of 42 prompts instead of 33, and 8 of 10 reworded ones
 * instead of 5, with the same 4 of 20 chatter prompts served as before.
 *
 * Cloud: unchanged (prod sets `KG_COSINE_FLOOR=0.35` itself).
 *
 * These are the bars for a full brain. `kgDefaultCosineBarFor` lowers the local ones
 * on a brain of fewer rules.
 */
const LOCAL_MODEL_COSINE_BAR = 0.32;
export const KG_DEFAULT_COSINE_FLOOR =
  KG_EMBEDDING_MODEL === 'local/all-MiniLM-L6-v2'
    ? LOCAL_MODEL_COSINE_BAR
    : 0.4;
export const KG_DEFAULT_FUSION_COSINE_MIN =
  KG_EMBEDDING_MODEL === 'local/all-MiniLM-L6-v2'
    ? LOCAL_MODEL_COSINE_BAR
    : 0.35;

/** The brain size the local bar holds at; smaller brains get a lower bar. */
const LOCAL_BAR_FULL_BRAIN_RULES = 375;
/** How far the local bar drops for each factor of e fewer rules compared. */
const LOCAL_BAR_DROP_PER_LOG_RULES = 0.032;
/** The smallest brain the drop was measured on. Smaller ones keep its bar. */
const LOCAL_BAR_SMALLEST_MEASURED_RULES = 5;

/**
 * The default cosine bar for a turn that compared `rulesCompared` rules.
 *
 * The bar exists to keep a prompt that no rule answers silent, and what such a prompt
 * scores against its best rule is the largest of `rulesCompared` unrelated cosines.
 * That largest value grows with the number of rules, so a fixed bar is stricter on a
 * small brain than on a big one: on 2,275 real prompts with a reader's labels, MiniLM
 * at 0.32 stayed silent on 93% of the prompts where nothing applies in a 25-rule brain
 * and on 73% in a 497-rule brain. The local bar is lowered by
 * `LOCAL_BAR_DROP_PER_LOG_RULES` per natural-log step below
 * `LOCAL_BAR_FULL_BRAIN_RULES`, which holds that silence between 72% and 75% from 5 to
 * 497 rules. Over random 25-rule draws of the real rules, with the best rule kept in,
 * the best rule is then served on 58% of the prompts that have one instead of 37%;
 * over 121-rule draws, 41% instead of 35%.
 *
 * Only for the local model, whose scale the drop was measured on. The cloud, an
 * unknown count and a brain of `LOCAL_BAR_FULL_BRAIN_RULES` rules or more keep `bar`.
 */
export function kgDefaultCosineBarFor(
  bar: number,
  rulesCompared: number | undefined
): number {
  if (KG_EMBEDDING_MODEL !== 'local/all-MiniLM-L6-v2') return bar;
  if (rulesCompared === undefined) return bar;
  if (rulesCompared >= LOCAL_BAR_FULL_BRAIN_RULES) return bar;
  const rules = Math.max(rulesCompared, LOCAL_BAR_SMALLEST_MEASURED_RULES);
  return (
    bar -
    LOCAL_BAR_DROP_PER_LOG_RULES * Math.log(LOCAL_BAR_FULL_BRAIN_RULES / rules)
  );
}

/**
 * The least time a query embed is worth starting with. `embedQuery` is the one
 * stage before the reader that waits on a vendor, and the reader after it steps
 * aside under `RERANK_MIN_BUDGET_MS`. Under this many ms of headroom the call is
 * not made and the turn rides the lexical arm, exactly as on an embed outage.
 */
export const KG_QUERY_EMBED_MIN_BUDGET_MS = 300;

/**
 * How long a query embed may stay silent before a second copy is sent
 * (`hedgedCall`). A backup copy costs one short text of embedding tokens, which
 * is negligible.
 */
export const KG_QUERY_EMBED_HEDGE_MS = 1_000;
