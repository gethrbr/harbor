// The rule behind an approval card, when Harbor's guard is why the agent asks.
//
// Claude Code calls the permission prompt tool with the tool and its input only:
// whatever made it ask is not in the call. When a Harbor guardrail in Hold mode
// stopped the call, though, the PreToolUse hook wrote one row to the stop log
// (`noteGuardStop` in `cli/src/hooks/_guardrail.mjs`) before it answered `ask`,
// and Claude Code asks only after the hook has answered. So the newest `asked`
// row for this session, written moments ago, about this very command, file or
// tool, is the rule. Anything less certain names no rule: a card with no rule
// line is better than one with the wrong rule.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import type { ApprovalRule } from './bridge.js';
import type { PermissionRequest } from './approvals.js';

/** A stop older than this is not the one this ask is about. */
export const HELD_WINDOW_MS = 30_000;
/** The longest rule line the card shows. */
export const MAX_RULE_TEXT = 300;
/** The most of a command the stop log keeps (`GUARD_STOP_SUBJECT_MAX`). */
const SUBJECT_MAX = 500;

/** The stop logs under a Harbor folder, oldest first, as the hooks under `env` write them. */
export function guardStopFiles(env: NodeJS.ProcessEnv): string[] {
  const dir = harborDir(env);
  return [join(dir, 'guard-stops.1.jsonl'), join(dir, 'guard-stops.jsonl')];
}

/** The Harbor folder the hooks under `env` write to: `HARBOR_HOME`, else the one in HOME. */
export function harborDir(env: NodeJS.ProcessEnv): string {
  const own = env['HARBOR_HOME']?.trim();
  const home = env['HOME']?.trim() || homedir();
  return own ? resolve(own) : join(home, '.harbor');
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The word the hook's `redactSecrets` puts where a secret was. */
const MASK = '[REDACTED]';

/**
 * Whether a subject the hook masked names this command: every part around a
 * mask must match the command in order, and each mask stands for at least one
 * character. The hook masks before it cuts to `SUBJECT_MAX`, so a subject that
 * long matches a prefix of the command only.
 */
function maskedMatch(subject: string, command: string): boolean {
  if (!subject.includes(MASK)) return false;
  const escape = (part: string): string => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const body = subject.split(MASK).map(escape).join('.+?');
  const end = subject.length >= SUBJECT_MAX ? '' : '$';
  return new RegExp(`^${body}${end}`, 's').test(command);
}

/** Whether a stop row's subject names this call, exactly (secrets the hook masked aside). */
function sameSubject(via: string, subject: string, request: PermissionRequest, cwd: string, exact = false): boolean {
  const { toolName, input } = request;
  if (via === 'command') {
    if (toolName !== 'Bash') return false;
    const command = text(input['command']);
    if (command === '') return false;
    // A lift answers the agent's own permission prompt, so it must name this very
    // command: no masked part and no cut (security review 2026-12-13). A secret or a
    // long command lifted by Harbor still gets the agent's own question.
    if (exact) return subject === command && command.length < SUBJECT_MAX;
    if (subject === command.slice(0, SUBJECT_MAX)) return true;
    return maskedMatch(subject, command);
  }
  if (via === 'file') {
    // `<tool> <path>`: the hook's own tool word, then the path it judged.
    const file = text(input['file_path']) || text(input['notebook_path']);
    const space = subject.indexOf(' ');
    if (file === '' || space < 0) return false;
    const path = subject.slice(space + 1);
    const full = (value: string): string => (isAbsolute(value) ? value : resolve(cwd, value));
    return full(path) === full(file);
  }
  if (via === 'mcp') {
    return subject === toolName || subject.startsWith(`${toolName} on `);
  }
  return false;
}

/** Which rows a reader takes: what the hook did, and under which modes. */
interface RowKind {
  outcome: 'asked' | 'lifted';
  modes: readonly string[];
}

/** The newest row of this kind about this very call, moments old and not yet used, or null. */
function newestRowIn(
  logs: string,
  sessionId: string,
  cwd: string,
  request: PermissionRequest,
  kind: RowKind,
  options: { now?: number; used?: Set<string> }
): { rule: ApprovalRule; reason: string | null } | null {
  if (sessionId === '') return null;
  const now = options.now ?? Date.now();
  let best: { key: string; at: number; rule: ApprovalRule; reason: string | null } | null = null;
  for (const line of logs.split('\n')) {
    if (line.trim() === '' || !line.includes(sessionId)) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof row !== 'object' || row === null || Array.isArray(row)) continue;
    const fields = row as Record<string, unknown>;
    if (fields['sessionId'] !== sessionId || fields['outcome'] !== kind.outcome || !kind.modes.includes(text(fields['mode']))) continue;
    const at = Date.parse(text(fields['at']));
    if (!Number.isFinite(at) || at > now + 1_000 || now - at > HELD_WINDOW_MS) continue;
    const words = text(fields['rule']).replace(/\s+/g, ' ').trim();
    if (words === '') continue;
    const via = text(fields['via']) || 'command';
    if (!sameSubject(via, text(fields['subject']), request, cwd, kind.outcome === 'lifted')) continue;
    const key = line;
    if (options.used?.has(key)) continue;
    if (best !== null && best.at > at) continue;
    best = {
      key,
      at,
      rule: {
        id: text(fields['ruleId']),
        text: clipRule(words),
      },
      reason: clipRule(text(fields['reason']).replace(/\s+/g, ' ').trim()) || null,
    };
  }
  if (best === null) return null;
  options.used?.add(best.key);
  return { rule: best.rule, reason: best.reason };
}

const clipRule = (words: string): string => (words.length <= MAX_RULE_TEXT ? words : `${words.slice(0, MAX_RULE_TEXT - 3)}...`);

/**
 * The rule that held this call, from the stop logs' text, or null. Rows in `used`
 * were already shown on a card and are passed over, so one stop never names two
 * asks; the row taken is added to it.
 */
export function heldRuleIn(
  logs: string,
  sessionId: string,
  cwd: string,
  request: PermissionRequest,
  options: { now?: number; used?: Set<string> } = {}
): ApprovalRule | null {
  return newestRowIn(logs, sessionId, cwd, request, { outcome: 'asked', modes: ['hold'] }, options)?.rule ?? null;
}

/** A person's `harbor allow-once` that let this exact call through the guard: the rule it lifted, and the reason they typed. */
export interface LiftedGrant {
  rule: ApprovalRule;
  reason: string | null;
}

/**
 * The person's own yes to this exact call, from the stop logs' text, or null. When
 * `harbor allow-once` lets a call through a Hold or Block, the hook writes a `lifted`
 * row (same session, same command, file or tool) before Claude Code's own prompt asks;
 * that row answers the prompt. Nothing else does: a rule that only stops or holds never
 * says yes. Rows in `used` were spent on an earlier ask, so one grant answers one ask.
 */
export function liftedGrantIn(
  logs: string,
  sessionId: string,
  cwd: string,
  request: PermissionRequest,
  options: { now?: number; used?: Set<string> } = {}
): LiftedGrant | null {
  return newestRowIn(logs, sessionId, cwd, request, { outcome: 'lifted', modes: ['hold', 'block'] }, options);
}

/** The stop logs' text, oldest first; a file that cannot be read is empty. */
function readLogs(files: readonly string[]): string {
  return files
    .map((file) => {
      try {
        return readFileSync(file, 'utf8');
      } catch {
        return '';
      }
    })
    .join('\n');
}

/** {@link heldRuleIn} over the stop logs on disk. Never throws: no log is no rule. */
export function heldRule(
  files: readonly string[],
  sessionId: string,
  cwd: string,
  request: PermissionRequest,
  options: { now?: number; used?: Set<string> } = {}
): ApprovalRule | null {
  try {
    return heldRuleIn(readLogs(files), sessionId, cwd, request, options);
  } catch {
    return null;
  }
}

/** {@link liftedGrantIn} over the stop logs on disk. Never throws: no log is no grant. */
export function liftedGrant(
  files: readonly string[],
  sessionId: string,
  cwd: string,
  request: PermissionRequest,
  options: { now?: number; used?: Set<string> } = {}
): LiftedGrant | null {
  try {
    return liftedGrantIn(readLogs(files), sessionId, cwd, request, options);
  } catch {
    return null;
  }
}
