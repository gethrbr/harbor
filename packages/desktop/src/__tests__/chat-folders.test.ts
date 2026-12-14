// A new chat in any folder, or with no project: the folder picker is a fake, the
// home folder is a scratch one, and `git init` is the real one in that scratch folder.

import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { chatFolder, type ChatFolderDeps, gitInit, PLAIN_CHAT_FOLDER } from '../chat-folders.js';

let home: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-chat-folders-')));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function deps(over: Partial<ChatFolderDeps> = {}): ChatFolderDeps {
  return { home, gitInit, pickFolder: () => Promise.resolve(null), ...over };
}

describe('chatFolder', () => {
  it('answers the folder the person picked', async () => {
    const reply = await chatFolder('pick', deps({ pickFolder: () => Promise.resolve('/Users/me/notes') }));
    expect(reply).toEqual({ ok: true, folder: '/Users/me/notes' });
  });

  it('says Cancel in the picker is a cancel, not a failure', async () => {
    expect(await chatFolder('pick', deps())).toEqual({ ok: false, cancelled: true });
  });

  it('makes ~/Harbor Chats a git repository the first time, so Codex runs there too', async () => {
    const reply = await chatFolder('plain', deps());
    const folder = join(home, PLAIN_CHAT_FOLDER);
    expect(reply).toEqual({ ok: true, folder });
    expect(existsSync(join(folder, '.git'))).toBe(true);
  });

  it('never runs git init again on a folder that has it', async () => {
    await chatFolder('plain', deps());
    const init = vi.fn(() => Promise.resolve());
    expect(await chatFolder('plain', deps({ gitInit: init }))).toEqual({ ok: true, folder: join(home, PLAIN_CHAT_FOLDER) });
    expect(init).not.toHaveBeenCalled();
  });

  it('says so when a file sits where the folder goes', async () => {
    writeFileSync(join(home, PLAIN_CHAT_FOLDER), 'x');
    const reply = await chatFolder('plain', deps());
    expect(reply).toMatchObject({ ok: false });
    expect('error' in reply && reply.error).toContain('is a file, not a folder');
  });

  it('says what git said when git init fails', async () => {
    const reply = await chatFolder('plain', deps({ gitInit: () => Promise.reject(new Error('git: not found')) }));
    expect('error' in reply && reply.error).toContain('git: not found');
  });

  it('refuses anything but pick or plain from the page', async () => {
    const pickFolder = vi.fn(() => Promise.resolve('/tmp'));
    const reply = await chatFolder('../etc', deps({ pickFolder }));
    expect(reply).toMatchObject({ ok: false });
    expect(pickFolder).not.toHaveBeenCalled();
  });
});
