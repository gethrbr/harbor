// How a check renders.
//
// A paused repo has its own state. It is not a problem (it is a silence the
// user asked for), and printing it red teaches them to stop reading the output,
// the same defect as a doctor that always prints green.

import { CLOUD_SETUP_HINT } from './edition-words.js';
import { printable, printableLines } from './printable.js';

/**
 * The fix for a machine with no sign-in. Most such machines are new to Harbor,
 * so the free local app comes first; where the cloud is in this CLI, it is one
 * flag away.
 */
export const NOT_SET_UP_FIX = `harbor local${CLOUD_SETUP_HINT && ` ${CLOUD_SETUP_HINT}`}`;

export type CheckState = 'ok' | 'warn' | 'fail' | 'paused' | 'unknown';

export interface Check {
  readonly label: string;
  readonly state: CheckState;
  /** The finding itself. Always present - a check with no detail says nothing. */
  readonly detail: string;
  /** What to do about it. Only on `warn` / `fail`. */
  readonly fix?: string;
}

const GLYPH: Record<CheckState, string> = {
  ok: '✓',
  warn: '⚠',
  fail: '✗',
  paused: '⏸',
  unknown: '·',
};

/** ANSI, but only when someone is actually looking at a terminal. */
function colour(state: CheckState, text: string, enabled: boolean): string {
  if (!enabled) return text;
  const code =
    state === 'ok' ? 32 : state === 'warn' ? 33 : state === 'fail' ? 31 : 90;
  return `\u001b[${code}m${text}\u001b[0m`;
}

export interface RenderOptions {
  readonly colour?: boolean;
  /** Width of the label column; callers pass the widest label they have. */
  readonly labelWidth?: number;
}

/**
 * A detail quotes what the server said (a workspace name, a Space, an error), so the
 * words are cleaned here, the one place every check is printed. The glyph's colour
 * is added after, and is the only escape code a check prints.
 */
export function renderCheck(check: Check, opts: RenderOptions = {}): string {
  const useColour = opts.colour ?? Boolean(process.stdout.isTTY);
  const width = opts.labelWidth ?? 14;
  const label = printable(check.label).padEnd(width);
  const glyph = colour(check.state, GLYPH[check.state], useColour);
  const line = `  ${label} ${glyph} ${printableLines(check.detail)}`;
  return check.fix ? `${line}\n  ${' '.repeat(width)}   ↳ ${printableLines(check.fix)}` : line;
}

export function renderChecks(checks: readonly Check[], opts: RenderOptions = {}): string {
  const labelWidth =
    opts.labelWidth ?? Math.max(...checks.map((c) => c.label.length), 0);
  return checks.map((c) => renderCheck(c, { ...opts, labelWidth })).join('\n');
}

/**
 * The exit code a set of checks implies.
 *
 * `warn` does not fail. A CLI that exits non-zero for "your bundles are big"
 * turns into a thing people run with `|| true`, and then the `fail` cases stop
 * being noticed too.
 */
export function exitCodeFor(checks: readonly Check[]): number {
  return checks.some((c) => c.state === 'fail') ? 1 : 0;
}

/** `--json`: the same checks, machine-readable, no ANSI, no padding. */
export function checksToJson(checks: readonly Check[]): unknown {
  return checks.map((c) => ({
    label: c.label,
    state: c.state,
    detail: c.detail,
    ...(c.fix ? { fix: c.fix } : {}),
  }));
}

/** "in 4 days" / "3 hours ago" / "just now". */
export function relativeTime(target: Date, now: Date = new Date()): string {
  const deltaMs = target.getTime() - now.getTime();
  const future = deltaMs >= 0;
  const abs = Math.abs(deltaMs);
  const units: readonly [number, string][] = [
    [365 * 24 * 60 * 60 * 1000, 'year'],
    [24 * 60 * 60 * 1000, 'day'],
    [60 * 60 * 1000, 'hour'],
    [60 * 1000, 'minute'],
  ];
  for (const [ms, name] of units) {
    if (abs >= ms) {
      const n = Math.round(abs / ms);
      const plural = n === 1 ? name : `${name}s`;
      return future ? `in ${n} ${plural}` : `${n} ${plural} ago`;
    }
  }
  return 'just now';
}

/** `41 of 60 (68%)`, or an honest dash when the denominator is zero. */
export function ratio(numerator: number, denominator: number): string {
  if (denominator <= 0) return `${numerator} of 0`;
  const pct = Math.round((numerator / denominator) * 100);
  return `${numerator} of ${denominator} (${pct}%)`;
}
