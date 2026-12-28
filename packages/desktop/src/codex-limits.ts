// Codex's limits as its own chats on this computer last saw them.
//
// Harbor keeps a reading per agent from the runs it starts (agent-plan.ts), but Codex's
// `exec --json` stream carries no limits, so a Codex that only ran in a terminal, or a
// fresh app folder, had "No reading yet". Codex writes them itself: each rollout in
// `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl` carries `token_count` events whose
// `rate_limits` hold the windows (cli/src/agent-billing.ts reads one). This finds the
// newest rollout that has one and answers its last reading.
//
// Read only, and bounded: the newest few day folders, the newest rollouts in them, and
// only the tail of each file.

import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { codexRateLimits } from '../../cli/src/agent-billing.js';

import type { AgentPlanUsage, PlanLimit } from './bridge.js';

/** How many rollouts, newest first, are looked at before giving up. */
const MAX_FILES = 25;
/** How much of a rollout's end is read; the last `token_count` sits near the end. */
const TAIL_BYTES = 1024 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The entries of a folder that are themselves folders, newest name first; none when it cannot be read. */
function subfolders(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

/** The rollouts in one day folder, with their mtimes; skips files that vanish mid-read. */
function rolloutsIn(dir: string): Array<{ path: string; at: number }> {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.startsWith('rollout-') && name.endsWith('.jsonl'));
  } catch {
    return [];
  }
  const out: Array<{ path: string; at: number }> = [];
  for (const name of names) {
    const path = join(dir, name);
    try {
      out.push({ path, at: statSync(path).mtimeMs });
    } catch {
      // Transient/deleted file: skip without dropping the rest of the day.
    }
  }
  return out;
}

/** Up to `limit` rollouts under `sessions`, sorted globally newest-modified first (so resumed earlier-day chats win). */
export function newestRollouts(sessions: string, limit: number = MAX_FILES): string[] {
  const found: Array<{ path: string; at: number }> = [];
  // Scan up to 14 recent day folders so a resumed chat created earlier still surfaces.
  let daysScanned = 0;
  for (const year of subfolders(sessions)) {
    for (const month of subfolders(join(sessions, year))) {
      for (const day of subfolders(join(sessions, year, month))) {
        found.push(...rolloutsIn(join(sessions, year, month, day)));
        daysScanned += 1;
        if (daysScanned >= 14 && found.length >= limit) break;
      }
      if (daysScanned >= 14 && found.length >= limit) break;
    }
    if (daysScanned >= 14 && found.length >= limit) break;
  }
  return found
    .sort((a, b) => b.at - a.at)
    .slice(0, limit)
    .map((each) => each.path);
}

/** The last `bytes` of a file as text; empty when it cannot be read. */
function tailOf(path: string, bytes: number): string {
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** One rollout's last main limit reading (Codex's own, not a per-model one), with when it was written. */
export function lastLimitsIn(path: string): { limits: PlanLimit[]; at: string } | null {
  const lines = tailOf(path, TAIL_BYTES).split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? '';
    if (!line.includes('"token_count"')) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // The first line of a tail can be cut in half.
    }
    if (!isRecord(row)) continue;
    const payload = isRecord(row['payload']) ? row['payload'] : row;
    if (payload['type'] !== 'token_count') continue;
    const at = typeof row['timestamp'] === 'string' ? row['timestamp'] : null;
    const rates = codexRateLimits(payload['rate_limits'], at);
    if (rates === null || !rates.main || rates.limits.length === 0) continue;
    return { limits: [...rates.limits], at: at ?? new Date(statSync(path).mtimeMs).toISOString() };
  }
  return null;
}

/**
 * Codex's newest limit reading from its own rollouts under `codexHome`, as a plan reading
 * for the default account; null when no rollout carries one.
 */
export function codexPlanFromDisk(codexHome: string): AgentPlanUsage | null {
  for (const file of newestRollouts(join(codexHome, 'sessions'))) {
    const found = lastLimitsIn(file);
    if (found !== null) return { vendor: 'codex', billing: 'subscription', limits: found.limits, at: found.at };
  }
  return null;
}

/** The newer of two readings by `at`; either may be null. */
export function newerPlan(kept: AgentPlanUsage | null, disk: AgentPlanUsage | null): AgentPlanUsage | null {
  if (kept === null) return disk;
  if (disk === null) return kept;
  return Date.parse(disk.at) > Date.parse(kept.at) ? disk : kept;
}
