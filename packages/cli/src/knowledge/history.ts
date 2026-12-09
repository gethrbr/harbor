// The shell commands the agents on this Mac ran, for the broken-rule check, with
// a cache so a second scan does not parse the transcripts again.
//
// A transcript is parsed once per change: its commands are kept in one cache
// file under the Harbor data folder, keyed by path, size and mtime. A file that
// changed (a session still running appends to it) is read again; a file that is
// gone or no longer in the window drops out of the cache.
//
// The cache holds only what matching needs, never a command line as typed: each
// command is split into its segments (program, then flags and operands), only
// segments that run a program a rule can forbid are kept, heredoc bodies are
// gone, quoted strings are replaced by `…`, and the value after `=` is cut from
// assignments and `--flag=value` words. The file is capped at
// `MAX_CACHE_BYTES`; past it, the oldest transcripts are dropped first and are
// parsed again the next time they are in the window.

import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';

import { resolveCommand, type ResolvedCall } from '../guardrail-rules.js';
import { harborDir } from '../paths.js';
import { readOpenCodeHistory } from '../opencode-sessions.js';
import {
  callsInFile,
  claudeTranscriptUse,
  geminiSkillUses,
  transcriptFiles,
  type SkillUseEvent,
  type TranscriptFile,
  type TranscriptRoots,
  type TranscriptVendor,
} from '../transcripts.js';
import { RULE_PROGRAMS } from './programs.js';

/** A package runner a call went through, one name per tool: `npx` and `npm exec` are both `npm`. */
export type Runner = 'npm' | 'pnpm' | 'yarn' | 'bun';

/** One segment of a command, as matching reads it. */
export interface RunSegment {
  readonly program: string;
  readonly argv: readonly string[];
  /** The package runner it went through (`npx tsc` has `npm`); absent for a plain call. */
  readonly runner?: Runner;
  /** It ran through `sudo` (`sudo rm -rf x`), which the resolver drops before the program; absent when not. */
  readonly sudo?: true;
  /** Where it ran, when a `cd` earlier in the line moved it from the run's own `cwd`. */
  readonly cwd?: string;
}

/** One shell command an agent ran, as its segments, without the line it was typed as. */
export interface CommandRun {
  readonly segments: readonly RunSegment[];
  readonly cwd: string | null;
  readonly session: string;
  readonly vendor: TranscriptVendor;
  /** When it ran, where the vendor stamps lines (Cursor does not). */
  readonly at?: number;
  readonly branch?: string;
}

/**
 * One run as the cache keeps it. A transcript is one session, mostly in one folder on one
 * branch, so those are kept once on the file (`RunDefaults`) and a run keeps one only
 * where it differs: `null` for no branch where the file has one.
 */
interface CachedRun {
  readonly segments: readonly RunSegment[];
  readonly at?: number;
  /** The tool call's id, so a resumed session's copy of a call counts once. */
  readonly id: string | null;
  readonly cwd?: string | null;
  readonly session?: string;
  readonly branch?: string | null;
}

/** What most runs in one transcript share, kept once. */
interface RunDefaults {
  readonly vendor: TranscriptVendor;
  readonly session: string;
  readonly cwd: string | null;
  readonly branch?: string;
}

/** The cache file, under the Harbor data folder as `HARBOR_HOME` says at call time. */
export function historyCachePath(): string {
  return join(harborDir(), 'cache', 'knowledge-commands.json');
}

/** Deletes the cache. Returns whether there was one. The next scan parses every transcript again. */
export async function clearHistoryCache(path: string = historyCachePath()): Promise<boolean> {
  try {
    await fsp.unlink(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Version 1 held whole command lines; such a cache is ignored and replaced. The
 * program list is part of the version, so a program added to it is found in
 * transcripts parsed before.
 */
const CACHE_VERSION = `9:${createHash('sha1').update([...RULE_PROGRAMS].sort().join(' ')).digest('hex').slice(0, 12)}`;

/** The most the cache file may hold. */
export const MAX_CACHE_BYTES = 20 * 1024 * 1024;

/** How many transcripts are parsed at once: the read waits on the disk, the parse on the CPU. */
const PARALLEL_READS = 8;

/** A word longer than this is not a flag or operand a rule could name: it is data. */
const MAX_WORD = 256;

/** What a dropped string leaves in its place, so the words after it keep their position. */
export const DROPPED = '…';

interface CachedFile {
  readonly size: number;
  readonly mtimeMs: number;
  /** `null` for a transcript with no runs. */
  readonly defaults: RunDefaults | null;
  readonly runs: readonly CachedRun[];
  /** The folders a Codex session in this transcript worked in (its calls' `cwd`); empty for other agents. */
  readonly codexFolders: readonly string[];
  /** Each skill use in a Claude Code transcript; empty for other agents. */
  readonly skillUses: readonly SkillUseEvent[];
  /**
   * Each turn of a Claude Code session's main loop: when (null when unstamped) and the
   * end of its message id (null when it has none), so a copy in another file counts once.
   * Empty for other agents and for a subagent's transcript.
   */
  readonly turns: ReadonlyArray<readonly [number | null, string | null]>;
  /** The folder the session's first turn worked in. */
  readonly turnCwd: string | null;
}

interface CacheFile {
  readonly version: string;
  readonly files: Record<string, CachedFile>;
}

function isCachedFile(value: unknown): value is CachedFile {
  if (value === null || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry['size'] === 'number' &&
    typeof entry['mtimeMs'] === 'number' &&
    typeof entry['defaults'] === 'object' &&
    Array.isArray(entry['runs']) &&
    Array.isArray(entry['codexFolders']) &&
    Array.isArray(entry['skillUses']) &&
    Array.isArray(entry['turns'])
  );
}

/** The cache as last written; empty when there is none, it is from another version, or it is damaged. */
async function readCache(path: string): Promise<Map<string, CachedFile>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fsp.readFile(path, 'utf8'));
  } catch {
    return new Map();
  }
  if (parsed === null || typeof parsed !== 'object') return new Map();
  const cache = parsed as Partial<CacheFile>;
  if (cache.version !== CACHE_VERSION || cache.files === null || typeof cache.files !== 'object') return new Map();
  return new Map(Object.entries(cache.files).filter((entry): entry is [string, CachedFile] => isCachedFile(entry[1])));
}

/**
 * The entries that fit in `maxBytes`, newest transcript first; the oldest are left out.
 * Each entry counts its key, its JSON and the comma between entries.
 */
function withinCap(files: ReadonlyMap<string, CachedFile>, maxBytes: number): Map<string, CachedFile> {
  const newestFirst = [...files.entries()].sort((a, b) => b[1].mtimeMs - a[1].mtimeMs);
  const kept = new Map<string, CachedFile>();
  let total = Buffer.byteLength(JSON.stringify({ version: CACHE_VERSION, files: {} }));
  for (const [path, entry] of newestFirst) {
    const bytes = Buffer.byteLength(JSON.stringify(path)) + Buffer.byteLength(JSON.stringify(entry)) + 2;
    if (total + bytes > maxBytes) continue;
    total += bytes;
    kept.set(path, entry);
  }
  return kept;
}

/** Written whole to a temp file, then renamed, so a scan that dies halfway leaves the old cache. */
async function writeCache(path: string, files: ReadonlyMap<string, CachedFile>): Promise<void> {
  await fsp.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  const body: CacheFile = { version: CACHE_VERSION, files: Object.fromEntries(files) };
  await fsp.writeFile(temp, JSON.stringify(body), { mode: 0o600 });
  await fsp.rename(temp, path);
}

/** The text inside each pair of quotes in a command line, as the shell reads it. */
function quotedStrings(command: string): Set<string> {
  const found = new Set<string>();
  for (const match of command.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)) {
    const text = match[1] === undefined ? match[2] : match[1].replace(/\\(.)/g, '$1');
    if (text !== undefined && text !== '') found.add(text);
  }
  return found;
}

/** `NAME=value` and `--flag=value`: the name stays, the value goes. */
const ASSIGNED = /^(-{0,2}[A-Za-z_][A-Za-z0-9_.-]*=)./s;

/** One word of a segment as the cache keeps it. */
function keptWord(word: string, quoted: ReadonlySet<string>): string {
  if (quoted.has(word) || word.length > MAX_WORD || /\s/.test(word)) return DROPPED;
  const assigned = ASSIGNED.exec(word);
  return assigned === null ? word : assigned[1]!;
}

/**
 * A command line as the segments matching reads. `resolveCommand` splits it at
 * `;`, `&&`, `|` and the rest, opens `bash -c` and package scripts, and drops
 * heredoc bodies and leading env assignments. Only segments that run a program a
 * rule can forbid are kept (`cd`, `grep` and the like never match one). Then each
 * word that was a quoted string, holds a space or is too long to be a flag becomes
 * `…`, and the value after `=` is cut.
 */
export function commandSegments(command: string, cwd: string | null): RunSegment[] {
  const quoted = quotedStrings(command);
  const out: RunSegment[] = [];
  let here = cwd;
  for (const segment of resolveCommand(command, cwd ?? sep)) {
    if (segment.program === 'cd') {
      here = cdTarget(here, segment.argv);
      continue;
    }
    if (!RULE_PROGRAMS.has(segment.program)) continue;
    const runner = runnerOf(segment, command);
    out.push({
      program: segment.program,
      argv: segment.argv.map((word) => keptWord(word, quoted)),
      ...(runner === null ? {} : { runner }),
      ...(throughSudo(segment, command) ? { sudo: true as const } : {}),
      ...(here === cwd || here === null ? {} : { cwd: here }),
    });
  }
  return out;
}

/**
 * Where a `cd` lands: a plain path, relative or absolute. `cd` alone, `cd -`, `~` and
 * anything with a variable are not followed, and the folder is unknown after them.
 */
function cdTarget(from: string | null, argv: readonly string[]): string | null {
  const to = argv.filter((word) => word !== '--' && word !== '-P' && word !== '-L')[0];
  if (to === undefined || to === '-' || /[$~`*?]/.test(to)) return null;
  if (isAbsolute(to)) return normalize(to);
  return from === null ? null : resolve(from, to);
}

/** The runner as a launcher names itself in `via` (`pnpm exec`, `yarn bin`, `bun x`). */
const LAUNCHER_VIA = /^(npm|pnpm|yarn|bun) (?:exec|dlx|x|bin)$/;

/** `npx`, `pnpx` and `bunx` are dropped before the program; the line still shows them. */
const PREFIX_RUNNERS: Readonly<Record<string, Runner>> = { npx: 'npm', pnpx: 'pnpm', bunx: 'bun' };

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The package runner a resolved call went through, or `null` for a plain call. */
export function runnerOf(call: ResolvedCall, command: string): Runner | null {
  const launcher = LAUNCHER_VIA.exec(call.via ?? '');
  if (launcher !== null) return launcher[1] as Runner;
  const prefix = new RegExp(
    `(?:^|[\\s;&|(])(npx|pnpx|bunx)\\s+(?:-\\S+\\s+)*(?:\\S*/)?${escaped(call.program)}(?:@\\S*)?(?=[\\s;&|)]|$)`
  ).exec(command);
  return prefix === null ? null : (PREFIX_RUNNERS[prefix[1] ?? ''] ?? null);
}

/**
 * Whether a call went through `sudo`: a `sudo` that opens a command in the line, with the
 * call's program later in that same command (`sudo -u deploy git push`, `x && sudo rm -rf y`).
 */
export function throughSudo(call: Pick<ResolvedCall, 'program'>, command: string): boolean {
  return new RegExp(`(?:^|[;&|(])\\s*sudo(?=\\s)[^;&|]{0,300}?(?:\\s|/)${escaped(call.program)}(?=[\\s;&|)]|$)`).test(command);
}

/** How each runner is typed, for the evidence a person reads. */
const RUNNER_TYPED: Readonly<Record<Runner, string>> = { npm: 'npx', pnpm: 'pnpm exec', yarn: 'yarn', bun: 'bunx' };

/** A segment as one line, for the evidence a person reads. */
export function segmentText(segment: RunSegment): string {
  return [
    ...(segment.sudo === true ? ['sudo'] : []),
    ...(segment.runner === undefined ? [] : [RUNNER_TYPED[segment.runner]]),
    segment.program,
    ...segment.argv,
  ].join(' ');
}

/** A line holding a shell call names the tool: Claude Code's `Bash`, Cursor's `Shell`. Others are not parsed. */
const COMMAND_TOOL: Readonly<Partial<Record<TranscriptVendor, string>>> = { claude: '"Bash"', cursor: '"Shell"' };

/** The end of a message id a turn is known by: enough to tell two replies apart, short in the cache. */
const TURN_ID_CHARS = 12;

/** A subagent's transcript: its turns carry the subagent's own prompt, not the session's. */
function isSubagent(path: string): boolean {
  return path.split(sep).includes('subagents');
}

type ParsedFile = Pick<CachedFile, 'defaults' | 'runs' | 'codexFolders' | 'skillUses' | 'turns' | 'turnCwd'>;

async function commandsIn(file: TranscriptFile): Promise<ParsedFile> {
  const out: CachedRun[] = [];
  let defaults: RunDefaults | null = null;
  const folders = new Set<string>();
  const needle = COMMAND_TOOL[file.vendor];
  for await (const { call, id } of callsInFile(file, needle === undefined ? {} : { needle })) {
    if (file.vendor === 'codex' && 'cwd' in call && call.cwd !== null) folders.add(call.cwd);
    if (call.kind !== 'command') continue;
    const segments = commandSegments(call.command, call.cwd);
    if (segments.length === 0) continue;
    defaults ??= {
      vendor: call.vendor,
      session: call.session,
      cwd: call.cwd,
      ...(call.branch === undefined ? {} : { branch: call.branch }),
    };
    out.push({
      segments,
      ...(call.at === undefined ? {} : { at: call.at }),
      id,
      ...(call.cwd === defaults.cwd ? {} : { cwd: call.cwd }),
      ...(call.session === defaults.session ? {} : { session: call.session }),
      ...(call.branch === defaults.branch ? {} : { branch: call.branch ?? null }),
    });
  }
  const codexFolders = [...folders].sort();
  // Gemini CLI loads a skill through its `activate_skill` tool; its turns are not counted
  // (the cost cards are Claude Code's).
  if (file.vendor === 'gemini') {
    const skillUses = await geminiSkillUses(file.path, file.root ?? null);
    return { defaults, runs: out, codexFolders, skillUses, turns: [], turnCwd: null };
  }
  if (file.vendor !== 'claude') return { defaults, runs: out, codexFolders, skillUses: [], turns: [], turnCwd: null };
  const used = await claudeTranscriptUse(file.path);
  // The main loop's turns only: a subagent may not carry the skill list, and an undercount
  // leaves a plugin alone, the safe side for a card that offers to turn one off.
  const main = !isSubagent(file.path);
  return {
    defaults,
    runs: out,
    codexFolders,
    skillUses: used.skillUses,
    turns: main ? used.turns.map((turn) => [turn.at ?? null, turn.id === null ? null : turn.id.slice(-TURN_ID_CHARS)] as const) : [],
    turnCwd: main ? (used.turns.find((turn) => turn.cwd !== null)?.cwd ?? null) : null,
  };
}

/** A cached run with its transcript's defaults filled in. */
function fullRun(stored: CachedRun, defaults: RunDefaults): CommandRun {
  const branch = stored.branch === undefined ? defaults.branch : (stored.branch ?? undefined);
  return {
    segments: stored.segments,
    cwd: stored.cwd === undefined ? defaults.cwd : stored.cwd,
    session: stored.session ?? defaults.session,
    vendor: defaults.vendor,
    ...(stored.at === undefined ? {} : { at: stored.at }),
    ...(branch === undefined ? {} : { branch }),
  };
}

/** One transcript's commands, from the cache when the file has not changed since. */
async function fileCommands(
  file: TranscriptFile,
  cache: ReadonlyMap<string, CachedFile>
): Promise<{ entry: CachedFile; fromCache: boolean } | null> {
  let info;
  try {
    info = await fsp.stat(file.path);
  } catch {
    return null;
  }
  const cached = cache.get(file.path);
  if (cached !== undefined && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return { entry: cached, fromCache: true };
  return { entry: { size: info.size, mtimeMs: info.mtimeMs, ...(await commandsIn(file)) }, fromCache: false };
}

export interface CommandHistory {
  readonly runs: CommandRun[];
  /** Every folder a Codex session worked in, in the window, sorted. */
  readonly codexFolders: string[];
  /** Each time Claude Code used a skill in the window, by the name it used and where, each call once. */
  readonly skillUses: ReadonlyArray<{ readonly name: string; readonly cwd: string | null }>;
  /** Claude Code chats with a turn in the window (main transcripts only), by the folder each worked in. */
  readonly claudeChats: ReadonlyArray<{ readonly cwd: string | null }>;
  /** Claude Code's main-loop turns in the window, each reply once, by the folder its session worked in. */
  readonly claudeTurns: ReadonlyArray<{ readonly cwd: string | null }>;
  /** Transcripts parsed this time; the rest came from the cache. */
  readonly parsed: number;
  readonly files: number;
}

export interface CommandHistoryOptions {
  /** The cache file; `null` reads every transcript and keeps no cache. */
  readonly cachePath?: string | null;
  /** The most the cache file may hold; `MAX_CACHE_BYTES` unless a test sets less. */
  readonly maxCacheBytes?: number;
}

/**
 * Every command run since `since`, in transcript order, each call once (a resumed
 * session's copies dropped).
 */
export async function commandHistory(
  roots: TranscriptRoots,
  since: number,
  options: CommandHistoryOptions = {}
): Promise<CommandHistory> {
  const cachePath = options.cachePath === undefined ? historyCachePath() : options.cachePath;
  const cache = cachePath === null ? new Map<string, CachedFile>() : await readCache(cachePath);
  const files = await transcriptFiles(roots, since);
  const read: Array<{ entry: CachedFile; fromCache: boolean } | null> = [];
  for (let at = 0; at < files.length; at += PARALLEL_READS) {
    read.push(...(await Promise.all(files.slice(at, at + PARALLEL_READS).map((file) => fileCommands(file, cache)))));
  }

  const seen = new Set<string>();
  const runs: CommandRun[] = [];
  const next = new Map<string, CachedFile>();
  const codexFolders = new Set<string>();
  const skillUses: Array<{ name: string; cwd: string | null }> = [];
  const claudeChats: Array<{ cwd: string | null }> = [];
  const seenSkillUses = new Set<string>();
  const claudeTurns: Array<{ cwd: string | null }> = [];
  const seenTurns = new Set<string>();
  let parsed = 0;
  files.forEach((file, index) => {
    const found = read[index];
    if (found === null || found === undefined) return;
    if (!found.fromCache) parsed += 1;
    next.set(file.path, found.entry);
    for (const folder of found.entry.codexFolders) codexFolders.add(folder);
    for (const use of found.entry.skillUses) {
      if (use.at !== undefined && use.at < since) continue;
      if (use.id !== null) {
        if (seenSkillUses.has(use.id)) continue;
        seenSkillUses.add(use.id);
      }
      skillUses.push({ name: use.name, cwd: use.cwd });
    }
    let turned = false;
    for (const [at, id] of found.entry.turns) {
      if (at !== null && at < since) continue;
      if (id !== null) {
        if (seenTurns.has(id)) continue;
        seenTurns.add(id);
      }
      claudeTurns.push({ cwd: found.entry.turnCwd });
      turned = true;
    }
    if (turned) claudeChats.push({ cwd: found.entry.turnCwd });
    const defaults = found.entry.defaults;
    if (defaults === null) return;
    for (const stored of found.entry.runs) {
      if (stored.at !== undefined && stored.at < since) continue;
      if (stored.id !== null) {
        if (seen.has(stored.id)) continue;
        seen.add(stored.id);
      }
      runs.push(fullRun(stored, defaults));
    }
  });

  // OpenCode keeps its sessions in a database, not transcript files: read each scan, not cached.
  if (roots.opencodeDb !== undefined) {
    const openCode = await readOpenCodeHistory(roots.opencodeDb, since, roots.opencodeServers ?? [], {
      folders: roots.opencodeFolders ?? [],
    });
    for (const call of openCode.calls) {
      if (call.kind !== 'command' || (call.at !== undefined && call.at < since)) continue;
      if (call.id !== null) {
        if (seen.has(call.id)) continue;
        seen.add(call.id);
      }
      const segments = commandSegments(call.command, call.cwd);
      if (segments.length === 0) continue;
      runs.push({ segments, cwd: call.cwd, session: call.session, vendor: 'opencode', ...(call.at === undefined ? {} : { at: call.at }) });
    }
    for (const use of openCode.skillUses) {
      if (use.at !== undefined && use.at < since) continue;
      if (use.id !== null) {
        if (seenSkillUses.has(use.id)) continue;
        seenSkillUses.add(use.id);
      }
      skillUses.push({ name: use.name, cwd: use.cwd });
    }
  }

  if (cachePath !== null) {
    const kept = withinCap(next, options.maxCacheBytes ?? MAX_CACHE_BYTES);
    const changed = parsed > 0 || kept.size !== cache.size || [...kept.keys()].some((path) => !cache.has(path));
    if (changed) {
      try {
        await writeCache(cachePath, kept);
      } catch {
        // The cache only saves time: a scan that cannot write it is as right, only slower next time.
      }
    }
  }
  return { runs, codexFolders: [...codexFolders].sort(), skillUses, claudeTurns, claudeChats, parsed, files: files.length };
}
