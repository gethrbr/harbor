// What the box under a chat offers as you type, read from this computer.
//
// `@` lists the files in the chat's folder: `git ls-files` (tracked, plus untracked
// files git does not ignore), without a shell, with GIT_OPTIONAL_LOCKS=0 so it never
// rewrites the index, stopped after 5 seconds and capped.
//
// `/` lists Claude Code's own custom commands: the Markdown files in the project's
// `.claude/commands` and in `~/.claude/commands` (one folder deep, named
// `folder:name` as Claude Code names them). Read only: Harbor never writes there.

import { spawn } from 'node:child_process';
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

/** The most files `@` offers. */
export const MAX_FILES = 5_000;
/** How long `git ls-files` may take. */
const FILES_TIMEOUT_MS = 5_000;
/** The most `git ls-files` output read, in bytes. */
const FILES_MAX_BYTES = 4 * 1024 * 1024;
/** The most commands listed from one folder. */
const MAX_COMMANDS = 200;
/** The most of a command file read for its description, in bytes. */
const COMMAND_HEAD_BYTES = 2_048;
/** The longest description shown. */
const MAX_DESCRIPTION = 120;

export type ThreadFilesReply =
  | { ok: true; state: 'repo'; files: string[]; capped: boolean }
  | { ok: true; state: 'not-a-repo' }
  | { ok: false; error: string };

/** One custom command: its name as typed after `/`, where it came from, and its first line. */
export interface AgentCommand {
  name: string;
  scope: 'project' | 'user';
  description: string;
}

export type AgentCommandsReply = { ok: true; commands: AgentCommand[] } | { ok: false; error: string };

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** The folder a request names, when it is a full path to a folder that exists. */
async function folderOf(request: unknown): Promise<string | null> {
  const cwd = typeof request === 'object' && request !== null ? (request as { cwd?: unknown }).cwd : undefined;
  if (typeof cwd !== 'string' || cwd === '' || !isAbsolute(cwd)) return null;
  return (await isDirectory(cwd)) ? cwd : null;
}

/** `git ls-files -z` output as paths: NUL-separated, empty pieces dropped, at most `max`. */
export function splitFileList(output: string, max: number = MAX_FILES): { files: string[]; capped: boolean } {
  const all = output.split('\0').filter((path) => path !== '');
  return { files: all.slice(0, max), capped: all.length > max };
}

/** Runs git in `cwd`: its stdout (cut at the byte cap), or null when it failed or timed out. */
function gitOut(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn('git', ['-C', cwd, ...args], {
      env: { ...env, GIT_OPTIONAL_LOCKS: '0' },
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let out = '';
    let bytes = 0;
    let settled = false;
    const done = (value: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(null);
    }, FILES_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (bytes >= FILES_MAX_BYTES) return;
      bytes += Buffer.byteLength(chunk);
      out += chunk;
      // Enough read: the list is capped anyway.
      if (bytes >= FILES_MAX_BYTES) child.kill('SIGTERM');
    });
    child.on('error', () => done(null));
    child.on('close', (code) => done(code === 0 || bytes >= FILES_MAX_BYTES ? out : null));
  });
}

/** The files in a chat's folder for `@`: tracked and untracked-but-not-ignored, from the folder down. */
export async function readThreadFiles(request: unknown, env: NodeJS.ProcessEnv): Promise<ThreadFilesReply> {
  const cwd = await folderOf(request);
  if (cwd === null) return { ok: false, error: 'Harbor could not list the files: the chat\'s folder is not on this computer.' };
  const inside = await gitOut(cwd, ['rev-parse', '--is-inside-work-tree'], env);
  if (inside === null || inside.trim() !== 'true') return { ok: true, state: 'not-a-repo' };
  const out = await gitOut(cwd, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], env);
  if (out === null) return { ok: false, error: 'Harbor could not list the files: git did not answer in time.' };
  // A file cut off at the byte cap is not a whole path: it goes.
  const whole = out.length > 0 && !out.endsWith('\0') ? out.slice(0, out.lastIndexOf('\0') + 1) : out;
  const { files, capped } = splitFileList(whole);
  return { ok: true, state: 'repo', files: [...new Set(files)], capped: capped || whole !== out };
}

/** A command's first line: the frontmatter's `description`, else its first line of words. */
export function commandDescription(head: string): string {
  let body = head;
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(head);
  if (front) {
    const line = /^description:\s*(.+)$/m.exec(front[1] ?? '');
    const said = line?.[1]?.trim().replace(/^(['"])(.*)\1$/, '$2') ?? '';
    if (said !== '') return said.slice(0, MAX_DESCRIPTION);
    body = head.slice(front[0].length);
  }
  const first = body
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find((line) => line !== '');
  return (first ?? '').slice(0, MAX_DESCRIPTION);
}

/** A command name Harbor offers: letters, digits, `-`, `_` and `.`, as one word. */
const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

async function readHead(path: string): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(COMMAND_HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, COMMAND_HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/** The commands in one `commands` folder, and in each folder one level under it. */
export async function readCommandFolder(dir: string, scope: AgentCommand['scope']): Promise<AgentCommand[]> {
  const found: AgentCommand[] = [];
  const visit = async (folder: string, prefix: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (found.length >= MAX_COMMANDS) return;
      if (entry.isDirectory() && depth === 0 && COMMAND_NAME.test(entry.name)) {
        await visit(join(folder, entry.name), `${entry.name}:`, 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const base = entry.name.slice(0, -3);
      if (!COMMAND_NAME.test(base)) continue;
      let description = '';
      try {
        description = commandDescription(await readHead(join(folder, entry.name)));
      } catch {
        // Unreadable: listed by its name alone.
      }
      found.push({ name: `${prefix}${base}`, scope, description });
    }
  };
  await visit(dir, '', 0);
  return found;
}

/**
 * Claude Code's custom commands for a chat's folder: the project's first, then the
 * person's own; a project command hides a user one of the same name, as in Claude Code.
 */
export async function readAgentCommands(request: unknown, env: NodeJS.ProcessEnv): Promise<AgentCommandsReply> {
  const cwd = await folderOf(request);
  if (cwd === null) return { ok: false, error: 'Harbor could not read the commands: the chat\'s folder is not on this computer.' };
  const vendor = typeof request === 'object' && request !== null ? (request as { vendor?: unknown }).vendor : undefined;
  // Only Claude Code reads these folders, and runs a `/name` it finds in them.
  if (vendor !== 'claude') return { ok: true, commands: [] };
  const home = env['HOME'] ?? homedir();
  const project = await readCommandFolder(join(cwd, '.claude', 'commands'), 'project');
  const userDir = join(home, '.claude', 'commands');
  const user = userDir === join(cwd, '.claude', 'commands') ? [] : await readCommandFolder(userDir, 'user');
  const taken = new Set(project.map((command) => command.name));
  return { ok: true, commands: [...project, ...user.filter((command) => !taken.has(command.name))] };
}
