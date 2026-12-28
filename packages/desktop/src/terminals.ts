// The terminal drawer on the Threads page: a real shell per chat, in the chat's
// folder, run as the person with their login shell and their environment.
//
// Each shell runs in a pseudo-terminal (node-pty), so programs see a terminal:
// colours, line editing, `vim`, `top`. The page draws it with xterm.js and sends
// keys back. Shells are kept per chat and pane (a split has two) while the app
// runs, so switching chats and back finds the same shell with its recent output,
// and every one is ended (SIGHUP, as closing a terminal window does) when the app
// quits. node-pty is loaded on the first open, so an app where it cannot load
// still starts, and only the drawer says why.

import { chmodSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

/** The parts of node-pty this module uses. */
export interface PtyProcess {
  readonly pid: number;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

export interface PtyModule {
  spawn(
    file: string,
    args: string[],
    options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }
  ): PtyProcess;
}

/** What the page asks for: the chat's shell in one pane (0, or 1 for the split's right side). */
export interface TerminalOpenRequest {
  threadId: string;
  pane: number;
  cwd: string;
  cols: number;
  rows: number;
  /** Start a new shell even when one ended in this pane. */
  fresh?: boolean;
}

/** A shell as the page sees it. `replay` is its recent output, for a pane drawn again. */
export interface TerminalSession {
  id: string;
  threadId: string;
  pane: number;
  cwd: string;
  /** The shell's program, for the drawer's label: `zsh`. */
  shell: string;
  replay: string;
  /** Null while it runs. */
  exitCode: number | null;
}

export type TerminalOpenReply = { ok: true; session: TerminalSession } | { ok: false; error: string };
export type TerminalCloseReply = { ok: boolean };

/** What the page hears: a shell's output, and its end. */
export type TerminalEvent =
  | { kind: 'data'; id: string; data: string }
  | { kind: 'exit'; id: string; exitCode: number; signal: number | null };

/** Output kept per shell for a pane drawn again (characters, newest kept). */
export const REPLAY_CHARS = 256_000;
/** The most shells at once, across every chat. */
export const MAX_SESSIONS = 24;
/** Output reaches the page in batches this often at most. */
const FLUSH_MS = 8;
const MIN_COLS = 2;
const MIN_ROWS = 1;
const MAX_COLS = 1_000;
const MAX_ROWS = 500;

interface Live {
  session: TerminalSession;
  pty: PtyProcess | null;
  pending: string;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface TerminalsOptions {
  /** The environment the app runs agents with (the person's PATH). */
  env: NodeJS.ProcessEnv;
  emit: (event: TerminalEvent) => void;
  /** Loads node-pty; a test can hand in its own. */
  load?: () => Promise<PtyModule>;
  /** The shell and its arguments; by default the person's login shell. */
  shell?: { file: string; args: string[] };
  platform?: NodeJS.Platform;
}

const keyOf = (threadId: string, pane: number): string => `${threadId}\u0000${pane}`;

const clampSize = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The person's own shell, started as a login shell (`-l`), as Terminal.app does,
 * so their profile sets PATH, aliases and prompt. Windows: PowerShell.
 */
export function loginShell(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  account: () => string | null = () => {
    try {
      return userInfo().shell;
    } catch {
      return null;
    }
  }
): { file: string; args: string[] } {
  if (platform === 'win32') return { file: env['COMSPEC'] && /powershell|pwsh/i.test(env['COMSPEC']) ? env['COMSPEC'] : 'powershell.exe', args: ['-NoLogo'] };
  const candidates = [env['SHELL'], account(), platform === 'darwin' ? '/bin/zsh' : '/bin/bash', '/bin/sh'];
  for (const candidate of candidates) {
    if (candidate && isAbsolute(candidate) && isFile(candidate)) return { file: candidate, args: ['-l'] };
  }
  return { file: '/bin/sh', args: ['-l'] };
}

/**
 * The shell's environment: the app's (the person's PATH), as a terminal sets it.
 * The app's NO_COLOR (for its own CLI calls) and Electron's own variables stay out.
 */
export function terminalEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (name === 'NO_COLOR' || name.startsWith('ELECTRON_') || name === 'CHROME_DESKTOP') continue;
    out[name] = value;
  }
  out['TERM'] = 'xterm-256color';
  out['COLORTERM'] = 'truecolor';
  out['TERM_PROGRAM'] = 'Harbor';
  // An app opened from the Dock has no locale; a shell without one mangles
  // anything past ASCII.
  if (!out['LANG'] && !out['LC_ALL'] && !out['LC_CTYPE']) out['LANG'] = 'en_US.UTF-8';
  return out;
}

/**
 * node-pty's spawn-helper (macOS, Linux) must be executable. Its npm package
 * ships it without the bit (node-pty 1.1.0), and npm here runs no install
 * scripts, so the first open sets it where it can. In the packaged app it sits
 * in app.asar.unpacked, made executable at build time (scripts/build.mjs).
 */
export function ensureSpawnHelper(packageDir: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): void {
  if (platform === 'win32') return;
  const base = packageDir.replace('app.asar', 'app.asar.unpacked');
  for (const helper of [join(base, 'prebuilds', `${platform}-${arch}`, 'spawn-helper'), join(base, 'build', 'Release', 'spawn-helper')]) {
    try {
      const mode = statSync(helper).mode;
      if ((mode & 0o111) === 0) chmodSync(helper, 0o755);
    } catch {
      // Not there, or not ours to change: node-pty says so when it spawns.
    }
  }
}

async function loadNodePty(): Promise<PtyModule> {
  // The bundle is CommonJS; vitest gives a module its __filename too.
  const require = createRequire(__filename);
  ensureSpawnHelper(dirname(require.resolve('node-pty/package.json')));
  const loaded = (await import('node-pty')) as unknown as PtyModule & { default?: PtyModule };
  return typeof loaded.spawn === 'function' ? loaded : (loaded.default as PtyModule);
}

/** The shells the drawer opened, per chat and pane. */
export class Terminals {
  private readonly byKey = new Map<string, Live>();
  private readonly byId = new Map<string, Live>();
  private module: Promise<PtyModule> | null = null;
  private seq = 0;
  private closed = false;

  constructor(private readonly options: TerminalsOptions) {}

  /** The chat's shell in that pane: the running one, or a new one. */
  async open(request: unknown): Promise<TerminalOpenReply> {
    if (this.closed) return { ok: false, error: 'Harbor is closing.' };
    const asked = parseOpen(request);
    if (typeof asked === 'string') return { ok: false, error: asked };
    const key = keyOf(asked.threadId, asked.pane);
    const kept = this.byKey.get(key);
    if (kept && (kept.pty !== null || !asked.fresh) && kept.session.cwd === asked.cwd) {
      if (kept.pty) {
        try {
          kept.pty.resize(asked.cols, asked.rows);
        } catch {
          // Shell exited before resize; its exit event follows.
        }
      }
      // Output still waiting to be sent goes out now, before the reply: the
      // replay holds it, so the page drops every event that came before it.
      this.flush(kept);
      return { ok: true, session: { ...kept.session } };
    }
    if (kept) this.drop(kept);
    if (!isDirectory(asked.cwd)) {
      return { ok: false, error: `The chat's folder is not on this computer any more: ${asked.cwd}` };
    }
    if (this.byKey.size >= MAX_SESSIONS) {
      return { ok: false, error: `${MAX_SESSIONS} terminals are open. Close one in another chat first.` };
    }
    let pty: PtyModule;
    try {
      this.module ??= (this.options.load ?? loadNodePty)();
      pty = await this.module;
    } catch (err) {
      this.module = null;
      return { ok: false, error: `The terminal could not start on this computer: ${err instanceof Error ? err.message : String(err)}` };
    }
    // Re-check state after async module load to prevent orphan shells on overlap or quit.
    if (this.closed) return { ok: false, error: 'Harbor is closing.' };
    const raced = this.byKey.get(key);
    if (raced && (raced.pty !== null || !asked.fresh) && raced.session.cwd === asked.cwd) {
      if (raced.pty) {
        try {
          raced.pty.resize(asked.cols, asked.rows);
        } catch {
          // Shell exited before resize.
        }
      }
      this.flush(raced);
      return { ok: true, session: { ...raced.session } };
    }
    if (raced) this.drop(raced);
    if (this.byKey.size >= MAX_SESSIONS) {
      return { ok: false, error: `${MAX_SESSIONS} terminals are open. Close one in another chat first.` };
    }
    const shell = this.options.shell ?? loginShell(this.options.env, this.options.platform);
    let proc: PtyProcess;
    try {
      proc = pty.spawn(shell.file, shell.args, {
        name: 'xterm-256color',
        cols: asked.cols,
        rows: asked.rows,
        cwd: asked.cwd,
        env: terminalEnv(this.options.env),
      });
    } catch (err) {
      return { ok: false, error: `${shell.file} could not start: ${err instanceof Error ? err.message : String(err)}` };
    }
    this.seq += 1;
    const live: Live = {
      session: {
        id: `term-${this.seq}-${proc.pid}`,
        threadId: asked.threadId,
        pane: asked.pane,
        cwd: asked.cwd,
        shell: shell.file.split(/[\\/]/).pop() ?? shell.file,
        replay: '',
        exitCode: null,
      },
      pty: proc,
      pending: '',
      timer: null,
    };
    this.byKey.set(key, live);
    this.byId.set(live.session.id, live);
    proc.onData((data) => this.output(live, data));
    proc.onExit(({ exitCode, signal }) => {
      this.flush(live);
      live.pty = null;
      live.session.exitCode = exitCode;
      if (this.byId.get(live.session.id) === live) {
        this.options.emit({ kind: 'exit', id: live.session.id, exitCode, signal: signal ? signal : null });
      }
    });
    return { ok: true, session: { ...live.session } };
  }

  /** Keys typed in the pane. */
  write(id: unknown, data: unknown): void {
    if (typeof id !== 'string' || typeof data !== 'string' || data.length > 1_000_000) return;
    try {
      this.byId.get(id)?.pty?.write(data);
    } catch {
      // Shell exited between keystroke IPC and write.
    }
  }

  /** The pane's new size, in characters. */
  resize(id: unknown, cols: unknown, rows: unknown): void {
    if (typeof id !== 'string') return;
    const live = this.byId.get(id);
    if (!live?.pty) return;
    try {
      live.pty.resize(clampSize(cols, MIN_COLS, MAX_COLS, 80), clampSize(rows, MIN_ROWS, MAX_ROWS, 24));
    } catch {
      // The shell ended between the two: its exit event says so.
    }
  }

  /** End a shell and forget it (the pane's close button). */
  close(id: unknown): TerminalCloseReply {
    if (typeof id !== 'string') return { ok: false };
    const live = this.byId.get(id);
    if (!live) return { ok: false };
    this.drop(live);
    return { ok: true };
  }

  /** How many shells are running. */
  count(): number {
    let running = 0;
    for (const live of this.byKey.values()) if (live.pty) running += 1;
    return running;
  }

  /** End every shell: the app is quitting. */
  closeAll(): void {
    this.closed = true;
    for (const live of new Set([...this.byKey.values(), ...this.byId.values()])) {
      this.drop(live);
    }
  }

  private drop(live: Live): void {
    if (live.timer) clearTimeout(live.timer);
    live.timer = null;
    this.byKey.delete(keyOf(live.session.threadId, live.session.pane));
    this.byId.delete(live.session.id);
    const proc = live.pty;
    live.pty = null;
    if (!proc) return;
    try {
      proc.kill(this.options.platform === 'win32' || process.platform === 'win32' ? undefined : 'SIGHUP');
    } catch {
      // Already gone.
    }
  }

  private output(live: Live, data: string): void {
    const replay = live.session.replay + data;
    live.session.replay = replay.length > REPLAY_CHARS ? replay.slice(replay.length - REPLAY_CHARS) : replay;
    live.pending += data;
    live.timer ??= setTimeout(() => this.flush(live), FLUSH_MS);
  }

  private flush(live: Live): void {
    if (live.timer) clearTimeout(live.timer);
    live.timer = null;
    if (live.pending === '') return;
    const data = live.pending;
    live.pending = '';
    if (this.byId.get(live.session.id) === live) this.options.emit({ kind: 'data', id: live.session.id, data });
  }
}

/** The page's request checked, or why it was refused. */
function parseOpen(request: unknown): (Required<Omit<TerminalOpenRequest, 'fresh'>> & { fresh: boolean }) | string {
  if (typeof request !== 'object' || request === null) return 'Open a terminal from a chat.';
  const { threadId, pane, cwd, cols, rows, fresh } = request as Record<string, unknown>;
  if (typeof threadId !== 'string' || threadId === '' || threadId.length > 300) return 'Open a terminal from a chat.';
  if (pane !== 0 && pane !== 1) return 'A chat has two terminals at most.';
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return 'This chat has no folder to open a terminal in.';
  return {
    threadId,
    pane,
    cwd,
    cols: clampSize(cols, MIN_COLS, MAX_COLS, 80),
    rows: clampSize(rows, MIN_ROWS, MAX_ROWS, 24),
    fresh: fresh === true,
  };
}
