// Restore behind the bridge: the page's values are read as unknown, nothing is
// written before the person says yes, and a change's files come back from the
// versions the CLI's applier kept. A scratch HARBOR_HOME and folder only.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyFileChanges } from '../../../cli/src/knowledge/apply/apply.js';
import type { Change } from '../../../cli/src/knowledge/apply/changes.js';
import type { HistoryRow } from '../local-app.js';
import { asVersionsQuery, restoreFor, versionsFor, type RestoreDeps } from '../versions-bridge.js';

const RULES = '# Rules\n\n- Use npm.\n- Never push to main.\n- Run the tests before a commit.\n';

let scratch: string;
let repo: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-desktop-versions-')));
  process.env['HARBOR_HOME'] = join(scratch, 'harbor-home');
  repo = join(scratch, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]): void => {
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: repo });
  };
  git('init', '-q');
  writeFileSync(join(repo, 'CLAUDE.md'), RULES);
  git('add', '.');
  git('commit', '-q', '-m', 'rules');
});

afterEach(() => {
  delete process.env['HARBOR_HOME'];
  rmSync(scratch, { recursive: true, force: true });
});

/** Apply one edit through the CLI's applier, and the History row the app would hold for it. */
async function changed(): Promise<HistoryRow> {
  const path = join(repo, 'CLAUDE.md');
  const change: Change = { type: 'file-edit', path, before: RULES, after: '# Rules\n\n- Use npm.\n- Never push to main.\n' };
  const result = await applyFileChanges([change], async () => true, scratch);
  expect(result.ok).toBe(true);
  return { id: 'h1', changes: [change], undo: [], undoneAt: null };
}

const deps = (row: HistoryRow | null, answer: boolean, asked: string[][] = []): RestoreDeps => ({
  historyRow: async (id) => (row !== null && row.id === id ? row : null),
  confirm: async (lines) => {
    asked.push([...lines]);
    return answer;
  },
});

describe('asVersionsQuery', () => {
  it('takes a history id or an absolute path, and nothing else', () => {
    expect(asVersionsQuery({ historyId: 'h1' })).toEqual({ historyId: 'h1' });
    expect(asVersionsQuery({ path: '/Users/me/CLAUDE.md' })).toEqual({ path: '/Users/me/CLAUDE.md' });
    expect(asVersionsQuery({ path: 'C:\\Users\\me\\CLAUDE.md' })).toEqual({ path: 'C:\\Users\\me\\CLAUDE.md' });
    expect(asVersionsQuery({ path: 'CLAUDE.md' })).toBeNull();
    expect(asVersionsQuery({ historyId: 3 })).toBeNull();
    expect(asVersionsQuery({})).toBeNull();
    expect(asVersionsQuery('h1')).toBeNull();
  });
});

describe('restore through the bridge', () => {
  it('lists what was kept before a change, and puts it back after a yes', async () => {
    const row = await changed();
    writeFileSync(join(repo, 'CLAUDE.md'), '');
    const listed = await versionsFor({ historyId: 'h1' }, deps(row, true));
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.versions).toHaveLength(1);
    expect(listed.versions[0]!.current).toBe(false);
    const asked: string[][] = [];
    const reply = await restoreFor([listed.versions[0]!.id], 'h1', deps(row, true, asked));
    expect(reply.ok).toBe(true);
    expect(asked[0]![0]).toMatch(/^Put back .*CLAUDE\.md as it was on /);
    expect(readFileSync(join(repo, 'CLAUDE.md'), 'utf8')).toBe(RULES);
    // The emptied file was kept too, and is a version of the file now.
    const versions = await versionsFor({ path: join(repo, 'CLAUDE.md') }, deps(row, true));
    expect(versions.ok && versions.versions.length).toBe(2);
    if (reply.ok) expect(reply.restored[0]!.changedSince).toBe(true);
  });

  it('writes nothing when the person chooses Cancel', async () => {
    const row = await changed();
    writeFileSync(join(repo, 'CLAUDE.md'), 'mine\n');
    const listed = await versionsFor({ historyId: 'h1' }, deps(row, false));
    if (!listed.ok) throw new Error(listed.error);
    const reply = await restoreFor([listed.versions[0]!.id], 'h1', deps(row, false));
    expect(reply).toMatchObject({ ok: false, cancelled: true });
    expect(readFileSync(join(repo, 'CLAUDE.md'), 'utf8')).toBe('mine\n');
  });

  it('refuses ids that are not a list of strings, or a version it does not have, before asking', async () => {
    const asked: string[][] = [];
    expect((await restoreFor('x', null, deps(null, true, asked))).ok).toBe(false);
    expect((await restoreFor([1], null, deps(null, true, asked))).ok).toBe(false);
    expect((await restoreFor(['1700000000000-deadbeef'], null, deps(null, true, asked))).ok).toBe(false);
    expect(asked).toHaveLength(0);
  });

  it('says plainly when the change is not in History', async () => {
    const reply = await versionsFor({ historyId: 'gone' }, deps(null, true));
    expect(reply).toEqual({ ok: false, error: 'Harbor could not find that change in History. Reload the page.' });
  });
});
