/**
 * Minimum-viable metrics emitter.
 *
 * Emits structured log events with a fixed shape so log aggregators (Datadog,
 * Loki, CloudWatch Insights) can filter on `metric` + `labels` and aggregate
 * `value`. No new dependencies - backed by the existing winston logger.
 *
 * When the space adopts real metrics infra (Prometheus, StatsD, OTEL), the
 * three public functions stay the same; only this file swaps its backend.
 *
 * Label hygiene is enforced at the type level - forbidden PII-tier keys
 * (`body`, `title`, `description`, `tagContents`) produce a TypeScript error
 * at the call site. The runtime also strips them as a belt-and-suspenders
 * defense against `unknown`-typed callers.
 *
 * Counters additionally keep an in-process rolling tally (`snapshotCounters`).
 * Without a log aggregator, emitting a counter and reading one are not the same
 * thing: a counter such as `kg.citation.dropped{write_failed}` can climb on
 * every request with nothing reading it. The tally is what makes a drop path
 * answerable from inside the process.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import logger from './logger';

/**
 * Set while work runs under `withoutMetrics`: every counter, gauge and
 * histogram inside it is dropped, the in-process tally included.
 */
const metricsOff = new AsyncLocalStorage<true>();

/**
 * Run `work` with its metrics left out. For a read that repeats a serving path
 * without serving anything (the app's recall preview, asked on every pause in
 * typing): its `kg.inject.*` and `kg.context.*` would otherwise read as
 * recalls that reached an agent.
 */
export function withoutMetrics<T>(work: () => Promise<T>): Promise<T> {
  return metricsOff.run(true, work);
}

const FORBIDDEN_LABEL_KEYS = new Set([
  'body',
  'title',
  'description',
  'tagContents',
]);

type MetricKind = 'counter' | 'gauge' | 'histogram';

/** Compile-time label guard - disallows PII-tier keys at the call site. */
type MetricLabels = Record<string, string | number> & {
  body?: never;
  title?: never;
  description?: never;
  tagContents?: never;
};

interface MetricEvent {
  kind: MetricKind;
  metric: string;
  value: number;
  labels?: Record<string, string | number>;
  ts: string;
}

/**
 * Strip forbidden keys from labels and coerce non-string/number values.
 * Handles the escape hatch where callers pass `unknown` labels at runtime.
 */
function sanitizeLabels(
  labels: MetricLabels | undefined
): Record<string, string | number> | undefined {
  if (!labels) return undefined;

  const safe: Record<string, string | number> = {};
  let mutated = false;
  for (const [key, value] of Object.entries(labels)) {
    if (FORBIDDEN_LABEL_KEYS.has(key)) {
      mutated = true;
      continue;
    }
    if (typeof value === 'string' || typeof value === 'number') {
      safe[key] = value;
    } else {
      mutated = true;
    }
  }

  if (mutated) {
    logger.warn('[metrics] dropped forbidden or non-primitive labels', {
      droppedKeys: Object.keys(labels).filter(
        (k) =>
          FORBIDDEN_LABEL_KEYS.has(k) ||
          !(
            typeof (labels as Record<string, unknown>)[k] === 'string' ||
            typeof (labels as Record<string, unknown>)[k] === 'number'
          )
      ),
    });
  }

  return Object.keys(safe).length > 0 ? safe : undefined;
}

function emitSanitized(
  kind: MetricKind,
  metric: string,
  value: number,
  labels: Record<string, string | number> | undefined
): void {
  const event: MetricEvent = {
    kind,
    metric,
    value,
    labels,
    ts: new Date().toISOString(),
  };
  logger.info('metric', event as unknown as Record<string, unknown>);
}

function emit(
  kind: MetricKind,
  metric: string,
  value: number,
  labels: MetricLabels | undefined
): void {
  emitSanitized(kind, metric, value, sanitizeLabels(labels));
}

// ─────────────────────────────────────────────────────────────────────────────
// In-process counter tallies - the read path.
//
// Scope, stated because misreading it produces exactly the confident zero this
// exists to prevent: these tallies are per process and reset on restart.
// They answer "is this drop path firing right now, on this instance?" - not
// "has it ever fired". The durable answer lives in the database; this is the
// half of the signal that never reaches a table, which is the half that was
// missing.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Label keys kept in the in-process tally. Everything else (notably
 * `workspaceId`, `spaceId`) is dropped before keying, so the tally's
 * cardinality is bounded by the literals in the code rather than by tenant
 * count. Per-workspace attribution is still on the emitted log line and in the
 * durable tables; a process-wide health tally does not need it.
 */
const SNAPSHOT_LABEL_KEYS = new Set(['reason', 'surface', 'state', 'source']);

/** Backstop against a caller inventing unbounded low-cardinality-looking keys. */
const MAX_SNAPSHOT_KEYS = 512;

interface Tally {
  metric: string;
  labels: Record<string, string>;
  value: number;
}

const tallies = new Map<string, Tally>();
/** Distinct keys refused once the map hit its cap - never a silent drop. */
let talliesDropped = 0;

/** One aggregated counter, as `snapshotCounters` returns it. */
export interface CounterSample {
  readonly metric: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly value: number;
}

function tallyKey(metric: string, labels: Record<string, string>): string {
  const parts = Object.keys(labels)
    .sort()
    .map((k) => `${k}=${labels[k]}`);
  return parts.length > 0 ? `${metric}{${parts.join(',')}}` : metric;
}

function tally(
  metric: string,
  by: number,
  labels: Record<string, string | number> | undefined
): void {
  const kept: Record<string, string> = {};
  if (labels) {
    for (const [key, value] of Object.entries(labels)) {
      if (SNAPSHOT_LABEL_KEYS.has(key)) kept[key] = String(value);
    }
  }

  const key = tallyKey(metric, kept);
  const existing = tallies.get(key);
  if (existing) {
    existing.value += by;
    return;
  }
  if (tallies.size >= MAX_SNAPSHOT_KEYS) {
    talliesDropped += 1;
    return;
  }
  tallies.set(key, { metric, labels: kept, value: by });
}

/**
 * Read the in-process counter tallies, optionally narrowed to one metric
 * namespace (`snapshotCounters('kg.citation')` → every `kg.citation.*`).
 *
 * Returns a copy - callers cannot mutate the registry through it.
 */
export function snapshotCounters(metricPrefix?: string): CounterSample[] {
  const out: CounterSample[] = [];
  for (const t of tallies.values()) {
    if (metricPrefix && !t.metric.startsWith(metricPrefix)) continue;
    out.push({ metric: t.metric, labels: { ...t.labels }, value: t.value });
  }
  if (talliesDropped > 0) {
    out.push({
      metric: 'metrics.tally_keys_dropped',
      labels: {},
      value: talliesDropped,
    });
  }
  return out;
}

/**
 * Sum the samples for one metric, optionally filtered to samples carrying every
 * label in `labelMatch`. Samples with extra labels still match - a filter of
 * `{}` sums the whole metric across its label space.
 */
export function sumCounter(
  samples: readonly CounterSample[],
  metric: string,
  labelMatch: Readonly<Record<string, string>> = {}
): number {
  let total = 0;
  for (const s of samples) {
    if (s.metric !== metric) continue;
    let ok = true;
    for (const [k, v] of Object.entries(labelMatch)) {
      if (s.labels[k] !== v) {
        ok = false;
        break;
      }
    }
    if (ok) total += s.value;
  }
  return total;
}

/** Test-only: drop every tally so suites don't leak counts into each other. */
export function resetCounterTallies(): void {
  tallies.clear();
  talliesDropped = 0;
}

/**
 * Increment a counter by 1 (or by `by` if provided). Counters are monotonic -
 * aggregate with SUM/RATE at query time.
 */
export function counter(metric: string, labels?: MetricLabels, by = 1): void {
  if (metricsOff.getStore()) return;
  // Sanitized ONCE and shared: `sanitizeLabels` warns when it strips something,
  // and a second call would double that warning for every offending emit.
  const safe = sanitizeLabels(labels);
  emitSanitized('counter', metric, by, safe);
  tally(metric, by, safe);
}

/**
 * Set a gauge to an absolute value. Aggregate with LAST/AVG at query time.
 */
export function gauge(
  metric: string,
  value: number,
  labels?: MetricLabels
): void {
  if (metricsOff.getStore()) return;
  emit('gauge', metric, value, labels);
}

/**
 * Observe a value for a histogram (latency, size, retry count). Aggregate
 * with P50/P95/P99 at query time.
 */
export function histogram(
  metric: string,
  value: number,
  labels?: MetricLabels
): void {
  if (metricsOff.getStore()) return;
  emit('histogram', metric, value, labels);
}
