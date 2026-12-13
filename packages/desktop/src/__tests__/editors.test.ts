import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readSettings, writeSettings } from '../desktop-settings.js';
import { chosenEditor, EDITORS, findEditors, LAST_RESORT, openAction, openInEditor } from '../open-path.js';

const HOME = '/Users/me';
const installed =
  (...apps: string[]) =>
  (path: string): boolean =>
    apps.includes(path);

describe('"Open the file" opens a code editor, never the OS default', () => {
  it('finds the editors in a fixed order, in /Applications and ~/Applications, TextEdit last', () => {
    const exists = installed('/Applications/Zed.app', `${HOME}/Applications/Cursor.app`, '/Applications/Visual Studio Code.app');
    expect(findEditors(HOME, exists)).toEqual(['Cursor', 'Visual Studio Code', 'Zed', 'TextEdit']);
  });

  // A .md opened in Xcode on a test Mac, which asked to download 16 GB.
  it('never picks Xcode, even when it is the only app there', () => {
    expect(EDITORS).not.toContain('Xcode');
    expect(findEditors(HOME, installed('/Applications/Xcode.app'))).toEqual([LAST_RESORT]);
  });

  it('falls back to TextEdit when no editor is installed', () => {
    const found = findEditors(HOME, () => false);
    expect(found).toEqual(['TextEdit']);
    expect(chosenEditor(found, undefined)).toBe('TextEdit');
  });

  it('uses the saved editor while it is installed, else the first found', () => {
    const found = ['Cursor', 'Zed', 'TextEdit'];
    expect(chosenEditor(found, 'Zed')).toBe('Zed');
    expect(chosenEditor(found, 'Windsurf')).toBe('Cursor');
    expect(chosenEditor(found, 'Xcode')).toBe('Cursor');
    expect(chosenEditor(found, 42)).toBe('Cursor');
  });

  it('runs open -a with an argument list, no shell, so a path is never parsed', () => {
    const path = '/Users/me/my repo/$(rm -rf ~)/CLAUDE.md';
    expect(openInEditor('Visual Studio Code', path)).toEqual({
      file: '/usr/bin/open',
      args: ['-a', 'Visual Studio Code', path],
    });
  });
});

describe('what opens and what is only shown in Finder', () => {
  let scratch: string;
  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-editors-')));
  });
  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it('opens a text file and reveals anything else', async () => {
    const note = join(scratch, 'note.md');
    const app = join(scratch, 'run.command');
    const image = join(scratch, 'shot.png');
    for (const file of [note, app, image]) writeFileSync(file, 'x');
    expect(await openAction(note)).toEqual({ kind: 'open', path: note });
    expect(await openAction(app)).toEqual({ kind: 'reveal', path: app });
    expect(await openAction(image)).toEqual({ kind: 'reveal', path: image });
  });

  it('keeps the chosen editor in the desktop settings file', () => {
    expect(readSettings(scratch)).toEqual({});
    writeSettings(scratch, { editor: 'Zed' });
    expect(readSettings(scratch)).toEqual({ editor: 'Zed' });
    writeFileSync(join(scratch, 'settings.json'), 'not json');
    expect(readSettings(scratch)).toEqual({});
    expect(readFileSync(join(scratch, 'settings.json'), 'utf8')).toBe('not json');
  });
});

describe('the main process', () => {
  // `shell.openPath` runs the OS default for the extension: Xcode for .md. Its
  // one use is the viewer of `openFileByKind`, which gets only an image, PDF,
  // video or sound file (`VIEWER_EXTENSIONS`, file-preview.test.ts).
  it('never opens a file with the OS default handler', () => {
    const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8');
    expect(main.split('shell.openPath(').length - 1).toBe(1);
    expect(main).toContain('openWithViewer: (file) => shell.openPath(file)');
    expect(main).toContain('openInEditor(');
  });
});
