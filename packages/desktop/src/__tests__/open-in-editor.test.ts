import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  badgeCount,
  type EditorOpener,
  openableFile,
  openableFolder,
  openFileInEditor,
  openFolderInEditor,
} from '../open-in-editor.js';

let dir = '';

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-open-in-editor-')));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function opener(overrides: Partial<EditorOpener> = {}): EditorOpener & {
  run: ReturnType<typeof vi.fn>;
  reveal: ReturnType<typeof vi.fn>;
} {
  return {
    editor: 'Cursor',
    place: { platform: 'darwin', home: '/Users/me', env: {}, exists: () => true },
    run: vi.fn(async () => null),
    reveal: vi.fn(),
    ...overrides,
  } as EditorOpener & { run: ReturnType<typeof vi.fn>; reveal: ReturnType<typeof vi.fn> };
}

describe('"Open in editor" from the Threads page', () => {
  it('opens only a plain file named by a whole, tidy path', async () => {
    const file = join(dir, 'app.ts');
    writeFileSync(file, 'export {};\n');
    mkdirSync(join(dir, 'folder'));
    expect(await openableFile(file)).toBe(file);
    expect(await openableFile(join(dir, 'folder'))).toBeNull();
    expect(await openableFile(join(dir, 'missing.ts'))).toBeNull();
    expect(await openableFile('app.ts')).toBeNull();
    expect(await openableFile(`${dir}/../${dir.split('/').pop()}/app.ts`)).toBeNull();
    expect(await openableFile(42)).toBeNull();
  });

  it('opens any file, a script too, in the chosen code editor with no shell', async () => {
    const file = join(dir, 'deploy.sh');
    writeFileSync(file, 'echo hi\n');
    const with_ = opener();
    expect(await openFileInEditor(file, with_)).toEqual({ ok: true, editor: 'Cursor' });
    expect(with_.run).toHaveBeenCalledWith('/usr/bin/open', ['-a', 'Cursor', file]);
    expect(with_.reveal).not.toHaveBeenCalled();
  });

  it('shows the file in its folder when the editor fails or is not there', async () => {
    const file = join(dir, 'a.ts');
    writeFileSync(file, '');
    const failing = opener({ run: vi.fn(async () => new Error('exit 1')) });
    const failed = await openFileInEditor(file, failing);
    expect(failed.ok).toBe(false);
    expect(failing.reveal).toHaveBeenCalledWith(file);

    const linux = opener({
      editor: 'Zed',
      place: { platform: 'linux', home: '/home/me', env: { PATH: '/usr/bin' }, exists: () => false },
    });
    const none = await openFileInEditor(file, linux);
    expect(none).toEqual({ ok: false, error: 'Zed is not installed, so the file is shown in its folder.' });
    expect(linux.run).not.toHaveBeenCalled();
    expect(linux.reveal).toHaveBeenCalledWith(file);
  });

  it('says so for a file that is gone, and runs nothing', async () => {
    const gone = opener();
    expect(await openFileInEditor(join(dir, 'gone.ts'), gone)).toEqual({
      ok: false,
      error: 'That file is not on this computer any more.',
    });
    expect(gone.run).not.toHaveBeenCalled();
    expect(gone.reveal).not.toHaveBeenCalled();
  });
});

describe('"Open folder in editor" from a chat\'s header', () => {
  it('opens only a real folder named by a whole, tidy path', async () => {
    const folder = join(dir, 'repo');
    mkdirSync(folder);
    writeFileSync(join(dir, 'a.ts'), '');
    symlinkSync(folder, join(dir, 'link'));
    expect(await openableFolder(folder)).toBe(folder);
    expect(await openableFolder(join(dir, 'a.ts'))).toBeNull();
    expect(await openableFolder(join(dir, 'link'))).toBeNull();
    expect(await openableFolder(join(dir, 'missing'))).toBeNull();
    expect(await openableFolder('repo')).toBeNull();
    expect(await openableFolder(`${folder}/../repo`)).toBeNull();
    expect(await openableFolder(null)).toBeNull();
  });

  it('opens the folder in the chosen code editor with no shell', async () => {
    const folder = join(dir, 'repo');
    mkdirSync(folder);
    const with_ = opener();
    expect(await openFolderInEditor(folder, with_)).toEqual({ ok: true, editor: 'Cursor' });
    expect(with_.run).toHaveBeenCalledWith('/usr/bin/open', ['-a', 'Cursor', folder]);
    expect(with_.reveal).not.toHaveBeenCalled();
  });

  it('never opens a folder in TextEdit: with no code editor it is shown in the file manager', async () => {
    const folder = join(dir, 'repo');
    mkdirSync(folder);
    const textEdit = opener({ editor: 'TextEdit' });
    expect(await openFolderInEditor(folder, textEdit)).toEqual({
      ok: false,
      error: 'No code editor was found, so the folder is shown in the file manager.',
    });
    expect(textEdit.run).not.toHaveBeenCalled();
    expect(textEdit.reveal).toHaveBeenCalledWith(folder);
  });

  it('shows the folder when the editor fails or is not installed, and runs nothing for a gone folder', async () => {
    const folder = join(dir, 'repo');
    mkdirSync(folder);
    const failing = opener({ run: vi.fn(async () => new Error('exit 1')) });
    expect((await openFolderInEditor(folder, failing)).ok).toBe(false);
    expect(failing.reveal).toHaveBeenCalledWith(folder);

    const linux = opener({
      editor: 'Zed',
      place: { platform: 'linux', home: '/home/me', env: { PATH: '/usr/bin' }, exists: () => false },
    });
    expect(await openFolderInEditor(folder, linux)).toEqual({
      ok: false,
      error: 'Zed is not installed, so the folder is shown in the file manager.',
    });
    expect(linux.run).not.toHaveBeenCalled();

    const gone = opener();
    expect(await openFolderInEditor(join(dir, 'gone'), gone)).toEqual({
      ok: false,
      error: 'That folder is not on this computer any more.',
    });
    expect(gone.run).not.toHaveBeenCalled();
    expect(gone.reveal).not.toHaveBeenCalled();
  });
});

describe('the dock badge', () => {
  it('takes a whole number from 0 to 99, anything else clears it', () => {
    expect(badgeCount(3)).toBe(3);
    expect(badgeCount(2.7)).toBe(2);
    expect(badgeCount(250)).toBe(99);
    expect(badgeCount(-1)).toBe(0);
    expect(badgeCount(Number.NaN)).toBe(0);
    expect(badgeCount('4')).toBe(0);
  });
});
