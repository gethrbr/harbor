// What Claude Code itself says about its skill list: the skills it ships with,
// what each costs, and the context window of the person's model.
//
// None of it is in a file the scan can read, so Claude Code is asked: its
// `/context` command, run in print mode, prints the window ("Tokens: 13k / 1m")
// and lists every skill with its source and tokens. It runs with a made-up
// empty home and project, so none of the person's settings, skills or plugins
// are in the answer (their model is passed with `--model`), and with every
// request pointed at a closed local port and a made-up key, so it cannot reach
// the network or spend anything. `/context` needs no model call (checked on
// Claude Code 2.1.337: 13 built-in skills, about 2,060 tokens, and a 1M window
// for every model tried). The answer is kept per Claude Code version and
// model, so this runs once per update, not once per scan.

import { execFile } from 'node:child_process';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

import { harborDir } from '../paths.js';

/** One built-in skill: its name, and its row in the list as `/context` prices it. */
export interface BuiltInSkill {
  readonly name: string;
  readonly tokens: number;
}

/** What `/context` says: the built-in skills, and the model's window (null when it did not say). */
export interface ClaudeContext {
  readonly skills: readonly BuiltInSkill[];
  readonly window: number | null;
}

/** Where it comes from: asked of Claude Code (`probe`), given (tests), or nothing. */
export type ClaudeContextSource = 'probe' | ClaudeContext | null;

/** A port nothing listens on: the discard port on this machine. */
const DEAD_API = 'http://127.0.0.1:9';
const PROBE_TIMEOUT_MS = 60_000;
const VERSION_TIMEOUT_MS = 10_000;
/** Answers kept: one per Claude Code version and model; old ones fall off. */
const CACHE_ENTRIES = 16;
/** A model name as settings.json writes one ("opus", "claude-opus-5-5", "sonnet[1m]"), never a flag. */
const MODEL_NAME = /^[A-Za-z0-9][\w.:@/[\]-]{0,99}$/;

/** The cache file, under the Harbor data folder as `HARBOR_HOME` says at call time. */
export function claudeContextCachePath(): string {
  return join(harborDir(), 'cache', 'claude-context.json');
}

/** `claude` on PATH, from absolute PATH folders only: a relative one would run a repo's own file. */
function claudeOnPath(env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env['PATH'] ?? '').split(delimiter)) {
    if (dir === '' || !isAbsolute(dir)) continue;
    const file = join(dir, 'claude');
    try {
      accessSync(file, fsConstants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      // not here
    }
  }
  return null;
}

function run(file: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(file, [...args], { ...options, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      resolve(error === null ? stdout : null);
    });
  });
}

/** "~480", "1.2k" or "1m" as a number. */
function countOf(cell: string): number | null {
  const match = /^~?\s*(\d+(?:\.\d+)?)\s*([km])?$/i.exec(cell.trim());
  if (match === null) return null;
  const unit = (match[2] ?? '').toLowerCase();
  return Math.round(Number(match[1]) * (unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1));
}

/** The text of the assistant messages in print-mode stream-json output. */
function contextText(streamJson: string): string {
  const text: string[] = [];
  for (const line of streamJson.split('\n')) {
    if (line.trim() === '') continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof row !== 'object' || row === null || (row as { type?: unknown }).type !== 'assistant') continue;
    const content = (row as { message?: { content?: unknown } }).message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const value = (part as { text?: unknown } | null)?.text;
      if (typeof value === 'string') text.push(value);
    }
  }
  return text.join('\n');
}

/** The built-in rows of `/context`'s "Skills" table: `| dataviz | Built-in | ~480 |`. */
export function builtInSkillsFromContext(streamJson: string): BuiltInSkill[] {
  const out: BuiltInSkill[] = [];
  let inSkills = false;
  for (const line of contextText(streamJson).split('\n')) {
    if (/^#{1,6}\s/.test(line)) inSkills = /^#{1,6}\s+Skills\s*$/i.test(line);
    if (!inSkills || !line.trim().startsWith('|')) continue;
    const cells = line.split('|').map((cell) => cell.trim());
    const [name, source, tokens] = [cells[1] ?? '', cells[2] ?? '', cells[3] ?? ''];
    if (source.toLowerCase() !== 'built-in') continue;
    const count = countOf(tokens);
    if (name !== '' && count !== null) out.push({ name, tokens: count });
  }
  return out;
}

/** The window from `/context`'s "**Tokens:** 13k / 1m (1%)" line; null when it is not there. */
export function windowFromContext(streamJson: string): number | null {
  const match = /\*\*Tokens:\*\*\s*~?[\d.]+\s*[km]?\s*\/\s*([\d.]+\s*[km]?)/i.exec(contextText(streamJson));
  const window = match === null ? null : countOf((match[1] ?? '').replace(/\s+/g, ''));
  return window !== null && window > 0 ? window : null;
}

interface CacheEntry extends ClaudeContext {
  readonly key: string;
}

async function readCache(path: string): Promise<CacheEntry[]> {
  try {
    const parsed = JSON.parse(await fsp.readFile(path, 'utf8')) as { entries?: unknown };
    if (!Array.isArray(parsed.entries)) return [];
    return parsed.entries.filter(
      (entry): entry is CacheEntry =>
        typeof entry?.key === 'string' &&
        Array.isArray(entry.skills) &&
        entry.skills.every((skill: unknown) => typeof (skill as BuiltInSkill)?.name === 'string' && typeof (skill as BuiltInSkill).tokens === 'number') &&
        (entry.window === null || typeof entry.window === 'number')
    );
  } catch {
    return [];
  }
}

/**
 * What `/context` says for the Claude Code on PATH and `model` (the person's
 * settings.json `model`; null for the default): from the cache when it holds
 * that version and model, else asked once and kept. Null when there is no
 * `claude`, the model name is not one, or it gives no answer.
 */
export async function probeClaudeContext(
  model: string | null,
  env: NodeJS.ProcessEnv = process.env,
  cachePath: string = claudeContextCachePath()
): Promise<ClaudeContext | null> {
  if (model !== null && !MODEL_NAME.test(model)) return null;
  const claude = claudeOnPath(env);
  if (claude === null) return null;
  const scratch = await fsp.mkdtemp(join(tmpdir(), 'harbor-claude-context-'));
  try {
    const home = join(scratch, 'home');
    const project = join(scratch, 'project');
    await Promise.all([fsp.mkdir(home), fsp.mkdir(project)]);
    const quiet: NodeJS.ProcessEnv = {
      HOME: home,
      PATH: env['PATH'] ?? '',
      TMPDIR: tmpdir(),
      ANTHROPIC_BASE_URL: DEAD_API,
      ANTHROPIC_API_KEY: 'made-up-key-for-a-local-context-listing',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1',
    };
    const version = /(\d+\.\d+\.\d+)/.exec((await run(claude, ['--version'], { cwd: project, env: quiet, timeout: VERSION_TIMEOUT_MS })) ?? '')?.[1];
    if (version === undefined) return null;
    const key = `${version}\n${model ?? ''}`;
    const entries = await readCache(cachePath);
    const cached = entries.find((entry) => entry.key === key);
    if (cached !== undefined) return { skills: cached.skills, window: cached.window };
    const args = ['-p', '/context', ...(model === null ? [] : ['--model', model]), '--output-format', 'stream-json', '--verbose'];
    const out = await run(claude, args, { cwd: project, env: quiet, timeout: PROBE_TIMEOUT_MS });
    if (out === null) return null;
    const answer: ClaudeContext = { skills: builtInSkillsFromContext(out), window: windowFromContext(out) };
    if (answer.skills.length === 0 && answer.window === null) return null;
    const kept = [{ key, ...answer }, ...entries.filter((entry) => entry.key !== key)].slice(0, CACHE_ENTRIES);
    await fsp.mkdir(dirname(cachePath), { recursive: true });
    await fsp.writeFile(cachePath, `${JSON.stringify({ entries: kept })}\n`, { mode: 0o600 });
    return answer;
  } catch {
    // A probe that breaks gives nothing; the scan then uses its fallback rule.
    return null;
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }
}

/** What a scan uses, from where `source` says, for the person's `model`. */
export async function claudeContextOf(source: ClaudeContextSource | undefined, model: string | null): Promise<ClaudeContext | null> {
  if (source === undefined || source === null) return null;
  if (source === 'probe') return probeClaudeContext(model);
  return source;
}
