// Impact Dashboard, the pure half: every number on the new Home is computed
// here from rows the loader already fetched, so each definition is testable
// without a database.
//
// The unit is a DELIVERY: one (session, rule) pair, stamped with the
// first time the server sent that rule into that session. A rule re-sent ten
// times in one session is one delivery, which is what keeps retries, hook
// re-fires and per-turn re-serves from inflating anything below.
//
// **"Delivered" means the server sent a non-empty block, not that the agent
// read it.** The server cannot see the client's context window, so this is the
// honest ceiling and the copy must not claim more.

/** Days a rule must have existed before a delivery counts as long-term recall. */
export const LONG_TERM_DAYS = 14;
/** How far back the loader reads, and so the furthest a reuse can look. */
export const LOOKBACK_DAYS = 180;
const MAX_JOURNEYS = 5;
const MAX_TOP_KNOWLEDGE = 8;

const DAY_MS = 24 * 60 * 60 * 1000;

export type ImpactAtomKind = 'CONVENTION' | 'FACT';

/** Coding agents we can name. Anything else is `unknown` and never counts as a second agent. */
export type AgentVendor =
  | 'claude'
  | 'cursor'
  | 'codex'
  | 'copilot'
  | 'gemini'
  | 'opencode'
  | 'antigravity'
  | 'unknown';

/** A rule the viewer may read, with only the columns impact needs (never a full body). */
export interface ImpactAtom {
  readonly atomId: string;
  readonly entityId: string;
  readonly kind: ImpactAtomKind;
  /** Trimmed title, safe to render. */
  readonly label: string;
  readonly createdAt: Date;
  readonly createdById: string | null;
  /** How it entered the brain: MANUAL, EXTRACTED, IMPORTED, CORRECTION, or null when unknown. */
  readonly origin: string | null;
  /** Sent on every bundle by design, so its counts measure service, not usefulness. */
  readonly alwaysOn: boolean;
}

/** One serve row, already narrowed to agent sessions with a non-empty block. */
export interface ImpactServe {
  readonly sessionId: string;
  readonly userId: string | null;
  readonly atomIds: readonly string[];
  readonly occurredAt: Date;
}

export interface ImpactInput {
  readonly now: Date;
  readonly windowDays: number;
  readonly serves: readonly ImpactServe[];
  readonly atoms: ReadonlyMap<string, ImpactAtom>;
  readonly vendorBySession: ReadonlyMap<string, AgentVendor>;
  /** Server-verified `harbor-applied` pairs: session id to the atom ids it cited. */
  readonly citedBySession: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface MetricValue {
  readonly value: number;
  /** The same count over the previous window of equal length. */
  readonly previous: number;
}

export interface ImpactMetrics {
  readonly sessionsHelped: MetricValue;
  readonly delivered: MetricValue;
  readonly reused: MetricValue;
  readonly longTermRecalled: MetricValue;
  /** Age in days of the oldest rule recalled in the window, or null. */
  readonly oldestRecallDays: number | null;
  readonly usedAcrossAgents: MetricValue;
  readonly agentReportedUsed: MetricValue;
}

export interface ImpactAtomRef {
  readonly atomId: string;
  readonly entityId: string;
  readonly kind: ImpactAtomKind;
  readonly label: string;
}

export type HighlightKind =
  | 'cited_long_term'
  | 'cross_agent'
  | 'long_term'
  | 'most_reused';

export interface ImpactHighlight {
  readonly kind: HighlightKind;
  readonly atom: ImpactAtomRef;
  /** Age of the rule at its latest delivery in the window. */
  readonly ageDays: number;
  /** Distinct sessions it reached in the window. */
  readonly sessions: number;
  readonly vendors: AgentVendor[];
  readonly lastAt: string;
  readonly cited: boolean;
}

export type JourneyStep =
  | {
      readonly type: 'learned';
      readonly at: string;
      readonly origin: string | null;
    }
  | {
      readonly type: 'first_delivered';
      readonly at: string;
      readonly vendor: AgentVendor;
    }
  | {
      readonly type: 'recalled';
      readonly at: string;
      readonly vendor: AgentVendor;
      readonly cited: boolean;
      /** Sessions between first delivery and this one, exclusive. */
      readonly sessionsBetween: number;
    };

export interface ImpactJourney {
  readonly atom: ImpactAtomRef;
  readonly steps: JourneyStep[];
  /** Days from the rule being saved to its latest recall. */
  readonly spanDays: number;
}

export interface SeriesPoint {
  /** UTC day, `YYYY-MM-DD`. */
  readonly date: string;
  readonly delivered: number;
  readonly reused: number;
  /** Sessions first helped this day; the window's running total ends on "Sessions helped". */
  readonly newSessions: number;
}

export interface TopKnowledgeRow {
  readonly atom: ImpactAtomRef;
  readonly sessions: number;
  readonly vendors: AgentVendor[];
  readonly people: number;
  readonly citedSessions: number;
  readonly lastUsedAt: string;
}

export interface ImpactComputed {
  readonly metrics: ImpactMetrics;
  readonly highlight: ImpactHighlight | null;
  readonly journeys: ImpactJourney[];
  readonly series: SeriesPoint[];
  readonly topKnowledge: TopKnowledgeRow[];
  /** Vendors seen across the whole lookback, so the page knows which tiles make sense. */
  readonly vendorsSeen: AgentVendor[];
  /** Rule ids delivered anywhere in the lookback, for the never-delivered count. */
  readonly deliveredAtomIds: ReadonlySet<string>;
}

interface Delivery {
  readonly sessionId: string;
  readonly atomId: string;
  readonly userId: string | null;
  readonly at: Date;
  readonly vendor: AgentVendor;
  /** True when a prior delivery of the same rule reached a different session. */
  reuse: boolean;
}

/** A span of time, both ends included. */
export interface ImpactWindow {
  readonly start: Date;
  readonly end: Date;
}
export const inWindow = (at: Date, window: ImpactWindow): boolean =>
  at >= window.start && at <= window.end;

const ageDays = (from: Date, to: Date): number =>
  Math.floor((to.getTime() - from.getTime()) / DAY_MS);

/** UTC day, `YYYY-MM-DD`. */
export const dayKey = (at: Date): string => at.toISOString().slice(0, 10);

const refOf = (atom: ImpactAtom): ImpactAtomRef => ({
  atomId: atom.atomId,
  entityId: atom.entityId,
  kind: atom.kind,
  label: atom.label,
});

const knownVendors = (vendors: Iterable<AgentVendor>): AgentVendor[] =>
  [...new Set(vendors)].filter((vendor) => vendor !== 'unknown').sort();

/**
 * Collapse serve rows into deliveries: one per (session, rule), at its first
 * serve, keeping only rules the viewer can read. Then mark reuse: every
 * delivery of a rule after its first one reached a different, earlier session.
 */
function buildDeliveries(
  serves: readonly ImpactServe[],
  atoms: ReadonlyMap<string, ImpactAtom>,
  vendorBySession: ReadonlyMap<string, AgentVendor>
): Delivery[] {
  const byPair = new Map<string, Delivery>();
  for (const serve of serves) {
    for (const atomId of new Set(serve.atomIds)) {
      if (!atoms.has(atomId)) continue;
      const key = `${serve.sessionId}\u0000${atomId}`;
      const existing = byPair.get(key);
      if (existing && existing.at <= serve.occurredAt) continue;
      byPair.set(key, {
        sessionId: serve.sessionId,
        atomId,
        userId: serve.userId ?? existing?.userId ?? null,
        at: serve.occurredAt,
        vendor: vendorBySession.get(serve.sessionId) ?? 'unknown',
        reuse: false,
      });
    }
  }

  const deliveries = [...byPair.values()].sort(
    (a, b) =>
      a.at.getTime() - b.at.getTime() ||
      a.sessionId.localeCompare(b.sessionId) ||
      a.atomId.localeCompare(b.atomId)
  );
  const seenAtoms = new Set<string>();
  for (const delivery of deliveries) {
    // Pairs are unique per session, so any earlier pair for this rule is a
    // different session by construction.
    if (seenAtoms.has(delivery.atomId)) delivery.reuse = true;
    seenAtoms.add(delivery.atomId);
  }
  return deliveries;
}

function countMetrics(
  deliveries: readonly Delivery[],
  input: ImpactInput,
  window: ImpactWindow
): {
  sessionsHelped: number;
  delivered: number;
  reused: number;
  longTermRecalled: number;
  oldestRecallDays: number | null;
  usedAcrossAgents: number;
  agentReportedUsed: number;
} {
  const sessions = new Set<string>();
  const vendorsByAtom = new Map<string, Set<AgentVendor>>();
  let delivered = 0;
  let reused = 0;
  let longTermRecalled = 0;
  let oldestRecallDays: number | null = null;
  let agentReportedUsed = 0;

  for (const delivery of deliveries) {
    if (!inWindow(delivery.at, window)) continue;
    const atom = input.atoms.get(delivery.atomId);
    if (!atom) continue;
    sessions.add(delivery.sessionId);
    delivered += 1;
    if (input.citedBySession.get(delivery.sessionId)?.has(delivery.atomId)) {
      agentReportedUsed += 1;
    }
    // Always-on rules ride every bundle, so their "reuse" is the policy, not a
    // recall. They still count as delivered above.
    if (atom.alwaysOn) continue;
    if (delivery.reuse) reused += 1;
    const age = ageDays(atom.createdAt, delivery.at);
    if (age >= LONG_TERM_DAYS) {
      longTermRecalled += 1;
      if (oldestRecallDays === null || age > oldestRecallDays) {
        oldestRecallDays = age;
      }
    }
    if (delivery.vendor !== 'unknown') {
      const set = vendorsByAtom.get(delivery.atomId) ?? new Set<AgentVendor>();
      set.add(delivery.vendor);
      vendorsByAtom.set(delivery.atomId, set);
    }
  }

  let usedAcrossAgents = 0;
  for (const vendors of vendorsByAtom.values()) {
    if (vendors.size >= 2) usedAcrossAgents += 1;
  }

  return {
    sessionsHelped: sessions.size,
    delivered,
    reused,
    longTermRecalled,
    oldestRecallDays,
    usedAcrossAgents,
    agentReportedUsed,
  };
}

/**
 * Every UTC day the window touches, first to last. A rolling window starts
 * mid-day, so it spans windowDays + 1 calendar days; dropping the first one
 * would lose its counts and the series would not sum to the tiles.
 */
export function emptyDays(window: ImpactWindow): string[] {
  const days: string[] = [];
  const last = dayKey(window.end);
  for (
    let at = new Date(window.start.getTime());
    dayKey(at) <= last;
    at = new Date(at.getTime() + DAY_MS)
  ) {
    days.push(dayKey(at));
  }
  if (days[days.length - 1] !== last) days.push(last);
  return days;
}

interface AtomWindowStats {
  sessions: Set<string>;
  people: Set<string>;
  vendors: Set<AgentVendor>;
  citedSessions: Set<string>;
  last: Delivery;
  first: Delivery;
}

function statsByAtom(
  deliveries: readonly Delivery[],
  input: ImpactInput,
  window: ImpactWindow
): Map<string, AtomWindowStats> {
  const byAtom = new Map<string, AtomWindowStats>();
  for (const delivery of deliveries) {
    if (!inWindow(delivery.at, window)) continue;
    const atom = input.atoms.get(delivery.atomId);
    if (!atom || atom.alwaysOn) continue;
    const stats = byAtom.get(delivery.atomId) ?? {
      sessions: new Set<string>(),
      people: new Set<string>(),
      vendors: new Set<AgentVendor>(),
      citedSessions: new Set<string>(),
      last: delivery,
      first: delivery,
    };
    stats.sessions.add(delivery.sessionId);
    if (delivery.userId) stats.people.add(delivery.userId);
    stats.vendors.add(delivery.vendor);
    if (input.citedBySession.get(delivery.sessionId)?.has(delivery.atomId)) {
      stats.citedSessions.add(delivery.sessionId);
    }
    if (delivery.at >= stats.last.at) stats.last = delivery;
    if (delivery.at < stats.first.at) stats.first = delivery;
    byAtom.set(delivery.atomId, stats);
  }
  return byAtom;
}

function pickHighlight(
  byAtom: ReadonlyMap<string, AtomWindowStats>,
  input: ImpactInput
): ImpactHighlight | null {
  interface Candidate {
    readonly kind: HighlightKind;
    readonly atom: ImpactAtom;
    readonly stats: AtomWindowStats;
    readonly age: number;
    readonly score: number;
  }
  // Evidence strength first (the agent said it used it, then it crossed
  // agents, then it is old, then it is merely popular), then size inside a
  // tier. A tier only qualifies on facts that are true of the rule.
  const tierOrder: HighlightKind[] = [
    'cited_long_term',
    'cross_agent',
    'long_term',
    'most_reused',
  ];
  const candidates: Candidate[] = [];
  for (const [atomId, stats] of byAtom) {
    const atom = input.atoms.get(atomId);
    if (!atom) continue;
    const age = ageDays(atom.createdAt, stats.last.at);
    const vendors = knownVendors(stats.vendors);
    if (age >= LONG_TERM_DAYS && stats.citedSessions.size > 0) {
      candidates.push({
        kind: 'cited_long_term',
        atom,
        stats,
        age,
        score: age,
      });
    }
    if (vendors.length >= 2 && stats.sessions.size >= 2) {
      candidates.push({
        kind: 'cross_agent',
        atom,
        stats,
        age,
        score: stats.sessions.size,
      });
    }
    if (age >= LONG_TERM_DAYS) {
      candidates.push({ kind: 'long_term', atom, stats, age, score: age });
    }
    if (stats.sessions.size >= 2) {
      candidates.push({
        kind: 'most_reused',
        atom,
        stats,
        age,
        score: stats.sessions.size,
      });
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort(
    (a, b) =>
      tierOrder.indexOf(a.kind) - tierOrder.indexOf(b.kind) ||
      b.score - a.score ||
      b.stats.last.at.getTime() - a.stats.last.at.getTime() ||
      a.atom.atomId.localeCompare(b.atom.atomId)
  );
  const best = candidates[0];
  return {
    kind: best.kind,
    atom: refOf(best.atom),
    ageDays: best.age,
    sessions: best.stats.sessions.size,
    vendors: knownVendors(best.stats.vendors),
    lastAt: best.stats.last.at.toISOString(),
    cited: best.stats.citedSessions.size > 0,
  };
}

function buildJourneys(
  deliveries: readonly Delivery[],
  byAtom: ReadonlyMap<string, AtomWindowStats>,
  input: ImpactInput
): ImpactJourney[] {
  // Every delivery of each rule across the lookback, oldest first, so a
  // journey can name its first delivery even when that predates the window.
  const allByAtom = new Map<string, Delivery[]>();
  for (const delivery of deliveries) {
    if (!byAtom.has(delivery.atomId)) continue;
    const list = allByAtom.get(delivery.atomId) ?? [];
    list.push(delivery);
    allByAtom.set(delivery.atomId, list);
  }

  const journeys: Array<ImpactJourney & { readonly cited: boolean }> = [];
  for (const [atomId, stats] of byAtom) {
    const atom = input.atoms.get(atomId);
    const all = allByAtom.get(atomId);
    if (!atom || !all || all.length < 2) continue;
    // A journey is a rule that came back: its latest in-window delivery must
    // be a reuse, or there is nothing between "learned" and "used" to show.
    if (!stats.last.reuse) continue;
    const first = all[0];
    const last = stats.last;
    const cited =
      input.citedBySession.get(last.sessionId)?.has(atomId) ?? false;
    const steps: JourneyStep[] = [
      {
        type: 'learned',
        at: atom.createdAt.toISOString(),
        origin: atom.origin,
      },
      {
        type: 'first_delivered',
        at: first.at.toISOString(),
        vendor: first.vendor,
      },
      {
        type: 'recalled',
        at: last.at.toISOString(),
        vendor: last.vendor,
        cited,
        sessionsBetween: Math.max(
          0,
          all.filter((d) => d.at > first.at && d.at < last.at).length
        ),
      },
    ];
    journeys.push({
      atom: refOf(atom),
      steps,
      spanDays: ageDays(atom.createdAt, last.at),
      cited,
    });
  }
  journeys.sort(
    (a, b) =>
      Number(b.cited) - Number(a.cited) ||
      b.spanDays - a.spanDays ||
      a.atom.atomId.localeCompare(b.atom.atomId)
  );
  return journeys
    .slice(0, MAX_JOURNEYS)
    .map(({ atom, steps, spanDays }) => ({ atom, steps, spanDays }));
}

function buildSeries(
  deliveries: readonly Delivery[],
  input: ImpactInput,
  window: ImpactWindow
): SeriesPoint[] {
  const points = new Map<
    string,
    { delivered: number; reused: number; newSessions: number }
  >(
    emptyDays(window).map((day) => [
      day,
      { delivered: 0, reused: 0, newSessions: 0 },
    ])
  );
  const seenSessions = new Set<string>();
  const ordered = deliveries
    .filter((delivery) => inWindow(delivery.at, window))
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  for (const delivery of ordered) {
    const point = points.get(dayKey(delivery.at));
    // The same skip as countMetrics, so the series sums to the tiles.
    const atom = input.atoms.get(delivery.atomId);
    if (!point || !atom) continue;
    point.delivered += 1;
    if (!seenSessions.has(delivery.sessionId)) {
      seenSessions.add(delivery.sessionId);
      point.newSessions += 1;
    }
    if (delivery.reuse && !atom.alwaysOn) point.reused += 1;
  }
  return [...points.entries()].map(([date, counts]) => ({ date, ...counts }));
}

function buildTopKnowledge(
  byAtom: ReadonlyMap<string, AtomWindowStats>,
  input: ImpactInput
): TopKnowledgeRow[] {
  // Distinct sessions, never raw serve count: a rule re-sent every turn of one
  // long chat is one session, not forty.
  return [...byAtom.entries()]
    .filter(([, stats]) => stats.sessions.size >= 2)
    .sort(
      ([aId, a], [bId, b]) =>
        b.sessions.size - a.sessions.size ||
        b.citedSessions.size - a.citedSessions.size ||
        b.last.at.getTime() - a.last.at.getTime() ||
        aId.localeCompare(bId)
    )
    .slice(0, MAX_TOP_KNOWLEDGE)
    .flatMap(([atomId, stats]) => {
      const atom = input.atoms.get(atomId);
      if (!atom) return [];
      return [
        {
          atom: refOf(atom),
          sessions: stats.sessions.size,
          vendors: knownVendors(stats.vendors),
          people: stats.people.size,
          citedSessions: stats.citedSessions.size,
          lastUsedAt: stats.last.at.toISOString(),
        },
      ];
    });
}

export const metric = (value: number, previous: number): MetricValue => ({
  value,
  previous,
});

/** The window the page asked for, and the one of equal length before it. */
export function impactWindows(
  now: Date,
  windowDays: number
): { current: ImpactWindow; previous: ImpactWindow } {
  const windowMs = windowDays * DAY_MS;
  const current: ImpactWindow = {
    start: new Date(now.getTime() - windowMs),
    end: now,
  };
  const previous: ImpactWindow = {
    start: new Date(now.getTime() - 2 * windowMs),
    // One millisecond before the current window, so a delivery on the seam
    // counts in exactly one of them.
    end: new Date(current.start.getTime() - 1),
  };
  return { current, previous };
}

export function computeImpact(input: ImpactInput): ImpactComputed {
  const { current, previous } = impactWindows(input.now, input.windowDays);

  const deliveries = buildDeliveries(
    input.serves,
    input.atoms,
    input.vendorBySession
  );
  const now = countMetrics(deliveries, input, current);
  const before = countMetrics(deliveries, input, previous);
  const byAtom = statsByAtom(deliveries, input, current);

  return {
    metrics: {
      sessionsHelped: metric(now.sessionsHelped, before.sessionsHelped),
      delivered: metric(now.delivered, before.delivered),
      reused: metric(now.reused, before.reused),
      longTermRecalled: metric(now.longTermRecalled, before.longTermRecalled),
      oldestRecallDays: now.oldestRecallDays,
      usedAcrossAgents: metric(now.usedAcrossAgents, before.usedAcrossAgents),
      agentReportedUsed: metric(
        now.agentReportedUsed,
        before.agentReportedUsed
      ),
    },
    highlight: pickHighlight(byAtom, input),
    journeys: buildJourneys(deliveries, byAtom, input),
    series: buildSeries(deliveries, input, current),
    topKnowledge: buildTopKnowledge(byAtom, input),
    vendorsSeen: knownVendors(deliveries.map((d) => d.vendor)),
    deliveredAtomIds: new Set(deliveries.map((d) => d.atomId)),
  };
}

/**
 * Name the agent behind a session. The hook's `AgentSession.vendor` wins; an
 * MCP serve's surface is the client's own name and is the fallback.
 */
export function vendorFromLabel(label: string | null | undefined): AgentVendor {
  const value = (label ?? '').toLowerCase();
  if (value.includes('claude')) return 'claude';
  if (value.includes('cursor')) return 'cursor';
  if (value.includes('codex')) return 'codex';
  if (value.includes('copilot') || value.includes('vscode')) return 'copilot';
  if (value.includes('gemini')) return 'gemini';
  if (value.includes('opencode')) return 'opencode';
  if (value.includes('antigravity')) return 'antigravity';
  return 'unknown';
}
