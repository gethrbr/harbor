/**
 * Native Claude Code transcript discovery (`claude-chats.ts`) in `harbor threads`:
 * sessions without a Harbor snapshot (run while Harbor was off or older than the 7-day
 * snapshot window) still show up for followed repos, while unfollowed and temp folders
 * stay out.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runThreads } from '../commands/threads.js';

let root: string;
let home: string;
let projects: string;
let repo: string;
let otherRepo: string;

const ORIGIN = 'https://github.com/acme/sway';
const OTHER_ORIGIN = 'https://github.com/acme/other';

function initGit(dir: string, remote: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
}

function writeJsonl(dir: string, name: string, rows: readonly unknown[]): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'harbor-claude-chats-'));
  home = join(root, 'harbor');
  projects = join(root, 'claude-projects');
  repo = join(root, 'sway-checkout');
  otherRepo = join(root, 'other-checkout');
  mkdirSync(home, { recursive: true });
  vi.stubEnv('HARBOR_HOME', home);
  initGit(repo, `${ORIGIN}.git`);
  initGit(otherRepo, `${OTHER_ORIGIN}.git`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('Claude Code sessions without snapshots', () => {
  it('lists Claude Code transcripts from followed repos and skips unfollowed or temp folders', async () => {
    writeJsonl(join(projects, 'sway-slug'), '11111111-1111-4111-8111-111111111111.jsonl', [
      {
        type: 'user',
        cwd: repo,
        gitBranch: 'feat/landing',
        timestamp: '2026-12-27T10:00:00.000Z',
        message: { role: 'user', content: 'Audit our SEO landing page copy' },
      },
      {
        type: 'assistant',
        cwd: repo,
        gitBranch: 'feat/landing',
        timestamp: '2026-12-27T10:02:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Found three broken headings and fixed them.' }] },
      },
    ]);
    // Sidechain agent file must not be listed as a top-level chat.
    writeJsonl(join(projects, 'sway-slug'), 'agent-sub123.jsonl', [
      {
        type: 'user',
        cwd: repo,
        timestamp: '2026-12-27T10:01:00.000Z',
        message: { role: 'user', content: 'subagent task' },
      },
    ]);
    // Unfollowed repo stays out.
    writeJsonl(join(projects, 'other-slug'), '22222222-2222-4222-8222-222222222222.jsonl', [
      {
        type: 'user',
        cwd: otherRepo,
        timestamp: '2026-12-27T11:00:00.000Z',
        message: { role: 'user', content: 'Do not list me' },
      },
    ]);

    const result = await runThreads({
      claudeProjects: projects,
      origins: [ORIGIN],
      // Allow our test root outside the default temp-folder filter.
      tempRoots: ['/nonexistent-temp-root'],
    });

    expect(result.threads).toHaveLength(1);
    expect(result.threads[0]).toMatchObject({
      id: '11111111-1111-4111-8111-111111111111',
      vendor: 'claude',
      originUrl: ORIGIN,
      repo: 'sway',
      branch: 'feat/landing',
      cwd: repo,
      reply: 'Found three broken headings and fixed them.',
      title: 'Audit our SEO landing page copy',
    });
  });

  it('prefers an existing snapshot over the transcript copy for the same session id', async () => {
    const id = '33333333-3333-4333-8333-333333333333';
    mkdirSync(join(home, 'handoff'), { recursive: true });
    writeFileSync(
      join(home, 'handoff', `snap-claude-${id}.json`),
      JSON.stringify({
        v: 1,
        vendor: 'claude',
        sessionId: id,
        originUrl: ORIGIN,
        cwd: repo,
        branch: 'main',
        prompts: [{ at: '2026-12-28T07:00:00.000Z', text: 'From snapshot' }],
        lastReply: 'Snapshot reply',
        at: '2026-12-28T07:05:00.000Z',
      })
    );
    writeJsonl(join(projects, 'sway-slug'), `${id}.jsonl`, [
      {
        type: 'user',
        cwd: repo,
        timestamp: '2026-12-28T07:00:00.000Z',
        message: { role: 'user', content: 'From transcript' },
      },
    ]);

    const result = await runThreads({
      claudeProjects: projects,
      origins: [ORIGIN],
      tempRoots: ['/nonexistent-temp-root'],
    });

    expect(result.threads).toHaveLength(1);
    expect(result.threads[0]?.reply).toBe('Snapshot reply');
    expect(result.threads[0]?.prompts[0]?.text).toBe('From snapshot');
  });
});
