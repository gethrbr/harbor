// `openPath` from the page: open a rules file in the person's editor.
//
// `shell.openPath` runs whatever a double click would run, and an app bundle or
// a `.command` file is a program. So only a plain file with a text extension
// is opened; any other file is shown in its folder instead.

import { lstat } from 'node:fs/promises';
import { basename, extname, isAbsolute, normalize, posix, win32 } from 'node:path';

const TEXT_EXTENSIONS = new Set(['.md', '.mdc', '.txt', '.json', '.toml', '.yaml', '.yml']);
/** Rules files with no extension: Cursor's and Windsurf's single-file rules. */
const TEXT_NAMES = new Set(['.cursorrules', '.windsurfrules']);

export type OpenAction = { kind: 'open'; path: string } | { kind: 'reveal'; path: string } | { kind: 'none' };

export async function openAction(path: unknown): Promise<OpenAction> {
  if (typeof path !== 'string' || !isAbsolute(path) || normalize(path) !== path) return { kind: 'none' };
  try {
    const info = await lstat(path);
    if (!info.isFile()) return { kind: 'none' };
  } catch {
    return { kind: 'none' };
  }
  const name = basename(path);
  if (TEXT_NAMES.has(name) || TEXT_EXTENSIONS.has(extname(name).toLowerCase())) return { kind: 'open', path };
  return { kind: 'reveal', path };
}

/**
 * The code editors "Open the file" uses, in the order the first one found is
 * the default. Never the OS default: a `.md` opened that way went to Xcode on
 * Roei's Mac, which asked to download 16 GB of components. Xcode is not on
 * this list, and nothing outside it is ever opened.
 */
export const EDITORS = ['Cursor', 'Visual Studio Code', 'Windsurf', 'Zed', 'Sublime Text'] as const;

/** Every Mac has it, so a file always opens as text. */
export const LAST_RESORT = 'TextEdit';

/** Where to look for things on this computer: injected, so every system is tested on any. */
export interface EditorPlace {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly exists: (path: string) => boolean;
}

type EditorName = (typeof EDITORS)[number];

/** The last resort on each system: always there, and opens a file as text. */
export function lastResort(platform: NodeJS.Platform): string {
  if (platform === 'win32') return 'Notepad';
  if (platform === 'darwin') return LAST_RESORT;
  return 'Text editor';
}

/** Each editor's program on Windows: where its installer puts it, per user first. */
function windowsPrograms(name: EditorName, place: EditorPlace): string[] {
  const local = place.env['LOCALAPPDATA'] ?? win32.join(place.home, 'AppData', 'Local');
  const programs = place.env['ProgramFiles'] ?? 'C:\\Program Files';
  const inLocal = (...parts: string[]): string => win32.join(local, 'Programs', ...parts);
  switch (name) {
    case 'Cursor':
      return [inLocal('cursor', 'Cursor.exe')];
    case 'Visual Studio Code':
      return [inLocal('Microsoft VS Code', 'Code.exe'), win32.join(programs, 'Microsoft VS Code', 'Code.exe')];
    case 'Windsurf':
      return [inLocal('Windsurf', 'Windsurf.exe')];
    case 'Zed':
      return [inLocal('Zed', 'Zed.exe'), win32.join(programs, 'Zed', 'Zed.exe')];
    case 'Sublime Text':
      return [win32.join(programs, 'Sublime Text', 'sublime_text.exe')];
  }
}

/** Each editor's command on Linux, as its package or tarball names it. */
const LINUX_COMMANDS: Record<EditorName, readonly string[]> = {
  Cursor: ['cursor'],
  'Visual Studio Code': ['code'],
  Windsurf: ['windsurf'],
  Zed: ['zed', 'zeditor'],
  'Sublime Text': ['subl'],
};

/** The folders searched on Linux: the person's PATH, then where packages and snaps put programs. */
function linuxDirs(place: EditorPlace): string[] {
  const path = (place.env['PATH'] ?? '').split(posix.delimiter).filter((dir) => posix.isAbsolute(dir));
  return [...new Set([...path, posix.join(place.home, '.local', 'bin'), '/usr/local/bin', '/usr/bin', '/snap/bin'])];
}

/** The program that runs `name` here (its app name on macOS), or null when it is not installed. */
function editorProgram(name: EditorName, place: EditorPlace): string | null {
  if (place.platform === 'win32') return windowsPrograms(name, place).find(place.exists) ?? null;
  if (place.platform === 'darwin') {
    const apps = [posix.join('/Applications', `${name}.app`), posix.join(place.home, 'Applications', `${name}.app`)];
    return apps.some(place.exists) ? name : null;
  }
  for (const dir of linuxDirs(place)) {
    const hit = LINUX_COMMANDS[name].map((command) => posix.join(dir, command)).find(place.exists);
    if (hit) return hit;
  }
  return null;
}

/**
 * The editors on this computer, in `EDITORS` order, then the system's last
 * resort. On macOS it looks for `<name>.app` in /Applications and
 * ~/Applications only; on Windows, where each installer puts its program; on
 * Linux, each editor's command on the PATH and the usual program folders.
 * Called with only `home` and `exists`, it looks as on macOS.
 */
export function findEditors(
  home: string,
  exists: (path: string) => boolean,
  platform: NodeJS.Platform = 'darwin',
  env: Readonly<Record<string, string | undefined>> = {},
): string[] {
  const place: EditorPlace = { platform, home, env, exists };
  const found = EDITORS.filter((name) => editorProgram(name, place) !== null);
  return [...found, lastResort(platform)];
}

/** The editor to use: the saved choice while it is still installed, else the first found. */
export function chosenEditor(found: readonly string[], saved: unknown): string {
  if (typeof saved === 'string' && found.includes(saved)) return saved;
  return found[0] ?? LAST_RESORT;
}

/**
 * How `path` is opened in `editor`, as a program and its argument list, run
 * with no shell. `path` is absolute (from `openAction`), so no editor reads it
 * as a flag. On macOS: `/usr/bin/open -a <editor> <path>`. On Windows and
 * Linux: the editor's own program with the path; the last resort is Notepad
 * on Windows and `xdg-open` on Linux. Null when the editor is not installed.
 * Called with only the editor and the path, it answers as on macOS.
 */
export function openInEditor(editor: string, path: string, place?: EditorPlace): { file: string; args: string[] } | null {
  const platform = place?.platform ?? 'darwin';
  if (platform === 'darwin') return { file: '/usr/bin/open', args: ['-a', editor, path] };
  if (place === undefined) return null;
  if (editor === lastResort(platform)) {
    if (platform === 'win32') {
      const windows = place.env['SystemRoot'] ?? place.env['windir'] ?? 'C:\\Windows';
      return { file: win32.join(windows, 'System32', 'notepad.exe'), args: [path] };
    }
    const opener = ['/usr/bin/xdg-open', '/usr/local/bin/xdg-open', '/bin/xdg-open'].find(place.exists);
    return { file: opener ?? 'xdg-open', args: [path] };
  }
  const name = EDITORS.find((each) => each === editor);
  if (name === undefined) return null;
  const program = editorProgram(name, place);
  return program === null ? null : { file: program, args: [path] };
}
