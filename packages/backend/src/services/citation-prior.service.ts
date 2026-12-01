import { type PrismaClient } from '@prisma/client';

import { wilsonInterval } from './citation-health.service';

// The pooled, query-conditional prior.
//
// A per-atom `confidence` split needs tens of observations per atom, which is a
// slow signal. This is the consumer that works at lower volume: instead of
// asking "was this atom useful", it asks "do prompts of this shape get atoms of
// this kind cited?". That pools every observation in the corpus into a few dozen
// cells, so it needs far less data per atom.
//
// It is a retrieval-quality signal rather than an attention one: it fits on
// citing sessions only, so the agent demonstrably read the block, and an atom
// served into such a session and not cited is evidence that retrieval served the
// wrong thing.
//
// It runs in shadow mode, so it needs no gate. Nothing here changes what is
// ranked or served.

/**
 * Where an atom sat in the bundle that served it. Cut at 1 / 2–3 / 4+ to match
 * the observed shape rather than a round number: with one atom served the agent
 * cites it nearly every time, and by 4–6 atoms most are padding.
 */
export type RankBucket = '1' | '2-3' | '4+';

/**
 * The rank is 0-based; the buckets are described in 1-based terms.
 *
 * The argument is `retrievalRank`, which counts only atoms that were ranked. The
 * always-on directive occupies index 0 of every bundle that serves it, and the
 * fit drops always-on rows, so a rank that counted it would put the top
 * retrieved atom in `2-3` and draw the `1` bucket from a different population.
 */
export function rankBucketOf(retrievalRank: number): RankBucket {
  if (retrievalRank <= 0) return '1';
  if (retrievalRank <= 2) return '2-3';
  return '4+';
}

/**
 * The query-class slot for an observation that matched none of the five curated
 * intent classes. A real category, not a null: "we could not classify this
 * prompt" is a condition an atom can be served under, and lumping those
 * observations into the global rate would hide whether they behave differently.
 */
export const UNCLASSIFIED = 'none';

/** Pseudo-counts of the parent rate mixed into every cell. */
const PRIOR_ALPHA = 5;

/**
 * Below this, a cell reports `backedOff` and its rate is the parent's. Ten is
 * not a statistical threshold; it is the point below which a rate should not be
 * printed as a number at all.
 */
export const MIN_CELL_OBSERVATIONS = 10;

/**
 * How far a cell may move a score in shadow mode. A prior fitted on a handful of
 * observations must not be able to reorder a bundle wholesale - the clamp is
 * what keeps an eventual promotion a re-ranking rather than a replacement of
 * the ranking.
 */
export const PRIOR_MULTIPLIER_CLAMP = { min: 0.5, max: 2.0 } as const;

/** The observation fields the fit reads. */
export interface PriorObservation {
  readonly queryClasses: readonly string[];
  readonly atomType: string;
  /**
   * 0-based rank among the atoms that were actually ranked, or `null` when this
   * observation cannot say (always-on, or a serving row older than the column).
   * It excludes the always-on prefix, which would read every ranked atom one
   * place worse than it placed.
   */
  readonly retrievalRank: number | null;
  readonly cited: boolean;
  readonly alwaysOn: boolean;
  readonly sessionCitedAny: boolean;
  readonly promptShown: boolean;
}

type CellSource = 'cell' | 'type-rank' | 'rank' | 'global';

export interface PriorCell {
  readonly queryClass: string;
  readonly atomType: string;
  readonly rankBucket: RankBucket;
  /** Observations in this exact cell. */
  readonly n: number;
  readonly cited: number;
  /** Unsmoothed - null below 1 observation. What the report prints. */
  readonly observedRate: number | null;
  /** Wilson 95% on the raw counts, or null when there is nothing to bound. */
  readonly ci: readonly [number, number] | null;
  /** Smoothed toward the parent. This is what scoring reads. */
  readonly rate: number;
  /** True when `n < MIN_CELL_OBSERVATIONS` - do not print `observedRate`. */
  readonly backedOff: boolean;
  /** Which level the smoothing actually leaned on. */
  readonly source: CellSource;
}

interface CitationPriorExclusions {
  readonly alwaysOn: number;
  readonly attentionUnproven: number;
  readonly controlArm: number;
  /**
   * The observation's serving row predates `session_retrieval_logs.ranks`, so its
   * true rank is unrecoverable (the scores lived only on the response and the
   * served-set prunes at 7 days).
   *
   * These are left out of the fit on purpose. A pre-rank observation carries a
   * `rankInBundle` that counts the always-on prefix, so keeping them would mix
   * two rank definitions in one table, and a mixed table produces a number that
   * is wrong. This is safe because the prior is shadow-only:
   * `knowledge-graph.citation-prior-shadow.test.ts` asserts byte-equality of the
   * served block with and without it.
   */
  readonly rankUnknown: number;
}

export interface CitationPrior {
  /**
   * The full `queryClass × atomType × rankBucket` table. This is the report's
   * view; scoring does not read it, for the reason on `rerank` below.
   */
  readonly cells: ReadonlyMap<string, PriorCell>;
  /**
   * `queryClass × atomType`, rank-free. This is what the shadow score reads.
   *
   * Including rank in a reranking multiplier is circular: the prior would learn
   * "atoms at rank 4+ are rarely cited", then multiply the rank-4 atom's score by
   * that and push it further down, confirming itself. The rank dimension answers
   * a different question, how many atoms are worth serving, which is a
   * truncation decision and is what `byRank` is for. The two must not be crossed.
   */
  readonly rerank: ReadonlyMap<string, PriorCell>;
  /**
   * The marginal cite-rate per rank bucket. The truncation reading ("at what
   * rank does a served atom stop earning its slot") comes off this and nothing
   * else.
   */
  readonly byRank: ReadonlyMap<RankBucket, PriorCell>;
  readonly globalRate: number;
  /** Observations that survived every exclusion - the real sample size. */
  readonly fitted: number;
  readonly totalObservations: number;
  readonly excluded: CitationPriorExclusions;
}

export function cellKey(
  queryClass: string,
  atomType: string,
  rankBucket: RankBucket
): string {
  return `${queryClass}|${atomType}|${rankBucket}`;
}

interface Tally {
  n: number;
  cited: number;
}

function bump(map: Map<string, Tally>, key: string, cited: boolean): void {
  const t = map.get(key) ?? { n: 0, cited: 0 };
  t.n++;
  if (cited) t.cited++;
  map.set(key, t);
}

/**
 * Fit the pooled prior.
 *
 * Pure, so the three exclusions below, which are the difference between
 * measuring retrieval and measuring something else, are testable and auditable
 * rather than buried in a query.
 *
 * 1. Always-on atoms are excluded. A standing directive is served on every
 *    bundle unconditionally, so its rate measures service, not usefulness, and
 *    pooling it in produces a popularity fixed point.
 * 2. Sessions that cited nothing are excluded. A citing session is its own
 *    control: attention is proven for it, so the atoms it did not cite are
 *    evidence about relevance. Including silent sessions turns the rate back
 *    into `retrieval x attention`, which cannot say which factor failed.
 * 3. The control arm is excluded. Sessions without the instruction line cite far
 *    less, because the agent was not asked. Reading that as "these atoms were
 *    irrelevant" would train the prior on the prompt's absence.
 *
 * A multi-class observation contributes to every class it matched. The classes
 * are not mutually exclusive (a prompt about a Prisma migration is both `code`
 * and `tool`), so a single label would either drop information or invent a
 * precedence order that nothing justifies.
 */
export function fitCitationPrior(
  observations: readonly PriorObservation[]
): CitationPrior {
  const excluded: { -readonly [K in keyof CitationPriorExclusions]: number } = {
    alwaysOn: 0,
    attentionUnproven: 0,
    controlArm: 0,
    rankUnknown: 0,
  };

  // `retrievalRank` is narrowed to non-null by the `rankUnknown` guard below,
  // so the loop that follows reads it without an assertion.
  const kept: Array<PriorObservation & { retrievalRank: number }> = [];
  for (const o of observations) {
    if (o.alwaysOn) {
      excluded.alwaysOn++;
      continue;
    }
    if (!o.sessionCitedAny) {
      excluded.attentionUnproven++;
      continue;
    }
    if (!o.promptShown) {
      excluded.controlArm++;
      continue;
    }
    // Last, on purpose: an always-on atom has no rank either, and counting
    // it here instead would move rows out of the exclusion bucket that explains
    // them. Each row lands in the first reason that applies, so the four counts
    // stay a partition rather than four overlapping tallies.
    const { retrievalRank } = o;
    if (retrievalRank === null) {
      excluded.rankUnknown++;
      continue;
    }
    kept.push({ ...o, retrievalRank });
  }

  const cellTally = new Map<string, Tally>();
  const rerankTally = new Map<string, Tally>();
  const typeTally = new Map<string, Tally>();
  const rankTally = new Map<string, Tally>();
  let globalN = 0;
  let globalCited = 0;

  for (const o of kept) {
    const rank = rankBucketOf(o.retrievalRank);
    const classes = o.queryClasses.length > 0 ? o.queryClasses : [UNCLASSIFIED];

    globalN++;
    if (o.cited) globalCited++;
    bump(rankTally, rank, o.cited);
    bump(typeTally, o.atomType, o.cited);
    for (const qc of classes) {
      bump(cellTally, cellKey(qc, o.atomType, rank), o.cited);
      bump(rerankTally, `${qc}|${o.atomType}`, o.cited);
    }
  }

  // A corpus with no fitted observations has no rate to report. 0.5 rather than
  // 0 so an empty prior is inert (every multiplier lands on 1.0 against itself)
  // instead of driving every score to zero.
  const globalRate = globalN > 0 ? globalCited / globalN : 0.5;

  const smooth = (t: Tally | undefined, parent: number): number =>
    t === undefined
      ? parent
      : (t.cited + PRIOR_ALPHA * parent) / (t.n + PRIOR_ALPHA);

  const toCell = (args: {
    queryClass: string;
    atomType: string;
    rankBucket: RankBucket;
    tally: Tally;
    parentRate: number;
    source: CellSource;
  }): PriorCell => ({
    queryClass: args.queryClass,
    atomType: args.atomType,
    rankBucket: args.rankBucket,
    n: args.tally.n,
    cited: args.tally.cited,
    observedRate: args.tally.n > 0 ? args.tally.cited / args.tally.n : null,
    ci:
      args.tally.n > 0 ? wilsonInterval(args.tally.cited, args.tally.n) : null,
    rate: smooth(args.tally, args.parentRate),
    backedOff: args.tally.n < MIN_CELL_OBSERVATIONS,
    source: args.tally.n < MIN_CELL_OBSERVATIONS ? args.source : 'cell',
  });

  // The full table - reported, not scored on.
  const cells = new Map<string, PriorCell>();
  for (const [key, tally] of cellTally) {
    const [queryClass, atomType, rankBucket] = key.split('|') as [
      string,
      string,
      RankBucket,
    ];
    // Back-off chain: each level is smoothed toward the one above it, so a thin
    // cell inherits the best-supported estimate that still describes it rather
    // than jumping straight to the corpus average.
    const rankRate = smooth(rankTally.get(rankBucket), globalRate);
    const parentRate = smooth(typeTally.get(atomType), rankRate);
    cells.set(
      key,
      toCell({
        queryClass,
        atomType,
        rankBucket,
        tally,
        parentRate,
        source:
          (typeTally.get(atomType)?.n ?? 0) >= MIN_CELL_OBSERVATIONS
            ? 'type-rank'
            : (rankTally.get(rankBucket)?.n ?? 0) >= MIN_CELL_OBSERVATIONS
              ? 'rank'
              : 'global',
      })
    );
  }

  // Rank-free - this is the scoring view.
  const rerank = new Map<string, PriorCell>();
  for (const [key, tally] of rerankTally) {
    const [queryClass, atomType] = key.split('|') as [string, string];
    rerank.set(
      key,
      toCell({
        queryClass,
        atomType,
        rankBucket: '1', // not a rank cell; the field is inert here
        tally,
        parentRate: smooth(typeTally.get(atomType), globalRate),
        source:
          (typeTally.get(atomType)?.n ?? 0) >= MIN_CELL_OBSERVATIONS
            ? 'type-rank'
            : 'global',
      })
    );
  }

  // The truncation reading.
  const byRank = new Map<RankBucket, PriorCell>();
  for (const [rankBucket, tally] of rankTally) {
    byRank.set(
      rankBucket as RankBucket,
      toCell({
        queryClass: '*',
        atomType: '*',
        rankBucket: rankBucket as RankBucket,
        tally,
        parentRate: globalRate,
        source: 'global',
      })
    );
  }

  return {
    cells,
    rerank,
    byRank,
    globalRate,
    fitted: kept.length,
    totalObservations: observations.length,
    excluded,
  };
}

/**
 * The smoothed, RANK-FREE cite-rate for an atom of this kind under a query of
 * this shape. Averaged across the query's classes for the same reason the fit
 * spreads an observation across them - the classes are not exclusive, and
 * picking one would be an invented precedence.
 */
function rerankRateFor(
  prior: CitationPrior,
  args: {
    readonly queryClasses: readonly string[];
    readonly atomType: string;
  }
): number {
  const classes =
    args.queryClasses.length > 0 ? args.queryClasses : [UNCLASSIFIED];

  let sum = 0;
  for (const qc of classes) {
    sum += prior.rerank.get(`${qc}|${args.atomType}`)?.rate ?? prior.globalRate;
  }
  return sum / classes.length;
}

/**
 * The shadow score multiplier: how much more (or less) likely an atom of this
 * kind is to be cited under a query of this shape than the corpus average,
 * clamped so a thin prior cannot reorder a bundle wholesale.
 *
 * Exactly 1.0 on an empty prior, which is what makes the shadow inert before
 * there is anything to say - the structural off-condition, in place of a flag.
 *
 * Takes NO rank. See `CitationPrior.rerank` for why: feeding an atom's
 * current rank into the multiplier that decides its next rank is a loop that
 * confirms itself.
 */
export function priorMultiplier(
  prior: CitationPrior,
  args: {
    readonly queryClasses: readonly string[];
    readonly atomType: string;
  }
): number {
  if (prior.fitted === 0 || prior.globalRate <= 0) return 1;
  const raw = rerankRateFor(prior, args) / prior.globalRate;
  return Math.min(
    PRIOR_MULTIPLIER_CLAMP.max,
    Math.max(PRIOR_MULTIPLIER_CLAMP.min, raw)
  );
}

/** How long a fitted prior is reused before the table is re-read. */
const PRIOR_CACHE_TTL_MS = 10 * 60 * 1000;

const cache = new Map<string, { prior: CitationPrior; fittedAt: number }>();

/** One load per workspace at a time; see `getCachedCitationPrior`. */
const priorInflight = new Map<string, Promise<CitationPrior>>();

/**
 * The serve-path entry point: a fitted prior, re-read at most every
 * `PRIOR_CACHE_TTL_MS`.
 *
 * Cached because this sits on a request path and the observation table only
 * changes once a night. Staleness is harmless by construction: the prior feeds
 * a shadow computation that changes nothing served.
 *
 * `workspaceId` is required, and the cache is keyed by it. A single global entry
 * would rank every workspace by a prior fitted on every other tenant's citation
 * behaviour, which is not a tuning choice. `loadCitationPrior` still accepts an
 * unscoped call for reporting.
 */
export async function getCachedCitationPrior(
  prisma: PrismaClient,
  workspaceId: string,
  now: number = Date.now()
): Promise<CitationPrior> {
  const hit = cache.get(workspaceId);
  if (hit && now - hit.fittedAt < PRIOR_CACHE_TTL_MS) return hit.prior;
  // Single-flight, for the reason on `getCachedAtomSuppression`: an expired
  // entry must cost one table read, not one per request in flight.
  const pending = priorInflight.get(workspaceId);
  if (pending) return pending;
  const load = loadCitationPrior(prisma, { workspaceId })
    .then((prior) => {
      cache.set(workspaceId, { prior, fittedAt: now });
      return prior;
    })
    .finally(() => priorInflight.delete(workspaceId));
  priorInflight.set(workspaceId, load);
  return load;
}
/** Test-only. Nothing in production invalidates the cache; the TTL does. */
export function resetCitationPriorCache(): void {
  cache.clear();
  priorInflight.clear();
}

/** Read the observation table and fit. Everything else here is pure. */
export async function loadCitationPrior(
  prisma: PrismaClient,
  opts: { readonly workspaceId?: string; readonly sinceDays?: number } = {}
): Promise<CitationPrior> {
  const where: {
    workspaceId?: string;
    occurredAt?: { gte: Date };
  } = {};
  if (opts.workspaceId) where.workspaceId = opts.workspaceId;
  if (opts.sinceDays !== undefined) {
    where.occurredAt = {
      gte: new Date(Date.now() - opts.sinceDays * 24 * 60 * 60 * 1000),
    };
  }

  const rows = await prisma.citationObservation.findMany({
    where,
    select: {
      queryClasses: true,
      atomType: true,
      retrievalRank: true,
      cited: true,
      alwaysOn: true,
      sessionCitedAny: true,
      promptShown: true,
    },
  });
  return fitCitationPrior(rows);
}

// The per-atom term: atoms whose own citation record says they earn nothing when
// served.
//
// The pooled cells above exist because most atoms accrue observations slowly.
// But serves follow a power-law distribution, and a suppression rule only ever
// acts on atoms that are served a lot, which accrue observations in days. The
// corpus mean describes the long tail this rule never touches.
//
// The live path does not drop a suppressed atom's slot, it refills it with the
// next-best candidate. So the filter is a substitution: on some turns an atom
// the workspace has demonstrably never used is replaced by the next one down.
// The citation loss measured by a drop-only replay is therefore an upper bound,
// since it credits the replacement with nothing.
//
// Variants that cannot empty a bundle ("never empty") are worse: a session
// served exactly one useless atom spends context and returns nothing, which is
// strictly worse than serving nothing.

/**
 * Serves an atom needs before its own citation record may be read at all.
 *
 * Five, because that is where the separation between useful and useless atoms is
 * already decisive and the population is still large. Below five the estimate is
 * a coin flip; far above it the rule reaches too few atoms to matter.
 */
export const MIN_ATOM_OBSERVATIONS = 5;

/**
 * How far under the workspace's own citation rate an atom must sit to be
 * suppressed. Half, not a fixed percentage: the base rate differs a lot between
 * corpora, and a rule that cannot move with it would be a different rule on
 * every workspace.
 */
const ATOM_SUPPRESSION_RATIO = 0.5;

/**
 * Observations the workspace needs before any atom may be suppressed.
 *
 * The bar is a fraction of the base rate, so the base rate has to mean
 * something first. 200 keeps a workspace's first few sessions from being ranked
 * against a rate fitted on a dozen rows.
 */
export const MIN_CORPUS_OBSERVATIONS = 200;

/** The observation fields the per-atom fit reads. */
export interface AtomObservation {
  readonly atomId: string;
  readonly cited: boolean;
  readonly alwaysOn: boolean;
}

/**
 * Atoms whose own citation record says they earn nothing when served.
 *
 * Fails open in every direction. Too few observations overall, too few
 * for the atom, or a base rate of zero all yield an empty set, so the rule can
 * only act on evidence it has. A new atom, a cold workspace and an outage are
 * all indistinguishable from "suppress nothing".
 *
 * `alwaysOn` rows are excluded from both the base rate and the per-atom
 * tally. A standing directive is served by an explicit decision rather than by
 * ranking, so its citation record says nothing about retrieval quality, and
 * leaving it in would drag the base rate toward the one atom the rule must never
 * touch.
 */
export function fitAtomSuppression(
  observations: readonly AtomObservation[]
): Set<string> {
  const tally = new Map<string, AtomTally>();
  for (const o of observations) {
    if (o.alwaysOn) continue;
    const e = tally.get(o.atomId) ?? { served: 0, cited: 0 };
    e.served += 1;
    if (o.cited) e.cited += 1;
    tally.set(o.atomId, e);
  }
  return fitAtomSuppressionFromTally(tally);
}

/** Per-atom counts over the ranked (non-`alwaysOn`) observations. */
interface AtomTally {
  served: number;
  cited: number;
}

/**
 * The same fit as `fitAtomSuppression`, from per-atom counts rather than rows,
 * so the database can do the counting (see `loadAtomSuppression`).
 */
function fitAtomSuppressionFromTally(
  tally: ReadonlyMap<string, AtomTally>
): Set<string> {
  const suppressed = new Set<string>();
  let served = 0;
  let cited = 0;
  for (const e of tally.values()) {
    served += e.served;
    cited += e.cited;
  }
  if (served < MIN_CORPUS_OBSERVATIONS) return suppressed;

  const baseRate = cited / served;
  if (baseRate <= 0) return suppressed;
  const bar = baseRate * ATOM_SUPPRESSION_RATIO;

  for (const [atomId, e] of tally) {
    if (e.served < MIN_ATOM_OBSERVATIONS) continue;
    if (e.cited / e.served < bar) suppressed.add(atomId);
  }
  return suppressed;
}

/**
 * Count the workspace's ranked observations per atom in the database. A GROUP BY
 * returns one row per (atom, cited) pair instead of shipping every observation
 * to Node to be counted.
 */
export async function loadAtomSuppression(
  prisma: PrismaClient,
  workspaceId: string
): Promise<Set<string>> {
  const groups = await prisma.citationObservation.groupBy({
    by: ['atomId', 'cited'],
    where: { workspaceId, alwaysOn: false },
    _count: { _all: true },
  });
  const tally = new Map<string, AtomTally>();
  for (const g of groups) {
    const e = tally.get(g.atomId) ?? { served: 0, cited: 0 };
    e.served += g._count._all;
    if (g.cited) e.cited += g._count._all;
    tally.set(g.atomId, e);
  }
  return fitAtomSuppressionFromTally(tally);
}

const suppressionCache = new Map<
  string,
  { suppressed: Set<string>; fittedAt: number }
>();

/** One load per workspace at a time; see `getCachedAtomSuppression`. */
const suppressionInflight = new Map<string, Promise<Set<string>>>();

/**
 * Workspace-scoped, TTL-cached suppression set.
 *
 * `workspaceId` is required and the cache is keyed by it, for the reason
 * recorded on `getCachedCitationPrior`: a set fitted across tenants would
 * suppress one workspace's atoms using another's reading habits.
 *
 * Single-flight: when the entry expires, the first miss loads and every other
 * recall in flight for the workspace awaits that same promise, instead of each
 * running its own load.
 */
export async function getCachedAtomSuppression(
  prisma: PrismaClient,
  workspaceId: string,
  now: number = Date.now()
): Promise<Set<string>> {
  const hit = suppressionCache.get(workspaceId);
  if (hit && now - hit.fittedAt < PRIOR_CACHE_TTL_MS) return hit.suppressed;
  const pending = suppressionInflight.get(workspaceId);
  if (pending) return pending;
  const load = loadAtomSuppression(prisma, workspaceId)
    .then((suppressed) => {
      suppressionCache.set(workspaceId, { suppressed, fittedAt: now });
      return suppressed;
    })
    .finally(() => suppressionInflight.delete(workspaceId));
  suppressionInflight.set(workspaceId, load);
  return load;
}

export function resetAtomSuppressionCache(): void {
  suppressionCache.clear();
  suppressionInflight.clear();
}
