// QA round 2: the snapshot must carry the text of every file the backend
// offers to change. DELETE /items/:id on a memory note needs the note's text
// (to bring it back on undo) and its MEMORY.md (to drop the link line).

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { claudeProjectSlug } from '../knowledge/discover.js';
import { scanKnowledge } from '../knowledge/scan.js';

let home: string;
let saved: string | undefined;

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(process.env['KM_QA_ROOT'] ?? tmpdir(), 'qa-files-')));
  saved = process.env['HARBOR_HOME'];
  process.env['HARBOR_HOME'] = join(home, '.harbor');
});

afterEach(() => {
  if (saved === undefined) delete process.env['HARBOR_HOME'];
  else process.env['HARBOR_HOME'] = saved;
  rmSync(home, { recursive: true, force: true });
});

describe('a repo with no git remote', () => {
  it('is sent with the local key Harbor binds it under, not origin null', async () => {
    const repo = join(home, 'code', 'local-only');
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]): string =>
      execFileSync('git', ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
    git('init', '-q');
    put(join(repo, 'CLAUDE.md'), '- Use pnpm.\n');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    const root = git('rev-list', '--max-parents=0', 'HEAD').trim();
    put(
      join(home, '.harbor', 'repos.json'),
      JSON.stringify({ version: 1, repos: [{ originUrl: `https://local-repo.harbor.invalid/${root}`, path: repo, addedAt: '2026-11-01T00:00:00.000Z' }] })
    );
    const snapshot = await scanKnowledge({
      home,
      env: {},
      now: new Date('2026-12-06T09:00:00.000Z'),
      agents: { claude: true, codex: false, cursor: false, copilot: false, gemini: false, opencode: false, antigravity: false },
      skipUnder: [],
      historyCache: null,
    });
    expect(snapshot.repos.find((r) => r.path === repo)?.origin).toBe(`https://local-repo.harbor.invalid/${root}`);
  });
});

describe('files the backend can change', () => {
  it('carries the text of a Claude memory note and its MEMORY.md', async () => {
    const repo = join(home, 'code', 'app');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q', repo], { stdio: 'ignore' });
    put(join(repo, 'CLAUDE.md'), '- Use pnpm.\n');
    put(
      join(home, '.harbor', 'repos.json'),
      JSON.stringify({ version: 1, repos: [{ originUrl: 'github.com/example/app', path: repo, addedAt: '2026-11-01T00:00:00.000Z' }] })
    );
    const memory = join(home, '.claude', 'projects', claudeProjectSlug(repo), 'memory');
    put(join(memory, 'MEMORY.md'), '# Memory\n- [Flaky](flaky.md) - run it alone\n');
    put(join(memory, 'flaky.md'), '# The checkout test is flaky\nRun it alone.\n');

    const snapshot = await scanKnowledge({
      home,
      env: {},
      now: new Date('2026-12-06T09:00:00.000Z'),
      agents: { claude: true, codex: false, cursor: false, copilot: false, gemini: false, opencode: false, antigravity: false },
      skipUnder: [],
      historyCache: null,
    });
    expect(snapshot.items.some((i) => i.source.path === join(memory, 'flaky.md'))).toBe(true);
    const paths = (snapshot.files ?? []).map((f) => f.path);
    expect(paths).toContain(join(memory, 'flaky.md'));
    expect(paths).toContain(join(memory, 'MEMORY.md'));
  });
});
