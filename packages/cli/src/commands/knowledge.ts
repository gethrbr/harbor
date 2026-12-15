// `harbor knowledge`: what the agents on this Mac know, and what it costs.
//
// Reads rules files in every repo Harbor or an agent has worked in, the global
// files, agent memory and skills, and prints the totals. `--json` prints the
// whole snapshot; `--send` gives it to the Harbor app on this machine, which
// runs the checks. Without `--send` nothing leaves this process.

import { basename } from 'node:path';

import type { AgentId, KnowledgeSnapshot, SourceKind } from '../knowledge/contract.js';
import { clearHistoryCache, historyCachePath } from '../knowledge/history.js';
import { shareSaid, worthCleaningUp } from '../knowledge/plugin-setting.js';
import { SCAN_DAYS, scanKnowledgeReport, type ScanKnowledgeOptions } from '../knowledge/scan.js';
import { sendSnapshot, type SendSnapshotResult } from '../knowledge/send.js';
import { printable } from '../printable.js';
import type { SkippedSource } from '../knowledge/sources.js';

export interface KnowledgeOptions extends ScanKnowledgeOptions {
  readonly send: boolean;
  readonly fetchImpl?: typeof fetch;
}

export interface KnowledgeResult {
  readonly snapshot: KnowledgeSnapshot;
  /** Memory notes whose text was left out of `files` to keep the snapshot under the app's limit. */
  readonly notesNotSent?: number;
  /** Files the scan would not read (links out of their folder). Printed, never sent. */
  readonly skipped: readonly SkippedSource[];
  /** `null` when `--send` was not asked for. */
  readonly sent: SendSnapshotResult | null;
  /** `--project`: the one project's name the snapshot was narrowed to (`narrowSnapshot`). */
  readonly project?: string;
}

export async function runKnowledge(opts: KnowledgeOptions): Promise<KnowledgeResult> {
  const { snapshot, skipped } = await scanKnowledgeReport(opts);
  if (!opts.send) return { snapshot, skipped, sent: null };
  const fitted = underLimit(snapshot);
  const sent = await sendSnapshot({ snapshot: fitted.snapshot, ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) });
  return { snapshot, skipped, sent, ...(fitted.dropped > 0 ? { notesNotSent: fitted.dropped } : {}) };
}

/** The app takes a snapshot of up to 25 MB; this leaves room to spare. */
export const MAX_SENT_SNAPSHOT_BYTES = 24 * 1024 * 1024;

/**
 * The snapshot as sent: when it is over `limit` bytes of JSON, memory note texts
 * (never a MEMORY.md) leave `files`, largest first, until it fits. The notes stay
 * items; deleting one in the app then asks for a rescan, since it has no text to
 * bring back.
 */
export function underLimit(snapshot: KnowledgeSnapshot, limit = MAX_SENT_SNAPSHOT_BYTES): { snapshot: KnowledgeSnapshot; dropped: number } {
  const files = snapshot.files ?? [];
  let size = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
  if (size <= limit) return { snapshot, dropped: 0 };
  const notes = new Set(
    snapshot.items
      .filter((item) => item.source.kind === 'claude-memory' && basename(item.source.path) !== 'MEMORY.md')
      .map((item) => item.source.path)
  );
  const cost = (file: { path: string; text: string }): number => Buffer.byteLength(JSON.stringify(file), 'utf8') + 1;
  const drop = new Set<string>();
  for (const file of files.filter((each) => notes.has(each.path)).sort((a, b) => cost(b) - cost(a))) {
    if (size <= limit) break;
    drop.add(file.path);
    size -= cost(file);
  }
  return { snapshot: { ...snapshot, files: files.filter((file) => !drop.has(file.path)) }, dropped: drop.size };
}

export type ClearCacheResult = { kind: 'cleared' | 'none'; path: string } | { kind: 'error'; path: string; message: string };

/** `harbor knowledge --clear-cache`: deletes the commands the scan kept from past sessions. */
export async function clearKnowledgeCache(path: string = historyCachePath()): Promise<ClearCacheResult> {
  try {
    return { kind: (await clearHistoryCache(path)) ? 'cleared' : 'none', path };
  } catch (error) {
    return { kind: 'error', path, message: error instanceof Error ? error.message : String(error) };
  }
}

export function clearCacheLine(result: ClearCacheResult): string {
  const path = printable(result.path);
  switch (result.kind) {
    case 'cleared':
      return `Deleted the commands harbor knowledge kept from past sessions (${path}). The next scan reads every session again.`;
    case 'none':
      return `There was nothing to delete: harbor knowledge has kept no commands on this computer (${path}).`;
    case 'error':
      return `Could not delete ${path}: ${printable(result.message)}. Delete the file by hand; the next scan builds it again.`;
  }
}

const AGENT_NAME: Record<AgentId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'Copilot',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
};

const KIND_NAME: Record<SourceKind, string> = {
  'claude-md': 'CLAUDE.md',
  'agents-md': 'AGENTS.md',
  'cursor-rule': 'Cursor rules',
  cursorrules: '.cursorrules',
  'copilot-instructions': 'Copilot instructions',
  'copilot-path-instructions': 'Copilot path instructions',
  'gemini-md': 'GEMINI.md',
  'windsurf-rules': '.windsurfrules',
  'antigravity-rule': 'Antigravity rules',
  'global-claude-md': 'global CLAUDE.md',
  'global-agents-md': 'global AGENTS.md',
  'claude-memory': 'Claude memory',
  'codex-memory': 'Codex memory',
  skill: 'skills',
  harbor: 'Harbor rules',
};

function figure(n: number): string {
  return n.toLocaleString('en-US');
}

function plural(n: number, one: string, many: string): string {
  return `${figure(n)} ${n === 1 ? one : many}`;
}

/** Per agent: the most any one repo loads on each prompt, and whether MCP tool lists add more. */
function costLines(snapshot: KnowledgeSnapshot): string[] {
  const lines: string[] = [];
  for (const agent of snapshot.agents) {
    const costs = snapshot.context.filter((cost) => cost.agent === agent);
    if (costs.length === 0) continue;
    let top = costs[0]!;
    let topTokens = -1;
    for (const cost of costs) {
      const tokens = cost.parts.reduce((sum, part) => sum + (part.tokens ?? 0), 0);
      if (tokens > topTokens) {
        top = cost;
        topTokens = tokens;
      }
    }
    const repo = printable(snapshot.repos.find((r) => r.id === top.repoId)?.name ?? top.repoId);
    const unmeasured = top.parts.some((part) => !part.measured) ? ', plus MCP tool lists, not measured' : '';
    lines.push(`    ${AGENT_NAME[agent].padEnd(12)} up to ~${figure(topTokens)} tokens per prompt (${repo}${unmeasured})`);
  }
  return lines;
}

/**
 * "Worth cleaning up": the Claude Code plugins paid for on every message and hardly used,
 * costliest first, with what each adds to every message and the line that turns it off. The same
 * plugins the app's "Plugins you hardly use" cards name (knowledge/plugin-setting.ts).
 */
export function cleanupLines(snapshot: KnowledgeSnapshot): string[] {
  const plugins = worthCleaningUp(snapshot);
  if (plugins.length === 0) return [];
  const lines = ['Worth cleaning up: Claude Code plugins you pay for on every message and hardly use'];
  for (const { source } of plugins) {
    const repo = source.repoId === null ? null : snapshot.repos.find((r) => r.id === source.repoId);
    const where = repo ? ` in ${printable(repo.name)}` : '';
    const used =
      source.uses30 === 0
        ? `not used in ${SCAN_DAYS} days`
        : `used ${source.uses30 === 1 ? 'once' : `${figure(source.uses30 ?? 0)} times`} in ${SCAN_DAYS} days`;
    const share =
      source.readTokens !== undefined && source.readTokens > 0
        ? ` (${shareSaid(source.tokensPerTurn, source.readTokens)} of what Claude reads before you type)`
        : '';
    lines.push(
      `    ${printable(source.plugin)}${where}: ${plural(source.skills, 'skill', 'skills')}, ~${figure(source.tokensPerTurn)} tokens added to every message${share}, ${used}`
    );
    lines.push(
      repo
        ? `      turn it off in the Harbor app, or in ${printable(repo.path)}/.claude/settings.local.json`
        : `      harbor plugins off ${printable(source.plugin)}`
    );
  }
  return lines;
}

export function sendLine(sent: SendSnapshotResult): string {
  switch (sent.kind) {
    case 'ok':
      return `Sent to the Harbor app on this machine. It found ${plural(sent.findings, 'thing', 'things')} to look at.`;
    case 'not-signed-in':
      return 'Nothing was sent: this computer is not signed in to a Harbor app on this machine. Start one with harbor local, then run harbor knowledge --send again.';
    case 'unsupported':
      return 'Nothing was sent: the Harbor app on this machine is too old to take a scan. Update it with harbor update, then run harbor knowledge --send again.';
    case 'error':
      return `Could not send the scan to the Harbor app on this machine: ${printable(sent.message)}. Nothing on this computer changed; try harbor knowledge --send again.`;
  }
}

export function renderKnowledge(result: KnowledgeResult): string {
  const { snapshot } = result;
  const lines: string[] = [];
  if (snapshot.agents.length === 0) {
    lines.push('No coding agent found on this computer (Claude Code, Codex, Cursor or Copilot).');
  } else {
    lines.push(`Agents on this computer: ${snapshot.agents.map((agent) => AGENT_NAME[agent]).join(', ')}.`);
  }
  if (result.project === undefined) {
    lines.push(`Repos: ${plural(snapshot.repos.length, 'repo', 'repos')} from Harbor and your agents' past sessions.`);
  } else {
    lines.push(`Project: ${printable(result.project)} only, as the app shows it with this project picked. Every project: drop --project.`);
  }
  lines.push('');

  const byKind = new Map<SourceKind, number>();
  for (const item of snapshot.items) byKind.set(item.source.kind, (byKind.get(item.source.kind) ?? 0) + 1);
  lines.push(`  Rules and notes  ${figure(snapshot.items.length)}`);
  for (const [kind, n] of [...byKind.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`    ${KIND_NAME[kind].padEnd(26)} ${figure(n).padStart(6)}`);
  }
  const brokenRules = new Set(snapshot.broken.map((run) => run.itemId)).size;
  lines.push(
    `  Broken           ${plural(snapshot.broken.length, 'run', 'runs')} of a command a rule forbids, across ${plural(brokenRules, 'rule', 'rules')}, in the last ${SCAN_DAYS} days`
  );
  const staleCount = snapshot.stale.length;
  lines.push(`  Stale            ${plural(staleCount, 'rule', 'rules')} that no longer ${staleCount === 1 ? 'matches its' : 'match their'} repo`);
  lines.push(`  Sessions         ${figure(snapshot.sessions.count)} in the last ${snapshot.sessions.days} days`);
  const cost = costLines(snapshot);
  if (cost.length > 0) {
    lines.push('  Every prompt');
    lines.push(...cost);
  }
  const cleanup = cleanupLines(snapshot);
  if (cleanup.length > 0) {
    lines.push('');
    lines.push(...cleanup);
  }
  if (result.skipped.length > 0) {
    lines.push('');
    lines.push(`Did not read ${plural(result.skipped.length, 'file', 'files')}:`);
    for (const skip of result.skipped) lines.push(`    ${printable(skip.path)}: ${printable(skip.reason)}`);
  }
  lines.push('');
  if (result.sent === null) {
    lines.push('Read only, and nothing was sent. --send gives it to the Harbor app on this machine; --json prints all of it.');
  } else {
    lines.push(sendLine(result.sent));
    const left = result.notesNotSent ?? 0;
    if (left > 0) {
      lines.push(
        `The scan was too big to send whole, so the text of ${plural(left, 'memory note', 'memory notes')} was left out; deleting ${left === 1 ? 'that note' : 'one of those'} in the app will ask you to scan again first.`
      );
    }
  }
  return lines.join('\n');
}

/** 1 when `--send` was asked for and did not land, else 0: what was found is a finding, not an error. */
export function knowledgeExitCode(result: KnowledgeResult): number {
  return result.sent !== null && result.sent.kind !== 'ok' ? 1 : 0;
}
