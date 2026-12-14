// Where a Claude Code send runs: the folder its history is kept under, never a second chat with
// the same id in another folder. Every folder is a scratch one under the OS temp folder.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { claudeProjectDir } from '../chat-titles.js';
import { claudeSendFolder, cwdOfHistory } from '../claude-chat-folder.js';

const ID = '41921fe9-5aef-4502-9335-38acf52647c9';

let root: string;
let env: NodeJS.ProcessEnv;
let harbor: string;
let sway: string;

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** A history for chat `id` that started in `cwd`, as Claude Code writes it. */
function writeHistory(id: string, cwd: string): void {
  const dir = claudeProjectDir(env, cwd);
  mkdirSync(dir, { recursive: true });
  const rows = [
    { type: 'session-owner', sessionId: id },
    { type: 'user', cwd, sessionId: id, message: { role: 'user', content: 'fix the send button' } },
  ];
  writeFileSync(join(dir, `${id}.jsonl`), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-chat-folder-')));
  env = { CLAUDE_CONFIG_DIR: join(root, 'claude') };
  harbor = join(root, 'harbor');
  sway = join(root, 'sway');
  mkdirSync(harbor);
  mkdirSync(sway);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('claudeSendFolder', () => {
  it('runs an existing chat where its history is, not in the folder the page sent', () => {
    writeHistory(ID, harbor);
    expect(claudeSendFolder(env, { id: ID, cwd: sway, newChat: false }, isDirectory)).toEqual({ cwd: harbor });
  });

  it('keeps the page folder when the history is there', () => {
    writeHistory(ID, harbor);
    expect(claudeSendFolder(env, { id: ID, cwd: harbor, newChat: false }, isDirectory)).toEqual({ cwd: harbor });
  });

  it('keeps the page folder for a chat with no history anywhere', () => {
    expect(claudeSendFolder(env, { id: ID, cwd: sway, newChat: false }, isDirectory)).toEqual({ cwd: sway });
  });

  it('keeps the page folder when the history names a folder that is gone', () => {
    writeHistory(ID, harbor);
    rmSync(harbor, { recursive: true });
    expect(claudeSendFolder(env, { id: ID, cwd: sway, newChat: false }, isDirectory)).toEqual({ cwd: sway });
  });

  it('refuses a new chat whose id already has a history, in any folder', () => {
    writeHistory(ID, harbor);
    const placed = claudeSendFolder(env, { id: ID, cwd: sway, newChat: true }, isDirectory);
    expect(placed).toEqual({ error: expect.stringContaining('already used by another chat') });
  });

  it('starts a new chat where the page said', () => {
    expect(claudeSendFolder(env, { id: ID, cwd: sway, newChat: true }, isDirectory)).toEqual({ cwd: sway });
  });

  it('makes a copy in the folder of the chat it copies', () => {
    const copy = 'b3f1c2d4-1111-4222-8333-444455556666';
    writeHistory(ID, harbor);
    expect(claudeSendFolder(env, { id: copy, cwd: sway, newChat: true, forkOf: ID }, isDirectory)).toEqual({ cwd: harbor });
  });
});

describe('cwdOfHistory', () => {
  it('reads the first folder a history names', () => {
    writeHistory(ID, harbor);
    expect(cwdOfHistory(join(claudeProjectDir(env, harbor), `${ID}.jsonl`))).toBe(harbor);
  });

  it('is null for a file that is not there', () => {
    expect(cwdOfHistory(join(root, 'none.jsonl'))).toBeNull();
  });
});
