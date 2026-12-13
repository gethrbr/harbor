// "Open in editor" from a chat or a diff on the Threads page, and the dock
// badge counting the chats waiting on you.
//
// Any file the agent read or changed may be opened, not only rules files, so
// it goes to a code editor only (the one chosen under "Open files in", else
// the first found, `open-path.ts`), never to the OS default: `shell.openPath`
// runs whatever a double click would, and a file the agent wrote could be a
// program. With no editor to run it, the file is shown in its folder instead.

import { lstat } from 'node:fs/promises';
import { isAbsolute, normalize } from 'node:path';

import { lastResort, openInEditor, type EditorPlace } from './open-path.js';

/** How the page hears it went: the editor it opened in, or why not. */
export type OpenInEditorReply = { ok: true; editor: string } | { ok: false; error: string };

/** What opening needs from the app, injected so tests run nothing. */
export interface EditorOpener {
  /** The editor chosen now ("Cursor"). */
  readonly editor: string;
  readonly place: EditorPlace;
  /** Runs a program with no shell; resolves with its error, or null. */
  readonly run: (file: string, args: string[]) => Promise<Error | null>;
  /** Shows a file in Finder (or the system's file manager). */
  readonly reveal: (path: string) => void;
}

/** The plain file `path` names, or null: absolute, tidy, there, and a file. */
export async function openableFile(path: unknown): Promise<string | null> {
  if (typeof path !== 'string' || path === '' || !isAbsolute(path) || normalize(path) !== path) return null;
  try {
    const info = await lstat(path);
    return info.isFile() ? path : null;
  } catch {
    return null;
  }
}

/** Opens `path` in the chosen code editor; with none to run it, shows it in its folder. */
export async function openFileInEditor(path: unknown, opener: EditorOpener): Promise<OpenInEditorReply> {
  const file = await openableFile(path);
  if (file === null) return { ok: false, error: 'That file is not on this computer any more.' };
  const command = openInEditor(opener.editor, file, opener.place);
  if (command === null) {
    opener.reveal(file);
    return { ok: false, error: `${opener.editor} is not installed, so the file is shown in its folder.` };
  }
  const failed = await opener.run(command.file, command.args);
  if (failed !== null) {
    opener.reveal(file);
    return { ok: false, error: `${opener.editor} did not open it (${failed.message}), so the file is shown in its folder.` };
  }
  return { ok: true, editor: opener.editor };
}

/** The folder `path` names, or null: absolute, tidy, there, and a real folder (not a link). */
export async function openableFolder(path: unknown): Promise<string | null> {
  if (typeof path !== 'string' || path === '' || !isAbsolute(path) || normalize(path) !== path) return null;
  try {
    const info = await lstat(path);
    return info.isDirectory() ? path : null;
  } catch {
    return null;
  }
}

/**
 * "Open folder in editor" from a chat's header: the chat's folder in the chosen
 * code editor. A folder never opens in the text-only last resort (TextEdit,
 * Notepad), so with no code editor it is shown in the file manager instead.
 */
export async function openFolderInEditor(path: unknown, opener: EditorOpener): Promise<OpenInEditorReply> {
  const folder = await openableFolder(path);
  if (folder === null) return { ok: false, error: 'That folder is not on this computer any more.' };
  if (opener.editor === lastResort(opener.place.platform)) {
    opener.reveal(folder);
    return { ok: false, error: 'No code editor was found, so the folder is shown in the file manager.' };
  }
  const command = openInEditor(opener.editor, folder, opener.place);
  if (command === null) {
    opener.reveal(folder);
    return { ok: false, error: `${opener.editor} is not installed, so the folder is shown in the file manager.` };
  }
  const failed = await opener.run(command.file, command.args);
  if (failed !== null) {
    opener.reveal(folder);
    return { ok: false, error: `${opener.editor} did not open it (${failed.message}), so the folder is shown in the file manager.` };
  }
  return { ok: true, editor: opener.editor };
}

/** The badge a page asked for: a whole number from 0 to 99; anything else clears it. */
export function badgeCount(count: unknown): number {
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) return 0;
  return Math.min(99, Math.floor(count));
}
