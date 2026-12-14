// Where a new chat can run besides the folders earlier chats ran in: any folder the
// person picks in the native picker, or a chat with no project at all.
//
// A chat with no project still needs a folder, since every agent runs in one. It
// runs in `~/Harbor Chats`, which Harbor makes on first use. That name is not
// `~/Harbor`, because the Mac's disk ignores case and `~/harbor` is often a repo.
// The folder gets `git init` once, because Codex refuses any folder that is not a
// git repository, and Harbor's Undo snapshots need one too.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** How a "pick a folder" or "no project" request ended. */
export type ChatFolderReply = { ok: true; folder: string } | { ok: false; cancelled: true } | { ok: false; error: string };

/** Which folder the page asked for: one the person picks, or the no-project one. */
export type ChatFolderKind = 'pick' | 'plain';

export interface ChatFolderDeps {
  /** The native folder picker: the folder chosen, or null on Cancel. */
  pickFolder(): Promise<string | null>;
  /** The person's home folder. */
  home: string;
  /** Run `git init` in this folder; throws with what went wrong. */
  gitInit(folder: string): Promise<void>;
}

/** The folder a chat with no project runs in. */
export const PLAIN_CHAT_FOLDER = 'Harbor Chats';

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** `git init` with an argument list, no shell, quiet. */
export function gitInit(folder: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('git', ['init', '--quiet'], { cwd: folder, timeout: 15_000, windowsHide: true }, (err, _out, stderr) => {
      if (err) reject(new Error(stderr.trim() || err.message));
      else resolve();
    });
  });
}

/** `~/Harbor Chats`, made and put under git the first time. */
async function plainFolder(deps: ChatFolderDeps): Promise<ChatFolderReply> {
  const folder = join(deps.home, PLAIN_CHAT_FOLDER);
  try {
    if (existsSync(folder) && !statSync(folder).isDirectory()) {
      return { ok: false, error: `Harbor could not start a chat with no project: ${folder} is a file, not a folder. Move or rename it, then try again.` };
    }
    mkdirSync(folder, { recursive: true });
    if (!existsSync(join(folder, '.git'))) await deps.gitInit(folder);
  } catch (err) {
    return { ok: false, error: `Harbor could not set up ${folder} for chats with no project: ${messageOf(err)}` };
  }
  return { ok: true, folder };
}

/** The folder for a new chat: the one the person picks, or the no-project folder. */
export async function chatFolder(kind: unknown, deps: ChatFolderDeps): Promise<ChatFolderReply> {
  if (kind === 'plain') return plainFolder(deps);
  if (kind !== 'pick') return { ok: false, error: 'Harbor did not understand which folder to use. Reload the page and try again.' };
  const folder = await deps.pickFolder();
  return folder === null ? { ok: false, cancelled: true } : { ok: true, folder };
}
