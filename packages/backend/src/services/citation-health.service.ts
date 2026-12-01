import { type PrismaClient } from '@prisma/client';

import {
  type CounterSample,
  snapshotCounters,
  sumCounter,
} from '@/lib/utils/metrics.util';

import {
  CITATION_PROMPT_FORCED_AT,
  CITATION_SURFACES,
  isCitationSurface,
  type CitationSurface,
} from './session-citation.service';

// The read path for the citation pipeline. It answers two questions with two
// substrates:
//
//   Is it alive?     `getCitationLiveness` needs the in-process counters,
//                    because "reports arrived and none landed" exists nowhere
//                    else. Zero rows in the table is the same observation for a
//                    broken pipeline and an honest zero.
//   What is the      `getCitationSoakReport` is pure Postgres: four numbers,
//   rate?            split by surface and by `promptShown`.
//
// Read-only: nothing here writes, reinforces, or gates.

/** The gate, as constants so the report and the doc can't drift apart. */
export const CITATION_GATE = {
  /**
   * A floor, not a target (the sequential rule). The gate is a threshold test
   * ("is the rate at least 40%?"), and a threshold test ends the moment the
   * interval clears the threshold, so it does not need a fixed sample size.
   *
   * The floor exists so a lucky run of three cannot decide it. Everything above
   * the floor is decided by the Wilson interval in `evaluateCitationGate`.
   */
  minSessions: 30,
  /**
   * Cap for the ambiguous middle. A true rate sitting on 40% never produces a
   * clearing interval, so without a cap the gate would soak forever in the
   * regime where the decision matters least. At the cap we decide on the point
   * estimate and say so.
   */
  maxSessions: 200,
  /**
   * Floor for quoting the A/B delta. It is separate from `minSessions` because
   * the questions differ: the rate is a threshold test that a clearing interval
   * settles, while a two-arm delta at 80% power needs about 1,377 per arm for
   * 5pp. It only guards a reference line, but that line must not print "delete
   * the instruction" off three sessions.
   */
  minAbSessions: 200,
  /** Fraction of reporting sessions that cited at least one atom. */
  minCitationRate: 0.4,
  /**
   * Band the median `|cited|/|served|` must land in. Below: nobody cites.
   * Above: the agent is echoing the whole block back and the signal carries no
   * information about which fact it actually used.
   */
  ratioBand: { min: 0.1, max: 0.8 },
} as const;

/**
 * Rows on either side of this date are never pooled. Rows before it were
 * written while the drain deleted served-set rows, so their citation rate is
 * biased low and cannot be corrected.
 *
 * The prompt A/B boundary is a separate constant, `CITATION_PROMPT_FORCED_AT` in
 * `session-citation.service.ts`. A window that spans either date says so instead
 * of averaging two populations.
 */
export const CITATION_REGIME_BOUNDARY = new Date('2026-07-30T00:00:00.000Z');

/** Default lookback for the rolling health line. */
export const DEFAULT_HEALTH_WINDOW_DAYS = 30;

/** Two-sided 95%. The only interval this module quotes. */
const WILSON_Z = 1.959964;

/**
 * Wilson score interval for a proportion.
 *
 * A threshold gate cannot be read off a point estimate: a reporter that prints
 * `20.8%` against a 40% bar leaves "is that decided or just noisy?" to a human
 * with a calculator. Both answers are actionable and they are opposite. The
 * normal approximation is not good enough at these counts (it goes out of [0,1]
 * near the ends); Wilson is well-behaved for small n.
 */
export function wilsonInterval(
  successes: number,
  n: number
): readonly [number, number] | null {
  if (n <= 0) return null;
  const p = successes / n;
  const z2 = WILSON_Z * WILSON_Z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const halfWidth =
    (WILSON_Z / denom) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return [
    Math.max(0, centre - halfWidth),
    Math.min(1, centre + halfWidth),
  ] as const;
}

/**
 * What a confidence interval says about a threshold. `UNDECIDED` is a real
 * answer and the most common one; it is what the point estimate hides.
 */
type RateVerdict = 'ABOVE' | 'BELOW' | 'UNDECIDED' | 'NO_DATA';

export function verdictAgainstThreshold(
  interval: readonly [number, number] | null,
  threshold: number = CITATION_GATE.minCitationRate
): RateVerdict {
  if (interval === null) return 'NO_DATA';
  if (interval[0] > threshold) return 'ABOVE';
  if (interval[1] < threshold) return 'BELOW';
  return 'UNDECIDED';
}

/**
 * Hard cap on rows pulled into memory for one report. The soak is ~200 sessions;
 * this exists so the query cannot become the outage it is meant to detect once
 * the table has a year in it. A truncated report says so rather than quietly
 * reporting the tail.
 */
const MAX_REPORT_ROWS = 50_000;

/** One session's rows, collapsed. The unit the rate is denominated in. */
interface SessionRollup {
  readonly sessionId: string;
  /** Union of every `servedAtomIds` this session reported against. */
  readonly served: ReadonlySet<string>;
  /** Union of every resolved citation. ⊆ served by construction. */
  readonly cited: ReadonlySet<string>;
  /** Sum of `citedRawCount` - what the client sent, before resolution. */
  readonly rawCount: number;
  /** Sum of `droppedCount`. */
  readonly droppedCount: number;
  /** Every surface this session reported through (usually exactly one). */
  readonly surfaces: ReadonlySet<CitationSurface>;
  /** Deterministic per session, so any row's value is the session's value. */
  readonly promptShown: boolean;
  /** Earliest row. What the regime split keys on - see `isPostRegimeBoundary`. */
  readonly firstOccurredAt: Date;
  readonly lastOccurredAt: Date;
}

/**
 * Is this session's data from the current measurement regime?
 *
 * Keyed on the session's earliest row, not its latest, which is the
 * conservative direction: a session that opened before the boundary was served
 * while the drain still deleted rows, so its later citations resolved against a served set that
 * may already have been fragmented. One pre-boundary row taints the session.
 */
function isPostRegimeBoundary(
  session: SessionRollup,
  boundary: Date = CITATION_REGIME_BOUNDARY
): boolean {
  return session.firstOccurredAt.getTime() >= boundary.getTime();
}

/** The four numbers, for one slice of sessions. */
export interface CitationStats {
  readonly sessions: number;
  readonly sessionsCited: number;
  /** `sessionsCited / sessions`, or null with no sessions. */
  readonly citationRate: number | null;
  /**
   * Wilson 95% interval on `citationRate`. Read this, not the point estimate.
   * A rate of 45% on 20 sessions and 45% on 200 are the same number and opposite
   * decisions.
   */
  readonly rateCI: readonly [number, number] | null;
  /** Where that interval sits relative to the 40% bar. */
  readonly rateVerdict: RateVerdict;
  /**
   * Median `|cited|/|served|` over sessions that cited. Citing-only, because
   * over all sessions the gate is unsatisfiable in [40%, 50%]: at the minimum
   * rate of 40%, 60% of sessions have ratio 0, so the all-sessions median is 0
   * and can never land in (0.1, 0.8). The 0.8 upper bound only means something
   * among sessions that cited ("is it echoing the whole block?"). Gate on this
   * one.
   */
  readonly medianRatioAmongCiting: number | null;
  /** The same median over every session. Reported for context, not gated. */
  readonly medianRatioAll: number | null;
  /** `sum(droppedCount) / sum(citedRawCount)`, or null when nothing was sent. */
  readonly dropRate: number | null;
  readonly citedRawTotal: number;
  readonly droppedTotal: number;
}

/**
 * Per-atom spread: is it the same handful, or does it track the query?
 *
 * Always-on atoms are excluded from every number here. A standing directive
 * (`Convention.alwaysInject`) is served on every bundle, bypassing the relevance
 * floor, so its citation count measures how often it was served, not how often
 * it beat anything. Left in, one always-on preference dominates the
 * distribution. Any per-item frequency metric over a set with unconditionally
 * served entries measures service, not selection.
 */
interface CitedAtomSpread {
  /** Distinct atoms cited at least once across the window, always-on excluded. */
  readonly distinctAtoms: number;
  /** Total (session, atom) citation pairs, always-on excluded. */
  readonly citationEvents: number;
  /** Share of those events taken by the single most-cited atom. */
  readonly topAtomShare: number | null;
  readonly top: ReadonlyArray<{ atomId: string; sessions: number }>;
  /**
   * The excluded standing directives, reported rather than hidden - a citation
   * of one is still evidence the agent read the block, just not evidence that
   * retrieval picked well.
   */
  readonly alwaysOn: Readonly<{
    atoms: number;
    events: number;
    top: ReadonlyArray<{ atomId: string; sessions: number }>;
  }>;
}

type CitationGateVerdict = 'PASS' | 'FAIL' | 'INSUFFICIENT_DATA';

interface CitationGateResult {
  readonly verdict: CitationGateVerdict;
  /** Human-readable reasons, one per failed or unmet condition. */
  readonly reasons: readonly string[];
}

/**
 * The window split at `CITATION_REGIME_BOUNDARY`. Reported separately because
 * pooling across it mixes two different measurement systems (see the constant).
 */
interface CitationRegimeSplit {
  readonly boundary: Date;
  /**
   * True when the window holds sessions from BOTH regimes - the condition under
   * which the pooled numbers above are an average of two populations. Data-driven
   * rather than date-driven: a window that merely starts early but caught nothing
   * pre-boundary pools nothing.
   */
  readonly spansBoundary: boolean;
  readonly pre: CitationStats;
  readonly post: CitationStats;
  /**
   * Post-boundary sessions that were shown the instruction line - **the estimand
   * the gate is read on**. This is the shipping configuration; the
   * pooled rate is an average over one arm we ship and one we never will.
   */
  readonly postShown: CitationStats;
}

/**
 * The A/B, computed over PRE-boundary sessions only.
 *
 * It is deliberately not computed over the whole window. `KG_CITATION_PROMPT`
 * was forced on at the boundary, so every row after it carries `promptShown =
 * true` regardless of what the hash would have said - a Δ over a window spanning
 * that flip compares the treatment arm against a handful of mislabelled boundary
 * rows and reports garbage that looks like data.
 */
interface PromptArmComparison {
  /** False, so do not read `deltaPp`; `reason` says why. */
  readonly comparable: boolean;
  readonly reason: string;
  readonly shown: CitationStats;
  readonly hidden: CitationStats;
  readonly deltaPp: number | null;
}

interface CitationSoakReport {
  readonly windowStart: Date;
  readonly windowEnd: Date;
  readonly workspaceId: string | null;
  /** True when `MAX_REPORT_ROWS` clipped the scan - numbers are a tail sample. */
  readonly truncated: boolean;
  readonly rowsScanned: number;

  readonly overall: CitationStats;
  readonly bySurface: Readonly<Record<CitationSurface, CitationStats>>;
  /** How many sessions reported through more than one surface (expected: ~0). */
  readonly multiSurfaceSessions: number;
  /**
   * Whole-window slices, kept because "how does the shipping config behave?" is a
   * fair question. Not the A/B - use `promptArm` for that.
   */
  readonly byPromptShown: Readonly<{
    shown: CitationStats;
    hidden: CitationStats;
  }>;
  readonly regime: CitationRegimeSplit;
  readonly promptArm: PromptArmComparison;
  readonly spread: CitedAtomSpread;
  /**
   * The gate, evaluated on `regime.postShown`, the post-boundary treatment arm.
   * The pooled reading is an estimand no deployed configuration produces; it is
   * kept below because the two disagreeing is itself informative.
   */
  readonly gate: CitationGateResult;
  /** What `gate` was computed over, so a log line can never be misread. */
  readonly gateSlice: string;
  /** The pooled reading. Reference only; do not act on it. */
  readonly gatePooled: CitationGateResult;
}

type CitationLivenessStatus = 'LIVE' | 'NO_DATA' | 'BROKEN';

interface CitationLiveness {
  readonly status: CitationLivenessStatus;
  /** Why, in one line: this is what lands in the log for a human. */
  readonly detail: string;

  /** Durable: `SessionCitation` rows in the window. */
  readonly citationRows: number;
  /**
   * The serve-side half. Citations can only be zero if nothing was numbered in
   * the first place, and from the report side that failure is invisible.
   *
   * Both counts are over live `SessionRetrievalLog` rows only: drain-on-close
   * plus a 7-day prune means this is a rolling window, not history.
   */
  readonly serveSide: Readonly<{
    /**
     * Rows that actually carried atoms. The only honest denominator: about half
     * of all rows serve zero atoms (an empty recall), and a row with nothing in
     * it cannot be numbered. Including them makes a healthy pipeline read as
     * mostly unnumbered.
     */
    rowsWithAtoms: number;
    /** Of those, how many carry ordinals. */
    rowsNumbered: number;
    /** Rows that served nothing - context, never evidence either way. */
    rowsEmpty: number;
    /**
     * Is the most recent atom-carrying row numbered? `null` when there is none.
     *
     * This probe survives a backlog: the ratio above stays low for days after
     * numbering starts, because older rows are unnumbered and only age out on the
     * prune. A regression in the serve-side wiring would move this to `false` on
     * the next bundle while the ratio barely moved.
     */
    latestRowNumbered: boolean | null;
  }>;

  /**
   * False when the caller is not the process that emits the counters. A CLI
   * script has its own empty registry, so every counter reads 0 no matter what
   * the server is doing, and zero-because-unobservable is not zero-because-healthy.
   * When this is false the counter-based verdicts are skipped rather than
   * evaluated against structural zeros.
   */
  readonly countersObservable: boolean;

  /**
   * In-process and per-instance: these reset on every restart. `received: 0`
   * means "not since this process started", never "not ever", and means nothing
   * at all when `countersObservable` is false.
   */
  readonly counters: Readonly<{
    received: number;
    resolved: number;
    resolvedCited: number;
    writeFailed: number;
    noServedSet: number;
    /**
     * Reports that drained a NON-EMPTY served set and carried no
     * `citedOrdinals`. Every one of these is a session deleted out of the
     * denominator by a client that sends no `citedOrdinals`, and the leak biases
     * the rate UP (the clients that can't answer are eaten; the ones that can
     * survive). Should be 0 once every surface is on the current hooks; a
     * standing non-zero means a stale client is quietly shrinking the sample.
     */
    noCitedField: number;
    droppedTotal: number;
    assignFailed: number;
  }>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Aggregation
// ─────────────────────────────────────────────────────────────────────────────

/** A `SessionCitation` row, reduced to what aggregation reads. */
export interface CitationRow {
  readonly sessionId: string;
  readonly servedAtomIds: readonly string[];
  readonly citedAtomIds: readonly string[];
  readonly citedRawCount: number;
  readonly droppedCount: number;
  readonly surface: string;
  readonly promptShown: boolean;
  /** Required, not optional: a defaulted date would silently place a session in
   * the wrong measurement regime, which is the one thing the split exists to
   * prevent. */
  readonly occurredAt: Date;
}

/**
 * Collapse rows to one entry per session.
 *
 * The unit is the session, not the row. A single session writes a row per
 * mid-session tool citation PLUS one at close, so a chatty session that cites
 * five times would otherwise count as five sessions and inflate the rate.
 * Sets union across rows,
 * which is also why `servedAtomIds` growing between rows is harmless: the last
 * row's served set is a superset of the first's.
 */
export function rollupSessions(rows: readonly CitationRow[]): SessionRollup[] {
  const byId = new Map<
    string,
    {
      sessionId: string;
      served: Set<string>;
      cited: Set<string>;
      rawCount: number;
      droppedCount: number;
      surfaces: Set<CitationSurface>;
      promptShown: boolean;
      firstOccurredAt: Date;
      lastOccurredAt: Date;
    }
  >();

  for (const row of rows) {
    let entry = byId.get(row.sessionId);
    if (!entry) {
      entry = {
        sessionId: row.sessionId,
        served: new Set(),
        cited: new Set(),
        rawCount: 0,
        droppedCount: 0,
        surfaces: new Set(),
        promptShown: row.promptShown,
        firstOccurredAt: row.occurredAt,
        lastOccurredAt: row.occurredAt,
      };
      byId.set(row.sessionId, entry);
    }
    for (const id of row.servedAtomIds) entry.served.add(id);
    for (const id of row.citedAtomIds) entry.cited.add(id);
    entry.rawCount += row.citedRawCount;
    entry.droppedCount += row.droppedCount;
    // The inclusion test reads the same list the `CitationSurface` union does,
    // so adding a surface without teaching this file about it is a compile error
    // at `CITATION_SURFACES` rather than a hole in a per-surface table.
    if (isCitationSurface(row.surface)) {
      entry.surfaces.add(row.surface);
    }
    // Min/max explicitly: the query orders newest-first, so "the first row we
    // saw" is the latest one and keying the regime split on it would put every
    // straddling session in the wrong half.
    if (row.occurredAt < entry.firstOccurredAt) {
      entry.firstOccurredAt = row.occurredAt;
    }
    if (row.occurredAt > entry.lastOccurredAt) {
      entry.lastOccurredAt = row.occurredAt;
    }
  }

  return [...byId.values()];
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Compute the four numbers over one slice of rolled-up sessions. */
export function computeStats(
  sessions: readonly SessionRollup[]
): CitationStats {
  const cited = sessions.filter((s) => s.cited.size > 0);
  const ratios: number[] = [];
  const citingRatios: number[] = [];
  let citedRawTotal = 0;
  let droppedTotal = 0;

  for (const s of sessions) {
    citedRawTotal += s.rawCount;
    droppedTotal += s.droppedCount;
    // A session with no served set cannot produce a ratio. `recordSessionCitation`
    // refuses to write those rows, so this is belt-and-braces against a
    // hand-inserted or pre-Phase-2 row rather than an expected branch.
    if (s.served.size === 0) continue;
    const ratio = s.cited.size / s.served.size;
    ratios.push(ratio);
    if (s.cited.size > 0) citingRatios.push(ratio);
  }

  const rateCI = wilsonInterval(cited.length, sessions.length);

  return {
    sessions: sessions.length,
    sessionsCited: cited.length,
    citationRate: sessions.length > 0 ? cited.length / sessions.length : null,
    rateCI,
    rateVerdict: verdictAgainstThreshold(rateCI),
    medianRatioAmongCiting: median(citingRatios),
    medianRatioAll: median(ratios),
    dropRate: citedRawTotal > 0 ? droppedTotal / citedRawTotal : null,
    citedRawTotal,
    droppedTotal,
  };
}

export function computeSpread(
  sessions: readonly SessionRollup[],
  options: {
    /** Atoms with `alwaysInject` - served on every bundle, so their counts
     * measure service and not selection. Excluded from the headline numbers. */
    readonly alwaysOnAtomIds?: ReadonlySet<string>;
    readonly topN?: number;
  } = {}
): CitedAtomSpread {
  const alwaysOnIds = options.alwaysOnAtomIds ?? new Set<string>();
  const topN = options.topN ?? 10;

  const perAtom = new Map<string, number>();
  const perAlwaysOn = new Map<string, number>();
  let citationEvents = 0;
  let alwaysOnEvents = 0;
  for (const s of sessions) {
    for (const atomId of s.cited) {
      if (alwaysOnIds.has(atomId)) {
        perAlwaysOn.set(atomId, (perAlwaysOn.get(atomId) ?? 0) + 1);
        alwaysOnEvents += 1;
        continue;
      }
      perAtom.set(atomId, (perAtom.get(atomId) ?? 0) + 1);
      citationEvents += 1;
    }
  }

  const rank = (
    counts: ReadonlyMap<string, number>
  ): Array<{ atomId: string; sessions: number }> =>
    [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, topN)
      .map(([atomId, count]) => ({ atomId, sessions: count }));

  const top = rank(perAtom);

  return {
    distinctAtoms: perAtom.size,
    citationEvents,
    topAtomShare:
      citationEvents > 0 && top.length > 0
        ? top[0].sessions / citationEvents
        : null,
    top,
    alwaysOn: {
      atoms: perAlwaysOn.size,
      events: alwaysOnEvents,
      top: rank(perAlwaysOn),
    },
  };
}

/**
 * Which of these cited atoms are standing directives?
 *
 * `Convention.alwaysInject` is mirrored into the atom body at ingest, so this
 * reads the atom rather than joining back to the convention - it stays correct
 * for any atom type that ever adopts the flag, and it cannot be fooled by the
 * `ka_conv_<id>` key format changing.
 */
/**
 * Which of these atoms are always-on standing directives?
 *
 * Exported because the observation join needs the same answer this
 * report does: an always-on atom is served on every bundle
 * unconditionally, so any rate computed over it measures service rather than
 * usefulness. Two implementations of "is this always-on" would eventually
 * disagree, and the disagreement would look like a change in the data.
 */
export async function findAlwaysOnAtomIds(
  prisma: PrismaClient,
  atomIds: readonly string[],
  workspaceId: string | null
): Promise<Set<string>> {
  if (atomIds.length === 0) return new Set();
  const rows = await prisma.kgAtom.findMany({
    where: {
      id: { in: [...atomIds] },
      ...(workspaceId ? { workspaceId } : {}),
    },
    select: { id: true, body: true },
  });
  const alwaysOn = new Set<string>();
  for (const r of rows) {
    const body = r.body as { alwaysInject?: unknown } | null;
    if (
      body !== null &&
      typeof body === 'object' &&
      body.alwaysInject === true
    ) {
      alwaysOn.add(r.id);
    }
  }
  return alwaysOn;
}

/**
 * The gate, on the sequential rule.
 *
 * `INSUFFICIENT_DATA` below the floor: a PASS on 12 sessions is not a pass. Above
 * the floor the Wilson interval decides, not the session count:
 *
 * ```
 *   n < minSessions ................................. INSUFFICIENT_DATA
 *   CI entirely above 40% ........................... frequency condition MET
 *   CI entirely below 40% ........................... FAIL, and it is decided
 *   CI straddles 40%, n < maxSessions ............... INSUFFICIENT_DATA (keep soaking)
 *   CI straddles 40%, n ≥ maxSessions ............... decide on the point estimate
 * ```
 *
 * Evaluate it on the treatment arm, not the pool. The pooled rate is half
 * treatment and half control, a number no real configuration produces.
 * `getCitationSoakReport` passes the arm; `gatePooled` keeps the pooled reading
 * for reference only.
 */
export function evaluateCitationGate(stats: CitationStats): CitationGateResult {
  const reasons: string[] = [];

  if (stats.sessions < CITATION_GATE.minSessions) {
    return {
      verdict: 'INSUFFICIENT_DATA',
      reasons: [
        `${stats.sessions}/${CITATION_GATE.minSessions} sessions (floor) with a non-empty served set`,
      ],
    };
  }

  // The rate half, decided by the interval rather than the point estimate.
  if (stats.rateVerdict === 'BELOW') {
    reasons.push(
      `citation rate ${fmtPct(stats.citationRate)}; 95% CI ${fmtCI(stats.rateCI)} is entirely BELOW ${fmtPct(CITATION_GATE.minCitationRate)}`
    );
  } else if (stats.rateVerdict === 'UNDECIDED') {
    if (stats.sessions < CITATION_GATE.maxSessions) {
      return {
        verdict: 'INSUFFICIENT_DATA',
        reasons: [
          `citation rate ${fmtPct(stats.citationRate)}; 95% CI ${fmtCI(stats.rateCI)} straddles ${fmtPct(CITATION_GATE.minCitationRate)}; ${stats.sessions}/${CITATION_GATE.maxSessions} sessions before the point estimate decides it`,
        ],
      };
    }
    // At the cap the interval will not narrow usefully. Fall back to the point
    // estimate and record that this is what happened, so a marginal PASS is
    // never mistaken for a cleared one.
    if (
      stats.citationRate === null ||
      stats.citationRate < CITATION_GATE.minCitationRate
    ) {
      reasons.push(
        `citation rate ${fmtPct(stats.citationRate)} < ${fmtPct(CITATION_GATE.minCitationRate)} (decided on the POINT ESTIMATE at the ${CITATION_GATE.maxSessions}-session cap; the CI ${fmtCI(stats.rateCI)} never cleared)`
      );
    }
  } else if (stats.rateVerdict === 'NO_DATA') {
    reasons.push(`citation rate n/a; no sessions to compute it from`);
  }

  const ratio = stats.medianRatioAmongCiting;
  if (
    ratio === null ||
    ratio <= CITATION_GATE.ratioBand.min ||
    ratio >= CITATION_GATE.ratioBand.max
  ) {
    reasons.push(
      `median |cited|/|served| among citing sessions ${ratio === null ? 'n/a' : ratio.toFixed(3)} ∉ (${CITATION_GATE.ratioBand.min}, ${CITATION_GATE.ratioBand.max})`
    );
  }

  return { verdict: reasons.length === 0 ? 'PASS' : 'FAIL', reasons };
}

function fmtPct(value: number | null): string {
  return value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`;
}

function fmtCI(ci: readonly [number, number] | null): string {
  return ci === null
    ? '[n/a]'
    : `[${(ci[0] * 100).toFixed(1)}–${(ci[1] * 100).toFixed(1)}%]`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Queries
// ─────────────────────────────────────────────────────────────────────────────

interface SoakReportOptions {
  /** Narrow to one workspace; omitted, so every workspace in the database. */
  readonly workspaceId?: string | null;
  /** Inclusive lower bound. Defaults to `DEFAULT_HEALTH_WINDOW_DAYS` ago. */
  readonly since?: Date;
  readonly now?: Date;
}

/**
 * The report: the four numbers, split by surface and by `promptShown`.
 *
 * Pure read. Called from the hourly health job and from
 * `scripts/citation-soak-report.ts`.
 */
export async function getCitationSoakReport(
  prisma: PrismaClient,
  options: SoakReportOptions = {}
): Promise<CitationSoakReport> {
  const now = options.now ?? new Date();
  const since =
    options.since ??
    new Date(now.getTime() - DEFAULT_HEALTH_WINDOW_DAYS * 86_400_000);
  const workspaceId = options.workspaceId ?? null;

  const rows = await prisma.sessionCitation.findMany({
    where: {
      occurredAt: { gte: since, lte: now },
      ...(workspaceId ? { workspaceId } : {}),
    },
    select: {
      sessionId: true,
      servedAtomIds: true,
      citedAtomIds: true,
      citedRawCount: true,
      droppedCount: true,
      surface: true,
      promptShown: true,
      occurredAt: true,
    },
    orderBy: { occurredAt: 'desc' },
    take: MAX_REPORT_ROWS + 1,
  });

  const truncated = rows.length > MAX_REPORT_ROWS;
  const scanned = truncated ? rows.slice(0, MAX_REPORT_ROWS) : rows;
  const sessions = rollupSessions(scanned);

  const citedAtomIds = [...new Set(sessions.flatMap((s) => [...s.cited]))];
  const alwaysOnAtomIds = await findAlwaysOnAtomIds(
    prisma,
    citedAtomIds,
    workspaceId
  );

  const post = sessions.filter((s) => isPostRegimeBoundary(s));
  const pre = sessions.filter((s) => !isPostRegimeBoundary(s));
  const postShown = computeStats(post.filter((s) => s.promptShown));

  /**
   * The A/B's window is the slice between the two dates, the only slice where
   * the comparison is clean.
   *
   * Before `CITATION_REGIME_BOUNDARY` both arms exist but the drain was still
   * deleting served-set rows, so both rates are biased down by resolution
   * failure. From `CITATION_PROMPT_FORCED_AT` every session is treatment, so
   * there is no control arm. In between there are two populated arms under one
   * resolution regime.
   */
  const armWindow = post.filter(
    (s) => s.firstOccurredAt.getTime() < CITATION_PROMPT_FORCED_AT.getTime()
  );
  const preShown = computeStats(armWindow.filter((s) => s.promptShown));
  const preHidden = computeStats(armWindow.filter((s) => !s.promptShown));

  // Built from the union rather than beside it: a hand-written literal is how a
  // new surface ends up counted in `overall` and absent from the split.
  const bySurface = Object.fromEntries(
    CITATION_SURFACES.map((surface) => [
      surface,
      computeStats(sessions.filter((s) => s.surfaces.has(surface))),
    ])
  ) as Record<CitationSurface, CitationStats>;

  const overall = computeStats(sessions);

  return {
    windowStart: since,
    windowEnd: now,
    workspaceId,
    truncated,
    rowsScanned: scanned.length,
    overall,
    bySurface,
    // A session reporting through both surfaces would be double-counted in the
    // per-surface slices. the three guards make it near-impossible (the bare
    // CLI cannot cite through the tool path), so this is stated rather than
    // corrected for - if it ever climbs, one of those guards has come loose.
    multiSurfaceSessions: sessions.filter((s) => s.surfaces.size > 1).length,
    byPromptShown: {
      shown: computeStats(sessions.filter((s) => s.promptShown)),
      hidden: computeStats(sessions.filter((s) => !s.promptShown)),
    },
    regime: {
      boundary: CITATION_REGIME_BOUNDARY,
      spansBoundary: pre.length > 0 && post.length > 0,
      pre: computeStats(pre),
      post: computeStats(post),
      postShown,
    },
    promptArm: {
      comparable: preShown.sessions > 0 && preHidden.sessions > 0,
      reason:
        preShown.sessions > 0 && preHidden.sessions > 0
          ? `sessions between ${CITATION_REGIME_BOUNDARY.toISOString().slice(0, 10)} (drain fixed) and ${CITATION_PROMPT_FORCED_AT.toISOString().slice(0, 10)} (flag forced on); the only slice with two populated arms under one resolution regime`
          : `no comparable arms in this window (${preShown.sessions} shown / ${preHidden.sessions} hidden between ${CITATION_REGIME_BOUNDARY.toISOString().slice(0, 10)} and ${CITATION_PROMPT_FORCED_AT.toISOString().slice(0, 10)})`,
      shown: preShown,
      hidden: preHidden,
      deltaPp:
        preShown.citationRate !== null && preHidden.citationRate !== null
          ? (preShown.citationRate - preHidden.citationRate) * 100
          : null,
    },
    spread: computeSpread(sessions, { alwaysOnAtomIds }),
    gate: evaluateCitationGate(postShown),
    gateSlice: `post-${CITATION_REGIME_BOUNDARY.toISOString().slice(0, 10)} sessions shown the instruction line (the shipping configuration)`,
    gatePooled: evaluateCitationGate(overall),
  };
}

interface LivenessOptions {
  readonly workspaceId?: string | null;
  readonly since?: Date;
  readonly now?: Date;
  /** Injectable for tests; defaults to the live in-process registry. */
  readonly counterSamples?: readonly CounterSample[];
  /**
   * Set false from any process that does not emit the counters (CLI scripts).
   * Their registry is empty by construction, so the counter-based BROKEN checks
   * would be evaluating structural zeros and would always pass.
   */
  readonly countersObservable?: boolean;
}

/**
 * Is the citation pipeline alive?
 *
 * This question cannot be answered from the database alone, which is why it
 * reads the counter registry. Zero `session_citations` rows is the identical
 * observation for "the table doesn't exist and every write is throwing" and
 * "agents genuinely don't cite". The distinguishing evidence is
 * `received` vs `resolved` vs `dropped{write_failed}`, and it lives only in
 * process memory.
 */
export async function getCitationLiveness(
  prisma: PrismaClient,
  options: LivenessOptions = {}
): Promise<CitationLiveness> {
  const now = options.now ?? new Date();
  const since =
    options.since ??
    new Date(now.getTime() - DEFAULT_HEALTH_WINDOW_DAYS * 86_400_000);
  const workspaceId = options.workspaceId ?? null;
  const samples = options.counterSamples ?? snapshotCounters('kg.citation');
  const countersObservable = options.countersObservable ?? true;

  const wsFilter = workspaceId ? { workspaceId } : {};
  const [citationRows, rowsWithAtoms, rowsNumbered, rowsEmpty, latestRow] =
    await Promise.all([
      prisma.sessionCitation.count({
        where: {
          occurredAt: { gte: since, lte: now },
          ...wsFilter,
        },
      }),
      prisma.sessionRetrievalLog.count({
        where: { atomIds: { isEmpty: false }, ...wsFilter },
      }),
      prisma.sessionRetrievalLog.count({
        where: {
          atomIds: { isEmpty: false },
          ordinals: { isEmpty: false },
          ...wsFilter,
        },
      }),
      prisma.sessionRetrievalLog.count({
        where: { atomIds: { isEmpty: true }, ...wsFilter },
      }),
      // The backlog-immune probe (see `latestRowNumbered`). One row, indexed on
      // the same scan the counts use.
      prisma.sessionRetrievalLog.findFirst({
        where: { atomIds: { isEmpty: false }, ...wsFilter },
        orderBy: { occurredAt: 'desc' },
        select: { ordinals: true },
      }),
    ]);

  const serveSide = {
    rowsWithAtoms,
    rowsNumbered,
    rowsEmpty,
    latestRowNumbered: latestRow ? latestRow.ordinals.length > 0 : null,
  };

  const counters = {
    received: sumCounter(samples, 'kg.citation.received'),
    resolved: sumCounter(samples, 'kg.citation.resolved'),
    resolvedCited: sumCounter(samples, 'kg.citation.resolved', {
      state: 'cited',
    }),
    writeFailed: sumCounter(samples, 'kg.citation.dropped', {
      reason: 'write_failed',
    }),
    noServedSet: sumCounter(samples, 'kg.citation.dropped', {
      reason: 'no_served_set',
    }),
    noCitedField: sumCounter(samples, 'kg.citation.dropped', {
      reason: 'no_cited_field',
    }),
    droppedTotal: sumCounter(samples, 'kg.citation.dropped'),
    assignFailed: sumCounter(samples, 'kg.citation.assign_failed'),
  };

  // Counter-based verdicts run only where the counters are real. From a CLI
  // script the registry is empty by construction, so `writeFailed === 0` is not
  // evidence of anything. They are skipped, and `detail` says so.
  if (countersObservable) {
    // The signature, first and loudest: reports are arriving and the
    // write is throwing. Best-effort by contract means nothing else will say so.
    if (counters.writeFailed > 0) {
      return {
        status: 'BROKEN',
        detail: `${counters.writeFailed} citation write(s) failed this process; the measurement substrate is not accepting rows (check that session_citations exists and is writable)`,
        citationRows,
        serveSide,
        countersObservable,
        counters,
      };
    }

    // Reports arriving, nothing landing, and no write error to explain it: the
    // resolver is rejecting everything (no served-set rows, or serve-side
    // numbering never happened).
    if (counters.received > 0 && counters.resolved === 0) {
      return {
        status: 'BROKEN',
        detail: `${counters.received} citation report(s) received this process and 0 resolved (${counters.noServedSet} had no served set); the serve side is not numbering, or the served-set rows are gone before the report arrives`,
        citationRows,
        serveSide,
        countersObservable,
        counters,
      };
    }
  }

  const blindSuffix = countersObservable
    ? ''
    : ' ⚠️ counters not observable from this process; write_failed/received cannot be checked here; read the hourly [CitationHealth] line from the backend';

  // A quantified caveat, not a verdict. Each of these is a session that drained
  // a served set and left the denominator, so the rate is computed over a
  // shrunken sample. It is not BROKEN: the drain omits the field by design past
  // `MAX_SCRAPE_PER_DRAIN` and the transcript size ceiling, so a healthy system
  // emits some. Report the size and let a human judge the trend.
  const leakSuffix =
    countersObservable && counters.noCitedField > 0
      ? ` ⚠️ ${counters.noCitedField} report(s) this process drained a served set with NO citedOrdinals and left the denominator; expected in small numbers (drain scrape cap / oversized transcript); a large or growing count means a stale client`
      : '';

  // The serve side stopped numbering. Nothing has failed loudly - bundles still
  // render, the agent just has no handle to name back - and every downstream
  // symptom is "agents don't cite", which is the answer the soak is trying to
  // measure. Keyed on the latest row, not the ratio: after numbering ships the
  // ratio is dragged down by unnumbered older rows for a full prune cycle.
  if (serveSide.latestRowNumbered === false) {
    return {
      status: 'BROKEN',
      detail: `the most recent served-set row carrying atoms has NO ordinals; the serve side has stopped numbering, so nothing served now can ever be cited (${serveSide.rowsNumbered}/${serveSide.rowsWithAtoms} live rows numbered)${blindSuffix}`,
      citationRows,
      serveSide,
      countersObservable,
      counters,
    };
  }

  if (citationRows === 0 && counters.received === 0) {
    return {
      status: 'NO_DATA',
      detail:
        (serveSide.latestRowNumbered === null
          ? `no citations, and no live served-set row carries atoms at all (${serveSide.rowsEmpty} empty row(s)); nothing is being SERVED, so nothing can be cited`
          : `no citations yet; the serve side is numbering (${serveSide.rowsNumbered}/${serveSide.rowsWithAtoms} live atom-carrying rows, latest numbered)`) +
        leakSuffix +
        blindSuffix,
      citationRows,
      serveSide,
      countersObservable,
      counters,
    };
  }

  return {
    status: 'LIVE',
    detail:
      `${citationRows} citation row(s) in window` +
      (countersObservable
        ? `; ${counters.resolvedCited}/${counters.received} report(s) this process resolved to at least one atom${leakSuffix}`
        : blindSuffix),
    citationRows,
    serveSide,
    countersObservable,
    counters,
  };
}

// The two numbers `/brain` renders. Everything above this point is an analyst's
// read (regime splits, A/B arms, Wilson intervals, a gate) and does not belong
// on a home screen. The home screen owes the reader two honest sentences: "this
// much of what we served got used" and "this is why the rest of the turns look
// empty".

/**
 * How much of what we served actually got used, per atom.
 *
 * Not the same number as `getCitationSoakReport`'s rate. That one is per session
 * ("did the agent cite anything at all?") and answers "is the citation loop
 * alive?". This one is per atom ("of the rules we put in front of agents, what
 * share earned a citation?") and answers "is retrieval any good?". Rendering the
 * session rate next to the word "rules" would overstate retrieval quality.
 *
 * Two exclusions:
 *
 *  - `alwaysOn` rows are excluded. A standing directive is served on every
 *    bundle unconditionally, so its citation count measures service, not
 *    usefulness.
 *  - Only `sessionCitedAny` sessions count. A citing session is its own control:
 *    attention is proven, so the atoms it did not cite are evidence about
 *    retrieval. Pooling in sessions that cited nothing folds agent attention
 *    into a number the reader will attribute to ranking.
 *
 * Both exclusions are reported on the response so the number can be challenged.
 */
interface AtomCiteRate {
  /** Observations counted: always-on excluded, citing sessions only. */
  readonly served: number;
  readonly cited: number;
  /** `cited / served`, or null when nothing qualified. */
  readonly citeRate: number | null;
  /** Most-cited atoms in the window, always-on excluded. */
  readonly mostUsed: ReadonlyArray<{ atomId: string; uses: number }>;
  /** Atoms served at least once in a citing session and never cited. */
  readonly neverUsed: ReadonlyArray<{ atomId: string; served: number }>;
  /** What the two exclusions removed, so the number can be challenged. */
  readonly excluded: Readonly<{
    alwaysOnObservations: number;
    nonCitingSessionObservations: number;
  }>;
}

/**
 * The split denominator, in three classes rather than two.
 *
 * A raw zero-serve rate indicts the system for correct behaviour: most turns
 * that served nothing carried no answerable question at all (`continue`, `fix`,
 * `push`), and most of the rest were the relevance floor correctly refusing a
 * lexical coincidence.
 *
 * The third class is a bundle that serves only the standing directive, which is
 * served unconditionally. It is functionally as empty as one that served
 * nothing, while counting as a serve.
 *
 * `noQuery` is `queryTokens.length === 0`, a fact about the row and not a fitted
 * threshold. A token-count cutoff would contradict `singleTermResidueBlocked`
 * (`knowledge-graph.service.ts`), which deliberately does not key off word count:
 * a bare `oauth` is a real lookup while a bare `fix` is residue, and only corpus
 * frequency separates them.
 */
interface ServeSplit {
  /**
   * Explicit asks: `ASK`, `GET_KNOWLEDGE`, `SEARCH_KNOWLEDGE`. Someone typed a
   * question, so every one of these is answerable by construction.
   */
  readonly explicit: Readonly<{ total: number; answered: number }>;
  /** The automatic per-turn path (`SESSION_BUNDLE`), where all silence lives. */
  readonly automatic: Readonly<{
    total: number;
    /** No question was carried. Serving nothing here is correct, not a miss. */
    noQuery: number;
    /** A question was carried and retrieval returned nothing. */
    nothingRetrieved: number;
    /** A question was carried and only standing directives came back. */
    directiveOnly: number;
    /** A question was carried and real, selected atoms came back. */
    served: number;
  }>;
}

/** Rows scanned by either read. A page render must not scan an unbounded table. */
const MAX_HEALTH_SCAN_ROWS = 5000;

export async function getAtomCiteRate(
  prisma: PrismaClient,
  workspaceId: string,
  since: Date,
  now: Date = new Date()
): Promise<AtomCiteRate> {
  const rows = await prisma.citationObservation.findMany({
    where: { workspaceId, occurredAt: { gte: since, lte: now } },
    select: {
      atomId: true,
      cited: true,
      alwaysOn: true,
      sessionCitedAny: true,
    },
    orderBy: { occurredAt: 'desc' },
    take: MAX_HEALTH_SCAN_ROWS,
  });

  let alwaysOnObservations = 0;
  let nonCitingSessionObservations = 0;
  const servedPer = new Map<string, number>();
  const citedPer = new Map<string, number>();

  for (const row of rows) {
    if (row.alwaysOn) {
      alwaysOnObservations += 1;
      continue;
    }
    if (!row.sessionCitedAny) {
      nonCitingSessionObservations += 1;
      continue;
    }
    servedPer.set(row.atomId, (servedPer.get(row.atomId) ?? 0) + 1);
    if (row.cited)
      citedPer.set(row.atomId, (citedPer.get(row.atomId) ?? 0) + 1);
  }

  let served = 0;
  for (const n of servedPer.values()) served += n;
  let cited = 0;
  for (const n of citedPer.values()) cited += n;

  const mostUsed = [...citedPer.entries()]
    .map(([atomId, uses]) => ({ atomId, uses }))
    .sort((a, b) => b.uses - a.uses || a.atomId.localeCompare(b.atomId))
    .slice(0, 5);

  const neverUsed = [...servedPer.entries()]
    .filter(([atomId]) => !citedPer.has(atomId))
    .map(([atomId, n]) => ({ atomId, served: n }))
    .sort((a, b) => b.served - a.served || a.atomId.localeCompare(b.atomId))
    .slice(0, 5);

  return {
    served,
    cited,
    citeRate: served === 0 ? null : cited / served,
    mostUsed,
    neverUsed,
    excluded: { alwaysOnObservations, nonCitingSessionObservations },
  };
}

/** Surfaces where a human or an agent explicitly asked a question. */
const EXPLICIT_ASK_SOURCES = new Set([
  'ASK',
  'GET_KNOWLEDGE',
  'SEARCH_KNOWLEDGE',
]);

export async function getServeSplit(
  prisma: PrismaClient,
  workspaceId: string,
  since: Date,
  now: Date = new Date()
): Promise<ServeSplit> {
  const rows = await prisma.sessionRetrievalLog.findMany({
    where: { workspaceId, occurredAt: { gte: since, lte: now } },
    select: { source: true, atomIds: true, queryTokens: true },
    orderBy: { occurredAt: 'desc' },
    take: MAX_HEALTH_SCAN_ROWS,
  });

  // One lookup for the whole window: `findAlwaysOnAtomIds` is the same answer
  // the soak report and the observation join use. Two implementations of "is this
  // always-on" would eventually disagree, and the disagreement would look like
  // a change in the data rather than a bug.
  const alwaysOn = await findAlwaysOnAtomIds(
    prisma,
    [...new Set(rows.flatMap((r) => r.atomIds))],
    workspaceId
  );

  let explicitTotal = 0;
  let explicitAnswered = 0;
  let total = 0;
  let noQuery = 0;
  let nothingRetrieved = 0;
  let directiveOnly = 0;
  let served = 0;

  for (const row of rows) {
    if (EXPLICIT_ASK_SOURCES.has(row.source)) {
      explicitTotal += 1;
      if (row.atomIds.length > 0) explicitAnswered += 1;
      continue;
    }
    total += 1;
    if (row.queryTokens.length === 0) {
      noQuery += 1;
    } else if (row.atomIds.length === 0) {
      nothingRetrieved += 1;
    } else if (row.atomIds.every((id) => alwaysOn.has(id))) {
      directiveOnly += 1;
    } else {
      served += 1;
    }
  }

  return {
    explicit: { total: explicitTotal, answered: explicitAnswered },
    automatic: { total, noQuery, nothingRetrieved, directiveOnly, served },
  };
}
