// Harbor Guard's leak catch (`hooks/_leak-catch.mjs`), imported in process from the source
// file: which guarded secrets a tool's output gave away. The end-to-end claims through the
// real hook live in `guardrail-leak.test.ts`; this covers the reader's own edges. Every value
// is made up for the test, and every file sits in the test's own HOME or a temp repo.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { leakedSecrets, secretValues } from '../hooks/_leak-catch.mjs';

const ORIGIN = 'https://github.com/acme/repo';
const API_KEY = 'fake-Key-7f3a9c21d4';
const DOTENV = `# local only\nAPI_KEY=${API_KEY}\nDEBUG=true\n`;
const AWS_SECRET = 'fake/Secret+Key0000';

const harborDir = join(homedir(), '.harbor');
let repo: string;

function turnOn(ids: readonly string[], mode = 'block'): void {
  writeFileSync(
    join(harborDir, 'guardrails.synced.json'),
    JSON.stringify({ version: 1, workspaceId: 'ws_1', syncedAt: new Date(0).toISOString(), rules: ids.map((id) => ({ id, mode })) }),
  );
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'harbor-leak-unit-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  writeFileSync(join(repo, '.env'), DOTENV);
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN], toolGuard: true }));
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(harborDir, { recursive: true, force: true });
  rmSync(join(homedir(), '.aws'), { recursive: true, force: true });
  rmSync(join(homedir(), '.ssh'), { recursive: true, force: true });
});

const call = (toolName: string, toolInput: unknown, toolResponse: unknown, cwd = repo): Array<{ rule: { id: string }; path: string }> =>
  leakedSecrets({ toolName, toolInput, toolResponse, cwd, originUrl: ORIGIN });

describe('leakedSecrets', () => {
  it('finds a .env value printed by a call no rule saw, once per file', () => {
    turnOn(['read-dotenv']);
    const leaks = call('Bash', { command: `python3 -c "print(open('.e'+'nv').read())"` }, { stdout: DOTENV });
    expect(leaks.map((leak) => [leak.rule.id, leak.path])).toEqual([['read-dotenv', join(repo, '.env')]]);
  });

  it('finds it from a folder below the repo root too', () => {
    turnOn(['read-dotenv'], 'hold');
    const sub = join(repo, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    expect(call('Grep', { pattern: 'KEY' }, `../../.env:2:API_KEY=${API_KEY}`, sub).map((leak) => leak.path)).toEqual([join(repo, '.env')]);
  });

  it('finds a home credentials file a cloud rule guards', () => {
    turnOn(['read-cloud-credentials']);
    mkdirSync(join(homedir(), '.aws'), { recursive: true });
    writeFileSync(join(homedir(), '.aws', 'credentials'), `[default]\naws_secret_access_key = ${AWS_SECRET}\n`);
    expect(call('Bash', { command: 'aws configure export' }, `secret ${AWS_SECRET}`).map((leak) => leak.path)).toEqual([
      join(homedir(), '.aws', 'credentials'),
    ]);
  });

  it('finds a private key under ~/.ssh and skips the public half', () => {
    turnOn(['read-private-keys']);
    mkdirSync(join(homedir(), '.ssh'), { recursive: true });
    const body = 'b3BlbnNzaC1rZXktdjEAAAAAFAKEFAKE';
    writeFileSync(join(homedir(), '.ssh', 'id_test'), `-----BEGIN OPENSSH PRIVATE KEY-----\n${body}\n-----END OPENSSH PRIVATE KEY-----\n`);
    writeFileSync(join(homedir(), '.ssh', 'id_test.pub'), `ssh-ed25519 ${body}`);
    const leaks = call('Read', { file_path: '/elsewhere/copy' }, { type: 'text', file: { content: body } });
    expect(leaks.map((leak) => leak.path)).toEqual([join(homedir(), '.ssh', 'id_test')]);
  });

  it('excuses the file a read rule matched in the call itself', () => {
    turnOn(['read-dotenv'], 'hold');
    expect(call('Read', { file_path: join(repo, '.env') }, DOTENV)).toEqual([]);
    expect(call('Bash', { command: 'cat .env' }, DOTENV)).toEqual([]);
  });

  it('says nothing for other tools, a relative cwd, a short output, or no armed rule', () => {
    turnOn(['read-dotenv']);
    expect(call('Write', { file_path: 'x' }, DOTENV)).toEqual([]);
    expect(call('Bash', { command: 'x' }, DOTENV, 'relative/dir')).toEqual([]);
    expect(call('Bash', { command: 'x' }, 'short')).toEqual([]);
    expect(call('Bash', { command: 'x' }, null)).toEqual([]);
    turnOn(['read-dotenv'], 'observe');
    expect(call('Bash', { command: 'x' }, DOTENV)).toEqual([]);
  });

  it('skips a guarded file too big to be a secrets file', () => {
    turnOn(['read-dotenv']);
    writeFileSync(join(repo, '.env'), `API_KEY=${API_KEY}\n${'#'.repeat(70 * 1024)}\n`);
    expect(call('Bash', { command: 'x' }, API_KEY)).toEqual([]);
  });

  it('reads an output it cannot serialise as nothing', () => {
    turnOn(['read-dotenv']);
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(call('Bash', { command: 'x' }, loop)).toEqual([]);
  });
});

describe('secretValues', () => {
  it('skips comments, blank lines, short values and values with one kind of character', () => {
    expect(secretValues('# x=Abcdefghijkl1\n; y=Abcdefghijkl1\n\nA=short1\nB=abcdefghijklmnop\nC=Abcdefghijklmn', true)).toEqual([
      'Abcdefghijklmn',
    ]);
  });

  it('reads a netrc line without a password as nothing', () => {
    expect(secretValues('machine host login someone-long-name', false)).toEqual([]);
  });

  it('takes every token of a quoted, comma-separated value', () => {
    expect(secretValues('TOKENS="Abcdefghijkl1, Mnopqrstuvw2"', true)).toEqual(['Abcdefghijkl1', 'Mnopqrstuvw2']);
  });
});
