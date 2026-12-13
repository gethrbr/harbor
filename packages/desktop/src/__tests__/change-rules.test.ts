import { describe, expect, it, vi } from 'vitest';

import { fileRuleHits, parseThread, runFileCheck, type RunCli } from '../harbor-cli.js';
import {
  RULE_CHECK_TTL_MS,
  ruleFlagger,
  ruleTargets,
  type ChangedFile,
  type RuleFlag,
  type ThreadChangesReply,
} from '../thread-changes.js';

function file(path: string, status: ChangedFile['status'], untracked = false): ChangedFile {
  return { path, oldPath: null, status, additions: 1, deletions: 0, patch: '', skipped: null, cut: false, untracked };
}

function repo(files: ChangedFile[]): Extract<ThreadChangesReply, { state: 'repo' }> {
  return { ok: true, state: 'repo', root: '/repo', branch: 'main', base: null, files, truncated: false };
}

const FLAG: RuleFlag = { path: 'db/migrations/1/migration.sql', rules: [{ ruleId: 'edit-applied-migration', mode: 'hold', text: 'Migrations are append-only.' }] };

describe('ruleTargets', () => {
  it('asks about a changed file as an edit and a new or renamed one as a write, and leaves deletions out', () => {
    expect(
      ruleTargets([file('a.ts', 'modified'), file('b.ts', 'added', true), file('c.ts', 'renamed'), file('d.ts', 'deleted')])
    ).toEqual(['edit:a.ts', 'write:b.ts', 'write:c.ts']);
  });
});

describe('ruleFlagger', () => {
  it('adds the flags the check answers', async () => {
    const check = vi.fn(async () => [FLAG]);
    const reply = await ruleFlagger(check)(repo([file(FLAG.path, 'modified')]));
    expect(check).toHaveBeenCalledWith('/repo', [`edit:${FLAG.path}`]);
    expect(reply).toMatchObject({ flags: [FLAG] });
  });

  it('reuses one answer while the files stay the same, and asks again after 30 seconds or a new file', async () => {
    let clock = 0;
    const check = vi.fn(async () => [FLAG]);
    const flag = ruleFlagger(check, () => clock);
    await flag(repo([file('a.ts', 'modified')]));
    await flag(repo([file('a.ts', 'modified')]));
    expect(check).toHaveBeenCalledTimes(1);
    await flag(repo([file('a.ts', 'modified'), file('b.ts', 'added')]));
    expect(check).toHaveBeenCalledTimes(2);
    clock = RULE_CHECK_TTL_MS + 1;
    await flag(repo([file('a.ts', 'modified'), file('b.ts', 'added')]));
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('flags nothing, and leaves the field out, when the rules cannot be asked; the next read asks again', async () => {
    const check = vi.fn(async (): Promise<RuleFlag[] | null> => null);
    const flag = ruleFlagger(check);
    const reply = await flag(repo([file('a.ts', 'modified')]));
    expect(reply).not.toHaveProperty('flags');
    await flag(repo([file('a.ts', 'modified')]));
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('passes a folder that is not a repo, or an error, through untouched, and asks nothing about a clean repo', async () => {
    const check = vi.fn(async () => [FLAG]);
    const flag = ruleFlagger(check);
    expect(await flag({ ok: true, state: 'not-a-repo' })).toEqual({ ok: true, state: 'not-a-repo' });
    expect(await flag({ ok: false, error: 'no' })).toEqual({ ok: false, error: 'no' });
    expect(await flag(repo([file('gone.ts', 'deleted')]))).toMatchObject({ flags: [] });
    expect(check).not.toHaveBeenCalled();
  });
});

describe('fileRuleHits', () => {
  it('reads the files and their rules, a mode it does not know as observe', () => {
    const stdout = JSON.stringify({
      originUrl: 'x',
      toolGuard: true,
      files: [
        { path: 'a.sql', matches: [{ ruleId: 'r1', mode: 'hold', rule: 'Ask first.' }, { ruleId: 'r2', mode: 'weird', rule: 'Counted.' }] },
        { path: 'b.ts', matches: [{ ruleId: 3 }] },
        'nope',
      ],
    });
    expect(fileRuleHits(stdout)).toEqual([
      { path: 'a.sql', rules: [{ ruleId: 'r1', mode: 'hold', text: 'Ask first.' }, { ruleId: 'r2', mode: 'observe', text: 'Counted.' }] },
    ]);
  });

  it("is null for an older CLI's command answer, or for words that are not JSON", () => {
    expect(fileRuleHits(JSON.stringify({ command: 'a b', matches: [] }))).toBeNull();
    expect(fileRuleHits('No file rule')).toBeNull();
  });
});

describe('runFileCheck', () => {
  const answer = (code: number, stdout = '', stderr = ''): RunCli => vi.fn(async () => ({ code, stdout, stderr }));

  it('asks the CLI with the files after a bare --, from the repo root', async () => {
    const run = answer(0, JSON.stringify({ files: [] }));
    expect(await runFileCheck(run, '/repo', ['edit:a.ts', 'write:--odd'])).toEqual([]);
    expect(run).toHaveBeenCalledWith(['check', '--files', '--json', '--cwd', '/repo', '--', 'edit:a.ts', 'write:--odd'], 30_000, {}, '/repo');
  });

  it('answers no files where no rule follows the folder, and null on any other failure', async () => {
    expect(await runFileCheck(answer(1, '', 'harbor: x is not in a git repo with a remote, and guardrails follow a repo, so none applies here.'), '/r', ['edit:a'])).toEqual([]);
    expect(await runFileCheck(answer(127), '/r', ['edit:a'])).toBeNull();
    expect(await runFileCheck(vi.fn(async () => Promise.reject(new Error('boom'))), '/r', ['edit:a'])).toBeNull();
  });

  it('asks nothing for no files', async () => {
    const run = answer(0);
    expect(await runFileCheck(run, '/r', [])).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('parseThread edited', () => {
  const base = { id: 's1', vendor: 'claude', source: 'transcript', messages: [], events: [], truncated: false };
  it('copies the files the chat changed, dropping a path that is not one', () => {
    const thread = parseThread(JSON.stringify({ ok: true, thread: { ...base, edited: ['/repo/a.ts', 3, ''] } }));
    expect(thread?.edited).toEqual(['/repo/a.ts']);
  });
  it('keeps null as null, and leaves the field out for an older CLI', () => {
    expect(parseThread(JSON.stringify({ ok: true, thread: { ...base, edited: null } }))?.edited).toBeNull();
    expect(parseThread(JSON.stringify({ ok: true, thread: base }))).not.toHaveProperty('edited');
  });
});

describe('parseThread workingIn', () => {
  const base = { id: 's1', vendor: 'claude', source: 'transcript', messages: [], events: [], truncated: false };
  const read = (workingIn: unknown): unknown => parseThread(JSON.stringify({ ok: true, thread: { ...base, workingIn } }));
  it('copies where the chat works now', () => {
    const workingIn = { cwd: '/r/app-fix', branch: 'fix/a', since: '2026-12-12T20:11:00.000Z', how: 'worktree', kind: 'worktree' };
    expect(read(workingIn)).toMatchObject({ workingIn });
    expect(read({ ...workingIn, branch: 7 })).toMatchObject({ workingIn: { cwd: '/r/app-fix', since: workingIn.since, how: 'worktree', kind: 'worktree' } });
  });
  it('reads null and a malformed value as null, and leaves the field out for an older CLI', () => {
    expect(read(null)).toMatchObject({ workingIn: null });
    expect(read({ cwd: '/r', since: 'x', how: 'teleport' })).toMatchObject({ workingIn: null });
    expect(parseThread(JSON.stringify({ ok: true, thread: base }))).not.toHaveProperty('workingIn');
  });
  it('keeps the gone mark of a removed worktree', () => {
    const gone = { cwd: '/r/app-todo', branch: 'fix/todo', since: '2026-12-12T20:11:00.000Z', how: 'worktree', kind: 'worktree', gone: true };
    expect(read(gone)).toMatchObject({ workingIn: gone });
  });
});

describe('parseThread prs', () => {
  const base = { id: 's1', vendor: 'claude', source: 'transcript', messages: [], events: [], truncated: false };
  const read = (prs: unknown): unknown => parseThread(JSON.stringify({ ok: true, thread: { ...base, prs } }));
  it("copies the chat's pull requests, dropping entries that are not one and actions it does not know", () => {
    const pr = { repo: 'acme/app', number: 289, url: 'x', firstAt: '2026-12-12T20:01:00.000Z', lastAt: '2026-12-12T20:09:00.000Z', did: ['opened', 'merged', 'teleported'] };
    expect(read([pr, { ...pr, repo: '--web' }, { ...pr, number: -1 }, 'nope'])).toEqual(
      expect.objectContaining({ prs: [{ ...pr, url: 'https://github.com/acme/app/pull/289', did: ['opened', 'merged'] }] })
    );
  });
  it('reads a malformed value as null, and leaves the field out for an older CLI', () => {
    expect(read({})).toMatchObject({ prs: null });
    expect(parseThread(JSON.stringify({ ok: true, thread: base }))).not.toHaveProperty('prs');
  });
});
