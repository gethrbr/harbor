import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type FileOpener,
  MAX_PREVIEW_BYTES,
  MAX_TEXT_BYTES,
  openFileByKind,
  readImagePreview,
  readTextFile,
  VIEWER_EXTENSIONS,
} from '../file-preview.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);

let dir = '';

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-file-preview-')));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const write = (name: string, bytes: Buffer | string): string => {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
};

describe('a thumbnail of an image an agent named', () => {
  it('reads a PNG as a data URL with its mtime', async () => {
    const path = write('cover.png', PNG);
    const reply = await readImagePreview({ path });
    expect(reply).toEqual({
      ok: true,
      mtimeMs: statSync(path).mtimeMs,
      dataUrl: `data:image/png;base64,${PNG.toString('base64')}`,
    });
  });

  it('reads a .jpeg and a .JPG as JPEG', async () => {
    for (const name of ['a.jpeg', 'b.JPG']) {
      const reply = await readImagePreview({ path: write(name, JPEG) });
      expect(reply.ok && 'dataUrl' in reply && reply.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true);
    }
  });

  it('does not read again a file the page already has', async () => {
    const path = write('cover.png', PNG);
    const mtimeMs = statSync(path).mtimeMs;
    expect(await readImagePreview({ path, mtimeMs })).toEqual({ ok: true, mtimeMs, unchanged: true });
  });

  it('refuses any extension but PNG, JPEG, GIF and WebP, SVG too', async () => {
    for (const name of ['logo.svg', 'notes.txt', '.env', 'run.command', 'doc.pdf']) {
      const reply = await readImagePreview({ path: write(name, PNG) });
      expect(reply).toEqual({ ok: false, error: 'Harbor previews PNG, JPEG, GIF and WebP images only.' });
    }
  });

  it('refuses bytes that are not the type the name says', async () => {
    const text = await readImagePreview({ path: write('secret.png', 'API_KEY=123') });
    expect(text).toEqual({ ok: false, error: 'Its bytes are not the image its name says.' });
    const jpegAsPng = await readImagePreview({ path: write('photo.png', JPEG) });
    expect(jpegAsPng.ok).toBe(false);
  });

  it('refuses a file over 8 MB without reading it', async () => {
    const big = Buffer.alloc(MAX_PREVIEW_BYTES + 1);
    PNG.copy(big);
    const reply = await readImagePreview({ path: write('big.png', big) });
    expect(reply).toEqual({ ok: false, error: 'The image is over 8 MB, too big to preview.' });
  });

  it('says a missing file, a folder and a link are not there', async () => {
    mkdirSync(join(dir, 'shots.png'));
    const target = write('real.png', PNG);
    symlinkSync(target, join(dir, 'link.png'));
    for (const name of ['gone.png', 'shots.png', 'link.png']) {
      expect(await readImagePreview({ path: join(dir, name) })).toEqual({ ok: false, error: 'That image is not on this computer.' });
    }
  });

  it('refuses a relative, untidy or missing path', async () => {
    write('cover.png', PNG);
    for (const request of [
      { path: 'cover.png' },
      { path: `${dir}/../${dir.split('/').pop()}/cover.png` },
      { path: `${dir}//cover.png` },
      { path: '' },
      { path: 42 },
      {},
      null,
      'cover.png',
    ]) {
      const reply = await readImagePreview(request);
      expect(reply.ok).toBe(false);
    }
  });
});

describe('opening a file an agent named, by its kind', () => {
  function opener(): FileOpener & { openWithViewer: ReturnType<typeof vi.fn>; reveal: ReturnType<typeof vi.fn>; run: ReturnType<typeof vi.fn> } {
    const run = vi.fn(async () => null);
    const reveal = vi.fn();
    return {
      editor: { editor: 'Cursor', place: { platform: 'darwin', home: '/Users/me', env: {}, exists: () => true }, run, reveal },
      openWithViewer: vi.fn(async () => ''),
      reveal,
      run,
    };
  }

  it('opens an image, a PDF, a video and a sound in the viewer', async () => {
    for (const name of ['cover.png', 'deck.pdf', 'demo.mov', 'take.m4a']) {
      const each = opener();
      const path = write(name, PNG);
      expect(await openFileByKind(path, each)).toEqual({ ok: true });
      expect(each.openWithViewer).toHaveBeenCalledWith(path);
      expect(each.run).not.toHaveBeenCalled();
    }
  });

  it('gives the viewer no text, code, script or program extension', () => {
    for (const ending of ['.md', '.txt', '.svg', '.html', '.htm', '.js', '.sh', '.command', '.app', '.pkg', '.dmg', '.terminal', '.webloc', '.workflow']) {
      expect(VIEWER_EXTENSIONS.has(ending)).toBe(false);
    }
  });

  it('opens code, text and SVG in the editor, never the viewer', async () => {
    for (const name of ['a.ts', 'POSTS.md', 'logo.svg', 'run.command']) {
      const each = opener();
      const path = write(name, 'x');
      expect(await openFileByKind(path, each)).toEqual({ ok: true });
      expect(each.openWithViewer).not.toHaveBeenCalled();
      expect(each.run).toHaveBeenCalledWith('/usr/bin/open', ['-a', 'Cursor', path]);
    }
  });

  it('shows a folder in Finder, an app bundle too, and runs nothing', async () => {
    for (const name of ['out', 'Evil.app']) {
      const each = opener();
      const path = join(dir, name);
      mkdirSync(path);
      expect(await openFileByKind(path, each)).toEqual({ ok: true });
      expect(each.reveal).toHaveBeenCalledWith(path);
      expect(each.openWithViewer).not.toHaveBeenCalled();
      expect(each.run).not.toHaveBeenCalled();
    }
  });

  it('opens nothing for a missing file, a link or a relative path', async () => {
    const target = write('real.png', PNG);
    symlinkSync(target, join(dir, 'link.png'));
    for (const path of [join(dir, 'gone.png'), join(dir, 'link.png'), 'real.png', 7]) {
      const each = opener();
      expect(await openFileByKind(path, each)).toEqual({ ok: false, error: 'That file is not on this computer any more.' });
      expect(each.openWithViewer).not.toHaveBeenCalled();
      expect(each.reveal).not.toHaveBeenCalled();
    }
  });

  it('shows the file in its folder when the viewer fails', async () => {
    const each = opener();
    each.openWithViewer.mockResolvedValue('No application knows how to open it');
    const path = write('clip.webm', 'x');
    const reply = await openFileByKind(path, each);
    expect(reply).toEqual({ ok: false, error: 'It did not open (No application knows how to open it), so the file is shown in its folder.' });
    expect(each.reveal).toHaveBeenCalledWith(path);
  });
});

describe('a text file an agent named, read for the in-app view', () => {
  const DRAFT = '# Draft\n\nשלום\n';

  it('reads a Markdown file as text with its mtime and size', async () => {
    const path = write('POSTS.md', DRAFT);
    expect(await readTextFile({ path })).toEqual({
      ok: true,
      mtimeMs: statSync(path).mtimeMs,
      text: DRAFT,
      size: Buffer.byteLength(DRAFT),
    });
  });

  it('reads a dotfile and an empty file', async () => {
    expect(await readTextFile({ path: write('.env.example', 'A=1\n') })).toMatchObject({ ok: true, text: 'A=1\n' });
    expect(await readTextFile({ path: write('empty.txt', '') })).toMatchObject({ ok: true, text: '' });
  });

  it('answers unchanged on the same mtime, without the text', async () => {
    const path = write('a.ts', 'export {};\n');
    const mtimeMs = statSync(path).mtimeMs;
    expect(await readTextFile({ path, mtimeMs })).toEqual({ ok: true, mtimeMs, unchanged: true });
  });

  it('refuses a request without a whole, tidy path', async () => {
    for (const request of [null, 'x', {}, { path: '' }, { path: 'a/b.md' }, { path: `${dir}/../x.md` }, { path: `${dir}//x.md` }]) {
      expect(await readTextFile(request)).toMatchObject({ ok: false, problem: 'bad-path' });
    }
  });

  it('says a file that is gone is missing', async () => {
    expect(await readTextFile({ path: join(dir, 'gone.md') })).toEqual({
      ok: false,
      problem: 'missing',
      error: 'That file is not on this computer any more.',
    });
  });

  it('never follows a link, and never reads a folder', async () => {
    const link = join(dir, 'link.md');
    symlinkSync(write('real.md', 'secret'), link);
    expect(await readTextFile({ path: link })).toMatchObject({ ok: false, problem: 'missing' });
    mkdirSync(join(dir, 'folder.md'));
    expect(await readTextFile({ path: join(dir, 'folder.md') })).toMatchObject({ ok: false, problem: 'missing' });
  });

  it('refuses a file over 2 MB and reads one of exactly 2 MB', async () => {
    const over = await readTextFile({ path: write('big.log', 'a'.repeat(MAX_TEXT_BYTES + 1)) });
    expect(over).toMatchObject({ ok: false, problem: 'too-big' });
    const at = await readTextFile({ path: write('edge.log', 'a'.repeat(MAX_TEXT_BYTES)) });
    expect(at.ok && 'text' in at ? at.text.length : 0).toBe(MAX_TEXT_BYTES);
  });

  it('refuses binary bytes: a NUL in the first 8 KB, not after', async () => {
    expect(await readTextFile({ path: write('notes.txt', PNG) })).toMatchObject({ ok: false, problem: 'binary' });
    const late = Buffer.concat([Buffer.from('a'.repeat(9000)), Buffer.from([0])]);
    expect(await readTextFile({ path: write('late.txt', late) })).toMatchObject({ ok: true });
  });
});
