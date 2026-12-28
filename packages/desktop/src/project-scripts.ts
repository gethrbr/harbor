// The Scripts tab on the Threads page: the scripts a chat's folder defines, run
// from the app with their output streamed to the page.
//
// What is listed: package.json "scripts" (run with the package manager its
// lockfile names), the scripts of every workspace package in a monorepo (npm,
// yarn and bun "workspaces", pnpm-workspace.yaml, else packages/*), each run in
// its own package's folder, and a Makefile's plain targets. What runs is only ever one of
// those, by name: the page sends a name, never a command line. Each run starts
// without a shell, in its own process group, with the package manager found by
// absolute path on the PATH the app runs with, so Stop can end the script and
// anything it started (a dev server's children too). Runs are kept per folder,
// not per chat, and all of them stop when the app quits.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import { binaryOnPath } from './thread-runs.js';

/** Where a script comes from: package.json's "scripts", or a Makefile target. */
export type ScriptSource = 'package' | 'make';

/** The package managers a lockfile can name. */
export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

/** One script the folder defines. */
export interface ProjectScript {
  name: string;
  source: ScriptSource;
  /** The package's folder from the chat's folder, forward slashes; '' for the folder itself. */
  where: string;
  /** The package's "name"; null for a Makefile target or a package.json with no name. */
  pkg: string | null;
  /** What it runs, for the row's second line: the package.json value, or empty for a Make target. */
  command: string;
}

/** How a run stands. */
export type ScriptRunState = 'running' | 'exited' | 'stopped' | 'failed';

/** One run of a script, as the page shows it. */
export interface ScriptRun {
  runId: string;
  folder: string;
  name: string;
  source: ScriptSource;
  /** The package folder it ran in, from `folder`; '' for the folder itself. */
  where: string;
  /** The command line it ran, for the row: `pnpm run dev`. */
  commandLine: string;
  state: ScriptRunState;
  /** Epoch milliseconds. */
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  signal: string | null;
  /** Why it could not start, in plain words; null when it started. */
  error: string | null;
  /** The last `MAX_LINES` lines of its output, colour codes taken out. */
  lines: string[];
  /** Lines dropped from the front to keep `lines` under the cap. */
  dropped: number;
  /** Local addresses it printed (a dev server's), first seen first. */
  urls: string[];
}

/** The folder's scripts and its runs, or why they could not be read. */
export type ScriptsListReply =
  | { ok: true; folder: string; manager: PackageManager | null; scripts: ProjectScript[]; runs: ScriptRun[] }
  | { ok: false; error: string };

/** How a Run or a Stop ended. */
export type ScriptRunReply = { ok: true; run: ScriptRun } | { ok: false; error: string };
export type ScriptStopReply = { ok: boolean; error?: string };

/** What the page hears about runs, in any folder. */
export type ScriptEvent =
  | { kind: 'start'; run: ScriptRun }
  | { kind: 'output'; runId: string; folder: string; lines: string[]; urls: string[] }
  | {
      kind: 'end';
      runId: string;
      folder: string;
      state: ScriptRunState;
      endedAt: number;
      exitCode: number | null;
      signal: string | null;
    };

/** The most output lines kept per run. */
export const MAX_LINES = 5_000;
/** How long a stopped script gets on SIGTERM before SIGKILL. */
export const KILL_GRACE_MS = 3_000;
/** Output reaches the page in batches this often at most. */
const FLUSH_MS = 50;
/** One line longer than this is cut: a minified bundle printed whole would flood the page. */
const MAX_LINE_CHARS = 4_000;
/** The most addresses kept per run. */
const MAX_URLS = 5;

/** Colour and cursor codes (CSI and OSC) a terminal would act on. */
// eslint-disable-next-line no-control-regex -- matching the escape byte is the point
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

/** Output as plain text: colour codes out, and a line a spinner redrew with `\r` kept as it ended. */
export function plainLine(raw: string): string {
  const clean = raw.replace(ANSI, '');
  const redrawn = clean.split('\r').filter((part) => part !== '');
  const last = redrawn.length === 0 ? '' : redrawn[redrawn.length - 1];
  return last.length > MAX_LINE_CHARS ? `${last.slice(0, MAX_LINE_CHARS)}...` : last;
}

/** A local address a dev server printed: http(s)://localhost, 127.0.0.1, 0.0.0.0 or [::1], with a port. */
const LOCAL_URL = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}(?:\/[^\s"'<>)\]]*)?/g;

/** The local addresses in a line; 0.0.0.0 is written as localhost, the address a browser can open. */
export function localUrls(line: string): string[] {
  return (line.match(LOCAL_URL) ?? []).map((url) => url.replace('://0.0.0.0:', '://localhost:').replace(/[.,;:]+$/, ''));
}

/** Whether a page may ask the app to open this address: only a local one, as `localUrls` finds them. */
export function isLocalUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) &&
      parsed.port !== '' &&
      parsed.username === '' &&
      parsed.password === ''
    );
  } catch {
    return false;
  }
}

/** The package manager the folder uses, by its lockfile, then package.json's "packageManager". */
export async function detectManager(folder: string, packageManagerField: unknown): Promise<PackageManager> {
  const locks: [string, PackageManager][] = [
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lockb', 'bun'],
    ['bun.lock', 'bun'],
    ['package-lock.json', 'npm'],
    ['npm-shrinkwrap.json', 'npm'],
  ];
  for (const [file, manager] of locks) {
    if (await isFile(join(folder, file))) return manager;
  }
  if (typeof packageManagerField === 'string') {
    const named = packageManagerField.split('@')[0];
    if (named === 'pnpm' || named === 'yarn' || named === 'bun' || named === 'npm') return named;
  }
  return 'npm';
}

/**
 * A Makefile's targets a person would run: `name:` at the start of a line. Pattern
 * rules (`%.o:`), special targets (`.PHONY:`), variable assignments (`X := 1`) and
 * file-looking targets with a slash are left out; each name once, in file order.
 */
export function makeTargets(text: string): string[] {
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*:(?![:=])/.exec(line);
    if (match && !line.startsWith('\t')) seen.add(match[1]);
  }
  return [...seen];
}

const MAKEFILES = ['GNUmakefile', 'makefile', 'Makefile'];

/** Workspace packages listed at most: a bigger monorepo lists its first 100. */
export const MAX_PACKAGES = 100;

/** The workspace globs pnpm-workspace.yaml lists under `packages:`. */
export function pnpmWorkspaceGlobs(text: string): string[] {
  const out: string[] = [];
  let inList = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^packages\s*:/.test(line)) {
      inList = true;
      continue;
    }
    if (!inList) continue;
    const item = /^\s+-\s*(['"]?)([^'"#]+?)\1\s*(?:#.*)?$/.exec(line);
    if (item) out.push(item[2]);
    else if (line.trim() !== '' && !line.trim().startsWith('#') && !/^\s/.test(line)) break;
  }
  return out;
}

/** package.json's "workspaces": a list, or `{ packages: [...] }` as yarn writes it. */
function packageWorkspaceGlobs(field: unknown): string[] {
  const list: unknown[] = Array.isArray(field)
    ? field
    : typeof field === 'object' && field !== null && Array.isArray((field as { packages?: unknown }).packages)
      ? (field as { packages: unknown[] }).packages
      : [];
  return list.filter((each): each is string => typeof each === 'string');
}

/** The folders a glob names, from `folder`: `pkgs/*`, `pkgs/**` (three levels down), or a plain path. */
async function expandGlob(folder: string, glob: string): Promise<string[]> {
  const clean = glob.replace(/^\.\//, '').replace(/\/+$/, '');
  if (clean === '' || clean.startsWith('/') || clean.split('/').includes('..')) return [];
  const star = clean.indexOf('*');
  if (star === -1) return [clean];
  const prefix = clean.slice(0, Math.max(0, clean.lastIndexOf('/', star)));
  const deep = clean.includes('**');
  const out: string[] = [];
  const walk = async (rel: string, depth: number): Promise<void> => {
    let names: string[];
    try {
      names = (await readdir(join(folder, rel), { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.'))
        .map((entry) => entry.name);
    } catch {
      return;
    }
    for (const name of names) {
      const child = rel === '' ? name : `${rel}/${name}`;
      out.push(child);
      if (deep && depth < 3) await walk(child, depth + 1);
    }
  };
  await walk(prefix, 1);
  return out;
}

/**
 * A monorepo's workspace package folders, from `folder`: its own config (npm, yarn and
 * bun "workspaces", or pnpm-workspace.yaml), else every packages/<name>. Only folders
 * with a package.json, sorted, at most {@link MAX_PACKAGES}.
 */
export async function workspaceFolders(folder: string, rootFields: Record<string, unknown> | null): Promise<string[]> {
  let globs = packageWorkspaceGlobs(rootFields?.['workspaces']);
  if (globs.length === 0) {
    const pnpm = await readText(join(folder, 'pnpm-workspace.yaml'));
    if (pnpm !== null) globs = pnpmWorkspaceGlobs(pnpm);
  }
  if (globs.length === 0) globs = ['packages/*'];
  const exclude = new Set<string>();
  for (const glob of globs.filter((each) => each.startsWith('!'))) {
    for (const dir of await expandGlob(folder, glob.slice(1))) exclude.add(dir);
  }
  const found = new Set<string>();
  for (const glob of globs.filter((each) => !each.startsWith('!'))) {
    for (const dir of await expandGlob(folder, glob)) {
      if (dir !== '' && !exclude.has(dir) && (await isFile(join(folder, dir, 'package.json')))) found.add(dir);
    }
  }
  return [...found].sort().slice(0, MAX_PACKAGES);
}

/** A package.json's fields; `ok: false` when it is not valid JSON; null when there is none. */
async function readPackage(path: string): Promise<{ ok: true; fields: Record<string, unknown> } | { ok: false } | null> {
  const text = await readText(path);
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return { ok: true, fields: typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {} };
  } catch {
    return { ok: false };
  }
}

/** A package.json's "scripts", as the listed scripts of the package at `where`. */
function packageScripts(fields: Record<string, unknown>, where: string): ProjectScript[] {
  const listed = fields['scripts'];
  if (typeof listed !== 'object' || listed === null) return [];
  const pkg = typeof fields['name'] === 'string' && fields['name'] !== '' ? fields['name'] : null;
  const out: ProjectScript[] = [];
  for (const [name, command] of Object.entries(listed as Record<string, unknown>)) {
    if (typeof command === 'string' && name !== '' && !name.startsWith('-')) {
      out.push({ name, source: 'package', where, pkg, command });
    }
  }
  return out;
}

/** The folder's scripts, its package manager, or why the folder cannot be read. */
export async function readProjectScripts(
  folder: unknown
): Promise<{ ok: true; manager: PackageManager | null; scripts: ProjectScript[] } | { ok: false; error: string }> {
  if (typeof folder !== 'string' || folder === '' || !isAbsolute(folder)) {
    return { ok: false, error: 'Harbor needs the full path of the chat\'s folder to list its scripts.' };
  }
  try {
    if (!(await stat(folder)).isDirectory()) return { ok: false, error: `${folder} is not a folder.` };
  } catch {
    return { ok: false, error: `${folder} is not there any more.` };
  }
  const scripts: ProjectScript[] = [];
  let manager: PackageManager | null = null;
  const root = await readPackage(join(folder, 'package.json'));
  if (root !== null && !root.ok) {
    return { ok: false, error: 'package.json in this folder is not valid JSON, so its scripts cannot be read.' };
  }
  if (root !== null) {
    scripts.push(...packageScripts(root.fields, ''));
    manager = await detectManager(folder, root.fields['packageManager']);
  }
  // Every workspace package's scripts after the folder's own, packages in folder order.
  for (const where of await workspaceFolders(folder, root?.ok ? root.fields : null)) {
    const read = await readPackage(join(folder, where, 'package.json'));
    if (read?.ok) scripts.push(...packageScripts(read.fields, where));
  }
  if (manager === null && scripts.length > 0) manager = await detectManager(folder, undefined);
  for (const file of MAKEFILES) {
    const text = await readText(join(folder, file));
    if (text === null) continue;
    for (const name of makeTargets(text)) scripts.push({ name, source: 'make', where: '', pkg: null, command: '' });
    break;
  }
  return { ok: true, manager, scripts };
}

interface Run {
  info: ScriptRun;
  child: ChildProcess | null;
  /** The start of a line not ended yet, per stream. */
  partial: { out: string; err: string };
  pending: string[];
  pendingUrls: string[];
  flushTimer: NodeJS.Timeout | null;
  killTimer: NodeJS.Timeout | null;
  stopping: boolean;
  exited: Promise<void>;
}

export interface ProjectScriptsOptions {
  /** The environment scripts run with: the app's, with the PATH it found. */
  env: NodeJS.ProcessEnv;
  /** Where events go: the page, whichever one is open. */
  emit: (event: ScriptEvent) => void;
  killGraceMs?: number;
  platform?: NodeJS.Platform;
}

/** The runs of every folder's scripts while the app is open. */
export class ProjectScripts {
  private readonly runs = new Map<string, Run>();
  private readonly killGraceMs: number;
  private readonly platform: NodeJS.Platform;

  constructor(private readonly options: ProjectScriptsOptions) {
    this.killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
    this.platform = options.platform ?? process.platform;
  }

  /** The folder's scripts and the runs in it, newest last. */
  async list(request: unknown): Promise<ScriptsListReply> {
    const folder = folderOf(request);
    const read = await readProjectScripts(folder);
    if (!read.ok) return read;
    const runs = [...this.runs.values()].filter((run) => run.info.folder === folder).map((run) => snapshot(run.info));
    return { ok: true, folder: folder as string, manager: read.manager, scripts: read.scripts, runs };
  }

  /** Run one listed script by name. One run of the same script in a folder at a time. */
  async run(request: unknown): Promise<ScriptRunReply> {
    const fields = typeof request === 'object' && request !== null ? (request as Record<string, unknown>) : {};
    const folder = fields['folder'];
    const name = fields['name'];
    const source = fields['source'];
    // The package the script is in: '' (or absent, from a page before workspaces) is the folder itself.
    const where = typeof fields['where'] === 'string' ? fields['where'] : '';
    if (typeof name !== 'string' || (source !== 'package' && source !== 'make')) {
      return { ok: false, error: 'Pick a script from the list to run.' };
    }
    const read = await readProjectScripts(folder);
    if (!read.ok) return read;
    // Only a listed script runs, so `where` is never a folder the page made up.
    const script = read.scripts.find((each) => each.name === name && each.source === source && each.where === where);
    if (!script) return { ok: false, error: `${name} is not a script in this folder any more. Refresh the list.` };
    const root = folder as string;
    const same = (info: ScriptRun): boolean =>
      info.folder === root && info.name === name && info.source === source && info.where === where;
    for (const run of this.runs.values()) {
      if (same(run.info) && run.info.state === 'running') {
        return { ok: false, error: `${name} is already running here. Stop it first.` };
      }
    }
    const tool = source === 'make' ? 'make' : (read.manager ?? 'npm');
    const args = source === 'make' ? [name] : ['run', name];
    // A workspace package's script runs in its own folder, as `cd <pkg> && <manager> run <name>`
    // does: npm, pnpm, yarn and bun each run the nearest package.json's script there, with the
    // monorepo's lockfile and node_modules found above it.
    const cwd = where === '' ? root : join(root, where);
    const commandLine = `${where === '' ? '' : `cd ${where} && `}${[tool, ...args].join(' ')}`;
    // A run of the same script before this one is replaced by it.
    for (const [runId, run] of this.runs) {
      if (same(run.info)) this.runs.delete(runId);
    }
    const info: ScriptRun = {
      runId: randomUUID(),
      folder: root,
      name,
      source,
      where,
      commandLine,
      state: 'running',
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      signal: null,
      error: null,
      lines: [],
      dropped: 0,
      urls: [],
    };
    const binary = binaryOnPath(tool, this.options.env, this.platform);
    if (binary === null) {
      info.state = 'failed';
      info.endedAt = info.startedAt;
      info.error = `${tool} is not on the PATH Harbor runs with, so ${name} cannot run. Install ${tool}, or run it in a terminal.`;
      this.runs.set(info.runId, blankRun(info));
      this.options.emit({ kind: 'start', run: snapshot(info) });
      return { ok: true, run: snapshot(info) };
    }
    let child: ChildProcess;
    try {
      child = spawn(binary, args, {
        cwd,
        env: this.options.env,
        // Its own process group: Stop ends the script and everything it started.
        detached: this.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      return { ok: false, error: `${name} could not start: ${err instanceof Error ? err.message : String(err)}` };
    }
    let markExited: () => void = () => undefined;
    const run: Run = {
      info,
      child,
      partial: { out: '', err: '' },
      pending: [],
      pendingUrls: [],
      flushTimer: null,
      killTimer: null,
      stopping: false,
      exited: new Promise<void>((resolve) => {
        markExited = resolve;
      }),
    };
    this.runs.set(info.runId, run);
    this.options.emit({ kind: 'start', run: snapshot(info) });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.take(run, 'out', chunk));
    child.stderr?.on('data', (chunk: string) => this.take(run, 'err', chunk));
    child.on('error', (err) => {
      if (info.state !== 'running') return;
      info.error = `${name} could not start: ${err.message}`;
      this.close(run, 'failed', null, null);
      markExited();
    });
    child.on('close', (code, signal) => {
      if (info.state === 'running') this.close(run, run.stopping ? 'stopped' : code === 0 ? 'exited' : 'failed', code, signal);
      markExited();
    });
    return { ok: true, run: snapshot(info) };
  }

  /** Stop a run: SIGTERM to its whole group, then SIGKILL after the grace. */
  stop(runId: unknown): ScriptStopReply {
    const run = typeof runId === 'string' ? this.runs.get(runId) : undefined;
    if (!run) return { ok: false, error: 'That run is not here any more.' };
    if (run.info.state !== 'running' || run.child === null) return { ok: true };
    this.kill(run);
    return { ok: true };
  }

  /** Take a finished run off the list. */
  clear(runId: unknown): ScriptStopReply {
    const run = typeof runId === 'string' ? this.runs.get(runId) : undefined;
    if (!run) return { ok: true };
    if (run.info.state === 'running') return { ok: false, error: 'Stop it before taking it off the list.' };
    this.runs.delete(run.info.runId);
    return { ok: true };
  }

  /** Whether any script still runs. */
  hasRunning(): boolean {
    return [...this.runs.values()].some((run) => run.info.state === 'running');
  }

  /** Stop every run (the app is quitting) and wait until each has exited, SIGKILL included. */
  async stopAll(): Promise<void> {
    const running = [...this.runs.values()].filter((run) => run.info.state === 'running');
    if (running.length === 0) return;
    for (const run of running) this.kill(run);
    // Bound shutdown so a detached grandchild holding stdout/stderr open can never hang app quit.
    let deadline: ReturnType<typeof setTimeout> | null = null;
    const capped = new Promise<void>((resolve) => {
      deadline = setTimeout(resolve, this.killGraceMs + 1_500);
      deadline.unref();
    });
    await Promise.race([Promise.all(running.map((run) => run.exited)).then(() => undefined), capped]);
    if (deadline !== null) clearTimeout(deadline);
    for (const run of running) {
      if (run.info.state !== 'running') continue;
      this.signal(run, 'SIGKILL');
      run.child?.stdout?.destroy();
      run.child?.stderr?.destroy();
      this.close(run, 'stopped', null, 'SIGKILL');
    }
  }

  private kill(run: Run): void {
    if (run.stopping || run.child === null) return;
    run.stopping = true;
    this.signal(run, 'SIGTERM');
    run.killTimer = setTimeout(() => this.signal(run, 'SIGKILL'), this.killGraceMs);
    run.killTimer.unref();
  }

  /** A signal to the run's whole group; its own process alone where there are no groups. */
  private signal(run: Run, signal: NodeJS.Signals): void {
    const pid = run.child?.pid;
    if (pid === undefined) return;
    try {
      if (this.platform === 'win32') run.child?.kill(signal);
      else process.kill(-pid, signal);
    } catch {
      // The group is gone already.
    }
  }

  private take(run: Run, stream: 'out' | 'err', chunk: string): void {
    const text = run.partial[stream] + chunk;
    const parts = text.split('\n');
    run.partial[stream] = parts.pop() ?? '';
    for (const part of parts) this.add(run, part);
    // A line that never ends (a progress bar) still shows, once it is long.
    if (run.partial[stream].length > MAX_LINE_CHARS) {
      this.add(run, run.partial[stream]);
      run.partial[stream] = '';
    }
    this.schedule(run);
  }

  private add(run: Run, raw: string): void {
    const line = plainLine(raw);
    run.info.lines.push(line);
    if (run.info.lines.length > MAX_LINES) {
      const extra = run.info.lines.length - MAX_LINES;
      run.info.lines.splice(0, extra);
      run.info.dropped += extra;
    }
    run.pending.push(line);
    if (run.pending.length > MAX_LINES) run.pending.splice(0, run.pending.length - MAX_LINES);
    for (const url of localUrls(line)) {
      if (run.info.urls.length < MAX_URLS && !run.info.urls.includes(url)) {
        run.info.urls.push(url);
        run.pendingUrls.push(url);
      }
    }
  }

  private schedule(run: Run): void {
    if (run.flushTimer !== null) return;
    run.flushTimer = setTimeout(() => this.flush(run), FLUSH_MS);
  }

  private flush(run: Run): void {
    if (run.flushTimer !== null) clearTimeout(run.flushTimer);
    run.flushTimer = null;
    if (run.pending.length === 0 && run.pendingUrls.length === 0) return;
    const lines = run.pending;
    const urls = run.pendingUrls;
    run.pending = [];
    run.pendingUrls = [];
    this.options.emit({ kind: 'output', runId: run.info.runId, folder: run.info.folder, lines, urls });
  }

  private close(run: Run, state: ScriptRunState, code: number | null, signal: NodeJS.Signals | null): void {
    for (const stream of ['out', 'err'] as const) {
      if (run.partial[stream] !== '') this.add(run, run.partial[stream]);
      run.partial[stream] = '';
    }
    this.flush(run);
    if (run.killTimer !== null) clearTimeout(run.killTimer);
    // The group may outlive its first process (a server a script left behind): a Stop ends it all.
    if (run.stopping) this.signal(run, 'SIGKILL');
    run.info.state = state;
    run.info.endedAt = Date.now();
    run.info.exitCode = code;
    run.info.signal = signal;
    this.options.emit({
      kind: 'end',
      runId: run.info.runId,
      folder: run.info.folder,
      state,
      endedAt: run.info.endedAt,
      exitCode: code,
      signal,
    });
  }
}

function blankRun(info: ScriptRun): Run {
  return {
    info,
    child: null,
    partial: { out: '', err: '' },
    pending: [],
    pendingUrls: [],
    flushTimer: null,
    killTimer: null,
    stopping: false,
    exited: Promise.resolve(),
  };
}

/** A copy the caller may keep: the run's lines keep growing. */
function snapshot(info: ScriptRun): ScriptRun {
  return { ...info, lines: [...info.lines], urls: [...info.urls] };
}

function folderOf(request: unknown): unknown {
  return typeof request === 'object' && request !== null ? (request as { folder?: unknown }).folder : undefined;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function readText(path: string): Promise<string | null> {
  try {
    if (!(await stat(path)).isFile()) return null;
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}
