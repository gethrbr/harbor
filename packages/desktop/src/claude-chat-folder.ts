// Where a Claude Code chat must run. Claude Code keeps a chat's history under the folder it
// started in (`claudeProjectDir`), and `--resume <id>` in any other folder finds nothing: the
// message ran as a fresh chat with the same id, a second history beside the first, and the
// chat's list row, title and "Harbor learned" lines then read from the wrong one (2026-12-14:
// a Harbor chat's next message ran in the Sway repo). So the folder comes from the history.

import { closeSync, existsSync, openSync, readdirSync, readSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { claudeProjectDir } from './chat-titles.js';

/** How much of a history file is read for the folder: its first lines carry `cwd`. */
const HEAD_BYTES = 256 * 1024;

/** The chat being sent to, as `checkSendRequest` passed it. */
export interface ClaudeSendPlace {
  readonly id: string;
  readonly cwd: string;
  readonly newChat: boolean;
  readonly forkOf?: string;
}

/** The first `cwd` a Claude Code history file names, or null. Never throws. */
export function cwdOfHistory(file: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(HEAD_BYTES);
    const read = readSync(fd, buffer, 0, HEAD_BYTES, 0);
    for (const line of buffer.subarray(0, read).toString('utf8').split('\n')) {
      if (!line.includes('"cwd"')) continue;
      try {
        const row: unknown = JSON.parse(line);
        if (row !== null && typeof row === 'object') {
          const cwd = (row as Record<string, unknown>)['cwd'];
          if (typeof cwd === 'string' && cwd !== '') return cwd;
        }
      } catch {
        // A line cut at HEAD_BYTES, or not JSON: the next one may name it.
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Every history file of chat `id` in Claude Code's projects folder. Never throws. */
export function historiesOf(env: NodeJS.ProcessEnv, id: string, anyCwd: string): string[] {
  const projects = dirname(claudeProjectDir(env, anyCwd));
  let names: string[];
  try {
    names = readdirSync(projects);
  } catch {
    return [];
  }
  return names.map((name) => join(projects, name, `${id}.jsonl`)).filter((file) => existsSync(file));
}

/** The folder chat `id` started in, from its history, when that is not `cwd`; else null. */
function historyFolder(env: NodeJS.ProcessEnv, id: string, cwd: string, isDirectory: (path: string) => boolean): string | null {
  if (existsSync(join(claudeProjectDir(env, cwd), `${id}.jsonl`))) return null;
  for (const file of historiesOf(env, id, cwd)) {
    const folder = cwdOfHistory(file);
    if (folder !== null && folder !== cwd && isDirectory(folder)) return folder;
  }
  return null;
}

/**
 * The folder a Claude Code send runs in, or why it cannot run. An existing chat (and the chat
 * a copy is made from) runs in the folder its history is kept under, whatever folder the page
 * sent. A new chat whose id already has a history is refused: it would write into that chat.
 * A chat with no history anywhere runs where the page said.
 */
export function claudeSendFolder(
  env: NodeJS.ProcessEnv,
  send: ClaudeSendPlace,
  isDirectory: (path: string) => boolean
): { cwd: string } | { error: string } {
  if (send.newChat && historiesOf(env, send.id, send.cwd).length > 0) {
    return { error: 'Harbor could not start this chat: its id is already used by another chat. Press New chat and send it again.' };
  }
  const from = send.newChat ? send.forkOf : send.id;
  if (from === undefined) return { cwd: send.cwd };
  return { cwd: historyFolder(env, from, send.cwd, isDirectory) ?? send.cwd };
}
