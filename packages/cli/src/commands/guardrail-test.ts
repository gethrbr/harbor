// `harbor guardrail test [<rule>]`
//
// How often would this rule have stopped us? This runs the hook's own matcher
// over the last N days of this machine's agent transcripts and prints "would
// have refused N of M", with examples, before anyone switches a rule to block.
//
// The transcripts and the examples never leave the machine. `--share` posts the
// rule, the window and the two counts, so the rule's row can show a dry run
// beside its fires. A rule that would have fired in most sessions is called too
// wide to block; the person still decides.

import { ApiError, apiRequest } from '../api.js';
import { readAuth, resolveCredentials } from '../auth/store.js';
import type { Endpoints } from '../endpoints.js';
import {
  activeRules,
  allowOnce,
  fileFamily,
  guardrail,
  mcpFamily,
  resolveCommand,
  type ActiveRules,
  type MachineRule,
} from '../guardrail-rules.js';
import { effectiveOrigin } from '../origin.js';
import { printable } from '../printable.js';
import { readSyncedConfig } from '../state.js';
import { readHistory, transcriptRoots, type PastCall, type TranscriptRoots, type TranscriptVendor } from '../transcripts.js';
import { NotARepoError, NotSignedInError, outsideReposNote } from './bind.js';

/** How many matched calls a result keeps to show the person. */
const EXAMPLES = 5;

/** Past this share of sessions, a rule is said to be drawn too wide for BLOCK. */
const TOO_WIDE_SESSION_SHARE = 0.5;

export interface RuleReplay {
  readonly ruleId: string;
  readonly guardrailId: string | null;
  readonly mode: string;
  readonly family: 'command' | 'file' | 'mcp';
  /** Calls the rule matched, of the calls in its family. */
  readonly matched: number;
  readonly total: number;
  readonly sessionsMatched: number;
  readonly sessions: number;
  readonly examples: readonly string[];
}

export interface HistoryReplay {
  readonly days: number;
  readonly files: Readonly<Record<TranscriptVendor, number>>;
  readonly rules: readonly RuleReplay[];
}

interface Tally {
  rule: MachineRule;
  family: 'command' | 'file' | 'mcp';
  matched: number;
  sessions: Set<string>;
  examples: string[];
}

/**
 * Run each rule over `days` of history. Exported apart from the command so `harbor check`
 * can ask the too-wide question about one rule without printing a report.
 */
export async function replayHistory(
  rules: ActiveRules,
  days: number,
  roots: TranscriptRoots = transcriptRoots(),
  now: number = Date.now()
): Promise<HistoryReplay> {
  const tallies: Tally[] = [
    ...rules.command.map((rule) => ({ rule, family: 'command' as const })),
    ...rules.file.map((rule) => ({ rule, family: 'file' as const })),
    ...rules.mcp.map((rule) => ({ rule, family: 'mcp' as const })),
  ].map((t) => ({ ...t, matched: 0, sessions: new Set<string>(), examples: [] }));
  const totals = { command: 0, file: 0, mcp: 0 };
  const sessions = { command: new Set<string>(), file: new Set<string>(), mcp: new Set<string>() };
  const resolvedByCwd = new Map<string, ReturnType<typeof resolveCommand>>();

  const hit = (tally: Tally, call: PastCall, shown: string): void => {
    tally.matched += 1;
    tally.sessions.add(call.session);
    if (tally.examples.length < EXAMPLES) tally.examples.push(shown.length > 160 ? `${shown.slice(0, 157)}...` : shown);
  };

  const read = await readHistory(
    now - days * 24 * 60 * 60_000,
    (call) => {
      totals[call.kind] += 1;
      sessions[call.kind].add(call.session);
      if (call.kind === 'command') {
        const cwd = call.cwd ?? '/';
        const key = `${cwd}\0${call.command}`;
        let resolved = resolvedByCwd.get(key);
        if (resolved === undefined) {
          try {
            resolved = resolveCommand(call.command, cwd);
          } catch {
            resolved = [];
          }
          if (resolvedByCwd.size < 20_000) resolvedByCwd.set(key, resolved);
        }
        for (const tally of tallies) {
          if (tally.family !== 'command') continue;
          if (resolved.some((r) => guardrail.candidatesFor(r, [tally.rule], call.command).length > 0)) hit(tally, call, call.command);
        }
      } else if (call.kind === 'file') {
        const tool = fileFamily.normaliseTool(call.tool);
        if (tool === null) return;
        const path = fileFamily.absolutePath(call.path, call.cwd ?? '/');
        for (const tally of tallies) {
          if (tally.family !== 'file') continue;
          if (fileFamily.fileCandidatesFor({ tool, path, ...(call.cwd ? { cwd: call.cwd } : {}) }, [tally.rule]).length > 0) hit(tally, call, `${call.tool} ${call.path}`);
        }
      } else {
        const mcpCall = mcpFamily.mcpCallOf(call.tool, {});
        if (mcpCall === null) return;
        for (const tally of tallies) {
          if (tally.family !== 'mcp') continue;
          if (mcpFamily.mcpMatches(tally.rule, mcpCall)) hit(tally, call, call.tool);
        }
      }
    },
    roots
  );

  return {
    days,
    files: read.files,
    rules: tallies.map((t) => ({
      ruleId: t.rule.id,
      guardrailId: typeof t.rule.guardrailId === 'string' ? t.rule.guardrailId : null,
      mode: guardrail.modeOf(t.rule),
      family: t.family,
      matched: t.matched,
      total: totals[t.family],
      sessionsMatched: t.sessions.size,
      sessions: sessions[t.family].size,
      examples: t.examples,
    })),
  };
}

/** True when an OBSERVE rule would have fired in most sessions: too wide to BLOCK as drawn. */
export function tooWide(replay: RuleReplay): boolean {
  return replay.mode === 'observe' && replay.sessions > 0 && replay.sessionsMatched / replay.sessions > TOO_WIDE_SESSION_SHARE;
}

export interface GuardrailTestOptions {
  readonly cwd: string;
  /** A rule id, a refusal code, or nothing for every rule this repo carries. */
  readonly rule?: string;
  readonly days: number;
  readonly share: boolean;
  readonly endpoints: Endpoints;
  readonly roots?: TranscriptRoots;
  readonly fetchImpl?: typeof fetch;
}

export type ShareOutcome =
  | { readonly kind: 'not-asked' }
  | { readonly kind: 'shared' }
  | { readonly kind: 'failed'; readonly message: string };

export interface GuardrailTestResult {
  readonly originUrl: string;
  readonly replay: HistoryReplay;
  /** A rule id the person named that this repo does not carry. */
  readonly unknownRule: string | null;
  readonly share: ShareOutcome;
}

export async function runGuardrailTest(opts: GuardrailTestOptions): Promise<GuardrailTestResult> {
  // A folder with no remote carries the rules of the Space work outside a repo goes to.
  const config = await readSyncedConfig();
  const originUrl = effectiveOrigin(opts.cwd, config?.origins ?? []);
  if (originUrl === '') throw new NotARepoError(opts.cwd, outsideReposNote(config, opts.cwd));
  const active = activeRules(originUrl);

  let wanted: string | null = null;
  if (opts.rule !== undefined && opts.rule !== '') {
    // A refusal code is accepted too: it is what the person has on screen.
    wanted = allowOnce.findRefusal(opts.rule)?.ruleId ?? opts.rule;
  }
  const pick = (list: readonly MachineRule[]): MachineRule[] => (wanted === null ? [...list] : list.filter((r) => r.id === wanted));
  const chosen: ActiveRules = { command: pick(active.command), file: pick(active.file), mcp: pick(active.mcp) };
  const none = chosen.command.length + chosen.file.length + chosen.mcp.length === 0;

  // Without `node:sqlite`, OpenCode is asked about this folder's project (`readOpenCodeHistory`).
  const replay = await replayHistory(chosen, opts.days, opts.roots ?? { ...transcriptRoots(), opencodeFolders: [process.cwd()] });
  const unknownRule = wanted !== null && none ? wanted : null;

  let share: ShareOutcome = { kind: 'not-asked' };
  if (opts.share && replay.rules.length > 0) share = await shareCounts(opts, originUrl, replay);
  return { originUrl, replay, unknownRule, share };
}

/**
 * `--share`: the rule, the window and the two counts per rule. No example, no command,
 * no path, no session id.
 */
async function shareCounts(opts: GuardrailTestOptions, originUrl: string, replay: HistoryReplay): Promise<ShareOutcome> {
  const credentials = await resolveCredentials();
  if (!credentials) throw new NotSignedInError();
  const stored = credentials.source === 'file' ? await readAuth() : null;
  const apiBase = (stored?.apiUrl ?? opts.endpoints.apiUrl).replace(/\/$/, '');
  const url = `${apiBase}/workspaces/${encodeURIComponent(credentials.workspaceId)}/context/guardrails/dry-runs`;
  try {
    for (const rule of replay.rules) {
      await apiRequest(url, {
        method: 'POST',
        bearer: credentials.runnerToken,
        body: {
          originUrl,
          candidateKey: rule.ruleId,
          ...(rule.guardrailId === null ? {} : { guardrailId: rule.guardrailId }),
          days: replay.days,
          matched: rule.matched,
          total: rule.total,
        },
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      });
    }
    return { kind: 'shared' };
  } catch (err) {
    return { kind: 'failed', message: err instanceof ApiError || err instanceof Error ? err.message : String(err) };
  }
}

const FAMILY_NOUN = { command: 'commands', file: 'file writes', mcp: 'MCP tool calls' } as const;

export function renderGuardrailTest(result: GuardrailTestResult): string {
  const { replay } = result;
  // OpenCode keeps sessions in a database, not files: said apart, and only when there are some.
  const openCode = replay.files.opencode > 0 ? ` Also ${replay.files.opencode} OpenCode sessions.` : '';
  // Gemini CLI is said apart too, so the line for a machine without it is unchanged.
  const gemini = replay.files.gemini > 0 ? ` Also ${replay.files.gemini} Gemini CLI chat files.` : '';
  const read = `Read ${replay.files.claude} Claude Code, ${replay.files.codex} Codex and ${replay.files.cursor} Cursor transcript files from the last ${replay.days} days, on this machine only.${gemini}${openCode}`;
  if (result.unknownRule !== null) {
    return `${read}\n\nThis repo carries no rule named "${result.unknownRule}". \`harbor guardrail test\` with no name tests every rule it does carry.`;
  }
  if (replay.rules.length === 0) {
    return `${read}\n\nThis repo carries no guardrail yet. Turn one on at /guardrails, then test it here before it blocks anything.`;
  }
  const lines = [read, ''];
  for (const rule of replay.rules) {
    const verb = rule.mode === 'observe' ? 'would have stopped' : rule.mode === 'hold' ? 'would have held' : 'would have refused';
    lines.push(
      `${printable(rule.ruleId)} (${rule.mode}): ${verb} ${rule.matched} of ${rule.total} ${FAMILY_NOUN[rule.family]}, in ${rule.sessionsMatched} of ${rule.sessions} sessions.`
    );
    for (const example of rule.examples) lines.push(`    ${example}`);
    if (tooWide(rule)) {
      lines.push(
        `    It fires in most sessions. Keep it on observe and narrow it before you block it, or every one of those sessions stops.`
      );
    }
  }
  if (result.share.kind === 'shared') lines.push('', 'Shared the counts with the workspace. Nothing else was sent.');
  else if (result.share.kind === 'failed') lines.push('', `Could not share the counts: ${result.share.message}`);
  else lines.push('', 'Nothing was sent. `--share` posts the two counts per rule to its row on /guardrails, and nothing else.');
  return lines.join('\n');
}
