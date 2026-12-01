/**
 * Request-scoped performance spans → `Server-Timing` header.
 *
 * A thin `AsyncLocalStorage` span collector that profiles a single request's
 * server-side cost breakdown without threading a timing object through every
 * function signature. Open a context with {@link withPerfTiming} at the
 * controller boundary; any nested call wrapped in {@link timeSpan} records into
 * it. Outside an active context `timeSpan` is a pass-through (it pays only the
 * `performance.now()` reads, no allocation), so deep service methods can be
 * permanently instrumented at ~zero cost on the production path.
 *
 * The collected spans serialize to a `Server-Timing` response header
 * ({@link toServerTimingHeader}), which Chrome/Firefox DevTools render as
 * labeled bars in the Network → Timing panel - so the backend breakdown shows
 * up inline in the browser cold-load waterfall.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

import logger from './logger';

export interface PerfSpan {
  /** Logical span name (e.g. `s3-get-ws-manifest`). */
  name: string;
  /** Wall-clock duration in milliseconds, rounded to 2 decimals. */
  durationMs: number;
}

const storage = new AsyncLocalStorage<PerfSpan[]>();

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Run `fn` inside a fresh span-collection context. Returns the function's
 * result alongside the spans recorded by any nested {@link timeSpan} /
 * {@link recordSpan} calls, in completion order.
 */
export async function withPerfTiming<T>(
  fn: () => Promise<T>
): Promise<{ result: T; spans: PerfSpan[] }> {
  const spans: PerfSpan[] = [];
  const result = await storage.run(spans, fn);
  return { result, spans };
}

/**
 * Time an async operation. Records `{ name, durationMs }` into the active
 * context (on completion, success or failure). When called outside a
 * {@link withPerfTiming} context it just awaits `fn` - no recording, no
 * allocation - so it is safe to leave on hot production paths.
 */
export async function timeSpan<T>(
  name: string,
  fn: () => Promise<T>
): Promise<T> {
  const spans = storage.getStore();
  if (!spans) return fn();
  const start = performance.now();
  try {
    return await fn();
  } finally {
    spans.push({ name, durationMs: round2(performance.now() - start) });
  }
}

/**
 * Synchronous sibling of {@link timeSpan} - times a CPU-bound block (e.g. an
 * in-memory edge recompute). Same no-op-outside-context contract.
 */
export function timeSpanSync<T>(name: string, fn: () => T): T {
  const spans = storage.getStore();
  if (!spans) return fn();
  const start = performance.now();
  try {
    return fn();
  } finally {
    spans.push({ name, durationMs: round2(performance.now() - start) });
  }
}

/** Record an already-measured span (for synchronous / pre-timed work). */
export function recordSpan(name: string, durationMs: number): void {
  storage.getStore()?.push({ name, durationMs: round2(durationMs) });
}

/** True when a {@link withPerfTiming} context is currently active. */
export function isPerfTimingActive(): boolean {
  return storage.getStore() !== undefined;
}

/**
 * Serialize spans into a `Server-Timing` header value. Span names are coerced
 * to the header's token grammar (`[a-zA-Z0-9_-]`); repeated names get a numeric
 * suffix so per-iteration spans (e.g. one object-store GET per space) stay distinct in
 * DevTools instead of collapsing onto each other.
 */
export function toServerTimingHeader(spans: PerfSpan[]): string {
  const seen = new Map<string, number>();
  return spans
    .map((span) => {
      const base = span.name.replace(/[^a-zA-Z0-9_-]/g, '-');
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      const token = n === 0 ? base : `${base}-${n}`;
      return `${token};dur=${span.durationMs}`;
    })
    .join(', ');
}

/**
 * Publish a request's spans two ways: the `Server-Timing` response header
 * DevTools renders inline in the Network → Timing waterfall, and a structured
 * log line that survives the browser suppressing that header cross-origin.
 * `Timing-Allow-Origin` is set so a frontend on another origin can read it.
 */
export function publishPerfTiming(
  req: { headers: { origin?: string } },
  res: { set: (field: string, value: string) => unknown },
  endpoint: string,
  spans: PerfSpan[],
  startedAt: number
): void {
  res.set('Server-Timing', toServerTimingHeader(spans));
  res.set('Timing-Allow-Origin', req.headers.origin ?? '*');
  logger.info('[kg-perf] manifest timing', {
    endpoint,
    serverHandlingMs: Math.round((performance.now() - startedAt) * 100) / 100,
    spans,
  });
}
