// The agents the Threads page can run, and the models each can run on.
//
// For each of the seven agents: whether its binary is on the PATH the app runs agents
// with, its version, the models its own CLI lists, and the default model the person
// set in its config. Every command here only lists (no prompt is ever sent), runs
// with no shell and a short timeout, and its answer is kept for 10 minutes. Config
// files are only read.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import type { AgentCatalog, AgentCatalogEntry, AgentEffortSetting, AgentModel, AgentVendor, RunEffort } from './bridge.js';
import { binaryOnPath, isModelName } from './thread-runs.js';

/** How long `<bin> --version` may take. */
export const VERSION_TIMEOUT_MS = 3_000;
/** How long a command that lists models may take (network-backed CLIs like `agy models` can take >5 s on cold start). */
export const LIST_TIMEOUT_MS = 15_000;
/** How long a version and model list are kept before they are asked for again. */
export const CATALOG_CACHE_MS = 10 * 60_000;
/** The longest version line the page shows. */
const MAX_VERSION = 60;
/** The most models one agent offers. */
const MAX_MODELS = 100;
/** The most output a listing command may print before it is cut off (Codex's catalog is ~200 KB). */
const MAX_OUTPUT = 4 * 1024 * 1024;

/** A listing's output, or null when it failed, timed out or printed too much. */
export type ListRunner = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number }
) => Promise<string | null>;

/** Run `file` with `args` and no shell; its stdout when it exits 0 in time, else null. */
export const runListing: ListRunner = (file, args, { env, cwd, timeoutMs }) =>
  new Promise((resolve) => {
    let out = '';
    let settled = false;
    const done = (value: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, [...args], { cwd, env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(null);
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      out += chunk;
      if (out.length > MAX_OUTPUT) {
        child.kill('SIGKILL');
        done(null);
      }
    });
    child.on('error', () => done(null));
    child.on('close', (code) => done(code === 0 ? out : null));
  });

// eslint-disable-next-line no-control-regex -- ANSI escapes are control characters by definition.
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007|\u001b[@-Z\\-_]/g;

/** Output with terminal colours and cursor moves taken out, split into trimmed lines. */
function plainLines(output: string): string[] {
  return output
    .replace(ANSI, '')
    .split(/\r?\n|\r/)
    .map((line) => line.trim());
}

/** The first non-empty line of `<bin> --version`, at most 60 characters. */
export function readVersion(output: string | null): string | null {
  if (output === null) return null;
  const line = plainLines(output).find((each) => each !== '');
  return line === undefined ? null : line.slice(0, MAX_VERSION);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

function parseJson(output: string): unknown {
  try {
    return JSON.parse(output);
  } catch {
    return null;
  }
}

/** One model, when its id is one Harbor can pass on; the note only when it says something. */
function model(id: string, label: string, note = ''): AgentModel | null {
  if (!isModelName(id)) return null;
  return { id, label: label === '' ? id : label, ...(note === '' ? {} : { note }) };
}

/** The models found, valid ones only, each id once, at most `MAX_MODELS`. */
function keep(models: Array<AgentModel | null>): AgentModel[] {
  const seen = new Set<string>();
  const kept: AgentModel[] = [];
  for (const each of models) {
    if (each === null || seen.has(each.id)) continue;
    seen.add(each.id);
    kept.push(each);
    if (kept.length === MAX_MODELS) break;
  }
  return kept;
}

/**
 * Claude Code's models: first its aliases, then each model by its full name. Its `--help`
 * names `fable`, `opus` and `sonnet` ("Use an alias for the latest model"); `haiku` is in
 * the alias list its binary carries, and each alias follows the latest model of its line.
 * No command lists the full names, and `--model` takes any of them, so they are written
 * here: the models Anthropic serves as of 2026-12, newest first in each line. Retired and
 * deprecated ones (Opus 4.5 retires 2027-01-22) are left out, and so are the Mythos
 * models, open to verified organizations only.
 */
export const CLAUDE_MODELS: readonly AgentModel[] = [
  { id: 'fable', label: 'Fable', note: 'The latest Fable model' },
  { id: 'opus', label: 'Opus', note: 'The latest Opus model' },
  { id: 'sonnet', label: 'Sonnet', note: 'The latest Sonnet model' },
  { id: 'haiku', label: 'Haiku', note: 'The latest Haiku model' },
  { id: 'claude-fable-5-2', label: 'Fable 5.2' },
  { id: 'claude-fable-5-1', label: 'Fable 5.1' },
  { id: 'claude-fable-5', label: 'Fable 5' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5' },
  { id: 'claude-opus-5', label: 'Opus 5' },
  { id: 'claude-opus-4-8', label: 'Opus 4.8' },
  { id: 'claude-opus-4-7', label: 'Opus 4.7' },
  { id: 'claude-opus-4-6', label: 'Opus 4.6' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  { id: 'claude-sonnet-5', label: 'Sonnet 5' },
  { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5' },
];

/** The models one `codex debug models` output lists, or none when it is not that JSON. */
function codexCatalog(output: string | null): Array<Record<string, unknown>> {
  const parsed = output === null ? null : parseJson(output);
  return isObject(parsed) && Array.isArray(parsed['models']) ? parsed['models'].filter(isObject) : [];
}

/**
 * `codex debug models --bundled` (the catalog this Codex ships with) and `codex debug
 * models` (the one it fetched for the account), each `{ models: [{ slug, display_name,
 * description, visibility, priority }] }`. The fetched one lists only what the account's
 * plan can use (on the first Mac it ran on, it left out the model the person's config
 * names, and a run on that model failed: "not supported when using Codex with a ChatGPT
 * account"). So it is laid over the bundled one by slug, and when it lists anything, a
 * model only the bundled one has is marked `onAccount: false` and goes after the rest.
 * The ones Codex shows in its own picker (`visibility: "list"`), in its order.
 */
export function readCodexModels(bundled: string | null, fetched: string | null): AgentModel[] {
  const account = codexCatalog(fetched);
  const onAccount = new Set(account.map((each) => text(each['slug'])));
  const bySlug = new Map<string, Record<string, unknown>>();
  for (const each of [...codexCatalog(bundled), ...account]) bySlug.set(text(each['slug']), each);
  const shown = [...bySlug.values()].filter((each) => each['visibility'] === undefined || each['visibility'] === 'list');
  const offAccount = (each: Record<string, unknown>): boolean => account.length > 0 && !onAccount.has(text(each['slug']));
  const rank = (each: Record<string, unknown>): number =>
    typeof each['priority'] === 'number' ? each['priority'] : Number.MAX_SAFE_INTEGER;
  return keep(
    shown
      .sort((a, b) => Number(offAccount(a)) - Number(offAccount(b)) || rank(a) - rank(b))
      .map((each) => {
        const found = model(text(each['slug']), text(each['display_name']), text(each['description']));
        return found !== null && offAccount(each) ? { ...found, onAccount: false } : found;
      })
  );
}

/**
 * The default an agent runs on: the person's setting, unless the agent's list marks
 * it as not on the account; then the first model the account can use, with the
 * setting kept to say so. Unchanged when the list does not know the setting.
 */
export function usableDefault(
  setting: string | null,
  models: readonly AgentModel[]
): { defaultModel: string | null; settingNotOnAccount?: string } {
  if (setting === null) return { defaultModel: null };
  const listed = models.find((each) => each.id === setting);
  const first = models.find((each) => each.onAccount !== false);
  if (listed?.onAccount !== false || first === undefined) return { defaultModel: setting };
  return { defaultModel: first.id, settingNotOnAccount: setting };
}

/**
 * `cursor-agent models`: an "Available models" heading, then one `<id> - <name>` line
 * per model, maybe marked `(current, default)`, then a tip. "No models available for
 * this account." when signed out.
 */
export function readCursorModels(output: string): AgentModel[] {
  const found: Array<AgentModel | null> = [];
  for (const line of plainLines(output)) {
    const match = /^(\S+) - (.+?)(?: \((?:current|default)(?:, (?:current|default))?\))?$/.exec(line);
    if (match === null) continue;
    found.push(model(match[1] ?? '', match[2] ?? ''));
  }
  return keep(found);
}

/**
 * `copilot help config`: under "`model`:" one `- "<id>"` line per model. `auto` comes
 * first, from `--model`'s help ("use 'auto' to let Copilot pick automatically").
 */
export function readCopilotModels(output: string): AgentModel[] {
  const lines = plainLines(output);
  const start = lines.findIndex((line) => line.startsWith('`model`:'));
  if (start === -1) return [];
  const found: Array<AgentModel | null> = [];
  for (const line of lines.slice(start + 1)) {
    const match = /^- "([^"]+)"$/.exec(line);
    if (match === null) break;
    found.push(model(match[1] ?? '', match[1] ?? ''));
  }
  if (found.length === 0) return [];
  return keep([model('auto', 'Auto', 'Copilot picks'), ...found]);
}

/** `gemini models -o json`: `[{ id, displayName, description }]`. */
export function readGeminiModels(output: string): AgentModel[] {
  const parsed = parseJson(output);
  const list = Array.isArray(parsed) ? parsed.filter(isObject) : [];
  return keep(list.map((each) => model(text(each['id']) || text(each['modelId']), text(each['displayName']), text(each['description']))));
}

/** `opencode models`: one `<provider>/<model>` per line. */
export function readOpenCodeModels(output: string): AgentModel[] {
  const found: Array<AgentModel | null> = [];
  for (const line of plainLines(output)) {
    const slash = line.indexOf('/');
    if (slash <= 0 || slash === line.length - 1 || /\s/.test(line)) continue;
    found.push(model(line, line.slice(slash + 1), line.slice(0, slash)));
  }
  return keep(found);
}

/**
 * `agy models` (1.5.31): one `<id>\t<name>` line per model the account may use
 * (`gemini-4-neon-medium\tGemini 4 Neon (Medium)`), the effort in the id. Signed out,
 * it lists none and says "Please sign in" on stderr.
 */
export function readAntigravityModels(output: string): AgentModel[] {
  const found: Array<AgentModel | null> = [];
  for (const line of plainLines(output)) {
    const match = /^(\S+)\s+(.+)$/.exec(line);
    if (match === null) continue;
    found.push(model(match[1] ?? '', match[2] ?? ''));
  }
  return keep(found);
}

/**
 * The default model by an id Harbor can pass on. An agent that keeps the model's name
 * instead (Antigravity's settings.json: `"model": "Gemini 4 Neon (Medium)"`) has it
 * looked up among the models it lists. Null when it names none Harbor can pass on.
 */
export function defaultModelId(chosen: string | null, models: readonly AgentModel[]): string | null {
  if (chosen === null) return null;
  return passable(chosen) ?? models.find((each) => each.label === chosen.trim())?.id ?? null;
}

/** A file's text, or null when it cannot be read. */
function readText(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** A JSON config file, with whole-line `//` comments allowed (Copilot heads its files with them). */
function readJsonFile(file: string): Record<string, unknown> | null {
  const body = readText(file);
  if (body === null) return null;
  const parsed = parseJson(body.replace(/^\s*\/\/.*$/gm, ''));
  return isObject(parsed) ? parsed : null;
}

/** A model name, when it is one Harbor can pass on. */
const passable = (value: unknown): string | null => (isModelName(value) ? value : null);

/** Codex's top-level `model = "..."` in config.toml (not one inside a `[table]`). */
export function readCodexDefault(toml: string): string | null {
  for (const line of toml.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) return null;
    const match = /^\s*model\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/.exec(line);
    if (match !== null) return passable(match[1] ?? match[2]);
  }
  return null;
}

/** A folder an env var names, when it is an absolute path; else the fallback. */
const envDir = (env: NodeJS.ProcessEnv, name: string, fallback: string): string => {
  const value = env[name];
  return typeof value === 'string' && isAbsolute(value) ? value : fallback;
};

/** Where each agent keeps its config, and how its default model reads from it. */
const DEFAULT_MODEL: Readonly<Record<AgentVendor, (home: string, env: NodeJS.ProcessEnv) => string | null>> = {
  // ~/.claude/settings.json `"model"`.
  claude: (home, env) => passable(readJsonFile(join(envDir(env, 'CLAUDE_CONFIG_DIR', join(home, '.claude')), 'settings.json'))?.['model']),
  // ~/.codex/config.toml `model = "..."`.
  codex: (home, env) => {
    const toml = readText(join(envDir(env, 'CODEX_HOME', join(home, '.codex')), 'config.toml'));
    return toml === null ? null : readCodexDefault(toml);
  },
  // ~/.cursor/cli-config.json `"model": { "displayModelId", "modelId" }`: the display id is what `--model` takes.
  cursor: (home) => {
    const chosen = readJsonFile(join(home, '.cursor', 'cli-config.json'))?.['model'];
    return isObject(chosen) ? (passable(chosen['displayModelId']) ?? passable(chosen['modelId'])) : null;
  },
  // ~/.copilot/settings.json `"model"` (config.json is the CLI's own state, but older versions kept it there).
  copilot: (home) =>
    passable(readJsonFile(join(home, '.copilot', 'settings.json'))?.['model']) ??
    passable(readJsonFile(join(home, '.copilot', 'config.json'))?.['model']),
  // ~/.gemini/settings.json `"model": { "name" }`, or `"model": "<name>"` in older files.
  gemini: (home) => {
    const chosen = readJsonFile(join(home, '.gemini', 'settings.json'))?.['model'];
    return isObject(chosen) ? passable(chosen['name']) : passable(chosen);
  },
  // ~/.config/opencode/opencode.json `"model": "<provider>/<model>"`.
  opencode: (home, env) => {
    const dir = join(envDir(env, 'XDG_CONFIG_HOME', join(home, '.config')), 'opencode');
    return passable((readJsonFile(join(dir, 'opencode.json')) ?? readJsonFile(join(dir, 'opencode.jsonc')))?.['model']);
  },
  // ~/.gemini/antigravity-cli/settings.json `"model": "<name>"`: its name, made an id by `defaultModelId`.
  antigravity: (home) => {
    const chosen = readJsonFile(join(home, '.gemini', 'antigravity-cli', 'settings.json'))?.['model'];
    return typeof chosen === 'string' && chosen.trim() !== '' ? chosen.trim() : null;
  },
};

/** A level Harbor can pass on (`low` to `max`); anything else, Codex's `minimal` too, is none. */
const LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const levelOf = (value: unknown): RunEffort | null =>
  typeof value === 'string' && LEVELS.includes(value) ? (value as RunEffort) : null;

const NO_EFFORT: AgentEffortSetting = { level: null, byModel: {} };

/**
 * Claude Code's effort: `CLAUDE_CODE_EFFORT_LEVEL` wins over everything; else
 * settings.json `"effortLevel"`, and `"modelSettings": { "<model id>": { "effortLevel" } }`.
 */
export function readClaudeEffort(settings: Record<string, unknown> | null, env: NodeJS.ProcessEnv): AgentEffortSetting {
  const forced = levelOf(env['CLAUDE_CODE_EFFORT_LEVEL']);
  if (forced !== null) return { level: forced, byModel: {} };
  if (settings === null) return NO_EFFORT;
  const byModel: Record<string, RunEffort> = {};
  const models = settings['modelSettings'];
  if (isObject(models)) {
    for (const [id, each] of Object.entries(models)) {
      const level = isObject(each) ? levelOf(each['effortLevel']) : null;
      if (level !== null) byModel[id] = level;
    }
  }
  return { level: levelOf(settings['effortLevel']), byModel };
}

/** Codex's top-level `model_reasoning_effort = "..."` in config.toml (not one inside a `[table]`). */
export function readCodexEffort(toml: string): AgentEffortSetting {
  for (const line of toml.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break;
    const match = /^\s*model_reasoning_effort\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/.exec(line);
    if (match !== null) return { level: levelOf(match[1] ?? match[2]), byModel: {} };
  }
  return NO_EFFORT;
}

/** How hard each agent thinks by its own config; Copilot keeps no level Harbor can read. */
const EFFORT_SETTING: Readonly<Partial<Record<AgentVendor, (home: string, env: NodeJS.ProcessEnv) => AgentEffortSetting>>> = {
  claude: (home, env) =>
    readClaudeEffort(readJsonFile(join(envDir(env, 'CLAUDE_CONFIG_DIR', join(home, '.claude')), 'settings.json')), env),
  codex: (home, env) => {
    const toml = readText(join(envDir(env, 'CODEX_HOME', join(home, '.codex')), 'config.toml'));
    return toml === null ? NO_EFFORT : readCodexEffort(toml);
  },
};

/** Where an agent's models come from: listing commands and how their outputs read (null: it failed), or a fixed list. */
type ModelSource =
  | { commands: ReadonlyArray<readonly string[]>; read: (outputs: ReadonlyArray<string | null>) => AgentModel[] }
  | { fixed: readonly AgentModel[] };

/** One listing command, read when it answered. */
const listedBy = (args: readonly string[], read: (output: string) => AgentModel[]): ModelSource => ({
  commands: [args],
  read: ([output]) => (output === null || output === undefined ? [] : read(output)),
});

/** One agent: its name, its binary, and where its models come from. */
interface AgentSpec {
  vendor: AgentVendor;
  name: string;
  binary: string;
  list: ModelSource;
}

/** The seven agents, in the order the page shows them. */
export const AGENTS: readonly AgentSpec[] = [
  { vendor: 'claude', name: 'Claude Code', binary: 'claude', list: { fixed: CLAUDE_MODELS } },
  {
    vendor: 'codex',
    name: 'Codex',
    binary: 'codex',
    list: {
      commands: [['debug', 'models', '--bundled'], ['debug', 'models']],
      read: ([bundled, fetched]) => readCodexModels(bundled ?? null, fetched ?? null),
    },
  },
  { vendor: 'cursor', name: 'Cursor', binary: 'cursor-agent', list: listedBy(['models'], readCursorModels) },
  { vendor: 'copilot', name: 'Copilot', binary: 'copilot', list: listedBy(['help', 'config'], readCopilotModels) },
  { vendor: 'gemini', name: 'Gemini CLI', binary: 'gemini', list: listedBy(['models', '-o', 'json'], readGeminiModels) },
  { vendor: 'antigravity', name: 'Antigravity', binary: 'agy', list: listedBy(['models'], readAntigravityModels) },
  { vendor: 'opencode', name: 'OpenCode', binary: 'opencode', list: listedBy(['models'], readOpenCodeModels) },
];

/** What the reader needs: the environment agents run with, and seams for tests. */
export interface AgentCatalogOptions {
  /** The environment the agents run with (`cliInvocation`): its PATH finds them, its HOME holds their configs. */
  env: NodeJS.ProcessEnv;
  /** The home folder configs are read under; defaults to the env's HOME. */
  home?: string;
  platform?: NodeJS.Platform;
  run?: ListRunner;
  now?: () => number;
  versionTimeoutMs?: number;
  listTimeoutMs?: number;
  cacheMs?: number;
}

/** What one binary said, kept for `cacheMs`. */
interface Listed {
  at: number;
  binary: string;
  answer: Promise<{ version: string | null; models: AgentModel[] }>;
}

/** Reads the catalog; versions and model lists are kept in memory for 10 minutes. */
export class AgentCatalogReader {
  private readonly cache = new Map<AgentVendor, Listed>();
  private readonly env: NodeJS.ProcessEnv;
  private readonly home: string;
  private readonly platform: NodeJS.Platform;
  private readonly run: ListRunner;
  private readonly now: () => number;
  private readonly versionTimeoutMs: number;
  private readonly listTimeoutMs: number;
  private readonly cacheMs: number;

  constructor(options: AgentCatalogOptions) {
    this.env = options.env;
    this.home = options.home ?? (text(options.env['HOME']) || text(options.env['USERPROFILE']) || homedir());
    this.platform = options.platform ?? process.platform;
    this.run = options.run ?? runListing;
    this.now = options.now ?? Date.now;
    this.versionTimeoutMs = options.versionTimeoutMs ?? VERSION_TIMEOUT_MS;
    this.listTimeoutMs = options.listTimeoutMs ?? LIST_TIMEOUT_MS;
    this.cacheMs = options.cacheMs ?? CATALOG_CACHE_MS;
  }

  /** Every agent, in `AGENTS` order. Never throws: what cannot be read is null or empty. */
  async read(): Promise<AgentCatalog> {
    return { agents: await Promise.all(AGENTS.map((spec) => this.entry(spec))) };
  }

  private async entry(spec: AgentSpec): Promise<AgentCatalogEntry> {
    const binary = binaryOnPath(spec.binary, this.env, this.platform);
    let defaultModel: string | null = null;
    try {
      defaultModel = DEFAULT_MODEL[spec.vendor](this.home, this.env);
    } catch {
      defaultModel = null;
    }
    let effort = NO_EFFORT;
    try {
      effort = EFFORT_SETTING[spec.vendor]?.(this.home, this.env) ?? NO_EFFORT;
    } catch {
      effort = NO_EFFORT;
    }
    const base = { vendor: spec.vendor, name: spec.name, effort };
    if (binary === null) return { ...base, defaultModel: defaultModelId(defaultModel, []), installed: false, version: null, models: [] };
    const { version, models } = await this.listed(spec, binary);
    return { ...base, ...usableDefault(defaultModelId(defaultModel, models), models), installed: true, version, models };
  }

  /** The version and models one binary gives, from the cache when it is fresh. */
  private listed(spec: AgentSpec, binary: string): Listed['answer'] {
    const kept = this.cache.get(spec.vendor);
    if (kept !== undefined && kept.binary === binary && this.now() - kept.at < this.cacheMs) return kept.answer;
    const answer = this.ask(spec, binary);
    this.cache.set(spec.vendor, { at: this.now(), binary, answer });
    // No models means the listing failed or timed out (a just-updated or cold-starting agent
    // can take seconds on its first run): forget it so the next read asks again, rather than
    // 10 minutes of none.
    void answer.then(({ models }) => {
      if (models.length === 0 && this.cache.get(spec.vendor)?.answer === answer) this.cache.delete(spec.vendor);
    });
    return answer;
  }

  private async ask(spec: AgentSpec, binary: string): Listed['answer'] {
    // Run in the home folder, never a repo, with colours off.
    const options = { env: { ...this.env, NO_COLOR: '1', FORCE_COLOR: '0' }, cwd: this.home };
    const { list } = spec;
    const [versionOut, models] = await Promise.all([
      this.run(binary, ['--version'], { ...options, timeoutMs: this.versionTimeoutMs }).catch(() => null),
      'fixed' in list
        ? Promise.resolve([...list.fixed])
        : Promise.all(list.commands.map((args) => this.run(binary, args, { ...options, timeoutMs: this.listTimeoutMs }).catch(() => null)))
            .then((outputs) => list.read(outputs))
            .catch(() => []),
    ]);
    return { version: readVersion(versionOut), models };
  }
}
