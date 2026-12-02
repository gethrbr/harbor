import {
  generateCompletion,
  embedTexts,
  isProviderAvailable,
  maskIdentifiers,
  cosineSimilarity,
  type MeterContext,
} from '@harbor/ai';
import {
  ContextScopeLevel,
  ConventionStatus,
  LearningKind,
  Prisma,
  type Convention,
  type ConventionCategory,
} from '@prisma/client';

import { KG_CONFLICT_MODEL } from '@/lib/constants/kg-models';
import { CONVENTION_ATOM_PREFIX, FACT_ATOM_PREFIX } from '@/lib/kg/atom-keys';
import {
  classifyConflictPair,
  ESCALATION_MODEL,
  type ConflictLabel,
} from '@/lib/kg/conflict-classifier';
import { KG_EMBEDDING_MODEL } from '@/lib/kg/embedding-model';
import {
  CAPTURE_SIGNAL_KIND,
  type RealitySignalKind,
} from '@/lib/kg/reality-signal';
import { workspacePii } from '@/lib/kg/workspace-people';
import logger from '@/lib/utils/logger';
import {
  lexicalCandidate,
  levenshteinSimilarity,
  normalize,
  similarityAtLeast,
  withoutSharedTopic,
} from '@/lib/utils/string-similarity';
import { resolveWorkspaceUsageActor } from '@/lib/utils/usage-actor';

import { BaseService } from './base.service';

// Semantic conflict detection at approve time.
//
// A Levenshtein near-dupe check (>=0.8) is not a contradiction detector, and
// listing every active convention in the same category as a "potential
// conflict" drowns the real signal. This service produces a ranked list of
// actual conflict candidates for a proposed rule body + scope, scored by three
// signals:
//
//   1. lexicalScore - normalised Levenshtein similarity. A 0.85+ near-dupe
//                      of an active rule is almost always either a true
//                      duplicate (auto-archive on approve) or a contradiction
//                      (different scope, same lexical pattern).
//
//   2. negationScore - heuristic that fires when one side carries a negation
//                      token ("don't", "never", "avoid", "without", "no",
//                      "stop", "not") and the other side doesn't, and the
//                      non-negation tokens overlap significantly. "Always use
//                      pnpm" vs "don't use pnpm" reads lexically close, which
//                      is the failure mode an LLM rerank is meant to catch.
//
//   3. semanticScore - always on. Requires the key of KG_CONFLICT_MODEL's
//                      provider (OpenAI). An LLM pass classifies the top-N
//                      lexical+negation candidates as "contradicts" /
//                      "agrees" / "unrelated" with confidence. The score is
//                      only promoted on a "contradicts" verdict: the negation
//                      heuristic handles the obvious cases lexically, so the
//                      LLM call is reserved for paraphrased contradictions
//                      ("use yarn" vs "always pnpm").
//
// Final score = max(lexical, negation, semantic). WARN at >=0.7, BLOCK at
// >=0.85. Every candidate above MIN_SHOW is surfaced so the UI can render
// "Potential conflict" rows below the warn line too.
//
// This runs at approve time, not at staging: dedup at the source handles
// paraphrase clustering, and this is the last fence before a contradicting
// rule lands.

export interface ContradictionCandidate {
  id: string;
  body: string;
  category: ConventionCategory;
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
  score: number;
  severity: 'POTENTIAL' | 'WARN' | 'BLOCK';
  kind: 'NEAR_DUPLICATE' | 'NEGATION' | 'SEMANTIC';
  reason: string;
}

/** A verdict that names a relationship worth a reviewer's click. */
export type PairLabel = Exclude<ConflictLabel, 'UNRELATED'>;

/**
 * Labels one candidate pair for the admission gate. Absent, the model's
 * classifier does it. `null` means not judged, which the gate treats as silence.
 */
type PairJudge = (candidate: {
  readonly id: string;
  readonly body: string;
}) => Promise<ConflictLabel | null>;

/**
 * Whether the classifier's model has a key here. With none (the local edition
 * runs keyless by design), nothing in this file may call it: the recording agent
 * judges instead, or the lexical check runs.
 */
export function conflictModelAvailable(): boolean {
  return isProviderAvailable(KG_CONFLICT_MODEL.provider);
}

/** The recording agent's answers, by the id of the rule or fact it was shown. */
export function agentAnswerJudge(
  answers: ReadonlyMap<string, ConflictLabel>
): PairJudge {
  return async (candidate) => answers.get(candidate.id) ?? null;
}

export interface FindContradictionsInput {
  workspaceId: string;
  body: string;
  category?: ConventionCategory | null;
  target: {
    scopeLevel: ContextScopeLevel;
    spaceId: string | null;
  };
  excludeIds?: string[];
  /**
   * Also run the semantic narrow and the 4-way classifier, and fold any
   * confirmed contradiction into the returned candidates.
   *
   * The approve dialog's warning panel reads this method, which starts from the
   * pure-lexical narrow and returns `[]` the moment that is empty. The lexical
   * narrow rarely finds a reworded reversal, so without this the panel that
   * exists to stop someone with manage rights approving one would mostly show nothing.
   *
   * Gated by the caller (it costs ≤K classifier calls), and additive: the
   * lexical result is unchanged byte-for-byte when the flag is off or when the
   * classifier finds nothing.
   */
  classifySemantic?: boolean;
  /**
   * The person who opened the approve dialog, who pays for its model pass.
   * Absent, the pass is billed to the workspace owner.
   */
  requestedBy?: string;
}

interface FindContradictionsResult {
  candidates: ContradictionCandidate[];
  usedLlm: boolean;
}

export const CONTRADICTION_THRESHOLDS = {
  MIN_SHOW: 0.5,
  WARN: 0.7,
  BLOCK: 0.85,
} as const;

// Negation tokens - kept English-only on purpose; Harbor's chat surface
// is English-first today and any wider sweep should ship with the i18n pass.
const NEGATION_TOKENS = new Set<string>([
  'no',
  'not',
  'never',
  'dont',
  'doesnt',
  'didnt',
  'cant',
  'cannot',
  'wont',
  'shouldnt',
  'mustnt',
  'avoid',
  'without',
  'stop',
  'forbid',
  'forbidden',
  'banned',
  'disallow',
  'disallowed',
  'deprecated',
  'discouraged',
]);

/** What the rerank prompt says it is classifying, as each edition says it. */
const RULE_PAIRS = 'pairs of coding rules';

const LLM_RERANK_MAX_CANDIDATES = 10;
/**
 * The approve dialog's LLM pass gives up after this and falls back to lexical
 * scoring. Sized above the usual latency of `KG_CONFLICT_MODEL` with 10
 * candidates, a cold connection included. The clock starts after the masking
 * list of the workspace's people loads.
 */
export const LLM_TIMEOUT_MS = 4000;

// Auto-path gate: the write-path cost bound. Classify at most the top-K
// stage-1 scorers with the 4-way defeasible classifier. The dominant cost is
// benign inserts (no contradiction to early-exit on) paying K classify calls
// each, so K is the cost dial. A true contradiction is about the same subject as
// the rule it negates, so it is usually the closest semantic neighbour and a
// small K keeps near-full recall at a fraction of the calls. Default 2 is a
// rank-1 hit plus a rank-2 safety margin. `KG_GATE_TOPK` tunes it without a
// deploy (1 = cheapest, 3 = conservative). Exported so the recall harness
// measures the same top-K the live gate classifies.
export const GATE_CLASSIFY_MAX_CANDIDATES =
  Number(process.env.KG_GATE_TOPK) || 2;

// The supersession check: the incumbent direction's own top-K, deliberately not
// the gate's.
//
// The gate's K=2 is tuned on short, synthetic, single-subject probes. A real
// approved rule is a paragraph carrying its own evidence, so its nearest
// semantic neighbours are other paragraphs about the same subsystem, and a real
// reversal can sit below rank 2.
//
// The cost models differ too, which is why one dial cannot serve both: the gate
// pays K classify calls on every benign auto-insert, while this pays at most K
// on every human approval.
export const SUPERSESSION_CLASSIFY_MAX_CANDIDATES =
  Number(process.env.KG_SUPERSESSION_TOPK) || 3;

// Semantic (embedding) narrowing cosine floor. text-embedding-3-small puts a rule
// and its meaning-opposite near-neighbour well above unrelated same-category rules;
// this floor admits the true contradiction while keeping the classified top-K small.
// Recall-first (stage 2 is the precision gate) - tuned via contradiction-recall-eval.ts.
const SEMANTIC_MIN_COSINE = 0.35;

/**
 * The admission narrow's pool cap: the N most recently updated eligible rules
 * one call is allowed to see.
 *
 * A small cap leaves the oldest rules, the likeliest to have gone stale, outside
 * the window on every call, which cuts admission recall. A wider pool did not
 * add false positives in the recall eval.
 *
 * The cap stays bounded: the scan is linear in the corpus, so an unbounded read
 * would block the event loop on a very large workspace. 2000 is a runaway-stop,
 * not a recall policy; a workspace that outgrows it degrades gradually.
 *
 * Named and env-tunable so a recall eval can dial it. It is a
 * module-level `const` read at import, so sweep it with one process per value.
 *
 * This is the admission dial only. The sensor reads its own pool
 * ({@link ContradictionService.fetchSensorPool}); a coverage read must not be
 * bounded by an admission-recall decision.
 */
export const SCOPED_ACTIVES_TAKE =
  Number(process.env.KG_SCOPED_ACTIVES_TAKE) || 2000;

/**
 * How many least-recently-checked rules the SENSOR's own read pulls.
 *
 * Bounded because the lexical narrow is O(pool x |body|^2), so an unbounded
 * sensor read would make every capture pay for the whole corpus. The cap is
 * about a second of CPU per capture, and rotation covers the rest: a rule missed
 * by today's pass is at the front of tomorrow's queue.
 */
export const SENSOR_POOL_TAKE = Number(process.env.KG_SENSOR_POOL_TAKE) || 600;

/**
 * The Fact sensor's pool cap.
 *
 * Bounded for the same reason as {@link SENSOR_POOL_TAKE}, and set an order of
 * magnitude lower because the population is far smaller. 200 is a runaway-stop,
 * not a coverage policy: a workspace that outgrows it degrades gradually instead
 * of paying for the whole table on every capture.
 */
export const FACT_SENSOR_POOL_TAKE =
  Number(process.env.KG_FACT_SENSOR_POOL_TAKE) || 200;

/**
 * How many Fact candidates may be classified per capture.
 *
 * K=1: a Fact pool is small, so one classify call per capture sweeps it
 * quickly and a second slot buys rotation speed the population does not need.
 *
 * Its own budget, not a share of the convention sweep's: a few rows competing
 * with hundreds of conventions for two slots would lose every time, and one
 * busy sensor would starve the others.
 */
export const FACT_SENSOR_CLASSIFY_MAX_CANDIDATES =
  Number(process.env.KG_FACT_SENSOR_TOPK) || 1;

/**
 * The columns a narrow needs, so one scorer serves every pool.
 *
 * `scoreLexicalPool` / `scoreSemanticPool` read exactly these five fields, and
 * `Convention` satisfies the shape structurally, so a second table costs a type,
 * not a second copy of the scoring. One copy of the scoring keeps the arms from
 * drifting into disagreeing about what a candidate is.
 *
 * `body` is `Fact.content`, never `name` / `description`: the short
 * columns are truncated prefixes of `content`, so scoring them would score a
 * copy of its first few hundred characters.
 */
export interface SensorPoolRow {
  id: string;
  body: string;
  category: ConventionCategory;
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
}

/**
 * How many of the sensor's own candidates may be classified per capture.
 *
 * Not the same dial as {@link GATE_CLASSIFY_MAX_CANDIDATES}, and it must not be
 * folded into it. The gate's K is an admission recall/cost trade; this one buys
 * coverage. Only candidates the admission pass did not already classify cost a
 * call, so the bill is proportional to the coverage actually gained.
 */
export const SENSOR_CLASSIFY_MAX_CANDIDATES =
  Number(process.env.KG_SENSOR_TOPK) || 2;

// ── Semantic-narrowing embedding cache ──────────────────────────────────────
// Without this the gate embeds the proposed body and every ACTIVE rule in scope on
// each call. Under concurrent load that batch embed exceeds its timeout, and
// `gateNarrow` falls back to lexical-only: the detector looks alive but catches
// almost nothing. Caching each rule's vector by (id, body-hash) means a warm
// call embeds only the new challenger (1 text), so the whole-pool embed (and its
// timeout) happens once per rule, never once per call. A rule body
// is immutable once ACTIVE, so the hash key both dedupes and self-invalidates on
// the rare edit. Process-local by design (no shared store); each backend process
// warms its own cache within the first few calls per workspace.
const SEMANTIC_EMBED_CACHE_MAX = 5000; // ~60MB at 1536 float64; ~25 workspaces of 200 rules
// Cold-start (empty-cache) pool embed is chunked so no single request is large
// enough to exceed the embed timeout (one whole-pool call could, and the gate
// then silently drops to lexical). Each chunk caches as it arrives, so warm-up
// survives a partial failure.
const SEMANTIC_EMBED_CHUNK = 64;
const semanticEmbedCache = new Map<string, number[]>();

/** Cheap, stable FNV-1a hash of a rule body → cache-key suffix (self-invalidates on edit). */
function bodyHash(body: string): string {
  let h = 2166136261;
  for (let i = 0; i < body.length; i++) {
    h ^= body.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

// The model is folded into the cache key so a future `KG_EMBEDDING_MODEL` bump
// can never serve a stale-model vector from this process-local cache: the new key
// misses → the rule re-embeds under the new model. Same-model shape as the recall
// path's `embeddingModel === KG_EMBEDDING_MODEL` guard.
function embedCacheKey(id: string, body: string): string {
  return `${id}:${KG_EMBEDDING_MODEL}:${bodyHash(body)}`;
}

function embedCacheGet(id: string, body: string): number[] | undefined {
  return semanticEmbedCache.get(embedCacheKey(id, body));
}

function embedCacheSet(id: string, body: string, vec: number[]): void {
  // FIFO eviction: Map preserves insertion order, so the first key is the oldest.
  if (semanticEmbedCache.size >= SEMANTIC_EMBED_CACHE_MAX) {
    const oldest = semanticEmbedCache.keys().next().value;
    if (oldest !== undefined) semanticEmbedCache.delete(oldest);
  }
  semanticEmbedCache.set(embedCacheKey(id, body), vec);
}

/**
 * Warn exactly once per process that the contradiction adjudicator has no API
 * key. Once, not per call: this runs on every approve-dialog open, and a
 * per-call warn would bury the signal in the noise it creates.
 *
 * Disclosure: the gate and the call name the same vendor. `boostWithLlm`
 * sends the proposed rule and up to ten existing rule bodies to
 * `KG_CONFLICT_MODEL` (OpenAI), the model the classifier in this file already
 * asks the same question, and the gate asks the registry whether that
 * provider's key is set (`isProviderAvailable`), so the two cannot drift.
 *
 * The gate checks the same provider's key as the call, so nothing in the
 * product needs a Gemini key.
 */
let llmKeyMissingWarned = false;
function warnLlmKeyMissingOnce(): void {
  if (llmKeyMissingWarned) return;
  llmKeyMissingWarned = true;
  logger.warn(
    `[contradiction] No ${KG_CONFLICT_MODEL.provider} API key, so the LLM pass ` +
      'that catches paraphrased contradictions is OFF. ' +
      'Lexical + negation scoring still runs, but paraphrased contradictions ' +
      '("use yarn" vs "always pnpm") will NOT be caught and the dialog will ' +
      'report no conflict for them.'
  );
}

export class ContradictionService extends BaseService {
  async findContradictions(
    input: FindContradictionsInput
  ): Promise<FindContradictionsResult> {
    const trimmedBody = input.body.trim();
    const above = await this.scoredCandidatesAbove(input);

    // The semantic half runs before the early return: an empty lexical narrow
    // is common, and the semantic arm must still get its turn.
    const semanticContradictions = input.classifySemantic
      ? await this.classifiedContradictionCandidates(input)
      : [];

    if (above.length === 0) {
      return {
        candidates: semanticContradictions,
        usedLlm: semanticContradictions.length > 0,
      };
    }

    const top = above.slice(0, LLM_RERANK_MAX_CANDIDATES);
    const rest = above.slice(LLM_RERANK_MAX_CANDIDATES);

    // No feature flag, deliberately. This adjudication is a correctness
    // function of the self-correcting loop, not an experiment: it is the only
    // signal that catches a paraphrased contradiction the lexical + negation
    // heuristics cannot see.
    //
    // The API key is the only gate, and a missing key is a misconfiguration, so
    // say so once instead of degrading quietly. Without the LLM pass this method
    // still returns a well-formed result, so a dead key would render as "no
    // contradictions found", indistinguishable from a clean bill of health.
    const llmEnabled = isProviderAvailable(KG_CONFLICT_MODEL.provider);
    if (!llmEnabled) warnLlmKeyMissingOnce();

    let usedLlm = false;
    let semanticBoosted = top;
    if (llmEnabled) {
      try {
        semanticBoosted = await this.boostWithLlm(
          trimmedBody,
          top,
          input.workspaceId,
          input.requestedBy
        );
        usedLlm = true;
      } catch (err) {
        logger.warn('[contradiction] LLM rerank failed, falling back', {
          error: err instanceof Error ? err.message : 'unknown',
        });
      }
    }

    const lexical = [...semanticBoosted, ...rest].map((c) => ({
      ...c,
      severity: severityFor(c.score),
    }));

    // A classifier-confirmed contradiction wins the row: it is a stronger claim
    // than a lexical overlap score, so where both narrows surfaced the same rule
    // the semantic verdict's reason + severity replace the lexical guess.
    const semanticIds = new Set(semanticContradictions.map((c) => c.id));
    const merged = [
      ...semanticContradictions,
      ...lexical.filter((c) => !semanticIds.has(c.id)),
    ].sort((a, b) => b.score - a.score);

    return {
      candidates: merged,
      usedLlm: usedLlm || semanticContradictions.length > 0,
    };
  }

  /**
   * The semantic half of the approve dialog's preview: the rules a
   * classifier confirms the proposed body CONTRADICTS, shaped as dialog
   * candidates.
   *
   * Only CONTRADICTS survives, for precision. The semantic narrow returns many
   * neighbours per rule (cosine ≥ 0.35, recall-first by design because stage 2 is
   * the precision gate), and dumping those into a warning panel would train people with manage rights
   * to dismiss it. `DUPLICATE` and `REFINES` are dropped too: they are not reasons
   * to hesitate.
   *
   * Severity is WARN, never BLOCK. `BLOCK` gates approval behind an explicit
   * opt-in, and a hard stop on a classifier verdict would be the machine making
   * the call. The call stays with the human, and the supersession queue is the
   * backstop if they approve anyway.
   */
  private async classifiedContradictionCandidates(
    input: FindContradictionsInput
  ): Promise<ContradictionCandidate[]> {
    try {
      const { incumbents } = await this.detectSupersededIncumbents(input);
      const byId = new Map(
        (await this.fetchScopedActives(input)).map((c) => [c.id, c])
      );
      return incumbents.flatMap((inc) => {
        const row = byId.get(inc.id);
        if (!row) return [];
        return [
          {
            id: inc.id,
            body: inc.body,
            category: row.category,
            scopeLevel: row.scopeLevel,
            spaceId: row.spaceId,
            score: inc.score,
            severity: 'WARN' as const,
            kind: 'SEMANTIC' as const,
            reason:
              'A classifier reads this existing rule as contradicting the one being approved',
          },
        ];
      });
    } catch (err) {
      // The preview must never fail the dialog: no verdict degrades to today's
      // lexical-only behaviour, which is what the caller had anyway.
      logger.warn('[contradiction] semantic preview failed', {
        error: err instanceof Error ? err.message : 'unknown',
      });
      return [];
    }
  }

  /**
   * The first stage (shared, 0 LLM): the recall-tuned structural narrow: ACTIVE
   * conventions in the visible scope cascade, scored by lexical similarity + the
   * negation heuristic, filtered ≥ MIN_SHOW and sorted desc. Shared by the FE
   * approve-preview (`findContradictions`) and the auto-path gate
   * (`detectContradictsLiveAtom`) so both narrow identically.
   *
   * `protected` (not `private`) so the end-to-end recall harness can subclass and
   * measure stage-1 surfacing directly - the actual narrowing code, not a copy.
   */
  protected async scoredCandidatesAbove(
    input: FindContradictionsInput
  ): Promise<ContradictionCandidate[]> {
    const trimmedBody = input.body.trim();
    if (trimmedBody.length === 0) return [];
    const actives = await this.fetchScopedActives(input);
    return this.scoreLexicalPool(actives, trimmedBody);
  }

  /**
   * The scope-cascade DB fetch shared by the lexical and semantic narrows: ACTIVE,
   * non-PREFERENCE conventions in the visible scopes (+ optional category), minus
   * excluded ids. Fetching once lets `gateNarrow` score the SAME pool both ways.
   */
  protected async fetchScopedActives(
    input: FindContradictionsInput
  ): Promise<Convention[]> {
    const visibleScopes = this.cascadeScopes(input.target);
    const exclude = new Set(input.excludeIds ?? []);

    const where: {
      workspaceId: string;
      status: ConventionStatus;
      kind?: { not: LearningKind };
      category?: ConventionCategory;
      OR: Array<{
        scopeLevel: ContextScopeLevel;
        spaceId?: string;
      }>;
    } = {
      workspaceId: input.workspaceId,
      status: ConventionStatus.ACTIVE,
      // Privacy: candidate bodies surface to the caller, so a personal
      // PREFERENCE must never surface as a "contradiction" of a shared rule to a
      // non-owner. Excluding it is also semantically right: a personal
      // preference cannot contradict a shared convention. Checking one would need
      // an owner-scoped sensor (challenger and incumbent belonging to the same
      // person), which is a different instrument, not a wider pool.
      OR: visibleScopes,
    };
    if (input.category) where.category = input.category;

    const actives = await this.prisma.convention.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      take: SCOPED_ACTIVES_TAKE,
    });

    return actives.filter((c) => !exclude.has(c.id));
  }

  /**
   * The sensor's own read: least-recently-checked first.
   *
   * Why it cannot share {@link fetchScopedActives}. That read is ordered
   * `updatedAt desc` and capped, which suits admission (the rules someone touched
   * most recently are the ones a newcomer most likely collides with) and is the
   * wrong coverage policy: it pins the sensor to the same top-of-corpus slice on
   * every call, so the rules it never reaches are the oldest, the likeliest to
   * have gone stale.
   *
   * The ordering key is when this sensor last looked, not when the rule last
   * changed: that is what makes the read rotate. An `updatedAt`-ordered sweep
   * would hand the same oldest rules back forever and never advance; ordering by
   * `checkedAt` means every pass moves the frontier, and a rule this pass misses
   * is at the front of the next one by construction.
   *
   * `atom_reality_checks` is a cache, and that is fine here, unlike in the
   * coverage number. The coverage gate counts coverage off the append-only flip
   * log because a teardown that clears the projection would read as a missing
   * sensor. For ordering, a cleared projection just means everything sorts as
   * never-checked and the sweep re-examines: wasteful, never wrong. Do not point
   * this at the flip log: a flip records a verdict change, so a rule
   * re-corroborated fifty times has one flip row and would sort as though nobody
   * had looked since the first time.
   *
   * No category narrow, deliberately. {@link fetchScopedActives} filters by
   * `category` when the challenger carries one, but every capture site fills that
   * column with `OTHER`, so narrowing a coverage read by it would exclude rules
   * for a reason the data does not support. Admission keeps the filter: its
   * recall is calibrated with it.
   */
  protected async fetchSensorPool(
    input: FindContradictionsInput,
    opts: {
      /**
       * The channel this sweep is about to write for. Each signal class rotates on
       * its OWN last-check, because coverage is counted per sensor: a rule
       * a repo push corroborated yesterday is still unexamined by the capture
       * channel, and ordering every channel by "anyone looked recently" would let
       * one busy sensor starve the others.
       */
      signalKind?: RealitySignalKind;
      take?: number;
    } = {}
  ): Promise<Convention[]> {
    const signalKind = opts.signalKind ?? CAPTURE_SIGNAL_KIND;
    const take = opts.take ?? SENSOR_POOL_TAKE;
    const exclude = new Set(input.excludeIds ?? []);
    const scopeClauses = this.cascadeScopes(input.target).map((s) =>
      s.spaceId === undefined
        ? Prisma.sql`(c."scopeLevel" = ${s.scopeLevel}::"ContextScopeLevel")`
        : Prisma.sql`(c."scopeLevel" = ${s.scopeLevel}::"ContextScopeLevel" AND c."spaceId" = ${s.spaceId})`
    );

    // The atom key is DERIVED (`ka_conv_<id>`), so this join has to build it -
    // and it builds it from the exported constant, never from a literal. A rename
    // that missed this string would join on nothing and report a corpus where
    // every rule looks never-checked; the pool-cap gate's phase ② pins the
    // constant against `conventionAtomKey` for that reason.
    const ordered = await this.prisma.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`
        SELECT c."id"
          FROM "conventions" c
          LEFT JOIN "atom_reality_checks" arc
            ON arc."workspaceId" = c."workspaceId"
           AND arc."atomId" = ${CONVENTION_ATOM_PREFIX} || c."id"
           AND arc."signalKind" = ${signalKind}
         WHERE c."workspaceId" = ${input.workspaceId}
           AND c."status" = ${ConventionStatus.ACTIVE}::"ConventionStatus"
           AND (${Prisma.join(scopeClauses, ' OR ')})
         ORDER BY arc."checkedAt" ASC NULLS FIRST, c."updatedAt" ASC
         LIMIT ${take}
      `
    );

    const ids = ordered.map((r) => r.id).filter((id) => !exclude.has(id));
    if (ids.length === 0) return [];
    const rows = await this.prisma.convention.findMany({
      where: { id: { in: ids } },
    });
    // `findMany` does not honour the `in` list's order, and the order IS the
    // policy here - re-impose it rather than trusting the driver.
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      return row ? [row] : [];
    });
  }

  /**
   * The sensor's read over the other table: Fact rows, least recently
   * checked first.
   *
   * {@link fetchSensorPool} and {@link fetchScopedActives} both read
   * `prisma.convention.findMany`, so without this a `Fact` could never be
   * an incumbent, at any K, under any cap, for any signal class.
   *
   * It matters most for connectors: `draftFactFor` mints `Fact`
   * rows, so the row type connectors produce is the row type this sensor checks.
   *
   * The ordering key is when this sensor last looked (`atom_reality_checks`
   * joined per `signalKind`), never when the row last changed: the same rotation
   * property {@link fetchSensorPool} documents, and per-channel for the same
   * reason: a memory a capture corroborated yesterday is still unexamined by the
   * connector channel.
   *
   * No `kind` exclusion, because the table has no `kind`. The
   * PREFERENCE carve-out is a `Convention` concept; a Fact row is shared by
   * definition (`ContextScopeLevel.WORKSPACE` / `PROJECT`), so nothing
   * blast-radius-1 can enter this pool. The preference half of this sensor stays
   * closed on purpose (see {@link fetchScopedActives}).
   *
   * No category narrow, same as the convention sensor: every capture site fills
   * that column with `OTHER`.
   */
  protected async fetchFactSensorPool(
    input: FindContradictionsInput,
    opts: { signalKind?: RealitySignalKind; take?: number } = {}
  ): Promise<SensorPoolRow[]> {
    const signalKind = opts.signalKind ?? CAPTURE_SIGNAL_KIND;
    const take = opts.take ?? FACT_SENSOR_POOL_TAKE;
    const exclude = new Set(input.excludeIds ?? []);
    const scopeClauses = this.cascadeScopes(input.target).map((s) =>
      s.spaceId === undefined
        ? Prisma.sql`(tm."scopeLevel" = ${s.scopeLevel}::"ContextScopeLevel")`
        : Prisma.sql`(tm."scopeLevel" = ${s.scopeLevel}::"ContextScopeLevel" AND tm."spaceId" = ${s.spaceId})`
    );

    // The atom key is DERIVED (`ka_tmem_<id>`) and this join builds it from
    // the exported constant, never from a literal, and the Fact
    // sensor gate's phase ① pins the two together. A rename that missed this string would join on
    // nothing, sort every memory as never-checked, and rotate through the same
    // slice forever while looking like it worked.
    const ordered = await this.prisma.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`
        SELECT tm."id"
          FROM "team_memories" tm
          LEFT JOIN "atom_reality_checks" arc
            ON arc."workspaceId" = tm."workspaceId"
           AND arc."atomId" = ${FACT_ATOM_PREFIX} || tm."id"
           AND arc."signalKind" = ${signalKind}
         WHERE tm."workspaceId" = ${input.workspaceId}
           AND tm."status" = ${ConventionStatus.ACTIVE}::"ConventionStatus"
           AND (${Prisma.join(scopeClauses, ' OR ')})
         ORDER BY arc."checkedAt" ASC NULLS FIRST, tm."updatedAt" ASC
         LIMIT ${take}
      `
    );

    const ids = ordered.map((r) => r.id).filter((id) => !exclude.has(id));
    if (ids.length === 0) return [];
    const rows = await this.prisma.fact.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        content: true,
        category: true,
        scopeLevel: true,
        spaceId: true,
      },
    });
    // `findMany` does not honour the `in` list's order, and the order IS the
    // policy here - re-impose it rather than trusting the driver.
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      return row
        ? [
            {
              id: row.id,
              // The claim is the CONTENT - `name`/`description` are truncations
              // of it, not summaries. See {@link SensorPoolRow}.
              body: row.content,
              category: row.category,
              scopeLevel: row.scopeLevel,
              spaceId: row.spaceId,
            },
          ]
        : [];
    });
  }

  /**
   * The same question, asked of the rows no pool could hold.
   *
   * The convention sweep's shape, over the Fact pool, with the same
   * safety properties:
   *
   * It returns examinations and nothing else. There is deliberately no
   * `contradicts` boolean on the way out, so a caller cannot read a Fact
   * verdict as an admission verdict. Holding a capture that contradicts a fact
   * is {@link detectContradictedFact}'s job, on the capture inlet only.
   *
   * A degraded (lexical-only) narrow records nothing, and here that rule is
   * load-bearing. `Fact.content` can be far longer than `Convention.body`,
   * and `similarityAtLeast` prunes on the length gap, so a long memory is
   * invisible to the lexical arm and can never clear `MIN_SHOW`. Only the
   * semantic arm reaches those rows; filing its outage as a clean examination
   * would forge a corroboration out of an embeddings timeout.
   *
   * `alreadyExamined` holds the Fact fact the capture inlet already
   * classified ({@link detectContradictedFact}); the sweep skips it rather than
   * pay for the same pair twice.
   */
  async examineFactSensorPool(
    input: FindContradictionsInput,
    opts: {
      /** Fact ids {@link detectContradictedFact} already classified. */
      alreadyExamined?: ReadonlySet<string>;
      signalKind?: RealitySignalKind;
      topK?: number;
      poolTake?: number;
    } = {}
  ): Promise<Array<{ factId: string; contradicted: boolean }>> {
    const trimmedBody = input.body.trim();
    if (trimmedBody.length === 0) return [];
    const alreadyExamined = opts.alreadyExamined ?? new Set<string>();

    const pool = await this.fetchFactSensorPool(input, {
      ...(opts.signalKind !== undefined ? { signalKind: opts.signalKind } : {}),
      ...(opts.poolTake !== undefined ? { take: opts.poolTake } : {}),
    });
    if (pool.length === 0) return [];

    const narrow = await this.narrowPool(pool, trimmedBody, input.workspaceId);
    if (!narrow.semanticRan) return [];

    const candidates = narrow.candidates
      .filter((c) => !alreadyExamined.has(c.id))
      .slice(0, opts.topK ?? FACT_SENSOR_CLASSIFY_MAX_CANDIDATES);
    if (candidates.length === 0) return [];

    const actorUserId = await resolveWorkspaceUsageActor(input.workspaceId);
    const meter: MeterContext | undefined = actorUserId
      ? {
          workspaceId: input.workspaceId,
          userId: actorUserId,
          // The same meter label the three existing arms carry, so this
          // sweep's spend lands in the row the write-spend metric already reads.
          feature: 'contradiction',
        }
      : undefined;
    // One read of the people for the whole candidate loop, so every pair is masked against
    // the workspace's people and clients with one query per sweep rather than
    // one per candidate.
    const pii = await workspacePii(input.workspaceId);

    const examined: Array<{ factId: string; contradicted: boolean }> = [];
    for (const candidate of candidates) {
      // No early exit, and per-candidate error containment - this arm consumes
      // no boolean, so stopping at the first CONTRADICTS would leave siblings
      // unexamined and report silence as coverage; and a pair that threw is
      // recorded NOWHERE, because filing it as clean would forge a corroboration.
      try {
        const verdict = await classifyConflictPair(
          candidate.body,
          trimmedBody,
          {
            meter,
            escalate: ESCALATION_MODEL,
            pii,
          }
        );
        examined.push({
          factId: candidate.id,
          contradicted: verdict.label === 'CONTRADICTS',
        });
      } catch (err) {
        logger.warn('[contradiction] fact sweep classify failed, skipping', {
          factId: candidate.id,
          error: err instanceof Error ? err.message : 'unknown',
        });
      }
    }
    return examined;
  }

  /**
   * May this capture in, asked of the facts.
   *
   * {@link detectContradictsLiveAtom} scores Convention rows only, so without
   * this a correction of a `[mem]` fact (an old URL, a changed date) would go
   * live beside the fact it reverses, and both would be served. This is the same
   * question over `Fact`: the sensor's pool and narrow, and the gate's
   * classifier, model tier and meter label.
   *
   * K=1, the Fact sensor's own K and for its reason: the table is an
   * order of magnitude smaller than the rules, so the nearest fact is the one a
   * correction bears on. The gate asks this only on the capture inlet and only
   * when no rule was contradicted, so a capture pays at most one more classify
   * call, and none when nothing clears the narrow.
   *
   * `examined` holds the one pair classified, so the sweep can skip it and
   * the caller can record it, the gate's contract one table over.
   */
  /** The one fact a capture is checked against: the top of the fact narrow. */
  private async factCandidate(
    input: FindContradictionsInput,
    trimmedBody: string
  ): Promise<ContradictionCandidate | undefined> {
    const pool = await this.fetchFactSensorPool(input);
    if (pool.length === 0) return undefined;
    const narrow = await this.narrowPool(pool, trimmedBody, input.workspaceId);
    return narrow.candidates[0];
  }

  /**
   * The live rules and the fact a capture would be checked against, found with
   * no model: the same narrows the two detectors classify. With no AI key the
   * recording agent is asked about each of these, and its answers are the
   * labels (`agentAnswerJudge`).
   */
  async neighboursToCheck(
    input: FindContradictionsInput
  ): Promise<Array<{ id: string; body: string }>> {
    const trimmedBody = input.body.trim();
    if (trimmedBody.length === 0) return [];
    const rules = (await this.gateNarrow(input)).slice(
      0,
      GATE_CLASSIFY_MAX_CANDIDATES
    );
    const fact = await this.factCandidate(input, trimmedBody);
    return [...rules, ...(fact ? [fact] : [])].map(({ id, body }) => ({
      id,
      body,
    }));
  }

  async detectContradictedFact(
    input: FindContradictionsInput,
    judge?: PairJudge
  ): Promise<{
    incumbent?: { id: string; body: string; score: number };
    examined: Array<{ factId: string; contradicted: boolean }>;
  }> {
    const trimmedBody = input.body.trim();
    if (trimmedBody.length === 0) return { examined: [] };

    const candidate = await this.factCandidate(input, trimmedBody);
    if (!candidate) return { examined: [] };

    let label: ConflictLabel | null;
    if (judge) {
      label = await judge(candidate);
    } else {
      const actorUserId = await resolveWorkspaceUsageActor(input.workspaceId);
      const verdict = await classifyConflictPair(candidate.body, trimmedBody, {
        meter: actorUserId
          ? {
              workspaceId: input.workspaceId,
              userId: actorUserId,
              feature: 'contradiction',
            }
          : undefined,
        escalate: ESCALATION_MODEL,
        pii: await workspacePii(input.workspaceId),
      });
      label = verdict.label;
    }
    // Not judged (the agent was not asked about it): silence, never a clean read.
    if (label === null) return { examined: [] };
    const contradicted = label === 'CONTRADICTS';
    return {
      examined: [{ factId: candidate.id, contradicted }],
      ...(contradicted && {
        incumbent: {
          id: candidate.id,
          body: candidate.body,
          score: candidate.score,
        },
      }),
    };
  }

  /**
   * Pure lexical scoring (Levenshtein + negation heuristic) over a fetched pool.
   *
   * Pairs are scored with `similarityAtLeast` rather than the exact
   * `levenshteinSimilarity`: the exact function allocates `m + 1` arrays and
   * computes the whole DP even when the caller only wants to know whether
   * `MIN_SHOW` is cleared, which is too slow to run synchronously on the capture
   * path over a large pool.
   *
   * The swap is equivalent, not approximate. `similarityAtLeast` returns the same
   * distance over the same division for every pair that clears the floor, and
   * `null` only when the pair is provably below it. The negation heuristic cannot
   * rescue a dropped pair either: it requires `lex >= 0.5`, and `MIN_SHOW` is
   * 0.5. If `MIN_SHOW` and the negation branch's `0.5` ever stop being the same
   * number, this equivalence breaks silently, so `contradiction.service.test.ts`
   * pins them together.
   */
  protected scoreLexicalPool(
    actives: readonly SensorPoolRow[],
    trimmedBody: string
  ): ContradictionCandidate[] {
    if (trimmedBody.length === 0 || actives.length === 0) return [];
    const normalizedNew = normalize(trimmedBody);
    const newHasNegation = containsNegationToken(normalizedNew);
    // Built once for the challenger; each pool person's counts are built once
    // per rule. Linear work where the DP was quadratic.
    const challenger = lexicalCandidate(normalizedNew);
    // The challenger without its heading, built the first time a rule shares it.
    let untitled:
      | { text: string; candidate: ReturnType<typeof lexicalCandidate> }
      | undefined;

    const scored: ContradictionCandidate[] = [];
    for (const c of actives) {
      // Two rules under one heading are scored on what each says, not on it.
      const [mine, theirs] = withoutSharedTopic(trimmedBody, c.body);
      const shared = theirs !== c.body;
      if (shared && untitled === undefined) {
        const text = normalize(mine);
        untitled = { text, candidate: lexicalCandidate(text) };
      }
      const newText = shared && untitled ? untitled.text : normalizedNew;
      const normalizedExisting = normalize(theirs);
      const lex = similarityAtLeast(
        shared && untitled ? untitled.candidate : challenger,
        lexicalCandidate(normalizedExisting),
        CONTRADICTION_THRESHOLDS.MIN_SHOW
      );
      // Provably below MIN_SHOW: skip without computing the exact score.
      if (lex === null) continue;
      scored.push(
        this.scoreLexical(c, newText, newHasNegation, normalizedExisting, lex)
      );
    }
    // Pushed in pool order and sorted with a stable sort, so ties keep the pool's
    // own order.
    return scored.sort((a, b) => b.score - a.score);
  }

  /**
   * Semantic narrowing (recall lever): embeds the proposed body and the fetched
   * pool and keeps those whose cosine ≥ SEMANTIC_MIN_COSINE. A lexically distant
   * contradiction ("never ALTER in place" vs "change the column type directly")
   * shares almost no surface tokens, so the Levenshtein narrow drops it, but its
   * meaning is a near neighbour, so the embedding narrow surfaces it into the top-K.
   * Throws on embed failure: the caller (`gateNarrow`) catches and falls back to
   * lexical-only, so the gate never breaks on an embeddings outage.
   */
  /**
   * Meter context for this service's EMBEDDING calls.
   *
   * Separate feature (`contradiction_embed`) from the LLM classify calls this
   * service already meters as `contradiction`. They are different providers
   * (OpenAI embeddings vs Anthropic/Gemini completions) with different unit
   * economics and wildly different volumes: the detector embeds a pool of rules
   * per capture and classifies only the survivors. Folded into one tag, a pool
   * embed and a verdict are indistinguishable and neither can be optimised.
   */
  private async embedMeter(
    workspaceId: string
  ): Promise<MeterContext | undefined> {
    const userId = await resolveWorkspaceUsageActor(workspaceId);
    return userId
      ? { workspaceId, userId, feature: 'contradiction_embed' }
      : undefined;
  }

  protected async scoreSemanticPool(
    actives: readonly SensorPoolRow[],
    trimmedBody: string,
    signal?: AbortSignal,
    // Metering only: attributes these embeds to a workspace.
    // Optional so an unattributed caller still detects contradictions.
    workspaceId?: string
  ): Promise<ContradictionCandidate[]> {
    const meter = workspaceId ? await this.embedMeter(workspaceId) : undefined;
    if (trimmedBody.length === 0 || actives.length === 0) return [];

    // Embed the challenger on its own - 1 text, always fast - so cosine ranking never
    // hinges on a large pool embed succeeding. Steady-state this is the only embed.
    // Model pinned to KG_EMBEDDING_MODEL (shared with recall) so both subsystems
    // stay comparable and never drift onto the AI-package default silently.
    const [newEmb] = await embedTexts([trimmedBody], {
      signal,
      model: KG_EMBEDDING_MODEL,
      meter: meter,
      pii: maskIdentifiers(),
    });
    if (!newEmb) return [];

    // This call's vectors are held here, not re-read from the shared cache: that
    // cache is a FIFO across every workspace, so a vector read or written below
    // can be evicted (by this call's own later chunks, or by another workspace)
    // before the scoring loop needs it, and that rule was skipped without a sign.
    const vectors = new Map<string, number[]>();
    const uncached: SensorPoolRow[] = [];
    for (const c of actives) {
      const cached = embedCacheGet(c.id, c.body);
      if (cached) vectors.set(embedCacheKey(c.id, c.body), cached);
      else uncached.push(c);
    }

    // Embed any pool rules whose vector isn't cached, in chunks (see SEMANTIC_EMBED_CHUNK).
    // Steady-state `uncached` is empty, so nothing here runs after warm-up.
    for (let i = 0; i < uncached.length; i += SEMANTIC_EMBED_CHUNK) {
      const slice = uncached.slice(i, i + SEMANTIC_EMBED_CHUNK);
      const vecs = await embedTexts(
        slice.map((c) => c.body),
        {
          signal,
          model: KG_EMBEDDING_MODEL,
          meter: meter,
          pii: maskIdentifiers(),
        }
      );
      slice.forEach((c, j) => {
        const vec = vecs[j];
        if (!vec) return;
        embedCacheSet(c.id, c.body, vec);
        vectors.set(embedCacheKey(c.id, c.body), vec);
      });
    }

    const out: ContradictionCandidate[] = [];
    for (const c of actives) {
      const emb = vectors.get(embedCacheKey(c.id, c.body));
      if (!emb) continue;
      const cosine = cosineSimilarity(newEmb, emb);
      if (cosine < SEMANTIC_MIN_COSINE) continue;
      out.push({
        id: c.id,
        body: c.body,
        category: c.category,
        scopeLevel: c.scopeLevel,
        spaceId: c.spaceId,
        score: cosine,
        severity: severityFor(cosine),
        kind: 'SEMANTIC',
        reason: 'Semantically similar to an existing rule',
      });
    }
    return out.sort((a, b) => b.score - a.score);
  }

  /**
   * The gate's narrowing (feeds `detectContradictsLiveAtom`): the lexical narrow
   * UNIONed with the semantic (embedding) narrow, deduped by id (higher score
   * wins) and sorted desc. Only reached on the detector path, so the embed cost
   * is gated upstream; a semantic-embed failure falls back to the lexical narrow
   * so the gate never breaks.
   *
   * `protected` so the recall harness measures the actual merged narrow the gate
   * classifies, not a reconstruction.
   */
  protected async gateNarrowWithStatus(
    input: FindContradictionsInput
  ): Promise<{
    candidates: ContradictionCandidate[];
    /**
     * Did the embedding half actually run? The lexical fallback below is
     * safe for the admission gate (a missed contradiction only lets a rule in)
     * but not safe to read as a result in the incumbent direction: the lexical
     * narrow is nearly blind there, so `[]` from a degraded narrow means *we
     * could not look*, not *nothing contradicts this*. The caller must tell
     * those apart, or a transient embed timeout reads as a clean bill of health.
     */
    semanticRan: boolean;
  }> {
    const trimmedBody = input.body.trim();
    if (trimmedBody.length === 0) {
      return { candidates: [], semanticRan: true };
    }

    return this.narrowPool(
      await this.fetchScopedActives(input),
      trimmedBody,
      input.workspaceId
    );
  }

  /**
   * The narrow itself, over a pool somebody else chose: lexical UNION semantic,
   * deduped by id (higher score wins), sorted desc.
   *
   * Shared so the sensor scores its pool through the same code the gate scores
   * its own with. The two reads differ on purpose, but a second copy of the
   * scoring is how the two arms would drift into disagreeing about what a
   * candidate is. One narrow, two pools.
   */
  protected async narrowPool(
    actives: readonly SensorPoolRow[],
    trimmedBody: string,
    workspaceId?: string
  ): Promise<{ candidates: ContradictionCandidate[]; semanticRan: boolean }> {
    const lexical = this.scoreLexicalPool(actives, trimmedBody);

    // Semantic (embedding) narrowing always runs here: `gateNarrow` is only
    // reached from `detectContradictsLiveAtom`, which the gate invokes only on the
    // detector path, so the embed cost is gated one level up. Best-effort: an
    // embed failure falls back to the lexical narrow so the gate never breaks
    // (the embed cache keeps that fallback rare, since it costs recall).
    // This fallback is the opposite of the recall path, which degrades to silence
    // on an embed outage (`embedQuery` in `knowledge-graph.service.ts`): a missed
    // contradiction is safe here and unsafe for recall. Keep the two embed
    // helpers separate; do not unify them onto one outage policy.
    let semantic: ContradictionCandidate[];
    try {
      semantic = await this.scoreSemanticPool(
        actives,
        trimmedBody,
        undefined,
        workspaceId
      );
    } catch (err) {
      logger.warn(
        '[contradiction] semantic narrowing failed, using lexical only',
        { error: err instanceof Error ? err.message : 'unknown' }
      );
      return { candidates: lexical, semanticRan: false };
    }
    return {
      candidates: mergeCandidatesById(lexical, semantic),
      semanticRan: true,
    };
  }

  /**
   * The merged narrow, unchanged, for callers that only want the candidates -
   * including the recall harness, which subclasses this to measure the ACTUAL
   * narrow the gate classifies rather than a reconstruction.
   */
  protected async gateNarrow(
    input: FindContradictionsInput
  ): Promise<ContradictionCandidate[]> {
    return (await this.gateNarrowWithStatus(input)).candidates;
  }

  /**
   * The sensor sweep: the same question, asked of the rules the admission
   * window cannot see.
   *
   * The gate classifies the top-K of a pool ordered `updatedAt desc` and capped,
   * and records what it examined. That makes coverage a by-product of an
   * admission policy, and a rule outside the cap can never be examined by this
   * channel, no matter how long it sits there. This method takes the sensor's own
   * least-recently-checked read, narrows it with the SAME scorer, and classifies
   * the top few candidates the admission pass did not already look at.
   *
   * It returns examinations and nothing else. There is deliberately no
   * `contradicts` boolean on the way out, and that is the whole safety property:
   * lifting the cap would re-order a pool admission shares, so this arm is built
   * so that it structurally cannot speak into an admission decision. A caller
   * cannot read a sensor verdict as a gate verdict, because there is none.
   *
   * The cost is proportional to the coverage gained. `alreadyExamined` is
   * subtracted before anything is classified, so a capture whose sensor narrow
   * agrees with the admission narrow pays zero extra LLM calls, and if
   * admission is ever widened to the same complete pool, this sweep's bill goes to
   * zero on its own rather than needing to be removed.
   *
   * A degraded (lexical-only) narrow records nothing, for the same reason as the
   * supersession check: the lexical arm is nearly blind in this direction, so an
   * empty result from it means *we could not look*, and filing that as a clean
   * examination forges a corroboration out of an embeddings outage.
   */
  async examineSensorPool(
    input: FindContradictionsInput,
    opts: {
      /** Convention ids the admission pass already classified, never classified twice. */
      alreadyExamined?: ReadonlySet<string>;
      signalKind?: RealitySignalKind;
      topK?: number;
      poolTake?: number;
    } = {}
  ): Promise<Array<{ conventionId: string; contradicted: boolean }>> {
    const trimmedBody = input.body.trim();
    if (trimmedBody.length === 0) return [];

    const alreadyExamined = opts.alreadyExamined ?? new Set<string>();
    const pool = await this.fetchSensorPool(input, {
      ...(opts.signalKind !== undefined ? { signalKind: opts.signalKind } : {}),
      ...(opts.poolTake !== undefined ? { take: opts.poolTake } : {}),
    });
    if (pool.length === 0) return [];

    const narrow = await this.narrowPool(pool, trimmedBody, input.workspaceId);
    if (!narrow.semanticRan) return [];

    const candidates = narrow.candidates
      .filter((c) => !alreadyExamined.has(c.id))
      .slice(0, opts.topK ?? SENSOR_CLASSIFY_MAX_CANDIDATES);
    if (candidates.length === 0) return [];

    const actorUserId = await resolveWorkspaceUsageActor(input.workspaceId);
    const meter: MeterContext | undefined = actorUserId
      ? {
          workspaceId: input.workspaceId,
          userId: actorUserId,
          // The same meter label the two existing arms carry, so this
          // sweep's spend lands in the row the write-spend metric already reads rather than in a
          // new bucket nobody watches.
          feature: 'contradiction',
        }
      : undefined;
    // One read of the people for the whole candidate loop, so every pair is masked against
    // the workspace's people and clients with one query per sweep rather than
    // one per candidate.
    const pii = await workspacePii(input.workspaceId);

    const examined: Array<{ conventionId: string; contradicted: boolean }> = [];
    for (const candidate of candidates) {
      // No early exit, and per-candidate error containment - both for the reasons
      // `detectSupersededIncumbents` states: this arm consumes no boolean, so
      // stopping at the first CONTRADICTS would leave its siblings unexamined and
      // report silence as coverage; and a pair that threw is recorded NOWHERE,
      // because filing it as clean would forge a corroboration out of an outage.
      try {
        const verdict = await classifyConflictPair(
          candidate.body,
          trimmedBody,
          {
            meter,
            escalate: ESCALATION_MODEL,
            pii,
          }
        );
        examined.push({
          conventionId: candidate.id,
          contradicted: verdict.label === 'CONTRADICTS',
        });
      } catch (err) {
        logger.warn('[contradiction] sensor sweep classify failed, skipping', {
          conventionId: candidate.id,
          error: err instanceof Error ? err.message : 'unknown',
        });
      }
    }
    return examined;
  }

  /**
   * Auto-path gate: the single boolean the KG auto-insert gate consumes
   * (`contradictsLiveAtom`), backed by the two-stage SEMANTIC detector instead of
   * the pure-lexical near-dupe check. The first stage is `gateNarrow` (lexical UNION the
   * embedding narrow); the second runs the 4-way defeasible classifier
   * (`classifyConflictPair`) on the top-K scorers, precision-first, with an
   * early-exit on the first CONTRADICTS. A DUPLICATE / REFINES / UNRELATED verdict
   * is not a contradiction, so a legitimate refinement or reword does not
   * false-flag an auto-insert.
   *
   * Callers wrap this in their own best-effort try/catch: a classifier/API
   * failure must fall back to the safe (manual-capture) path, never a bad
   * auto-promote. Tier-gated by the caller (`resolveContradictsLiveAtom` runs this
   * only for PRO+ workspaces).
   *
   * It also returns what it looked at. This method classifies N live rules
   * against something that just happened in the real world and, when none of
   * them contradicts, would otherwise return a bare `false` and discard the fact
   * that N rules were examined by reality and came back clean. Those are
   * corroborations already bought, so `examined` is a return value, not a new
   * cost.
   *
   * `examined` holds only the classified prefix. The loop early-exits on the
   * first CONTRADICTS, so candidates after it were never looked at. Reporting
   * them would read silence as corroboration, so the array is built inside the
   * loop, never from `candidates`.
   */
  async detectContradictsLiveAtom(
    input: FindContradictionsInput,
    judge?: PairJudge
  ): Promise<{
    contradicts: boolean;
    incumbent?: { id: string; body: string };
    label?: ConflictLabel;
    score?: number;
    /**
     * The live atoms this call actually classified, in order, each with
     * its verdict. Ids are `Convention` ids (what `gateNarrow` scores), not atom
     * ids; the recorder maps them through `conventionAtomKey`.
     */
    examined?: Array<{ conventionId: string; contradicted: boolean }>;
    /**
     * The strongest non-contradicting relationship found, and the rule it was
     * found against. It does not change admission; the one reader that acts on
     * it is the capture hold, on its score (`NEIGHBOUR_HOLD_MIN_SCORE`), never
     * on its label.
     *
     * DUPLICATE outranks REFINES, and the loop takes the first of either, which
     * is the highest-scoring because `gateNarrow` returns candidates in score
     * order.
     */
    nearest?: {
      label: Extract<ConflictLabel, 'DUPLICATE' | 'REFINES'>;
      conventionId: string;
      score: number;
    };
  }> {
    const trimmedBody = input.body.trim();
    if (trimmedBody.length === 0) return { contradicts: false };

    const candidates = (await this.gateNarrow(input)).slice(
      0,
      GATE_CLASSIFY_MAX_CANDIDATES
    );
    if (candidates.length === 0) return { contradicts: false };

    // Metered for the cost ceiling (background feature): attribute to the workspace
    // owner, skip metering if it can't be resolved. Resolved once, not per call.
    const actorUserId = await resolveWorkspaceUsageActor(input.workspaceId);
    const meter: MeterContext | undefined = actorUserId
      ? {
          workspaceId: input.workspaceId,
          userId: actorUserId,
          feature: 'contradiction',
        }
      : undefined;
    // One read of the people for the whole candidate loop, so every pair is masked against
    // the workspace's people and clients with one query per sweep rather than
    // one per candidate.
    const pii = await workspacePii(input.workspaceId);

    // Built INSIDE the loop, one entry per pair actually classified, so an
    // early exit can never leave an unexamined candidate looking corroborated.
    const examined: Array<{ conventionId: string; contradicted: boolean }> = [];

    // The strongest non-contradicting relationship seen, for the silent
    // week. Built here and returned; nothing in this method reads it.
    let nearest:
      | {
          label: Extract<ConflictLabel, 'DUPLICATE' | 'REFINES'>;
          conventionId: string;
          score: number;
        }
      | undefined;

    for (const candidate of candidates) {
      // Confidence-gated escalation (recall lever): a low-confidence Haiku
      // verdict re-runs once on the frontier model before we act on it - rare and
      // tiny, so cheap. Without this the escalation path is inert on the live gate.
      const label = judge
        ? await judge(candidate)
        : (
            await classifyConflictPair(candidate.body, trimmedBody, {
              meter,
              escalate: ESCALATION_MODEL,
              pii,
            })
          ).label;
      // Not judged: silence, so neither examined nor clean.
      if (label === null) continue;
      const verdict = { label };
      if (verdict.label === 'CONTRADICTS') {
        examined.push({ conventionId: candidate.id, contradicted: true });
        return {
          contradicts: true,
          incumbent: { id: candidate.id, body: candidate.body },
          label: verdict.label,
          score: candidate.score,
          examined,
        };
      }
      // DUPLICATE / REFINES / UNRELATED - the classifier looked at this live rule
      // against a real-world item and did not find it false. That is the
      // corroboration half of the reality-signal pipe.
      examined.push({ conventionId: candidate.id, contradicted: false });
      // The label is kept too, DUPLICATE ahead
      // of REFINES, first of either wins because candidates arrive score-ordered.
      // Only the capture hold acts on it, and on its score, not this label.
      if (verdict.label === 'DUPLICATE' && nearest?.label !== 'DUPLICATE') {
        nearest = {
          label: 'DUPLICATE',
          conventionId: candidate.id,
          score: candidate.score,
        };
      } else if (verdict.label === 'REFINES' && !nearest) {
        nearest = {
          label: 'REFINES',
          conventionId: candidate.id,
          score: candidate.score,
        };
      }
    }
    return { contradicts: false, examined, ...(nearest ? { nearest } : {}) };
  }

  /**
   * **The same detector, asked the
   * other question.** `detectContradictsLiveAtom` asks *"may this newcomer in?"*
   * and routes the NEWCOMER. This asks *"what did this approved fact just
   * kill?"* and returns the INCUMBENTS, so the caller can queue the pair.
   *
   * Why it is a second method and not a flag on the first. Three things
   * differ, and every one of them is a measurement rather than a preference:
   *
   * 1. No early exit. The gate returns on the first CONTRADICTS because its
   *    caller consumes a boolean. Here the first finding measured on our own
   *    corpus is a rule reading *"retire any older gotcha claiming
   *    `apiAuthMiddleware` skips the sender-constraint"* plural on its face.
   *    Stopping at one would queue one pair and leave its siblings live, which
   *    is the *"silence read as corroboration"* defect one level up.
   * 2. Its own top-K (`SUPERSESSION_CLASSIFY_MAX_CANDIDATES` - see the
   *    constant for the rank-3 finding that sets it).
   * 3. Its failure cost is inverted. A false CONTRADICTS at the gate routes
   *    a newcomer to manual capture, which is cheap and safe. Here it claims a
   *    LIVE rule may be dead, so this method only ever reports, and the decidability rule keeps
   *    the act on the human (the queue proposes, it never archives).
   *
   * The narrow, the classifier, the model tier and the meter `feature` label
   * are byte-for-byte the gate's (*"every LLM call keeps its meter label"*),
   * so *"no new model, no new threshold, no new cost tier"* holds.
   *
   * `examined` is the CLASSIFIED prefix only - same contract as the gate's,
   * for the same reason: a candidate the loop never reached is silence, and
   * reporting it as clean would forge a corroboration.
   */
  async detectSupersededIncumbents(
    input: FindContradictionsInput & {
      topK?: number;
      /**
       * Backfill: which verdicts count as a pair. Defaults to
       * CONTRADICTS alone, which is the approve path's question. The live-pair
       * sweep also asks for DUPLICATE and REFINES, because two live copies of
       * one rule are served side by side exactly like a reversal is.
       */
      labels?: ReadonlyArray<PairLabel>;
    }
  ): Promise<{
    incumbents: Array<{
      id: string;
      body: string;
      score: number;
      confidence: number | null;
      label: PairLabel;
    }>;
    examined: Array<{ conventionId: string; contradicted: boolean }>;
  }> {
    const trimmedBody = input.body.trim();
    if (trimmedBody.length === 0) return { incumbents: [], examined: [] };
    // No key, no classify: nothing examined, and no warn per call. It only
    // reports pairs for a person, so with no model it has nothing to report.
    if (!conflictModelAvailable()) return { incumbents: [], examined: [] };

    const narrow = await this.gateNarrowWithStatus(input);
    if (!narrow.semanticRan) {
      // The lexical narrow alone is MEASURED BLIND in this direction, so its
      // empty result is "we could not look", not "nothing contradicts this".
      // Returning it would file a clean bill of health from an embeddings
      // timeout. Bail with nothing examined - a missed pair leaves a log line,
      // never a forged corroboration.
      logger.warn(
        '[contradiction] supersession skipped: the semantic narrow was unavailable',
        { workspaceId: input.workspaceId }
      );
      return { incumbents: [], examined: [] };
    }
    const candidates = narrow.candidates.slice(
      0,
      input.topK ?? SUPERSESSION_CLASSIFY_MAX_CANDIDATES
    );
    if (candidates.length === 0) return { incumbents: [], examined: [] };

    const actorUserId = await resolveWorkspaceUsageActor(input.workspaceId);
    const meter: MeterContext | undefined = actorUserId
      ? {
          workspaceId: input.workspaceId,
          userId: actorUserId,
          feature: 'contradiction',
        }
      : undefined;
    // One read of the people for the whole candidate loop, so every pair is masked against
    // the workspace's people and clients with one query per sweep rather than
    // one per candidate.
    const pii = await workspacePii(input.workspaceId);

    const wanted = new Set<ConflictLabel>(input.labels ?? ['CONTRADICTS']);
    const incumbents: Array<{
      id: string;
      body: string;
      score: number;
      confidence: number | null;
      label: PairLabel;
    }> = [];
    const examined: Array<{ conventionId: string; contradicted: boolean }> = [];

    for (const candidate of candidates) {
      // Per-candidate error containment: one flaky classify call (an embed or
      // LLM timeout) must not abort the pass and cost every pair after it.
      //
      // A failed classify is recorded nowhere, not as contradicted and not as
      // `examined`: a pair we could not judge is silence, and filing it as
      // clean would forge a corroboration out of an outage.
      let verdict;
      try {
        verdict = await classifyConflictPair(candidate.body, trimmedBody, {
          meter,
          escalate: ESCALATION_MODEL,
          pii,
        });
      } catch (err) {
        logger.warn('[contradiction] supersession classify failed, skipping', {
          conventionId: candidate.id,
          error: err instanceof Error ? err.message : 'unknown',
        });
        continue;
      }
      const contradicted = verdict.label === 'CONTRADICTS';
      examined.push({ conventionId: candidate.id, contradicted });
      if (verdict.label !== 'UNRELATED' && wanted.has(verdict.label)) {
        incumbents.push({
          id: candidate.id,
          body: candidate.body,
          score: candidate.score,
          confidence: verdict.confidence ?? null,
          label: verdict.label,
        });
      }
    }

    return { incumbents, examined };
  }

  private cascadeScopes(target: {
    scopeLevel: ContextScopeLevel;
    spaceId: string | null;
  }): Array<{
    scopeLevel: ContextScopeLevel;
    spaceId?: string;
  }> {
    // Visibility cascade - a workspace rule conflicts with a space approval
    // (broader rule, narrower override), but a different space's rule does
    // not conflict with this space's. Match the same cascade the FE shows
    // in the scope picker so the person only sees real overlaps.
    const out: Array<{
      scopeLevel: ContextScopeLevel;
      spaceId?: string;
    }> = [{ scopeLevel: ContextScopeLevel.WORKSPACE }];
    if (target.spaceId) {
      out.push({
        scopeLevel: ContextScopeLevel.PROJECT,
        spaceId: target.spaceId,
      });
    }
    if (target.scopeLevel === ContextScopeLevel.WORKSPACE) {
      // Workspace-target proposal - also flag conflicts living below (space
      // overrides of the same rule). Without this, someone with manage rights could approve a
      // workspace-wide "use yarn" without seeing the existing space-scoped
      // "use pnpm here."
      out.push({ scopeLevel: ContextScopeLevel.PROJECT });
    }
    return out;
  }

  private scoreLexical(
    c: SensorPoolRow,
    normalizedNew: string,
    newHasNegation: boolean,
    /** Normalized once by the pool loop; recomputing it here is pure waste. */
    normalizedExisting: string,
    /** The exact similarity, already computed by the pruning scorer. */
    lex: number
  ): ContradictionCandidate {
    const existingHasNegation = containsNegationToken(normalizedExisting);

    let score = lex;
    let kind: ContradictionCandidate['kind'] = 'NEAR_DUPLICATE';
    let reason =
      lex >= 0.85
        ? 'Near-duplicate phrasing: same rule restated'
        : lex >= 0.7
          ? 'Significant lexical overlap with existing rule'
          : 'Some lexical overlap with existing rule';

    // Negation heuristic - XOR on negation tokens with high non-negated
    // overlap. Strip the negation token from whichever side has it, re-
    // score; if the de-negated version is a near-dupe of the other side,
    // they're saying the opposite thing about the same subject. When the
    // pattern fires the KIND becomes NEGATION even if the raw lexical
    // score (computed with the negation word still present) was higher -
    // a contradiction is a stronger signal to surface than a near-dup, so
    // it deserves its own card in the FE regardless of which score wins.
    if (lex >= 0.5 && existingHasNegation !== newHasNegation) {
      const stripped = stripNegationTokens(
        existingHasNegation ? normalizedExisting : normalizedNew
      );
      const counterpart = existingHasNegation
        ? normalizedNew
        : normalizedExisting;
      const denegated = levenshteinSimilarity(stripped, counterpart);
      if (denegated >= 0.75) {
        const negScore = Math.min(1, 0.7 + (denegated - 0.75) * 1.2);
        score = Math.max(score, negScore);
        kind = 'NEGATION';
        reason = 'One side negates the other: direct contradiction';
      }
    }

    return {
      id: c.id,
      body: c.body,
      category: c.category,
      scopeLevel: c.scopeLevel,
      spaceId: c.spaceId,
      score,
      severity: severityFor(score),
      kind,
      reason,
    };
  }

  private async boostWithLlm(
    proposedBody: string,
    candidates: ContradictionCandidate[],
    workspaceId: string,
    requestedBy?: string
  ): Promise<ContradictionCandidate[]> {
    if (candidates.length === 0) return candidates;

    const numbered = candidates
      .map((c, i) => `${i + 1}. ${c.body.slice(0, 200)}`)
      .join('\n');

    // Metered for the cost ceiling (background feature). Counted against the
    // person who opened the
    // dialog; with no human initiator, to the workspace owner; skip metering
    // if neither can be resolved.
    const actorUserId =
      requestedBy ?? (await resolveWorkspaceUsageActor(workspaceId));
    const meter: MeterContext | undefined = actorUserId
      ? { workspaceId, userId: actorUserId, feature: 'contradiction' }
      : undefined;
    // Rule bodies, ours and the proposed one. Output is `N=verdict,conf`
    // lines, so the return trip is a no-op - but `parseLlmLine` reads text
    // that has been through `unmaskText`, which is the correct order.
    // Loaded BEFORE the timeout below exists: the workspace's people are uncached DB reads,
    // and inside the literal they ran on the model's clock.
    const pii = await workspacePii(workspaceId);

    const { text } = await generateCompletion({
      ...KG_CONFLICT_MODEL,
      systemPrompt:
        'You classify ' +
        RULE_PAIRS +
        '. For each numbered existing rule, decide whether it CONTRADICTS, AGREES_WITH, or is UNRELATED to the new proposed rule. Return ONE line per existing rule in the exact format: N=VERDICT,CONFIDENCE (CONFIDENCE is 0.0-1.0). VERDICTS: contradicts, agrees, unrelated. Example output:\n1=contradicts,0.92\n2=unrelated,0.30\n3=agrees,0.65',
      prompt: `Proposed new rule: ${proposedBody.slice(0, 400)}\n\nExisting rules:\n${numbered}`,
      maxTokens: 200,
      temperature: 0,
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
      meter: meter,
      pii,
    });

    return candidates.map((c, idx) => {
      const verdict = parseLlmLine(text, idx + 1);
      if (!verdict || verdict.label !== 'contradicts') return c;
      const semanticScore = Math.min(1, Math.max(0, verdict.confidence));
      if (semanticScore <= c.score) return c;
      return {
        ...c,
        score: semanticScore,
        kind: 'SEMANTIC',
        reason: 'LLM detected a semantic contradiction',
      };
    });
  }
}

function severityFor(score: number): ContradictionCandidate['severity'] {
  if (score >= CONTRADICTION_THRESHOLDS.BLOCK) return 'BLOCK';
  if (score >= CONTRADICTION_THRESHOLDS.WARN) return 'WARN';
  return 'POTENTIAL';
}

/**
 * Union two candidate lists by convention id, keeping the higher-scoring entry per
 * id, sorted desc. Lexical (Levenshtein) and semantic (cosine) scores share the
 * [0,1] range; a lexical near-dupe still ranks above a distant semantic neighbour,
 * while the semantic pass injects the meaning-opposite rules Levenshtein missed.
 */
function mergeCandidatesById(
  lexical: ContradictionCandidate[],
  semantic: ContradictionCandidate[]
): ContradictionCandidate[] {
  const byId = new Map<string, ContradictionCandidate>();
  for (const c of [...lexical, ...semantic]) {
    const prev = byId.get(c.id);
    if (!prev || c.score > prev.score) byId.set(c.id, c);
  }
  return [...byId.values()].sort((a, b) => b.score - a.score);
}

function containsNegationToken(normalized: string): boolean {
  for (const token of normalized.split(/\s+/)) {
    if (NEGATION_TOKENS.has(token)) return true;
  }
  return false;
}

function stripNegationTokens(normalized: string): string {
  return normalized
    .split(/\s+/)
    .filter((t) => !NEGATION_TOKENS.has(t))
    .join(' ')
    .trim();
}

interface LlmVerdict {
  label: 'contradicts' | 'agrees' | 'unrelated';
  confidence: number;
}

function parseLlmLine(text: string, index: number): LlmVerdict | null {
  const re = new RegExp(`^\\s*${index}\\s*=\\s*(\\w+)\\s*,\\s*([0-9.]+)`, 'mi');
  const m = text.match(re);
  if (!m) return null;
  const labelRaw = m[1].toLowerCase();
  if (
    labelRaw !== 'contradicts' &&
    labelRaw !== 'agrees' &&
    labelRaw !== 'unrelated'
  ) {
    return null;
  }
  const confidence = parseFloat(m[2]);
  if (Number.isNaN(confidence)) return null;
  return { label: labelRaw, confidence };
}
