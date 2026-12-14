// A project's own site icon for its chats' rows. Scratch folders only.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CHANNELS } from '../bridge.js';
import { findProjectIcon, readProjectIcon } from '../project-icon.js';

const made: string[] = [];

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-project-icon-')));
  made.push(dir);
  return dir;
}

function put(root: string, path: string, body: string | Buffer = '<svg/>'): void {
  const full = join(root, path);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, body);
}

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('the project icon', () => {
  it('has its own channel', () => {
    expect(CHANNELS.projectIcon).toBe('harbor:project-icon');
  });

  it("finds a site's icon in public/, a vector one first", async () => {
    const root = scratch();
    put(root, 'public/favicon.ico', 'ico');
    put(root, 'public/icon.svg');
    expect(await findProjectIcon(root)).toBe(join(root, 'public/icon.svg'));
  });

  it("finds a Next app's icon in src/app/", async () => {
    const root = scratch();
    put(root, 'src/app/icon.svg');
    expect(await findProjectIcon(root)).toBe(join(root, 'src/app/icon.svg'));
  });

  it("looks one package down in a monorepo, the site's package first", async () => {
    const root = scratch();
    put(root, 'packages/cli/public/icon.svg', '<svg id="cli"/>');
    put(root, 'packages/frontend/public/icon.svg', '<svg id="site"/>');
    expect(await findProjectIcon(root)).toBe(join(root, 'packages/frontend/public/icon.svg'));
  });

  it('skips a file too big to be an icon', async () => {
    const root = scratch();
    put(root, 'public/icon.png', Buffer.alloc(300 * 1024));
    expect(await findProjectIcon(root)).toBeNull();
  });

  it('answers the icon as a data URL, and null when there is none', async () => {
    const root = scratch();
    expect(await readProjectIcon({ cwd: root })).toEqual({ ok: true, dataUrl: null });
    put(root, 'public/icon.svg', '<svg/>');
    const reply = await readProjectIcon({ cwd: root });
    expect(reply).toEqual({
      ok: true,
      dataUrl: `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`,
    });
  });

  it('takes only a full path', async () => {
    const reply = await readProjectIcon({ cwd: 'relative/folder' });
    expect(reply.ok).toBe(false);
  });
});
