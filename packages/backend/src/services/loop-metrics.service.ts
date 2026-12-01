// The loop's numbers, computed once, workspace-wide or for one person, and
// split on two axes. Each renderer (Insights, `harbor doctor --json`, the
// weekly snapshot) reads this module instead of deriving its own numbers.
//
// Every field is a pair, never a bare rate: `28 of 41` shows when the
// denominator is 1 or 0, where `68%` hides it. `userId` is optional: with one
// this is a personal instrument (`harbor doctor`), without one the workspace
// rollup.
//
// `bySurface` carries the full slice (recall, fit, attribution) and `byDomain`
// atom-level counts only: a session count per domain would need an invented
// denominator, since one session can receive atoms of several domains.

import { RecommendationStatus } from '@prisma/client';

import { type AtomDomain, deriveAtomDomain } from '@/lib/kg/atom-domain';
import { extractPathReferences } from '@/lib/kg/reality-signal';
import { productAuthoredOnly } from '@/lib/kg/signal-provenance';
import {
  type SurfaceTransport,
  TRANSPORT_LABELS,
  TRANSPORT_ORDER,
  surfaceTransport,
} from '@/lib/kg/surface-transport';
import {
  centsToUsd,
  costPerCitedAtomUsd,
  isUnpricedSpendRow,
  WRITE_PATH_OPERATIONS,
} from '@/lib/kg/write-spend';
import { prisma } from '@/lib/utils/db';
import { RULES_IMPORT_SESSION_PREFIX } from '@/services/capture-origin';
import { readServedWindow } from '@/services/served-window.service';
import { foldCitationsBySession } from '@/services/session-citation.service';
import { findDuplicateToolKeys, isCitableRow } from '@/services/session-runs';

/** Default measurement window. The last 7 days. */
export const DEFAULT_WINDOW_DAYS = 7;
/** Hard cap on rows read per query, so one pathological account cannot stall. */
const MAX_ROWS = 5000;
/** Ids per `IN (…)` batch when resolving atom domains. Keeps the SQL bounded. */
const ID_BATCH = 1000;
/**
 * Atoms per batch when reading BODIES for the reachability ceiling.
 *
 * Much smaller than {@link ID_BATCH} on purpose: a body averages ~29 KB (14.75
 * MB across 503 atoms, measured), so this is a memory bound rather than a SQL
 * one. 200 keeps a batch at ~6 MB.
 */
const REACHABILITY_BATCH = 200;

/**
 * Every domain, always emitted, in a fixed order.
 *
 * A bucket with zero served atoms is a result: "this brain serves nothing
 * to anyone outside engineering" is the sentence the domain axis exists to make
 * sayable, so the row must exist for the renderer to print ` - ` against. Drop
 * empty buckets and the split silently becomes a list of the ones that worked.
 */
const DOMAIN_ORDER: readonly AtomDomain[] = [
  'engineering',
  'non-engineering',
  'unknown',
];

interface LoopMetricsInput {
  readonly workspaceId: string;
  /**
   * Narrow to one person. Omit for the workspace rollup - the webapp render
   * and the snapshot writer both ask workspace-wide.
   */
  readonly userId?: string | null;
  /** Narrow to one space (resolved from the caller's repo origin). */
  readonly spaceId?: string | null;
  readonly windowDays?: number;
}

/**
 * Did the brain reach this session, and if not, was that a failure?
 *
 * A turn harbor declines (`isSemanticallySilentTurn`, for example "ok go on")
 * is not an error, so it must not count as a miss. There are three buckets and
 * `sessions` is the denominator of all of them: `served` + `declined` + genuine
 * misses = `sessions`.
 */
export interface LoopRecall {
  /** Distinct attributed sessions that ran a recall in the window. */
  readonly sessions: number;
  /** …of which received at least one atom. */
  readonly served: number;
  /**
   * …of which were served nothing because harbor declined, every time.
   *
   * Unanimity is the rule: a session counts here only when it received no atoms
   * and every one of its rows carries a decline reason. One row that tried and
   * came back empty makes the session a genuine miss. Rows with no recorded
   * reason (`null`) land in the miss bucket, so this number can only be
   * under-reported, never inflated.
   */
  readonly declined: number;
  /**
   * …of which named at least one rule back.
   *
   * The usage question counted in sessions on both sides, so asking more often
   * cannot move it (unlike `LoopFit`'s `citedAtoms / servedAtoms`, which
   * counts serves).
   *
   * A floor: a citation exists only because the model volunteered an ordinal,
   * so an agent that follows a rule silently is not counted.
   */
  readonly cited: number;
  /**
   * …of which told us how it went at all, citing or not.
   *
   * The denominator `/insights` divides `cited` by. A session that never
   * reported could not have cited, so dividing by `served` would measure the
   * return leg rather than usage.
   */
  readonly reported: number;
}

interface LoopFit {
  readonly servedAtoms: number;
  readonly citedAtoms: number;
  /**
   * Non-empty bundles, `avgBundle`'s denominator. A stored pair can be
   * re-aggregated across weeks; a stored average cannot.
   */
  readonly bundles: number;
  /** Mean atoms per non-empty bundle, or null when nothing was served. */
  readonly avgBundle: number | null;
}

interface LoopAttribution {
  /** Every recall in the window, keyed or not. The denominator. */
  readonly recalls: number;
  /** …that carried a resolvable session key. */
  readonly keyed: number;
}

/**
 * One row of the by-surface table: attribution coverage, plus the recall and
 * fit numbers for the same slice.
 *
 * Attribution is counted per recall, not per session, because unkeyed serves
 * cannot be told apart and so a per-session denominator is uncomputable.
 * Recalls per session differ across surfaces, so label the counts as recalls.
 */
interface LoopSurfaceSlice {
  /** The client's own label, or `'unknown'` for rows with none. */
  readonly surface: string;
  readonly recall: LoopRecall;
  readonly fit: LoopFit;
  /**
   * {@link LoopMetrics.fitAsked} at row grain. Render the rate from this and
   * the volume from {@link fit}: a window that straddles
   * `CLI_RETURN_LEG_RESTORED_AT` mixes serves that were asked to cite with
   * serves that were not, so `fit` alone is a regime average.
   *
   * Same three states as the total: `null` means never asked on this surface in
   * this window, `servedAtoms === 0` means asked but nothing citable landed, and
   * `> 0` gives a rate. The rows sum to the total.
   */
  readonly fitAsked: LoopFit | null;
  readonly attribution: LoopAttribution;
  /**
   * Captures recorded by sessions that recalled on this surface.
   *
   * Joined through the hook's session-key bridge.
   *
   * Never render it without {@link LoopMetrics.captureAttribution}. These
   * counts sum to `attributed`, not to `contributed.total`: a capture whose
   * session was never bridged has no surface, and a chart of the surfaces alone
   * would quietly redistribute the unbridged remainder.
   */
  readonly contributed: number;
  /**
   * Is a citation count on this surface a measurement at all?
   *
   * `cli-hook` is `false` and cannot go non-zero: its `citationPrompt` is
   * `undefined` (`citation-return-leg.ts`), so nothing on that surface is asked
   * to cite. A renderer must say "no return leg" instead of `0%`. The flag
   * crosses the API boundary so the frontend does not re-derive it from a
   * string.
   */
  readonly citationAsked: boolean;
}

/**
 * The same window, grouped by transport.
 *
 * {@link LoopSurfaceSlice} gets a row for every client that connects (the label
 * is a string the client chose), so `surfaceTransport` spaces clients back
 * onto the fixed set of surfaces. `bySurface` stays on the payload; its
 * per-client rows hang off {@link clients} here, and no row is dropped.
 *
 * A transport with no rows is absent, never a fabricated zero: unmeasured is
 * not zero.
 */
export interface LoopTransportSlice {
  readonly transport: SurfaceTransport;
  /** What the row is called on screen - one spelling, three consumers. */
  readonly label: string;
  readonly recall: LoopRecall;
  /**
   * Volume, not a rate. At this grain `fit` can span two citation regimes and
   * two bundle shapes, so its `avgBundle` describes a mixture. Render the
   * counts; take the rate from `fitAsked`.
   */
  readonly fit: LoopFit;
  /**
   * The rate a transport row may publish: asked-and-citable serves only, summed
   * from the client rows below. The CLI's two arms serve different bundles and
   * only one is asked to cite, so their raw fits must not be averaged; this
   * applies the same filter as the workspace total. See {@link clients}.
   */
  readonly fitAsked: LoopFit | null;
  readonly attribution: LoopAttribution;
  readonly contributed: number;
  readonly citationAsked: boolean;
  /**
   * The client rows this transport is made of, busiest first.
   *
   * For `cli` that is the hook arm and the terminal agent's MCP arm, the two
   * halves of one human session, which cannot be joined because no MCP header
   * carries the client's own session id. The row groups them visually.
   */
  readonly clients: readonly LoopSurfaceSlice[];
}

/**
 * One row of the by-domain table. Atom-level only: see the header.
 */
interface LoopDomainSlice {
  readonly domain: AtomDomain;
  /** Non-empty bundles containing at least one atom of this domain. */
  readonly bundles: number;
  readonly servedAtoms: number;
  readonly citedAtoms: number;
}

/** One cause's share of the window's movement (`corpus-ledger.ts`). */
interface LoopCorpusCause {
  readonly cause: string;
  readonly count: number;
}

/**
 * The corpus itself: what entered, what left, and how much is live.
 *
 * Two flows and a stock, measured by different paths on purpose.
 * `admitted`/`retired` come from the `kg_events` ledger and `liveAtoms` from
 * `kg_atoms`, so across two consecutive snapshots `admitted - retired` must
 * equal the change in `liveAtoms`, and a dropped ledger row is visible.
 *
 * Always workspace-wide, even when the caller narrowed to a space: a repo's
 * bundle is workspace plus its Space, and standing rules live under
 * `spaceId = null`, so filtering by space would under-report.
 */
export interface LoopCorpus {
  /** Atoms that entered recall in the window. */
  readonly admitted: number;
  /** Atoms that left it. */
  readonly retired: number;
  /**
   * Live atoms right now: a stock at read time, not over the window.
   *
   * Includes every scope (workspace rules and space episodics), because that
   * is what the atom cap counts and what a corpus-size question means.
   */
  readonly liveAtoms: number;
  /** Why they arrived, biggest first. */
  readonly admittedByCause: readonly LoopCorpusCause[];
  /** Why they left, biggest first - the column the wave exists to move. */
  readonly retiredByCause: readonly LoopCorpusCause[];
  /**
   * True when the ledger holds nothing at all for this workspace yet.
   *
   * A brand-new ledger and a genuinely still week both read `0 admitted,
   * 0 retired`, and they are completely different facts - the first is *we are
   * not measuring yet*, the second is *nothing moved*. The renderers print ` - `
   * for the first and `0` for the second (and the reason nothing was
   * backfilled: `retired` has no history to backfill from).
   */
  readonly ledgerEmpty: boolean;
}

/**
 * `mirrorCoverage`, the corpus-health number.
 *
 * Four counts against one denominator, never a percentage - the same rule
 * as every other pair in this file. `26%` cannot be disbelieved; `115 of 503`
 * can, and a reader can see when the denominator is 3.
 *
 * The four buckets PARTITION `liveAtoms`: `corroborated + contradicted +
 * inconclusive + unchecked === liveAtoms`, always. That identity is a test, and
 * it is why `unchecked` is derived rather than counted.
 */
interface LoopMirror {
  /** The denominator: live atoms right now, the same stock `LoopCorpus` counts. */
  readonly liveAtoms: number;
  /** A signal touched this atom in the window and did not contradict it. */
  readonly corroborated: number;
  /** …and did contradict it. */
  readonly contradicted: number;
  /** …and could not decide; see `computeMirror`. */
  readonly inconclusive: number;
  /**
   * Nothing looked at this atom in the window.
   *
   * Read this beside `reachable`. Measured on our own corpus, 369 of 503
   * atoms name no checkable path at all - so most of this bucket is not a queue
   * somebody could work through, it is the part of the corpus no sensor reaches.
   */
  readonly unchecked: number;
  /**
   * Live atoms any repo signal could EVER reach. **NULL from
   * {@link computeLoopMetrics}** it costs a full body read, so only the weekly
   * job measures it and the renderer takes it from the stored row.
   */
  readonly reachable: number | null;
}

/** One row of the mirror's domain split - same four buckets, same denominator. */
interface LoopMirrorDomainSlice extends LoopMirror {
  readonly domain: AtomDomain;
}

/**
 * What the corpus cost, against what of it got used.
 *
 * Stored as a pair, rendered as a quotient: a stored pair can be re-aggregated
 * across weeks, a stored mean cannot. `writeSpendCents` is what the database
 * holds (cents, not USD). `citedAtoms` here is distinct atoms, not the
 * occurrence sum {@link LoopFit.citedAtoms} carries. See `lib/kg/write-spend.ts`.
 *
 * Workspace-wide and total-row only: a `TokenUsage` row carries no atom id,
 * domain or surface, so a split would give costs that do not add up to the
 * total. The gap is rendered instead of approximated.
 */
interface LoopSpend {
  /**
   * Σ `TokenUsage.cost` over the write-path operations, in cents - the
   * stored unit. Never render this as dollars; see `write-spend.ts`.
   */
  readonly writeSpendCents: number;
  /** The same figure a human can read. Derived, never stored. */
  readonly writeSpendUsd: number;
  /** Rows the sum was taken over - the numerator's denominator, so to speak. */
  readonly spendRows: number;
  /**
   * …of which carried real tokens and no price (`write-spend.ts`). A workspace
   * where this equals {@link spendRows} spent money we failed to price, and
   * `$0.00` would be the confidently wrong reading of it.
   */
  readonly unpricedRows: number;
  /**
   * DISTINCT atoms cited in the window: the spend metric's denominator.
   *
   * Counted off the same citation rows {@link LoopFit.citedAtoms} sums, so the
   * two can never disagree about which rows count: the atoms of the sessions
   * that recalled in this window.
   */
  readonly citedAtoms: number;
  /**
   * The number itself, or **null for *not measured*** , never `$0.00`.
   * Null when nothing was cited, which is a finding rather than a gap: money
   * went into the corpus and nothing came back out of it.
   */
  readonly costPerCitedAtomUsd: number | null;
}

/** What {@link computeCorpusReachability} measures. Off the request path. */
export interface CorpusReachability {
  readonly liveAtoms: number;
  readonly reachable: number;
  readonly byDomain: readonly {
    readonly domain: AtomDomain;
    readonly liveAtoms: number;
    readonly reachable: number;
  }[];
}

export interface LoopMetrics {
  readonly windowDays: number;
  /** Null when the caller asked workspace-wide. */
  readonly spaceId: string | null;
  /** Null when the caller asked for the workspace rollup rather than a person. */
  readonly userId: string | null;
  readonly recall: LoopRecall;
  readonly fit: LoopFit;
  /**
   * `fit`, counted only over surfaces that are asked to cite.
   *
   * `null` means no return leg: `fit` divides by every served atom, including
   * those served to `cli-hook`, whose citation prompt is `undefined`
   * (`citation-return-leg.ts`), so for a CLI-only user it reads `0 of N`
   * forever. `fit` is how much of everything sent came back; this is how much
   * of what was asked about came back, the only one readable as quality.
   */
  readonly fitAsked: LoopFit | null;
  readonly attribution: LoopAttribution;
  readonly contributed: {
    readonly total: number;
    readonly approved: number;
    readonly pending: number;
  };
  /**
   * The capture arm's attribution coverage. `captures` is every capture in the
   * window; `attributed` is the subset this window could place on a recall
   * surface, and equals the sum of `bySurface[].contributed`.
   *
   * A capture is unattributed when it was never bridged (an old row, or a
   * client that does not send refs), bridged to a session whose recall predates
   * the window, or bridged to a session that never recalled. This pair cannot
   * separate those reasons.
   */
  readonly captureAttribution: {
    readonly captures: number;
    readonly attributed: number;
  };
  /** The corpus: added, retired, live. Workspace-wide; see `LoopCorpus`. */
  readonly corpus: LoopCorpus;
  /** Mirror coverage: how true the graph is. Workspace-wide, like `corpus`. */
  readonly mirror: LoopMirror;
  /** Cost per cited atom: what it cost, against what of it was used. Workspace-wide, total only. */
  readonly spend: LoopSpend;
  /** Always three rows, in `DOMAIN_ORDER`. */
  readonly mirrorByDomain: readonly LoopMirrorDomainSlice[];
  /**
   * The top-level axis, in `TRANSPORT_ORDER`. Only transports the window
   * actually saw; see {@link LoopTransportSlice}.
   */
  readonly byTransport: readonly LoopTransportSlice[];
  /**
   * Busiest surface first. Empty when the window holds no recalls at all.
   *
   * Still the per-CLIENT axis, and still flat - deliberately unchanged by
   * the transport axis. Every row here also appears nested under its transport in
   * {@link byTransport}; a consumer that wants the four-row answer reads that
   * one, and a consumer that wants "how is Cursor doing" reads this one.
   */
  readonly bySurface: readonly LoopSurfaceSlice[];
  /** Always three rows, in `DOMAIN_ORDER`. */
  readonly byDomain: readonly LoopDomainSlice[];
}

/** Rows the domain axis is derived from, per served atom. */
interface RetrievalRowShape {
  readonly sessionId: string | null;
  readonly surface: string | null;
  readonly atomIds: string[];
  /**
   * The citable subset of `atomIds`, as a count.
   *
   * An atom served without an ordinal cannot be cited: the return leg resolves
   * `applied:[3,7]` against the ordinals the server wrote
   * (`SessionCitation.servedAtomIds`). `SEARCH_KNOWLEDGE` serves atoms with
   * `ordinals = []`, while every other source's array is parallel to `atomIds`.
   * Counting such atoms in Fit's denominator would publish a rate against serves
   * that could never reach the numerator.
   */
  readonly ordinals: number[];
  /**
   * Why the ranked half was declined, or `null` when it was not.
   *
   * `null` means unknown, not "tried and failed": on a row that served atoms
   * nothing was declined, and on an empty row it is either a real miss or a row
   * written before the column existed. `LoopRecall.declined` therefore reads as
   * a floor: it can only under-report deliberate silence.
   */
  readonly suppressedReason: string | null;
  /** Which side of {@link CLI_RETURN_LEG_RESTORED_AT} this row fell on. */
  readonly occurredAt: Date;
}

// `isCitableRow` lives in `session-runs.ts`, shared with `brain-impact.service.ts`.

/**
 * One repo's slice of the loop, keyed by `RepoBinding.id`.
 *
 * Same shape as a surface slice minus `attribution`, and the omission is the
 * point: attribution asks *"did this recall carry a session key"*, which is a
 * property of the row, while coverage here asks *"did it name a repo"* see
 * `FleetLoopCoverage`, which cannot be per-repo and says so.
 */
export interface RepoLoopSlice {
  readonly repoBindingId: string;
  readonly recall: LoopRecall;
  readonly fit: LoopFit;
  /**
   * Whether `fit.citedAtoms` is a measurement at all.
   *
   * False when every recall placed on this repo ran on a surface that is never
   * asked to cite (`lib/kg/citation-return-leg.ts`), where `0 cited` can never
   * go non-zero. It is a property of the rows rather than a workspace-wide
   * caveat, since it differs per repo.
   */
  readonly citationAsked: boolean;
  /**
   * {@link fit}, restricted to serves that could actually have been cited. Take
   * the rate from here and the volume from `fit`. Same pair and three states as
   * {@link LoopSurfaceSlice.fitAsked}.
   */
  readonly fitAsked: LoopFit | null;
  /** Most recent recall in this repo, or null - the table's *last used* cell. */
  readonly lastUsedAt: Date | null;
  /**
   * The atoms this repo carried, distinct, and the subset a session here ever
   * cited.
   *
   * Computed here rather than by a second pass so "served" means one thing: the
   * uncited list is `servedAtomIds \ citedAtomIds`, and a caller re-querying the
   * log would own a second definition of which rows count. Readers must publish
   * the denominator beside the difference instead of calling it waste, since
   * few atoms are ever cited.
   */
  readonly servedAtomIds: readonly string[];
  readonly citedAtomIds: readonly string[];
}

/**
 * Per-repo coverage, deliberately not per repo.
 *
 * `identified / recalls` over the whole window: how much of the loop can be
 * placed on a repo row at all. It cannot be split by repo, since an
 * unidentified recall is the one that cannot be attributed to any repo. It is
 * published beside the numbers it qualifies, never as a footnote.
 */
interface FleetLoopCoverage {
  /** Every recall in the window - THE denominator. */
  readonly recalls: number;
  /** …that named a repo. */
  readonly identified: number;
}

/** Coverage split by client, the axis it is expected to differ on. */
interface RepoSurfaceCoverage extends FleetLoopCoverage {
  /** The client's own label, or `'unknown'` for rows with none. */
  readonly surface: string;
}

/**
 * The fleet's coverage on the transport axis. It uses the same
 * `surfaceTransport` the loop table reads, so the fleet header and `/insights`
 * cannot list different surfaces.
 */
interface RepoTransportCoverage extends FleetLoopCoverage {
  readonly transport: SurfaceTransport;
  readonly label: string;
  /** The client rows folded in, busiest first. */
  readonly clients: readonly RepoSurfaceCoverage[];
}

interface FleetLoopMetrics {
  readonly windowDays: number;
  /** One entry per repo that was recalled in; absent means never recalled. */
  readonly byRepo: ReadonlyMap<string, RepoLoopSlice>;
  readonly coverage: FleetLoopCoverage;
  /** Busiest surface first - the per-CLIENT axis. */
  readonly bySurface: readonly RepoSurfaceCoverage[];
  /** The same rows grouped onto the four the contract names. */
  readonly byTransport: readonly RepoTransportCoverage[];
  /**
   * True when the window held more rows than one read returns, so every number
   * above is a floor. Said out loud rather than left for a reader to discover
   * from a suspiciously round total.
   */
  readonly truncated: boolean;
}

/** Mutable accumulator behind one `RepoLoopSlice`. */
interface RepoAccumulator {
  readonly sessions: Set<string>;
  readonly servedSessions: Set<string>;
  /** The pair behind `LoopRecall.declined`, see `SurfaceAccumulator`. */
  readonly declinedSessions: Set<string>;
  readonly undeclinedSessions: Set<string>;
  servedAtoms: number;
  citedAtoms: number;
  nonEmptyBundles: number;
  lastUsedAt: Date | null;
  /**
   * The DISTINCT atoms, as opposed to the occurrence sums above.
   *
   * These are a different unit and the pair is deliberate. `servedAtoms`
   * answers *"how wide was the average bundle"* and counts an atom once per turn
   * it appeared in; these answer *"which atoms is this repo carrying"* and count
   * it once. Serve one atom on forty turns and the first says 40, the second
   * says 1 - both true, and a screen that shows one under the other's label is
   * the two-numbers-one-question failure. The renderer says which.
   */
  readonly servedIds: Set<string>;
  readonly citedIds: Set<string>;
  /** Sessions on this repo that named at least one rule back - `LoopRecall.cited`. */
  readonly citedSessionIds: Set<string>;
  /** Sessions on this repo with any citation report - `LoopRecall.reported`. */
  readonly reportedSessionIds: Set<string>;
  /**
   * True once ANY recall on this repo ran on a surface that IS
   * asked to cite. One such recall is enough: from that point a zero is a
   * result rather than a silence.
   */
  citationAsked: boolean;
  /**
   * The citable subset of `servedAtoms`/`nonEmptyBundles`, the same pair
   * `SurfaceAccumulator` carries and for the same two reasons: a row served
   * before `CLI_RETURN_LEG_RESTORED_AT` was never asked, and a row served
   * without ordinals could not be named.
   */
  askedServedAtoms: number;
  askedBundles: number;
  askedCitedAtoms: number;
}

function emptyRepo(): RepoAccumulator {
  return {
    sessions: new Set<string>(),
    servedSessions: new Set<string>(),
    declinedSessions: new Set<string>(),
    undeclinedSessions: new Set<string>(),
    servedAtoms: 0,
    citedAtoms: 0,
    nonEmptyBundles: 0,
    lastUsedAt: null,
    servedIds: new Set<string>(),
    citedIds: new Set<string>(),
    citedSessionIds: new Set<string>(),
    reportedSessionIds: new Set<string>(),
    citationAsked: false,
    askedServedAtoms: 0,
    askedBundles: 0,
    askedCitedAtoms: 0,
  };
}

/** Mutable accumulator behind one `LoopSurfaceSlice`. */
interface SurfaceAccumulator {
  readonly sessions: Set<string>;
  readonly servedSessions: Set<string>;
  /**
   * Sessions with at least one row harbor declined on purpose, and sessions with
   * at least one row it did not. Both are needed to answer either question.
   *
   * `LoopRecall.declined` requires unanimity, so "has a decline" alone cannot
   * decide it: a session holding one gated turn and one real empty bundle is a
   * genuine miss. The second set is what makes that distinguishable, and it has
   * to be a SET rather than a counter because these fold across surfaces
   * (`mergeSurface`) and one session can recall on two of them.
   */
  readonly declinedSessions: Set<string>;
  readonly undeclinedSessions: Set<string>;
  /**
   * Sessions that named at least one rule back.
   *
   * The session grain of what `citedAtoms` holds at the atom grain.
   * `citedAtoms / servedAtoms` divides a per-serve denominator by a per-session
   * numerator, so it falls whenever recall gets more frequent. This count cannot
   * be moved by asking more often.
   *
   * A `Set` for the `mergeSurface` reason: one session can cite on two clients
   * of one transport.
   */
  readonly citedSessions: Set<string>;
  /** Sessions with any citation report, empty or not - `LoopRecall.reported`. */
  readonly reportedSessions: Set<string>;
  recalls: number;
  keyed: number;
  servedAtoms: number;
  citedAtoms: number;
  nonEmptyBundles: number;
  contributed: number;
  /**
   * The asked-and-citable subset of the three counts above.
   *
   * Accumulated per row, never derived from the surface afterwards:
   * `cli-hook` is unasked before `CLI_RETURN_LEG_RESTORED_AT` and asked after
   * it, so one window can hold both regimes under one label.
   * `askedServedAtoms` counts `ordinals.length` rather than `atomIds.length`
   * for the second filter (`RetrievalRowShape.ordinals`).
   */
  askedRecalls: number;
  askedServedAtoms: number;
  askedBundles: number;
  askedCitedAtoms: number;
}

function emptySurface(): SurfaceAccumulator {
  return {
    sessions: new Set<string>(),
    servedSessions: new Set<string>(),
    declinedSessions: new Set<string>(),
    undeclinedSessions: new Set<string>(),
    citedSessions: new Set<string>(),
    reportedSessions: new Set<string>(),
    recalls: 0,
    keyed: 0,
    servedAtoms: 0,
    citedAtoms: 0,
    nonEmptyBundles: 0,
    contributed: 0,
    askedRecalls: 0,
    askedServedAtoms: 0,
    askedBundles: 0,
    askedCitedAtoms: 0,
  };
}

/**
 * Fold one accumulator into another. The transport grain is built with this
 * rather than by re-reading the rows, so the transport rows sum to the client
 * rows by construction.
 *
 * The two `Set`s are unioned, not size-added: they hold session ids, and a
 * session that recalled on two clients of one transport is one session. Today
 * the hook arm and the MCP arm key on different session ids, so adding the
 * sizes would double every CLI session once those ids are joined.
 */
function mergeSurface(
  target: SurfaceAccumulator,
  source: SurfaceAccumulator
): void {
  for (const id of source.sessions) target.sessions.add(id);
  for (const id of source.servedSessions) target.servedSessions.add(id);
  // Unioned for the same reason as the two above, and here the union is what
  // makes unanimity mean what it says: a session gated on the hook arm and
  // served an empty bundle on the MCP arm is one session that tried, and folding
  // counters instead of ids would let it read as two, one of each.
  for (const id of source.declinedSessions) target.declinedSessions.add(id);
  for (const id of source.undeclinedSessions) {
    target.undeclinedSessions.add(id);
  }
  for (const id of source.citedSessions) target.citedSessions.add(id);
  for (const id of source.reportedSessions) target.reportedSessions.add(id);
  target.recalls += source.recalls;
  target.keyed += source.keyed;
  target.servedAtoms += source.servedAtoms;
  target.citedAtoms += source.citedAtoms;
  target.nonEmptyBundles += source.nonEmptyBundles;
  target.contributed += source.contributed;
  target.askedRecalls += source.askedRecalls;
  target.askedServedAtoms += source.askedServedAtoms;
  target.askedBundles += source.askedBundles;
  target.askedCitedAtoms += source.askedCitedAtoms;
}

/**
 * `LoopRecall.declined`, from the three session sets that decide it. The
 * workspace total and every surface row run this one predicate.
 *
 * A session is a deliberate silence only when it received no atoms, at least
 * one of its rows carries a decline reason, and none of its rows lack one. See
 * `LoopRecall.declined` for why the last clause is strict.
 */
function countDeclinedSessions(
  served: ReadonlySet<string>,
  declined: ReadonlySet<string>,
  undeclined: ReadonlySet<string>
): number {
  let total = 0;
  for (const id of declined) {
    if (served.has(id) || undeclined.has(id)) continue;
    total += 1;
  }
  return total;
}

/**
 * The counts an accumulator publishes, at whichever grain it was accumulated.
 *
 * One arithmetic for the surface and transport rows, so every rule the surface
 * rows obey (the three states of `fitAsked`, the `keyed > 0` citable filter,
 * `citationAsked` read off `askedRecalls` rather than the label) applies to a
 * transport row too.
 *
 * Render `fitAsked`, never `fit`: `fit` mixes the regimes either side of
 * `CLI_RETURN_LEG_RESTORED_AT`, while `fitAsked` carries only asked-and-citable
 * serves and sums cleanly from client row to transport row to workspace total.
 */
function sliceMetrics(slice: SurfaceAccumulator): {
  recall: LoopRecall;
  fit: LoopFit;
  fitAsked: LoopFit | null;
  attribution: LoopAttribution;
  contributed: number;
  citationAsked: boolean;
} {
  return {
    recall: {
      sessions: slice.sessions.size,
      served: slice.servedSessions.size,
      declined: countDeclinedSessions(
        slice.servedSessions,
        slice.declinedSessions,
        slice.undeclinedSessions
      ),
      cited: slice.citedSessions.size,
      reported: slice.reportedSessions.size,
    },
    fit: {
      servedAtoms: slice.servedAtoms,
      citedAtoms: slice.citedAtoms,
      bundles: slice.nonEmptyBundles,
      avgBundle:
        slice.nonEmptyBundles === 0
          ? null
          : slice.servedAtoms / slice.nonEmptyBundles,
    },
    // Non-null iff a recall here was asked at the moment it ran, mirroring
    // the total's `askedSlices` test one grain down.
    fitAsked:
      slice.askedRecalls === 0
        ? null
        : {
            servedAtoms: slice.keyed > 0 ? slice.askedServedAtoms : 0,
            citedAtoms: slice.keyed > 0 ? slice.askedCitedAtoms : 0,
            bundles: slice.keyed > 0 ? slice.askedBundles : 0,
            avgBundle:
              slice.keyed > 0 && slice.askedBundles > 0
                ? slice.askedServedAtoms / slice.askedBundles
                : null,
          },
    attribution: { recalls: slice.recalls, keyed: slice.keyed },
    contributed: slice.contributed,
    // Accumulated per row, not derived from the label: the same label is unasked
    // before `CLI_RETURN_LEG_RESTORED_AT` and asked after it. A row that saw an
    // asked recall reports `true`, so a zero beside it is a result rather than a
    // silence.
    citationAsked: slice.askedRecalls > 0,
  };
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/**
 * Which function does each of these atoms serve?
 *
 * One indexed read per batch off `kg_atoms`' primary key, then one per
 * back-referenced category table. **An atom id that resolves to no row is
 * `unknown`, never engineering** a served atom deleted since (or written by a
 * path this join does not know) has to stay visible as underivable, or the
 * derivation's coverage becomes unmeasurable and whichever bucket absorbs it is
 * flattered. Same fail-closed instinct as the graph's edge allow-list.
 */
async function resolveAtomDomains(
  workspaceId: string,
  atomIds: readonly string[]
): Promise<Map<string, AtomDomain>> {
  if (atomIds.length === 0) return new Map();

  const atoms: DomainInputRow[] = [];
  for (const batch of chunk(atomIds, ID_BATCH)) {
    atoms.push(
      ...(await prisma.kgAtom.findMany({
        where: { workspaceId, id: { in: batch } },
        select: DOMAIN_INPUT_SELECT,
      }))
    );
  }
  return domainsForRows(atoms);
}

/**
 * Every live atom's domain: mirror coverage's denominator, split.
 *
 * Unlike {@link resolveAtomDomains}, which classifies the atoms served in a
 * window, this is a stock: what the corpus consists of right now. Dividing a
 * windowed numerator by a windowed denominator would report a corpus that only
 * contains what was busy. It counts off `kg_atoms`, the same store as
 * {@link computeCorpus}'s `liveAtoms`, so numerator and denominator share one
 * substrate.
 */
async function resolveLiveAtomDomains(
  workspaceId: string
): Promise<Map<string, AtomDomain>> {
  const atoms = await prisma.kgAtom.findMany({
    where: { workspaceId, reverted: false },
    select: DOMAIN_INPUT_SELECT,
  });
  return domainsForRows(atoms);
}

/** What deriving a domain needs off the atom row itself. */
const DOMAIN_INPUT_SELECT = {
  id: true,
  type: true,
  filePath: true,
  conventionId: true,
  factId: true,
} as const;

interface DomainInputRow {
  id: string;
  type: string;
  filePath: string | null;
  conventionId: string | null;
  factId: string | null;
}

/**
 * The shared half of both resolvers: join the category, derive, return the map.
 * One function so the two populations can never come to disagree about what
 * *engineering* means.
 */
async function domainsForRows(
  atoms: readonly DomainInputRow[]
): Promise<Map<string, AtomDomain>> {
  const domains = new Map<string, AtomDomain>();
  if (atoms.length === 0) return domains;

  // The category is the strongest signal and sits one indexed join away
  // (`ConventionCategory` is an engineering enum, so a non-engineering fact can
  // only land on `OTHER`). Not read off `tags`, where it arrives stemmed.
  const conventionIds = [
    ...new Set(
      atoms
        .map((a) => a.conventionId)
        .filter((id): id is string => typeof id === 'string')
    ),
  ];
  const factIds = [
    ...new Set(
      atoms
        .map((a) => a.factId)
        .filter((id): id is string => typeof id === 'string')
    ),
  ];

  // The same two joins now carry the recorded classification beside the
  // category. One extra column on a query that already ran; no new round trip.
  const categories = new Map<string, string>();
  const declaredDomains = new Map<string, string>();
  for (const batch of chunk(conventionIds, ID_BATCH)) {
    const rows = await prisma.convention.findMany({
      where: { id: { in: batch } },
      select: { id: true, category: true, domain: true },
    });
    for (const row of rows) {
      categories.set(`c:${row.id}`, row.category);
      if (row.domain) declaredDomains.set(`c:${row.id}`, row.domain);
    }
  }
  for (const batch of chunk(factIds, ID_BATCH)) {
    const rows = await prisma.fact.findMany({
      where: { id: { in: batch } },
      select: { id: true, category: true, domain: true },
    });
    for (const row of rows) {
      categories.set(`t:${row.id}`, row.category);
      if (row.domain) declaredDomains.set(`t:${row.id}`, row.domain);
    }
  }

  for (const atom of atoms) {
    const category =
      (atom.conventionId ? categories.get(`c:${atom.conventionId}`) : null) ??
      (atom.factId ? categories.get(`t:${atom.factId}`) : null) ??
      null;
    const domain =
      (atom.conventionId
        ? declaredDomains.get(`c:${atom.conventionId}`)
        : null) ??
      (atom.factId ? declaredDomains.get(`t:${atom.factId}`) : null) ??
      null;
    domains.set(
      atom.id,
      deriveAtomDomain({
        type: atom.type,
        domain,
        category,
        filePath: atom.filePath,
      })
    );
  }
  return domains;
}

/**
 * Read the corpus ledger for one window, plus the live stock.
 *
 * Two reads. The ledger one groups on the JSON `cause` (raw SQL because Prisma
 * cannot `groupBy` a JSON path) and rides the existing
 * `kg_events(workspaceId, type, occurredAt)` index. `COALESCE(…, 'unspecified')`
 * so a row with no cause still counts toward the total: a by-cause split that
 * does not add up to the total is decoration.
 */
async function computeCorpus(
  workspaceId: string,
  since: Date
): Promise<LoopCorpus> {
  const [rows, liveAtoms, ledgerRows] = await Promise.all([
    prisma.$queryRaw<{ type: string; cause: string; n: bigint }[]>`
      SELECT "type",
             COALESCE("metadata"->>'cause', 'unspecified') AS cause,
             COUNT(*) AS n
      FROM kg_events
      WHERE "workspaceId" = ${workspaceId}
        AND "type" IN ('ADMITTED', 'RETIRED')
        AND "occurredAt" >= ${since}
      GROUP BY 1, 2`,
    prisma.kgAtom.count({ where: { workspaceId, reverted: false } }),
    // Distinguishes "the ledger is new" from "a still week" - see `ledgerEmpty`.
    prisma.kGEvent.count({
      where: { workspaceId, type: { in: ['ADMITTED', 'RETIRED'] } },
    }),
  ]);

  const admittedByCause: LoopCorpusCause[] = [];
  const retiredByCause: LoopCorpusCause[] = [];
  let admitted = 0;
  let retired = 0;
  for (const row of rows) {
    const count = Number(row.n);
    if (row.type === 'ADMITTED') {
      admitted += count;
      admittedByCause.push({ cause: row.cause, count });
    } else {
      retired += count;
      retiredByCause.push({ cause: row.cause, count });
    }
  }
  const biggestFirst = (a: LoopCorpusCause, b: LoopCorpusCause): number =>
    b.count - a.count || a.cause.localeCompare(b.cause);

  return {
    admitted,
    retired,
    liveAtoms,
    admittedByCause: admittedByCause.sort(biggestFirst),
    retiredByCause: retiredByCause.sort(biggestFirst),
    ledgerEmpty: ledgerRows === 0,
  };
}

/**
 * The write path's bill for the window.
 *
 * One indexed read over `token_usage`, with no LLM call. The rows are read
 * rather than summed in SQL because of `unpricedRows`: a `SUM(cost)` cannot
 * tell a free call from one whose price was not recorded. Bounded by
 * {@link MAX_ROWS}.
 *
 * Spend that was never metered is invisible here, not zero (a `TokenUsage` row
 * needs a meter context), so this is a floor on what the corpus cost.
 */
async function computeSpend(
  workspaceId: string,
  since: Date,
  citedAtomsDistinct: number
): Promise<LoopSpend> {
  const rows = await prisma.tokenUsage.findMany({
    where: {
      workspaceId,
      createdAt: { gte: since },
      operation: { in: [...WRITE_PATH_OPERATIONS] },
    },
    select: { cost: true, totalTokens: true },
    take: MAX_ROWS,
  });

  let writeSpendCents = 0;
  let unpricedRows = 0;
  for (const row of rows) {
    writeSpendCents += row.cost ?? 0;
    if (isUnpricedSpendRow(row)) unpricedRows += 1;
  }

  return {
    writeSpendCents,
    writeSpendUsd: centsToUsd(writeSpendCents),
    spendRows: rows.length,
    unpricedRows,
    citedAtoms: citedAtomsDistinct,
    costPerCitedAtomUsd: costPerCitedAtomUsd(
      writeSpendCents,
      citedAtomsDistinct
    ),
  };
}

/**
 * Which verdict survives when two sensors said different things about one atom.
 *
 * Highest rank wins, and the order is `judgeAtomAgainstPush`'s own, one
 * level up. A rule the world has argued with is the finding; a clean check
 * from a different sensor does not cancel it, and an undecidable one blocks a
 * corroboration for the same reason an ambiguous path blocks a deletion: the
 * check that could not decide is evidence that nothing decided.
 */
const VERDICT_RANK: Record<string, number> = {
  contradicted: 3,
  ambiguous: 2,
  corroborated: 1,
};

/**
 * Mirror coverage, the corpus-health number:
 * `atomsCorroboratedWithin(N days) / liveAtoms`.
 *
 * It asks whether the world confirmed an atom (a repo signal touched it), not
 * whether a human re-verified it. `ambiguous` verdicts get their own bucket,
 * and `unchecked` is derived, so the four buckets sum to `liveAtoms`. Counted
 * per atom; verdicts about atoms that are not live are never read, and verdicts
 * age out of the window. Always workspace-wide, like {@link computeCorpus}.
 */
async function computeMirror(
  workspaceId: string,
  since: Date
): Promise<{ total: LoopMirror; byDomain: LoopMirrorDomainSlice[] }> {
  const [domainOfAtom, checks] = await Promise.all([
    resolveLiveAtomDomains(workspaceId),
    prisma.atomRealityCheck.findMany({
      // Product-authored verdicts only, so signals written by gates and test
      // fixtures do not count toward coverage.
      where: {
        AND: [
          { workspaceId, checkedAt: { gte: since } },
          productAuthoredOnly(),
        ],
      },
      select: { atomId: true, verdict: true },
    }),
  ]);

  // One verdict per atom, highest rank wins.
  const verdictOf = new Map<string, string>();
  for (const row of checks) {
    // A cheap skip. It changes no count, because the tally below walks the live
    // atoms and looks each verdict up; an orphan is never read.
    if (!domainOfAtom.has(row.atomId)) continue;
    const previous = verdictOf.get(row.atomId);
    const rank = VERDICT_RANK[row.verdict] ?? VERDICT_RANK.ambiguous!;
    if (previous === undefined || rank > (VERDICT_RANK[previous] ?? 0)) {
      // An unrecognised verdict string counts as INCONCLUSIVE rather than
      // being skipped. Skipping would return the atom to `unchecked` - a claim
      // that nothing looked at it - when what actually happened is that
      // something looked and this code could not read the answer.
      verdictOf.set(
        row.atomId,
        VERDICT_RANK[row.verdict] ? row.verdict : 'ambiguous'
      );
    }
  }

  const empty = (): {
    corroborated: number;
    contradicted: number;
    inconclusive: number;
    liveAtoms: number;
  } => ({
    corroborated: 0,
    contradicted: 0,
    inconclusive: 0,
    liveAtoms: 0,
  });
  const totals = empty();
  const perDomain = new Map(DOMAIN_ORDER.map((d) => [d, empty()]));

  for (const [atomId, domain] of domainOfAtom) {
    const bucket = perDomain.get(domain) ?? perDomain.get('unknown')!;
    totals.liveAtoms += 1;
    bucket.liveAtoms += 1;
    const verdict = verdictOf.get(atomId);
    if (verdict === 'corroborated') {
      totals.corroborated += 1;
      bucket.corroborated += 1;
    } else if (verdict === 'contradicted') {
      totals.contradicted += 1;
      bucket.contradicted += 1;
    } else if (verdict !== undefined) {
      totals.inconclusive += 1;
      bucket.inconclusive += 1;
    }
  }

  const seal = <
    T extends {
      corroborated: number;
      contradicted: number;
      inconclusive: number;
      liveAtoms: number;
    },
  >(
    counts: T
  ): T & { unchecked: number; reachable: number | null } => ({
    ...counts,
    unchecked:
      counts.liveAtoms -
      counts.corroborated -
      counts.contradicted -
      counts.inconclusive,
    // Not computed here: the ceiling needs every atom's body, and this function
    // serves the Insights tab and `harbor doctor`. `computeCorpusReachability`
    // runs weekly off the request path and the renderer reads the stored row.
    // `null` means not measured.
    reachable: null,
  });

  return {
    total: seal(totals),
    byDomain: DOMAIN_ORDER.map((domain) => ({
      domain,
      ...seal(perDomain.get(domain)!),
    })),
  };
}

/**
 * Mirror coverage, the ceiling: how much of the corpus any repo signal can ever
 * reach. It tells a reader whether `unchecked` is a queue or a wall, since many
 * atoms name no checkable repo path.
 *
 * Never call this from a request path: it reads every live atom's body. It is
 * batched so peak memory is one batch, and its only caller is the weekly
 * snapshot job.
 *
 * `extractPathReferences` is called, not re-implemented, so the ceiling uses
 * the same predicate as the push leg.
 */
export async function computeCorpusReachability(
  workspaceId: string
): Promise<CorpusReachability> {
  const domainOfAtom = await resolveLiveAtomDomains(workspaceId);
  const counts = new Map(
    DOMAIN_ORDER.map((d) => [d, { liveAtoms: 0, reachable: 0 }])
  );
  let liveAtoms = 0;
  let reachable = 0;

  // Cursor pagination rather than one findMany: the bodies are ~29 KB each, so
  // the whole corpus in memory at once is the thing this batching exists to
  // avoid.
  let cursor: { workspaceId: string; id: string } | undefined;
  for (;;) {
    const rows = await prisma.kgAtom.findMany({
      where: { workspaceId, reverted: false },
      select: { id: true, body: true },
      orderBy: { id: 'asc' },
      take: REACHABILITY_BATCH,
      ...(cursor ? { cursor: { workspaceId_id: cursor }, skip: 1 } : {}),
    });
    if (rows.length === 0) break;

    for (const row of rows) {
      const domain = domainOfAtom.get(row.id) ?? 'unknown';
      const bucket = counts.get(domain)!;
      liveAtoms += 1;
      bucket.liveAtoms += 1;
      if (extractPathReferences(atomProse(row.body)).length > 0) {
        reachable += 1;
        bucket.reachable += 1;
      }
    }

    if (rows.length < REACHABILITY_BATCH) break;
    cursor = { workspaceId, id: rows[rows.length - 1]!.id };
  }

  return {
    liveAtoms,
    reachable,
    byDomain: DOMAIN_ORDER.map((domain) => ({
      domain,
      ...counts.get(domain)!,
    })),
  };
}

/**
 * The prose the push leg judges: the manifest entry's `body`, and nothing else.
 *
 * `KgAtom.body` stores the whole entry verbatim; taking the title too would
 * find references the sensor never sees, and a ceiling measured against a
 * wider predicate than the sensor uses is a ceiling nothing can reach.
 */
function atomProse(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object') {
    const entry = raw as Record<string, unknown>;
    return typeof entry.body === 'string' ? entry.body : '';
  }
  return '';
}

export async function computeLoopMetrics(
  input: LoopMetricsInput
): Promise<LoopMetrics> {
  const windowDays =
    Number.isFinite(input.windowDays) && (input.windowDays as number) > 0
      ? Math.min(Math.floor(input.windowDays as number), 365)
      : DEFAULT_WINDOW_DAYS;
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
  const spaceId = input.spaceId ?? null;
  const userId = input.userId ?? null;

  // Reads both serving tables: `session_retrieval_logs` deletes itself at 7
  // days, so a longer window needs the 180-day archive (`readServedWindow`).
  // `userId` never narrows to an equality (see `ServedWindowFilter.userId`):
  // unkeyed recalls are the attribution coverage denominator.
  const served = await readServedWindow(prisma, {
    workspaceId: input.workspaceId,
    since,
    spaceId,
    userId,
  });
  const retrievals: RetrievalRowShape[] = served.rows;
  // A tool key that belongs to a hook session already counted is not a
  // session of its own - see `session-runs.ts`. Its rows still count as
  // lookups, atoms and citations; only the SESSION sets skip it.
  const duplicateKeys = findDuplicateToolKeys(served.rows);
  /** Every key a citation can be filed under, duplicates included. */
  const keyedSessionIds = new Set<string>();

  const attributedSessions = new Set<string>();
  const servedSessions = new Set<string>();
  /** The workspace-grained pair behind `LoopRecall.declined`, see the interface. */
  const declinedSessions = new Set<string>();
  const undeclinedSessions = new Set<string>();
  const bySurface = new Map<string, SurfaceAccumulator>();
  /** Which surface a session's recalls ran on, so a citation can be placed. */
  const sessionSurface = new Map<string, string>();
  /**
   * …and whether that recall was one the session was asked to answer for.
   *
   * First recall wins, exactly like `sessionSurface`, and it must be the
   * same recall. A citation is placed whole on the surface that recalled
   * first; if the asked flag came from a different row than the surface did, a
   * session's citations could land in `askedCitedAtoms` on a slice whose
   * `askedServedAtoms` never counted the serve they answer for: a numerator
   * without its denominator. Set together, below, under one `if`.
   */
  const sessionAsked = new Map<string, boolean>();
  let servedAtoms = 0;
  let nonEmptyBundles = 0;
  let keyed = 0;

  const surfaceOf = (row: RetrievalRowShape): string =>
    row.surface ?? 'unknown';

  for (const row of retrievals) {
    const surface = surfaceOf(row);
    const slice = bySurface.get(surface) ?? emptySurface();
    bySurface.set(surface, slice);
    slice.recalls += 1;
    // Per ROW, because a window can straddle a regime boundary - see
    // `isCitableRow` and `SurfaceAccumulator.askedRecalls`.
    const asked = isCitableRow(row);
    if (asked) slice.askedRecalls += 1;

    // The session this row counts toward, or null for a duplicate tool key.
    const runId =
      row.sessionId && !duplicateKeys.has(row.sessionId) ? row.sessionId : null;

    if (row.sessionId) {
      keyed += 1;
      slice.keyed += 1;
      keyedSessionIds.add(row.sessionId);
    }
    if (runId) {
      attributedSessions.add(runId);
      slice.sessions.add(runId);
      // Per row and on both sides, because `LoopRecall.declined` needs
      // unanimity across every row a session has. Recorded on serving rows too:
      // a served row is undeclined, and leaving it out would let a session that
      // was served twice and gated once read as unanimous silence.
      const target = row.suppressedReason
        ? [declinedSessions, slice.declinedSessions]
        : [undeclinedSessions, slice.undeclinedSessions];
      for (const set of target) set.add(runId);
    }
    // First surface wins. A session that recalls from two surfaces is rare and
    // real (the Claude Code hook keys on `session_id` while its MCP tools
    // key on `Mcp-Session-Id`, and nothing joins them) - splitting its citations
    // across both would double-count them, so they land whole on the surface
    // that recalled first. Duplicate tool keys are placed too: their citations
    // are real atoms on the surface that served them, just not a second session.
    if (row.sessionId && !sessionSurface.has(row.sessionId)) {
      sessionSurface.set(row.sessionId, surface);
      sessionAsked.set(row.sessionId, asked);
    }

    const count = row.atomIds.length;
    if (count > 0) {
      servedAtoms += count;
      nonEmptyBundles += 1;
      slice.servedAtoms += count;
      slice.nonEmptyBundles += 1;
      if (runId) {
        servedSessions.add(runId);
        slice.servedSessions.add(runId);
      }
    }

    // `ordinals.length`, not `count`, and the two filters are independent: an
    // asked row without ordinals and an unasked row with ordinals are both
    // uncitable. The bundle is counted only when it contributes atoms, so
    // `avgBundle` stays atoms divided by the bundles they came from.
    const citableCount = asked ? row.ordinals.length : 0;
    if (citableCount > 0) {
      slice.askedServedAtoms += citableCount;
      slice.askedBundles += 1;
    }
  }

  // Citations are keyed by session, so they can only be counted for the
  // attributed half: an unkeyed serve is uncitable by construction. Folded to
  // one row per session first, so a rule cited through the hook and the tool
  // counts once (`foldCitationsBySession`).
  const citations =
    keyedSessionIds.size === 0
      ? []
      : foldCitationsBySession(
          await prisma.sessionCitation.findMany({
            where: {
              workspaceId: input.workspaceId,
              occurredAt: { gte: since },
              sessionId: { in: [...keyedSessionIds] },
            },
            select: { sessionId: true, citedAtomIds: true },
            take: MAX_ROWS,
          })
        );
  let citedAtoms = 0;
  /**
   * The cost-per-cited-atom denominator, accumulated in the same pass as the occurrence sum
   * above it. Two different units of one word, kept side by side on purpose:
   * `citedAtoms` answers *"how much citing happened"* and this answers *"how much
   * of the corpus got used"*. Serve one atom in forty sessions and the first says
   * 40, this says 1 (measured 296 against 84 on a 30-day window), and the spend
   * metric divides money by the second one (`write-spend.ts`).
   */
  const citedDistinct = new Set<string>();
  /**
   * The workspace grain of `SurfaceAccumulator.citedSessions`, accumulated
   * separately rather than summed off the slices: a citation whose session's
   * first recall landed on no slice still happened, and the total must not lose
   * it just because the row it came from cannot be placed on a surface.
   */
  const citedSessionIds = new Set<string>();
  /** Workspace grain of `SurfaceAccumulator.reportedSessions`. */
  const reportedSessionIds = new Set<string>();
  for (const row of citations) {
    citedAtoms += row.citedAtomIds.length;
    for (const atomId of row.citedAtomIds) citedDistinct.add(atomId);
    // A duplicate tool key's citations stay in the atom counts above and out
    // of every SESSION count below: its session is counted under its hook id.
    const isRun = !duplicateKeys.has(row.sessionId);
    if (isRun) reportedSessionIds.add(row.sessionId);
    if (isRun && row.citedAtomIds.length > 0) {
      citedSessionIds.add(row.sessionId);
    }
    // `SessionCitation.surface` is a DIFFERENT vocabulary - `MCP_TOOL` /
    // `HOOK_SCRAPE`, the return leg's transport - while this table's axis is
    // the client the bundle was served to. The citation is placed on the
    // surface that SERVED it, which is the only reading under which
    // `cited ÷ served` is a rate about one thing.
    const surface = sessionSurface.get(row.sessionId);
    const slice = surface ? bySurface.get(surface) : undefined;
    if (slice) {
      // Guarded on a NON-EMPTY array, not on the row existing. A
      // `SessionCitation` can resolve to nothing - every ordinal ambiguous, or
      // the served set pruned - and counting those sessions as having cited
      // would make this the one number on the page that reports a drop as a
      // success.
      if (isRun) slice.reportedSessions.add(row.sessionId);
      if (isRun && row.citedAtomIds.length > 0) {
        slice.citedSessions.add(row.sessionId);
      }
      slice.citedAtoms += row.citedAtomIds.length;
      // The numerator's half of the row-grain filter. A session whose first
      // recall was unasked contributes to `citedAtoms` (it really did cite -
      // through the MCP arm, most likely) but not to the asked pair, whose
      // denominator never counted its serve.
      if (sessionAsked.get(row.sessionId)) {
        slice.askedCitedAtoms += row.citedAtomIds.length;
      }
    }
  }

  // A capture's staged row carries a Space only when the caller named one; a
  // Space the server resolved from the repo lands on the recommendation the
  // capture became. So a Space's contributions are both, or an agent's saves
  // in its own repo read as "Contributed: 0" in `harbor doctor`.
  const spaceRecommendationIds = spaceId
    ? (
        await prisma.recommendation.findMany({
          where: {
            workspaceId: input.workspaceId,
            spaceId,
            createdAt: { gte: since },
          },
          select: { id: true },
          take: MAX_ROWS,
        })
      ).map((r) => r.id)
    : [];
  const staged = await prisma.stagedMemoryChunk.findMany({
    where: {
      workspaceId: input.workspaceId,
      createdAt: { gte: since },
      discardedAt: null,
      // Not a capture: `harbor init` files a repo's rules under the person who
      // ran it, one staged row per rule. They are excluded in the query so
      // `MAX_ROWS` is spent on real captures.
      NOT: { sourceSessionId: { startsWith: RULES_IMPORT_SESSION_PREFIX } },
      ...(userId ? { userId } : {}),
      ...(spaceId
        ? {
            OR: [
              { spaceId },
              { recommendationId: { in: spaceRecommendationIds } },
            ],
          }
        : {}),
    },
    select: { recommendationId: true, agentSessionId: true },
    take: MAX_ROWS,
  });

  // Place each capture on the surface its session recalled through. The
  // bridge stamps `agentSessionId` with the same key `session_retrieval_logs`
  // records a recall under, so this is a plain lookup rather than a heuristic;
  // before the bridge existed there was nothing to look up.
  let attributedCaptures = 0;
  for (const row of staged) {
    if (!row.agentSessionId) continue;
    const surface = sessionSurface.get(row.agentSessionId);
    // No surface = the session's recalls fall outside this window, or it never
    // recalled. Counted as unattributed rather than bucketed as 'unknown': an
    // invented bucket would make the surfaces sum to the corpus and hide the
    // gap this pair exists to show.
    if (!surface) continue;
    const slice = bySurface.get(surface);
    if (!slice) continue;
    slice.contributed += 1;
    attributedCaptures += 1;
  }

  const recommendationIds = staged
    .map((row) => row.recommendationId)
    .filter((id): id is string => typeof id === 'string');
  const recommendations =
    recommendationIds.length === 0
      ? []
      : await prisma.recommendation.findMany({
          where: { id: { in: recommendationIds } },
          select: { status: true },
        });
  const approved = recommendations.filter(
    (row) => row.status === RecommendationStatus.APPROVED
  ).length;
  const pending = recommendations.filter(
    (row) => row.status === RecommendationStatus.PENDING
  ).length;

  // The corpus and its mirror are two independent reads of the same stock:
  // `corpus.liveAtoms` counts rows, `mirror.liveAtoms` the atoms a domain could
  // be resolved for, and a test pins that they agree. Spend is workspace-wide
  // like both, since it belongs to the corpus being built, not the caller.
  const [corpus, mirror, spend] = await Promise.all([
    computeCorpus(input.workspaceId, since),
    computeMirror(input.workspaceId, since),
    computeSpend(input.workspaceId, since, citedDistinct.size),
  ]);

  // ── The domain axis ────────────────────────────────────────────────────────
  const servedIds = new Set<string>();
  for (const row of retrievals) for (const id of row.atomIds) servedIds.add(id);
  const domains = await resolveAtomDomains(input.workspaceId, [...servedIds]);
  const domainOf = (atomId: string): AtomDomain =>
    domains.get(atomId) ?? 'unknown';

  const domainCounts = new Map<
    AtomDomain,
    { bundles: number; servedAtoms: number; citedAtoms: number }
  >(
    DOMAIN_ORDER.map((domain) => [
      domain,
      { bundles: 0, servedAtoms: 0, citedAtoms: 0 },
    ])
  );
  for (const row of retrievals) {
    if (row.atomIds.length === 0) continue;
    const seen = new Set<AtomDomain>();
    for (const atomId of row.atomIds) {
      const domain = domainOf(atomId);
      domainCounts.get(domain)!.servedAtoms += 1;
      seen.add(domain);
    }
    // A bundle counts once per domain it carried, so the three bundle counts
    // can legitimately sum to more than `nonEmptyBundles` - a mixed bundle is
    // one bundle for engineering AND one for sales. Said here because a reader
    // checking the columns add up will otherwise assume a bug.
    for (const domain of seen) domainCounts.get(domain)!.bundles += 1;
  }
  for (const row of citations) {
    for (const atomId of row.citedAtomIds) {
      domainCounts.get(domainOf(atomId))!.citedAtoms += 1;
    }
  }

  // The fit numbers restricted to serves that were asked to cite, from the same
  // accumulators as the by-surface table so the total and the rows cannot
  // drift. The filter is applied per row inside the loop, since `cli-hook` is
  // unasked and asked at different moments of one window. `askedSlices` only
  // keeps the null test's meaning below: did we ever put the question.
  const askedSlices = [...bySurface.entries()].filter(
    ([, slice]) => slice.askedRecalls > 0
  );
  // Then to the keyed half of those: an unkeyed recall is uncitable by
  // construction (the citation join only runs over `attributedSessions`), so
  // its atoms would inflate the denominator and never reach the numerator. The
  // by-surface table applies the same filter, so the rows sum to this total.
  const citableSlices = askedSlices.filter(([, slice]) => slice.keyed > 0);
  const askedServedAtoms = citableSlices.reduce(
    (sum, [, slice]) => sum + slice.askedServedAtoms,
    0
  );
  const askedBundles = citableSlices.reduce(
    (sum, [, slice]) => sum + slice.askedBundles,
    0
  );
  // Three states, kept apart by the `askedSlices` / `citableSlices` split:
  //   `null`                        nothing ran on an asked surface ("no return leg").
  //   non-null, `servedAtoms === 0` asked, but nothing keyed ("not measured").
  //   non-null, with a denominator  an actual rate.
  // The null test reads `askedSlices`, not `citableSlices`: an asked-but-unkeyed
  // surface was asked, and calling it "no return leg" would blame the product.
  const fitAsked: LoopFit | null =
    askedSlices.length === 0
      ? null
      : {
          servedAtoms: askedServedAtoms,
          // Numerator over the same population as the denominator: citations
          // whose session's first recall was itself asked (`sessionAsked`). A
          // `cli-hook` slice carries citations from both regimes, and only the
          // asked half has a denominator to divide into.
          citedAtoms: citableSlices.reduce(
            (sum, [, slice]) => sum + slice.askedCitedAtoms,
            0
          ),
          bundles: askedBundles,
          avgBundle:
            askedBundles === 0 ? null : askedServedAtoms / askedBundles,
        };

  // ─── The two published axes, both off the SAME accumulators ────────────────
  //
  // Order matters only for reading: `bySurface` is busiest-first because its
  // length is unbounded and a reader scans it, while `byTransport` is in
  // `TRANSPORT_ORDER` because it is a short fixed list and a table whose four
  // rows reshuffle week to week is harder to read than one that does not.
  const surfaceSlices: LoopSurfaceSlice[] = [...bySurface.entries()]
    .map(([surface, slice]) => ({ surface, ...sliceMetrics(slice) }))
    .sort(
      (a, b) =>
        b.attribution.recalls - a.attribution.recalls ||
        a.surface.localeCompare(b.surface)
    );

  // Fold the client accumulators into transport ones. Not a second pass over
  // the rows: same accumulators, merged, so the two axes cannot disagree.
  const transportAccumulators = new Map<SurfaceTransport, SurfaceAccumulator>();
  for (const [surface, slice] of bySurface) {
    const transport = surfaceTransport(surface);
    const acc = transportAccumulators.get(transport) ?? emptySurface();
    transportAccumulators.set(transport, acc);
    mergeSurface(acc, slice);
  }

  const byTransport: LoopTransportSlice[] = TRANSPORT_ORDER.filter((t) =>
    transportAccumulators.has(t)
  ).map((transport) => ({
    transport,
    label: TRANSPORT_LABELS[transport],
    ...sliceMetrics(transportAccumulators.get(transport)!),
    // Already busiest-first - `surfaceSlices` is sorted and filter preserves it.
    clients: surfaceSlices.filter(
      (slice) => surfaceTransport(slice.surface) === transport
    ),
  }));

  return {
    windowDays,
    spaceId,
    userId,
    recall: {
      sessions: attributedSessions.size,
      served: servedSessions.size,
      declined: countDeclinedSessions(
        servedSessions,
        declinedSessions,
        undeclinedSessions
      ),
      cited: citedSessionIds.size,
      reported: reportedSessionIds.size,
    },
    fit: {
      servedAtoms,
      citedAtoms,
      bundles: nonEmptyBundles,
      avgBundle: nonEmptyBundles === 0 ? null : servedAtoms / nonEmptyBundles,
    },
    fitAsked,
    attribution: { recalls: retrievals.length, keyed },
    contributed: { total: staged.length, approved, pending },
    captureAttribution: {
      captures: staged.length,
      attributed: attributedCaptures,
    },
    corpus,
    mirror: mirror.total,
    mirrorByDomain: mirror.byDomain,
    spend,
    byTransport,
    bySurface: surfaceSlices,
    byDomain: DOMAIN_ORDER.map((domain) => ({
      domain,
      ...domainCounts.get(domain)!,
    })),
  };
}

/**
 * The loop, split by repo, for a whole fleet in one read.
 *
 * One query, not one per repo: `computeLoopMetrics` answers the per-Space
 * question, and two repos in a Space would come back identical. This groups the
 * window's rows by `repoBindingId`, which the
 * `[workspaceId, repoBindingId, occurredAt]` index serves.
 *
 * A repo with no entry has not been recalled in (render ` - `, never `0`). A
 * repo with an entry and `fit.servedAtoms === 0` was recalled in and served
 * nothing, which renders `0`: unmeasured is not zero.
 */
export async function computeRepoLoopSlices(input: {
  readonly workspaceId: string;
  readonly windowDays?: number;
}): Promise<FleetLoopMetrics> {
  const windowDays =
    Number.isFinite(input.windowDays) && (input.windowDays as number) > 0
      ? Math.min(Math.floor(input.windowDays as number), 365)
      : DEFAULT_WINDOW_DAYS;
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);

  // Not `readServedWindow`, unlike `computeLoopMetrics` above: this is the one
  // caller that needs `repoBindingId`, which the 180-day archive does not carry,
  // so unioning it in would push archived recalls into the unidentified bucket.
  // Per-repo slices can therefore only answer for the 7 days the live table
  // keeps, whatever `windowDays` says.
  const retrievals = await prisma.sessionRetrievalLog.findMany({
    where: { workspaceId: input.workspaceId, occurredAt: { gte: since } },
    select: {
      sessionId: true,
      surface: true,
      atomIds: true,
      // The citable subset - see `RetrievalRowShape.ordinals`.
      ordinals: true,
      // …and whether the bundle was declined rather than missed. Selected here
      // even though this read is 7-day-bound anyway, so the fleet table's recall
      // pair means the same thing as the one on `/insights` rather than
      // silently applying a stricter rule to the same sessions.
      suppressedReason: true,
      repoBindingId: true,
      occurredAt: true,
    },
    // Not filtered to `repoBindingId: { not: null }`: the unidentified rows are
    // the coverage denominator.
    take: MAX_ROWS,
  });

  const byRepo = new Map<string, RepoAccumulator>();
  const bySurface = new Map<string, { recalls: number; identified: number }>();
  /**
   * Which repo a session's recalls ran in, so a citation can be placed. First
   * identified repo wins - the same rule `bySurface` uses in `computeLoopMetrics`
   * and for the same reason: a session that recalls in two repos is rare and
   * real (an agent moving between checkouts), and splitting its citations across
   * both would count them twice. They land whole on the repo it recalled in
   * first.
   */
  const sessionRepo = new Map<string, string>();
  /** …and whether that same first recall was one anybody asked about. */
  const sessionAskedInRepo = new Map<string, boolean>();
  let identified = 0;

  for (const row of retrievals) {
    const surface = row.surface ?? 'unknown';
    const surfaceSlice = bySurface.get(surface) ?? {
      recalls: 0,
      identified: 0,
    };
    bySurface.set(surface, surfaceSlice);
    surfaceSlice.recalls += 1;

    if (!row.repoBindingId) continue;
    identified += 1;
    surfaceSlice.identified += 1;

    const slice = byRepo.get(row.repoBindingId) ?? emptyRepo();
    byRepo.set(row.repoBindingId, slice);
    // Read off the row's own surface and moment, and its session's A/B arm, via
    // `isCitableRow`. A repo whose every recall came from a surface with no
    // return leg cannot produce a citation, and the renderer must be told so
    // rather than print the structural zero as a measurement.
    const asked = isCitableRow(row);
    if (asked) slice.citationAsked = true;
    if (!slice.lastUsedAt || row.occurredAt > slice.lastUsedAt) {
      slice.lastUsedAt = row.occurredAt;
    }
    if (row.sessionId) {
      slice.sessions.add(row.sessionId);
      // Same per-row, both-sides rule as `computeLoopMetrics` - see the comment
      // there for why a served row records the undeclined side too.
      const target = row.suppressedReason
        ? slice.declinedSessions
        : slice.undeclinedSessions;
      target.add(row.sessionId);
      if (!sessionRepo.has(row.sessionId)) {
        sessionRepo.set(row.sessionId, row.repoBindingId);
        // Whether this session's citations may divide into the asked pair -
        // set on the SAME row that fixes its repo, like `sessionAsked` upstream.
        sessionAskedInRepo.set(row.sessionId, asked);
      }
    }
    const count = row.atomIds.length;
    if (count > 0) {
      slice.servedAtoms += count;
      slice.nonEmptyBundles += 1;
      if (row.sessionId) slice.servedSessions.add(row.sessionId);
    }
    // The distinct half, in the same pass. Note it accumulates
    // outside the `count > 0` guard's *bundle* bookkeeping on purpose: an empty
    // `atomIds` contributes nothing to a set either way, and tying the two
    // together would make "which atoms" depend on the bundle counter's rules.
    for (const id of row.atomIds) slice.servedIds.add(id);

    // The citable subset - see `RepoAccumulator.askedServedAtoms`.
    const citableCount = asked ? row.ordinals.length : 0;
    if (citableCount > 0) {
      slice.askedServedAtoms += citableCount;
      slice.askedBundles += 1;
    }
  }

  // Citations are keyed by session, so a repo can only be credited for the
  // attributed half of its recalls - the same construction `computeLoopMetrics`
  // states, and not a gap this function can close: an unkeyed serve is uncitable
  // by construction (`schema.prisma`).
  const citedSessions = [...sessionRepo.keys()];
  // One row per session first, as in `computeLoopMetrics`.
  const citations =
    citedSessions.length === 0
      ? []
      : foldCitationsBySession(
          await prisma.sessionCitation.findMany({
            where: {
              workspaceId: input.workspaceId,
              occurredAt: { gte: since },
              sessionId: { in: citedSessions },
            },
            select: { sessionId: true, citedAtomIds: true },
            take: MAX_ROWS,
          })
        );
  for (const row of citations) {
    const repoBindingId = sessionRepo.get(row.sessionId);
    const slice = repoBindingId ? byRepo.get(repoBindingId) : undefined;
    if (!slice) continue;
    slice.citedAtoms += row.citedAtomIds.length;
    for (const id of row.citedAtomIds) slice.citedIds.add(id);
    // Same non-empty guard as the surface grain: a citation that resolved to
    // nothing is not a session that cited.
    if (row.citedAtomIds.length > 0) slice.citedSessionIds.add(row.sessionId);
    slice.reportedSessionIds.add(row.sessionId);
    if (sessionAskedInRepo.get(row.sessionId)) {
      slice.askedCitedAtoms += row.citedAtomIds.length;
    }
  }

  const surfaceCoverage: RepoSurfaceCoverage[] = [...bySurface.entries()]
    .map(([surface, slice]) => ({ surface, ...slice }))
    .sort(
      (a, b) => b.recalls - a.recalls || a.surface.localeCompare(b.surface)
    );

  return {
    windowDays,
    byRepo: new Map(
      [...byRepo.entries()].map(([repoBindingId, slice]) => [
        repoBindingId,
        {
          repoBindingId,
          recall: {
            sessions: slice.sessions.size,
            served: slice.servedSessions.size,
            declined: countDeclinedSessions(
              slice.servedSessions,
              slice.declinedSessions,
              slice.undeclinedSessions
            ),
            cited: slice.citedSessionIds.size,
            reported: slice.reportedSessionIds.size,
          },
          fit: {
            servedAtoms: slice.servedAtoms,
            citedAtoms: slice.citedAtoms,
            bundles: slice.nonEmptyBundles,
            avgBundle:
              slice.nonEmptyBundles === 0
                ? null
                : slice.servedAtoms / slice.nonEmptyBundles,
          },
          citationAsked: slice.citationAsked,
          // Same three states as everywhere else: `null` → the question was
          // never put on this repo · `servedAtoms === 0` → put, nothing citable
          // landed · `> 0` → a rate.
          fitAsked: slice.citationAsked
            ? {
                servedAtoms: slice.askedServedAtoms,
                citedAtoms: slice.askedCitedAtoms,
                bundles: slice.askedBundles,
                avgBundle:
                  slice.askedBundles === 0
                    ? null
                    : slice.askedServedAtoms / slice.askedBundles,
              }
            : null,
          lastUsedAt: slice.lastUsedAt,
          servedAtomIds: [...slice.servedIds],
          citedAtomIds: [...slice.citedIds],
        },
      ])
    ),
    coverage: { recalls: retrievals.length, identified },
    bySurface: surfaceCoverage,
    // Folded from the rows above, never re-read. Same discipline as
    // `computeLoopMetrics`: two axes, one set of counts, so the fleet header and
    // `/insights` cannot disagree about how many surfaces the product has.
    byTransport: TRANSPORT_ORDER.map((transport) => ({
      transport,
      label: TRANSPORT_LABELS[transport],
      clients: surfaceCoverage.filter(
        (row) => surfaceTransport(row.surface) === transport
      ),
    }))
      // A transport nobody used is ABSENT, not a zero row.
      .filter(({ clients }) => clients.length > 0)
      .map(({ transport, label, clients }) => ({
        transport,
        label,
        recalls: clients.reduce((n, c) => n + c.recalls, 0),
        identified: clients.reduce((n, c) => n + c.identified, 0),
        clients,
      })),
    truncated: retrievals.length >= MAX_ROWS,
  };
}
