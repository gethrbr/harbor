import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as CheckCommand from '../commands/check.js';
import type * as Index from '../index.js';

// `harbor check --files`: the hook's own file matcher, asked about the files a change touched.
// Every module reads HARBOR_HOME when it is imported, so each test imports them fresh, under
// a HOME of its own: nothing here reads or writes the real ~/.harbor.

const ORIGIN = 'https://github.com/acme/widgets.git';

let home: string;
let repo: string;
let harborDir: string;
let check: typeof CheckCommand;
let cli: typeof Index;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-files-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-files-repo-'));
  harborDir = join(home, '.harbor');
  mkdirSync(harborDir, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: repo });
  spawnSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN], toolGuard: true }));
  vi.stubEnv('HOME', home);
  vi.stubEnv('HARBOR_HOME', harborDir);
  vi.resetModules();
  check = await import('../commands/check.js');
  cli = await import('../index.js');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await rm(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function arm(list: unknown[]): void {
  writeFileSync(join(harborDir, 'guardrails.json'), JSON.stringify({ rules: list }));
}

describe('harbor check --files', () => {
  it('names the rule an edit of an applied migration breaks, in its own words', async () => {
    arm([{ id: 'edit-applied-migration', mode: 'hold' }]);
    const result = await check.runFileCheck({
      cwd: repo,
      files: check.fileTargets(['prisma/migrations/20260101_init/migration.sql', 'src/app.ts']),
    });
    expect(result.files).toHaveLength(1);
    expect(result.files[0]?.path).toBe('prisma/migrations/20260101_init/migration.sql');
    expect(result.files[0]?.matches[0]).toMatchObject({ ruleId: 'edit-applied-migration', mode: 'hold' });
    expect(result.files[0]?.matches[0]?.rule).toContain('changes its checksum');
  });

  it('never flags a new migration: adding one is the right move', async () => {
    arm([{ id: 'edit-applied-migration', mode: 'hold' }]);
    const result = await check.runFileCheck({ cwd: repo, files: check.fileTargets(['write:prisma/migrations/20260102_next/migration.sql']) });
    expect(result.files).toEqual([]);
  });

  it('matches a synced rule by its glob, with its title as the words', async () => {
    arm([{ id: 'r_1', mode: 'block', pathGlob: ['secrets/**'], why: 'Never touch the secrets folder' }]);
    const result = await check.runFileCheck({ cwd: repo, files: check.fileTargets(['secrets/prod.json', 'write:secrets/new.json', 'docs/a.md']) });
    expect(result.files.map((file) => file.path)).toEqual(['secrets/prod.json', 'secrets/new.json']);
    expect(result.files[0]?.matches).toEqual([{ ruleId: 'r_1', mode: 'block', rule: 'Never touch the secrets folder' }]);
  });

  it('flags nothing when no rule is turned on, not even a built-in one', async () => {
    const result = await check.runFileCheck({ cwd: repo, files: check.fileTargets(['.env', '.github/workflows/ci.yml']) });
    expect(result.files).toEqual([]);
    expect(check.renderFileCheck(result)).toBe('No file rule in this repo matches these changes.');
  });

  it('says outside a repo that guardrails follow a repo', async () => {
    const plain = await mkdtemp(join(tmpdir(), 'harbor-files-plain-'));
    try {
      const failed = await check.runFileCheck({ cwd: plain, files: check.fileTargets(['a.ts']) }).catch((err: unknown) => err);
      expect(failed).toBeInstanceOf(check.NoRepoToCheckError);
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  it('refuses an empty list', async () => {
    await expect(check.runFileCheck({ cwd: repo, files: [] })).rejects.toBeInstanceOf(check.NoFilesError);
  });

  it('reads edit: and write: off each word, and drops an empty one', () => {
    expect(check.fileTargets(['a.ts', 'edit:b.ts', 'write:c.ts', 'write:', ''])).toEqual([
      { path: 'a.ts', tool: 'edit' },
      { path: 'b.ts', tool: 'edit' },
      { path: 'c.ts', tool: 'write' },
    ]);
  });

  it('takes the files after a bare --, flags and all', () => {
    const parsed = cli.parseArgs(['check', '--files', '--json', '--cwd', '/repo', '--', 'write:--odd.ts', 'a.ts']);
    expect(parsed.flags).toMatchObject({ files: true, json: true });
    expect(parsed.afterDashes).toEqual(['write:--odd.ts', 'a.ts']);
  });

  it('prints the answer as JSON from the command, with --files read as its own flag, not a typo of --file', async () => {
    arm([{ id: 'write-dotenv', mode: 'block' }]);
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
    expect(await cli.main(['check', '--files', '--json', '--cwd', repo, '--', 'edit:.env', 'src/a.ts'])).toBe(0);
    const printed = JSON.parse(out.join('')) as { files: { path: string; matches: { ruleId: string }[] }[] };
    expect(printed.files).toEqual([{ path: '.env', matches: [expect.objectContaining({ ruleId: 'write-dotenv', mode: 'block' })] }]);
  });
});
