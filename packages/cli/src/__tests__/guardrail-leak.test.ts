// Harbor Guard's leak catch.
//
// The claims, each run through the real hook on a PostToolUse payload, in a throwaway HOME:
//   1. A guarded secret in the output of a call no rule saw is caught: a fire with
//      `via: 'leak'`, and the agent is told what to do with it.
//   2. Only for read rules at Block or Hold: the same output under a Watch rule says nothing.
//   3. Not a leak: a call the read rules matched (a person approved it), names only (the
//      remedy), a short value, or a file no rule guards.
//   4. The agent is never shown the value, only the file's name.

import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error - a plain `.mjs` with no types, imported so the tests exercise the FILE
// the hook loads.
// prettier-ignore
import { secretValues } from '../../hooks/_leak-catch.mjs';
// @ts-expect-error - same.
// prettier-ignore
import { toOutgoingFire } from '../../hooks/_fire-drain.mjs';

const TOOL_HOOK = fileURLToPath(new URL('../../hooks/session-toolcontext.mjs', import.meta.url));
const ORIGIN = 'https://github.com/acme/repo';

// Fake values, made up for this test.
const API_KEY = 'fake-Key-7f3a9c21d4';
const DB_PASSWORD = 'Pw9-not-real-4417';
const DOTENV = `# local only\nAPI_KEY=${API_KEY}\nDB_PASSWORD="${DB_PASSWORD}"\nDEBUG=true\nPORT=5432\n`;

const STUB_SOURCE = `
import { createServer } from 'node:http';
createServer((req, res) => {
  req.on('data', () => {});
  req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
}).listen(0, '127.0.0.1', function () { process.stdout.write('PORT ' + this.address().port + '\\n'); });
`;

let home: string;
let repo: string;
let harborDir: string;
let server: ChildProcess;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-leak-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-leak-repo-'));
  harborDir = join(home, '.harbor');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  writeFileSync(join(repo, '.env'), DOTENV);

  server = spawn(process.execPath, ['--input-type=module', '-e', STUB_SOURCE], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<string>((done) => {
    server.stdout?.on('data', (chunk: Buffer) => {
      const match = /PORT (\d+)/.exec(chunk.toString());
      if (match) done(match[1]!);
    });
  });
  const apiBase = `http://127.0.0.1:${port}/v1`;
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase, origins: [ORIGIN], toolGuard: true }));
  writeFileSync(join(harborDir, 'guardrails-refreshed-at'), '', 'utf8');
});

afterEach(async () => {
  server.kill();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

function turnOn(ids: readonly string[], mode = 'block'): void {
  writeFileSync(
    join(harborDir, 'guardrails.synced.json'),
    JSON.stringify({ version: 1, workspaceId: 'ws_1', syncedAt: new Date(0).toISOString(), rules: ids.map((id) => ({ id, mode })) })
  );
}

/** One PostToolUse call as Claude Code sends it; the note to the agent, or ''. */
function after(toolName: string, toolInput: Record<string, unknown>, toolResponse: unknown): string {
  const result = spawnSync(process.execPath, [TOOL_HOOK], {
    input: JSON.stringify({
      session_id: 'leak-1',
      cwd: repo,
      hook_event_name: 'PostToolUse',
      tool_name: toolName,
      tool_input: toolInput,
      tool_response: toolResponse,
    }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  expect(result.status).toBe(0);
  const stdout = (result.stdout ?? '').trim();
  if (stdout === '') return '';
  const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: string } };
  return parsed.hookSpecificOutput?.additionalContext ?? '';
}

function fires(): Array<Record<string, unknown>> {
  const path = join(harborDir, 'guardrail-fires.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** A run-time-built name the read rules cannot see, which is the case this exists for. */
const SNEAKY = { command: `python3 -c "print(open('.e' + 'nv').read())"` };

describe('the leak catch', () => {
  it('catches a guarded secret in the output of a call no rule saw', () => {
    turnOn(['read-dotenv']);
    const note = after('Bash', SNEAKY, { stdout: DOTENV, stderr: '', interrupted: false });
    expect(note).toContain('holds a secret from `.env`');
    expect(note).toContain('Do not repeat it');
    expect(note).not.toContain(API_KEY);
    const [fire] = fires();
    expect(fire).toMatchObject({ candidate: 'read-dotenv', mode: 'block', via: 'leak', program: 'Bash' });
    // On the wire it stays a leak, and the path stays here.
    const wire = toOutgoingFire(fire) as Record<string, unknown>;
    expect(wire).toMatchObject({ candidateKey: 'read-dotenv', via: 'leak', mode: 'BLOCK' });
    expect(JSON.stringify(wire)).not.toContain('.env');
  });

  it('catches one value alone, and through Grep with no path', () => {
    turnOn(['read-dotenv'], 'hold');
    expect(after('Bash', { command: 'printenv API_KEY' }, { stdout: `${API_KEY}\n`, stderr: '' })).toContain('`.env`');
    expect(after('Grep', { pattern: 'PASSWORD', output_mode: 'content' }, `.env:3:DB_PASSWORD="${DB_PASSWORD}"`)).toContain(
      '`.env`'
    );
    expect(fires().map((f) => f.mode)).toEqual(['hold', 'hold']);
  });

  it('says nothing for a rule at Watch, or with the guard off', () => {
    turnOn(['read-dotenv'], 'observe');
    expect(after('Bash', SNEAKY, { stdout: DOTENV })).toBe('');
    turnOn(['read-dotenv']);
    writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN], toolGuard: false }));
    expect(after('Bash', SNEAKY, { stdout: DOTENV })).toBe('');
    expect(fires()).toEqual([]);
  });

  it('is not a leak when a read rule matched the call itself: a person decided', () => {
    turnOn(['read-dotenv'], 'hold');
    expect(after('Bash', { command: 'cat .env' }, { stdout: DOTENV })).toBe('');
    expect(after('Read', { file_path: join(repo, '.env') }, { type: 'text', file: { content: DOTENV } })).toBe('');
    expect(fires()).toEqual([]);
  });

  it('still counts a second guarded file the call read unseen', () => {
    turnOn(['read-dotenv'], 'hold');
    const prod = `PROD_NOTE=not-a-real-value-2\n`;
    writeFileSync(join(repo, '.env.production'), prod);
    const command = `cat .env; python3 -c "print(open('.env.' + 'production').read())"`;
    expect(after('Bash', { command }, { stdout: DOTENV + prod })).toContain('`.env.production`');
    expect(fires().map((f) => f.argv)).toEqual([[join(repo, '.env.production')]]);
  });

  it('says nothing for names only, a short value, or a file no rule guards', () => {
    turnOn(['read-dotenv']);
    const names = "grep -o '^[A-Za-z_][A-Za-z0-9_]*=' .env";
    expect(after('Bash', { command: names }, { stdout: 'API_KEY=\nDB_PASSWORD=\nDEBUG=\nPORT=\n' })).toBe('');
    expect(after('Bash', { command: 'echo $PORT $DEBUG' }, { stdout: '5432 true\n' })).toBe('');
    writeFileSync(join(repo, 'notes.txt'), `API_KEY=${API_KEY}\n`);
    turnOn(['read-cloud-credentials']);
    expect(after('Bash', { command: 'cat notes.txt' }, { stdout: `API_KEY=${API_KEY}\n` })).toBe('');
    expect(fires()).toEqual([]);
  });
});

describe('secretValues', () => {
  it('takes every long value in a .env and no name', () => {
    expect(secretValues(DOTENV, true)).toEqual([API_KEY, DB_PASSWORD]);
  });

  it('outside a .env, takes only keys named like a secret, and private key bodies', () => {
    const aws = '[default]\nregion = us-east-1\naws_access_key_id = AKIAFAKE0000EXAMPLE\naws_secret_access_key = fake/Secret+Key0000\n';
    expect(secretValues(aws, false)).toEqual(['AKIAFAKE0000EXAMPLE', 'fake/Secret+Key0000']);
    const kube = 'server: https://10.0.0.1:6443\nclient-key-data: LS0tFAKEbase64DATA0000\n';
    expect(secretValues(kube, false)).toEqual(['LS0tFAKEbase64DATA0000']);
    const key = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAAFAKEFAKE\n-----END OPENSSH PRIVATE KEY-----\n';
    expect(secretValues(key, false)).toEqual(['b3BlbnNzaC1rZXktdjEAAAAAFAKEFAKE']);
    expect(secretValues('machine api.example.com login me password fake-Netrc-9911\n', false)).toEqual(['fake-Netrc-9911']);
  });
});
