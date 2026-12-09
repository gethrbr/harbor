// The broken-rule check on a made-up Mac: which past runs a rule counts, and the
// transcript cache. Every path, rule and command here is invented.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { findBroken, forbidFolders, forbids } from '../knowledge/broken.js';
import type { KnowledgeItem, KnowledgeRepo, SourceKind } from '../knowledge/contract.js';
import { claudeProjectSlug, discover, mainRepoOf, repoOfCwd } from '../knowledge/discover.js';
import { clearCacheLine, clearKnowledgeCache } from '../commands/knowledge.js';
import { commandHistory, DROPPED, segmentText, throughSudo, type CommandRun } from '../knowledge/history.js';
import { codexTaskGroups, splitRules } from '../knowledge/split.js';
import { namedNodeMajor, namedPaths } from '../knowledge/stale.js';
import type { TranscriptRoots } from '../transcripts.js';

const NOW = Date.parse('2026-12-06T09:00:00.000Z');
const SESSION_AT = new Date('2026-12-01T10:00:00.000Z');
/** A rule sentence past the 200 characters a snapshot keeps of it. */
const LONG_RULE = `Use pnpm, never npm${', since the lockfile here is pnpm-lock.yaml'.repeat(8)}.`;

let home: string;
let app: string;
let worktree: string;
let other: string;
let roots: TranscriptRoots;
let projectsDir: string;

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
  utimesSync(path, SESSION_AT, SESSION_AT);
}

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { stdio: 'ignore' });
}

let turn = 0;
function claudeTurn(cwd: string, command: string): string {
  turn += 1;
  return JSON.stringify({
    type: 'assistant',
    timestamp: new Date(SESSION_AT.getTime() + turn * 60_000).toISOString(),
    cwd,
    sessionId: 'session-1',
    message: { content: [{ type: 'tool_use', id: `t${turn}`, name: 'Bash', input: { command } }] },
  });
}

function item(id: string, kind: SourceKind, path: string, text: string, repoId: string | null): KnowledgeItem {
  return { id, text, source: { kind, path, line: 1 }, repoId, loadedBy: ['claude'], heading: null, writtenAt: null };
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-knowledge-broken-')));
  app = join(home, 'code', 'app');
  worktree = join(home, 'code', 'app-feature');
  other = join(home, 'code', 'other');
  mkdirSync(app, { recursive: true });
  mkdirSync(other, { recursive: true });
  git('init', '-q', app);
  put(join(app, 'README.md'), '# app\n');
  git('-C', app, 'add', 'README.md');
  git('-C', app, 'commit', '-q', '-m', 'first');
  git('-C', app, 'worktree', 'add', '-q', worktree);
  projectsDir = join(home, '.claude', 'projects');
  roots = { claude: projectsDir, codex: join(home, '.codex', 'sessions'), cursor: join(home, '.cursor', 'projects') };
  turn = 0;
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('the broken-rule check', () => {
  it('counts only runs of the forbidden command, in the repo, worktree or project the rule is for', async () => {
    put(
      join(projectsDir, claudeProjectSlug(app), 'session-1.jsonl'),
      [
        claudeTurn(app, `cd ${app} && git status`),
        claudeTurn(app, 'git clean'),
        claudeTurn(worktree, 'git clean -x'),
        claudeTurn(other, 'git clean'),
        claudeTurn(app, 'echo "git clean" | cat'),
        claudeTurn(app, 'git reset --hard HEAD~1'),
        claudeTurn(other, 'git reset --hard'),
        claudeTurn(app, 'cp src/a.ts /tmp/a.ts.bak'),
        claudeTurn(other, 'npm ci'),
      ].join('\n') + '\n'
    );
    const memoryNote = join(projectsDir, claudeProjectSlug(app), 'memory', 'no-reset.md');
    const mentionNote = join(projectsDir, claudeProjectSlug(app), 'memory', 'mutation-testing.md');
    const repo: KnowledgeRepo = { id: 'app', name: 'app', path: app, origin: null };
    const evidence = await findBroken({
      sources: [
        { item: item('repo-rule', 'claude-md', join(app, 'CLAUDE.md'), 'Never run `git clean` here.', 'app'), text: 'Never run `git clean` here.' },
        // A memory note's forbid sits in its body; the item holds only its title.
        {
          item: item('memory-rule', 'claude-memory', memoryNote, 'Resets lose work', 'app'),
          text: '---\ndescription: Resets lose work\n---\n- Never `git reset --hard`; clean nothing either.\n',
        },
        {
          item: item('mention', 'claude-memory', mentionNote, 'Back up the config', 'app'),
          text: 'Back up the config: `cp app.env app.env.bak`, edit, restore with `cp`.\n',
        },
        { item: item('global', 'global-claude-md', join(home, '.claude', 'CLAUDE.md'), LONG_RULE, null), text: LONG_RULE },
        // Only Codex loads it, and only Claude Code ran these.
        {
          item: { ...item('codex-only', 'global-agents-md', join(home, '.codex', 'AGENTS.md'), 'Never `git clean`', null), loadedBy: ['codex'] },
          text: 'Never `git clean`',
        },
      ],
      repos: [repo],
      claudeProjectsDir: projectsDir,
      claudeProjects: new Map([[claudeProjectSlug(app), app]]),
      roots,
      days: 30,
      now: NOW,
      cachePath: null,
    });
    // Each run says which sentence of the rule it broke: for a memory note, a line of its body.
    expect(evidence.find((row) => row.itemId === 'memory-rule')?.forbid).toBe('Never `git reset --hard`; clean nothing either.');
    expect(evidence.find((row) => row.itemId === 'global')?.forbid).toBe(LONG_RULE.slice(0, 200));
    expect(evidence.map((row) => `${row.itemId}: ${row.command}`)).toEqual([
      'repo-rule: git clean',
      'repo-rule: git clean -x',
      'memory-rule: git reset --hard HEAD~1',
      'global: npm ci',
    ]);
  });

  it('counts a forbidden wrapper by what a run went through, and "bare" only with nothing after it', async () => {
    put(
      join(projectsDir, claudeProjectSlug(app), 'session-1.jsonl'),
      [
        claudeTurn(app, 'sudo rm -rf /tmp/cache'),
        claudeTurn(app, 'rm -rf /tmp/cache'),
        claudeTurn(app, 'npx tsc --noEmit'),
        claudeTurn(app, 'npm run build'),
        claudeTurn(app, 'bun test'),
        claudeTurn(app, 'bun test src/a.test.ts'),
        claudeTurn(app, 'sudo npm install'),
        claudeTurn(app, 'npm install'),
        claudeTurn(app, 'git add .'),
        claudeTurn(app, 'git add src/a.ts'),
        claudeTurn(app, 'pnpm test:all'),
        claudeTurn(app, 'echo "sudo git push" && git push'),
      ].join('\n') + '\n'
    );
    const file = join(app, 'CLAUDE.md');
    const rule = (id: string, text: string): { item: KnowledgeItem; text: string; context: string } => ({
      item: item(id, 'claude-md', file, text, 'app'),
      text,
      context: `Use \`npm run\` for scripts.\n\n${text}`,
    });
    const evidence = await findBroken({
      sources: [
        rule('sudo', 'Never run `sudo` from a tool call.'),
        rule('npx', 'Never use `npx`.'),
        rule('bare', 'Always `bun run test`, never bare `bun test` over a directory.'),
        rule('sudo-npm', 'Never `sudo npm install`.'),
        rule('dot', 'Never `git add -A` or `git add .`.'),
        rule('script', 'Never run `pnpm test:all`, `test:parallel`.'),
      ],
      repos: [{ id: 'app', name: 'app', path: app, origin: null }],
      claudeProjectsDir: projectsDir,
      claudeProjects: new Map([[claudeProjectSlug(app), app]]),
      roots,
      days: 30,
      now: NOW,
      cachePath: null,
    });
    expect(evidence.map((row) => `${row.itemId}: ${row.command}`)).toEqual([
      'sudo: sudo rm -rf /tmp/cache',
      'npx: npx tsc --noEmit',
      'bare: bun test',
      'sudo: sudo npm install',
      'sudo-npm: sudo npm install',
      'dot: git add .',
      'script: pnpm test:all',
    ]);
  });
});

describe('runs a rule should not count', () => {
  const options = (sources: { item: KnowledgeItem; text: string }[]): Parameters<typeof findBroken>[0] => ({
    sources,
    repos: [{ id: 'app', name: 'app', path: app, origin: null }],
    claudeProjectsDir: projectsDir,
    claudeProjects: new Map([[claudeProjectSlug(app), app]]),
    roots,
    days: 30,
    now: NOW,
    cachePath: null,
  });

  it('skips a run another rule that applies there asks for: the two rules disagree', async () => {
    mkdirSync(join(app, 'packages', 'cli'), { recursive: true });
    put(
      join(projectsDir, claudeProjectSlug(app), 'session-1.jsonl'),
      [
        claudeTurn(join(app, 'packages', 'cli'), 'npx tsc --noEmit'),
        claudeTurn(join(app, 'packages', 'cli'), 'npx tsc --noEmit -p .'),
        claudeTurn(join(app, 'packages', 'cli'), 'git add -A'),
      ].join('\n') + '\n'
    );
    // The real pair: a memory note bans it for some packages, the global CLAUDE.md asks for it.
    const note = join(projectsDir, claudeProjectSlug(app), 'memory', 'typecheck.md');
    const ban = 'run `npm run typecheck --workspace packages/<pkg>` for mcp-server, cli and ai, never `npx tsc --noEmit`. Never `git add -A`.';
    const banned = { item: item('ban', 'claude-memory', note, 'Typecheck', 'app'), text: ban };
    const global = '- Run TypeScript check: `npx tsc --noEmit`';
    const asks = { item: item('global', 'global-claude-md', join(home, 'global', 'CLAUDE.md'), global, null), text: global };

    const alone = await findBroken(options([banned]));
    expect(alone.map((row) => `${row.itemId}: ${row.command}`)).toEqual([
      'ban: npx tsc --noEmit',
      'ban: npx tsc --noEmit -p .',
      'ban: git add -A',
    ]);
    // With the rule that asks for it, only the run no rule asks for still counts.
    const both = await findBroken(options([banned, asks]));
    expect(both.map((row) => `${row.itemId}: ${row.command}`)).toEqual(['ban: git add -A']);
    // An ask covers only the agents that load it.
    const codexAsk = { ...asks, item: { ...asks.item, loadedBy: ['codex' as const] } };
    expect(await findBroken(options([banned, codexAsk]))).toHaveLength(3);
  });

  it('skips a run that only looks under the subcommand a rule bans', async () => {
    put(
      join(projectsDir, claudeProjectSlug(app), 'session-1.jsonl'),
      [
        claudeTurn(app, 'brew services list'),
        claudeTurn(app, 'brew services start postgresql@17'),
        claudeTurn(app, 'brew install postgresql@17'),
        claudeTurn(app, 'brew info postgresql@17'),
      ].join('\n') + '\n'
    );
    const text = 'Run local dev services with Docker Compose in the repo, never `brew install` / `brew services`.';
    const evidence = await findBroken(options([{ item: item('brew', 'claude-md', join(app, 'CLAUDE.md'), text, 'app'), text }]));
    expect(evidence.map((row) => row.command)).toEqual(['brew services start postgresql@17', 'brew install postgresql@17']);
  });
});

describe('a rule that names a runner or a folder', () => {
  it('counts a run only through that runner, and only inside the folders it names', async () => {
    for (const folder of ['packages/cli', 'packages/api', 'packages/web', 'packages/db/src']) put(join(app, folder, 'index.ts'), '\n');
    const at = (folder: string): string => join(app, folder);
    put(
      join(projectsDir, claudeProjectSlug(app), 'session-1.jsonl'),
      [
        claudeTurn(at('packages/cli'), 'npx tsc --watch'),
        claudeTurn(at('packages/cli'), 'tsc --watch'),
        claudeTurn(at('packages/cli'), 'pnpm exec tsc --watch'),
        claudeTurn(at('packages/web'), 'npx tsc --watch'),
        claudeTurn(app, 'cd packages/api && npx tsc --watch'),
        claudeTurn(app, 'npx tsc --watch'),
        claudeTurn(at('packages/db/src'), 'npx drizzle-kit drop'),
        claudeTurn(at('packages/cli'), 'npx drizzle-kit drop'),
        claudeTurn(at('packages/web'), 'git clean'),
      ].join('\n') + '\n'
    );
    const rules: Array<[string, string]> = [
      ['tsc', 'For cli and api, never `npx tsc --watch`; use the dev script.'],
      ['reset', 'Never `npx drizzle-kit drop` in packages/db.'],
      // "speed" is no folder in this repo: the rule applies everywhere.
      ['stash', 'For speed, never `git clean`.'],
    ];
    const evidence = await findBroken({
      sources: rules.map(([id, text]) => ({ item: item(id, 'claude-md', join(app, 'CLAUDE.md'), text, 'app'), text })),
      repos: [{ id: 'app', name: 'app', path: app, origin: null }],
      claudeProjectsDir: projectsDir,
      claudeProjects: new Map([[claudeProjectSlug(app), app]]),
      roots,
      days: 30,
      now: NOW,
      cachePath: null,
    });
    expect(evidence.map((row) => `${row.itemId}: ${row.command}`)).toEqual([
      'tsc: npx tsc --watch',
      'tsc: npx tsc --watch',
      'reset: npx drizzle-kit drop',
      'stash: git clean',
    ]);
  });

  it('reads the folders from the sentence', () => {
    expect(forbidFolders('For worker, cli and ai, never `npx tsc --watch`.')).toEqual(['worker', 'cli', 'ai']);
    expect(forbidFolders('In the `web` package, do not run `npm ci`.')).toEqual(['web']);
    // The place clause can sit mid-sentence, right before the forbid word.
    expect(forbidFolders('Run `make lint PKG=<pkg>` for api, web and ui, never `npx tsc`.')).toEqual(['api', 'web', 'ui']);
    expect(forbidFolders('Never `npm publish` from inside packages/cli/ or in `packages/ai`.')).toEqual(['packages/cli', 'packages/ai']);
    expect(forbidFolders('Never `git clean` while a run is in progress.')).toEqual([]);
    // "for a and for b, never": the last opener before the forbid word.
    expect(forbidFolders('Only for speed and for cli, never `npx tsc`.')).toEqual(['cli']);
  });

  /**
   * Lines built to make a backtracking pattern take quadratic time or worse, 50 KB each.
   * Every reader of rule text must finish each well under 50 ms.
   */
  it('reads a 50 KB hostile line in linear time', () => {
    const size = 50_000;
    const lines = [
      `For ${'a '.repeat(size / 2)}x`,
      `${'for '.repeat(size / 4)}x. never`,
      `Run it for ${'cli, '.repeat(size / 5)}and then never`,
      `Never ${'.'.repeat(size)}x`,
      `Never git${'.'.repeat(size)}`,
      `${'['.repeat(size)}x`,
      `# ${' '.repeat(size)}x`,
      `# Task Group: ${' '.repeat(size)}x`,
      `scope: ${' '.repeat(size)}x`,
      `|${' |'.repeat(size / 2)}x`,
      `\`${'a/'.repeat(size / 2)}`,
      `Never \`npx tsc\` in ${'packages '.repeat(size / 9)}x`,
      `node ${' '.repeat(size)}x`,
    ];
    const slow: string[] = [];
    for (const line of lines) {
      const started = performance.now();
      forbids(line);
      forbidFolders(line);
      splitRules(line);
      codexTaskGroups(`${line}\n${line}\n`);
      namedPaths(line, [tmpdir()]);
      namedNodeMajor(line);
      const ms = performance.now() - started;
      if (ms >= 50) slow.push(`${line.slice(0, 20)}…: ${Math.round(ms)} ms`);
    }
    expect(slow).toEqual([]);
  });
});

describe('worktrees', () => {
  it('fold into their main repo, by the git common dir', () => {
    const agentTree = join(app, '.claude', 'worktrees', 'agent-1');
    git('-C', app, 'worktree', 'add', '-q', agentTree);
    const scratchCopy = join(home, 'scratch', 'copy');
    git('-C', app, 'worktree', 'add', '-q', scratchCopy);
    mkdirSync(join(worktree, 'src'), { recursive: true });

    expect(repoOfCwd(join(worktree, 'src'))).toBe(app);
    expect(repoOfCwd(agentTree)).toBe(app);
    expect(repoOfCwd(scratchCopy)).toBe(app);
    expect(repoOfCwd(app)).toBe(app);
    expect(repoOfCwd(other)).toBeNull();
    // A submodule's `.git` file names a git dir with no `commondir`: it is its own repo.
    const sub = join(home, 'code', 'with-sub', 'lib');
    put(join(home, 'code', 'with-sub', '.git', 'modules', 'lib', 'HEAD'), 'ref: refs/heads/main\n');
    put(join(sub, '.git'), 'gitdir: ../.git/modules/lib\n');
    expect(mainRepoOf(sub)).toBe(sub);
  });

  it('are one repo in discovery, with their Claude projects mapped to it', async () => {
    const agentTree = join(app, '.claude', 'worktrees', 'agent-1');
    git('-C', app, 'worktree', 'add', '-q', agentTree);
    for (const cwd of [app, worktree, agentTree]) {
      put(join(projectsDir, claudeProjectSlug(cwd), 'session.jsonl'), `${claudeTurn(cwd, 'git status')}\n`);
    }
    const savedHarborHome = process.env['HARBOR_HOME'];
    process.env['HARBOR_HOME'] = join(home, '.harbor');
    try {
      const found = await discover({ home, claudeDir: join(home, '.claude'), roots, now: NOW, days: 30, skipUnder: [] });
      expect(found.repos.map((repo) => repo.path)).toEqual([app]);
      for (const cwd of [app, worktree, agentTree]) expect(found.claudeProjects.get(claudeProjectSlug(cwd))).toBe(app);
    } finally {
      if (savedHarborHome === undefined) delete process.env['HARBOR_HOME'];
      else process.env['HARBOR_HOME'] = savedHarborHome;
    }
  });
});

/** Each run as the segments the cache keeps, one line per segment. */
function segmentLines(runs: readonly CommandRun[]): string[] {
  return runs.flatMap((run) => run.segments.map(segmentText));
}

describe('the command history cache', () => {
  const since = NOW - 30 * 24 * 60 * 60_000;
  let cache: string;
  beforeEach(() => {
    cache = join(home, '.harbor', 'cache', 'knowledge-commands.json');
  });

  it('parses a transcript once, and again only when it changes', async () => {
    const transcript = join(projectsDir, claudeProjectSlug(app), 'session-1.jsonl');
    put(transcript, `${claudeTurn(app, 'git status')}\n`);

    const first = await commandHistory(roots, since, { cachePath: cache });
    expect(first).toMatchObject({ parsed: 1, files: 1 });
    expect(segmentLines(first.runs)).toEqual(['git status']);
    expect(statSync(cache).mode & 0o777).toBe(0o600);

    const second = await commandHistory(roots, since, { cachePath: cache });
    expect(second.parsed).toBe(0);
    expect(second.runs).toEqual(first.runs);

    put(transcript, `${claudeTurn(app, 'git status')}\n${claudeTurn(app, 'git log')}\n`);
    utimesSync(transcript, new Date(SESSION_AT.getTime() + 1000), new Date(SESSION_AT.getTime() + 1000));
    const third = await commandHistory(roots, since, { cachePath: cache });
    expect(third.parsed).toBe(1);
    expect(segmentLines(third.runs)).toEqual(['git status', 'git log']);
  });

  it('keeps segments, never the line: no quoted string, heredoc body or assigned value', async () => {
    put(
      join(projectsDir, claudeProjectSlug(app), 'session-1.jsonl'),
      [
        claudeTurn(app, 'API_TOKEN=made-up-token-41 git commit -m "made up private words" && git push --force origin main'),
        claudeTurn(app, "node - <<'EOF'\nmade-up heredoc line\nEOF"),
        claudeTurn(app, 'export DB_URL=postgres://made:up@db.invalid/app; curl --data-raw=made-up-body https://example.invalid'),
        claudeTurn(app, 'git -c user.signingkey=made-up-key-9 log | grep made-up-pattern'),
        claudeTurn(app, "bash -c 'git clean -x'"),
        // Nothing here a rule can forbid: no run is kept.
        claudeTurn(app, `cd ${app} && ls made-up-folder`),
      ].join('\n') + '\n'
    );
    const read = await commandHistory(roots, since, { cachePath: cache });
    expect(segmentLines(read.runs)).toEqual([
      `git commit -m ${DROPPED}`,
      'git push --force origin main',
      'node -',
      'curl --data-raw= https://example.invalid',
      'git -c user.signingkey= log',
      'git clean -x',
    ]);
    expect(read.runs).toHaveLength(5);
    const kept = readFileSync(cache, 'utf8');
    for (const secret of [
      'made-up-token-41',
      'made up private words',
      'made-up heredoc line',
      'postgres',
      'made-up-body',
      'made-up-key-9',
      'made-up-pattern',
      'made-up-folder',
      "'git clean -x'",
    ]) {
      expect(kept).not.toContain(secret);
    }
  });

  it('keeps the session and folder once per transcript, and a run’s own only where it differs', async () => {
    put(
      join(projectsDir, claudeProjectSlug(app), 'session-1.jsonl'),
      [claudeTurn(app, 'git status'), claudeTurn(app, 'git log'), claudeTurn(other, 'git push')].join('\n') + '\n'
    );
    const first = await commandHistory(roots, since, { cachePath: cache });
    const kept = readFileSync(cache, 'utf8');
    expect(kept.split('"session-1"')).toHaveLength(2);
    expect(kept.split(JSON.stringify(app))).toHaveLength(2);
    expect(first.runs.map((run) => [run.cwd, run.session, run.vendor])).toEqual([
      [app, 'session-1', 'claude'],
      [app, 'session-1', 'claude'],
      [other, 'session-1', 'claude'],
    ]);
    // Read back from the cache, every run has them again.
    const second = await commandHistory(roots, since, { cachePath: cache });
    expect(second.parsed).toBe(0);
    expect(second.runs).toEqual(first.runs);
  });

  it('drops a transcript that is gone', async () => {
    const gone = join(projectsDir, claudeProjectSlug(app), 'session-2.jsonl');
    put(join(projectsDir, claudeProjectSlug(app), 'session-1.jsonl'), `${claudeTurn(app, 'git status')}\n`);
    put(gone, `${claudeTurn(app, 'git log')}\n`);
    await commandHistory(roots, since, { cachePath: cache });
    expect(readFileSync(cache, 'utf8')).toContain('session-2.jsonl');

    rmSync(gone);
    const read = await commandHistory(roots, since, { cachePath: cache });
    expect(read).toMatchObject({ parsed: 0, files: 1 });
    expect(readFileSync(cache, 'utf8')).not.toContain('session-2.jsonl');
  });

  it('stays under its cap by dropping the oldest transcripts first', async () => {
    const older = join(projectsDir, claudeProjectSlug(app), 'older.jsonl');
    const newer = join(projectsDir, claudeProjectSlug(app), 'newer.jsonl');
    put(older, `${claudeTurn(app, 'git log')}\n`);
    put(newer, `${claudeTurn(app, 'git status')}\n`);
    utimesSync(newer, new Date(SESSION_AT.getTime() + 60_000), new Date(SESSION_AT.getTime() + 60_000));

    await commandHistory(roots, since, { cachePath: cache });
    // Room for one transcript, not two.
    const cap = Math.ceil(statSync(cache).size * 0.75);
    const read = await commandHistory(roots, since, { cachePath: cache, maxCacheBytes: cap });
    // A transcript left out of the cache is still read for this scan.
    expect(segmentLines(read.runs).sort()).toEqual(['git log', 'git status']);
    expect(statSync(cache).size).toBeLessThanOrEqual(cap);
    const kept = readFileSync(cache, 'utf8');
    expect(kept).toContain('newer.jsonl');
    expect(kept).not.toContain('older.jsonl');
  });

  it('replaces a cache from the version that kept whole lines', async () => {
    put(join(projectsDir, claudeProjectSlug(app), 'session-1.jsonl'), `${claudeTurn(app, 'git status')}\n`);
    put(cache, JSON.stringify({ version: 1, files: { old: { size: 1, mtimeMs: 1, calls: [{ call: { command: 'made-up old line' } }] } } }));
    const read = await commandHistory(roots, since, { cachePath: cache });
    expect(read.parsed).toBe(1);
    expect(readFileSync(cache, 'utf8')).not.toContain('made-up old line');
  });

  it('reads a damaged cache as no cache', async () => {
    put(join(projectsDir, claudeProjectSlug(app), 'session-1.jsonl'), `${claudeTurn(app, 'git status')}\n`);
    put(cache, '{ not json');
    const read = await commandHistory(roots, since, { cachePath: cache });
    expect(read).toMatchObject({ parsed: 1 });
    expect(segmentLines(read.runs)).toEqual(['git status']);
  });

  it('is deleted by harbor knowledge --clear-cache', async () => {
    put(join(projectsDir, claudeProjectSlug(app), 'session-1.jsonl'), `${claudeTurn(app, 'git status')}\n`);
    await commandHistory(roots, since, { cachePath: cache });
    const cleared = await clearKnowledgeCache(cache);
    expect(cleared.kind).toBe('cleared');
    expect(existsSync(cache)).toBe(false);
    expect(clearCacheLine(cleared)).toContain('The next scan reads every session again.');
    const again = await clearKnowledgeCache(cache);
    expect(again.kind).toBe('none');
    expect(clearCacheLine(again)).toContain('nothing to delete');
  });
});

describe('a run through sudo', () => {
  it('is one where a sudo opens the command the program runs in', () => {
    expect(throughSudo({ program: 'git' }, 'sudo -u deploy git push')).toBe(true);
    expect(throughSudo({ program: 'rm' }, 'cd /srv && sudo rm -rf cache')).toBe(true);
    expect(throughSudo({ program: 'git' }, 'sudo ls && git push')).toBe(false);
    expect(throughSudo({ program: 'git' }, 'echo "sudo git push" && git push')).toBe(false);
    expect(throughSudo({ program: 'git' }, 'git commit -m "use sudo git"')).toBe(false);
    expect(throughSudo({ program: 'npm' }, 'npm install')).toBe(false);
  });
});
