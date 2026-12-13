/**
 * The pull requests a chat worked on (`thread-prs.ts`): read on the edited-files pass
 * from synthetic transcripts, over git checkouts written straight to a temp folder.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { editedFromCodexLines, editedFromLines } from '../commands/thread.js';
import { ghPrCalls, prTracker, repoOf, shellCommands, type ThreadPr } from '../commands/thread-prs.js';

let root: string;
let main: string;
let fork: string;

function checkout(dir: string, origin: string): void {
  mkdirSync(join(dir, '.git'), { recursive: true });
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/feat/start\n');
  writeFileSync(join(dir, '.git', 'config'), `[core]\n[remote "origin"]\n\turl = ${origin}\n`);
}

let clock = 0;
const at = (minute: number): string => new Date(Date.UTC(2026, 11, 12, 20, minute)).toISOString();

beforeEach(() => {
  clock = 0;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-prs-')));
  main = join(root, 'app');
  fork = join(root, 'tools');
  checkout(main, 'git@github.com:acme/app.git');
  checkout(fork, 'https://github.com/acme/tools.git');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A Claude Code Bash call, a minute after the last, and its result row. */
function bash(command: string, output = '', cwd: string = main): string[] {
  clock += 1;
  const id = `toolu_${clock}`;
  const timestamp = at(clock);
  return [
    JSON.stringify({ type: 'assistant', cwd, timestamp, message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } }),
    JSON.stringify({ type: 'user', cwd, timestamp, message: { content: [{ type: 'tool_result', tool_use_id: id, content: output }] } }),
  ];
}

async function prsOf(rows: string[][]): Promise<ThreadPr[]> {
  const prs = prTracker();
  await editedFromLines(rows.flat(), undefined, prs);
  return prs.done();
}

describe("a Claude Code chat's pull requests", () => {
  it('reads the one `gh pr create` printed, then a merge by number, newest touch first', async () => {
    const found = await prsOf([
      bash('git push -u origin fix/todo', 'remote: Create a pull request for fix/todo: https://github.com/acme/app/pull/new/fix/todo'),
      bash(`cd ../app-todo && gh pr create --title "Fix #12" --body "$(cat <<'EOF'\nCloses #12, like gh pr merge 7\nEOF\n)"`, 'Warning: 1 uncommitted change\nhttps://github.com/acme/app/pull/289\n'),
      bash('gh pr checks 289 --watch --interval 10', 'build\tpass\t1m\thttps://github.com/acme/app/actions/runs/1/job/2'),
      bash('gh pr merge 289 --squash --delete-branch', '✓ Squashed and merged pull request acme/app#289'),
    ]);
    expect(found).toEqual([
      { repo: 'acme/app', number: 289, url: 'https://github.com/acme/app/pull/289', firstAt: at(2), lastAt: at(4), did: ['opened', 'checked', 'merged'] },
    ]);
  });

  it('takes the repo from --repo, keeps a pull request in an unrelated repo with its repo', async () => {
    const found = await prsOf([bash('gh pr checks 288 --repo acme/site'), bash('gh pr view https://github.com/other/lib/pull/5'), bash('gh pr merge 41 -R github.com/acme/tools --auto')]);
    expect(found.map(({ repo, number, did }) => ({ repo, number, did }))).toEqual([
      { repo: 'acme/tools', number: 41, did: ['merged'] },
      { repo: 'other/lib', number: 5, did: ['viewed'] },
      { repo: 'acme/site', number: 288, did: ['checked'] },
    ]);
  });

  it("reads a bare number's repo off the folder it ran in, else the chat's own", async () => {
    const found = await prsOf([bash(`cd ${fork} && gh pr view 3`), bash(`cd ${join(root, 'removed-worktree')} && gh pr merge 9`), bash('gh pr comment 10 -b "done"', '', join(root, 'gone'))]);
    expect(found.map(({ repo, number }) => `${repo}#${number}`)).toEqual(['acme/app#10', 'acme/app#9', 'acme/tools#3']);
  });

  it('leaves out gh pr list, URLs other commands print, and a numberless call with no URL', async () => {
    const found = await prsOf([
      bash('gh pr list --state all', '76\tOld\tfeat/start\tMERGED'),
      bash('cat notes.md', 'see https://github.com/acme/app/pull/76'),
      bash('gh pr merge --squash', '✓ Merged'),
    ]);
    expect(found).toEqual([]);
  });

  it("reads a numberless view's pull request from its URL", async () => {
    const found = await prsOf([bash('gh pr view --json url -q .url', 'https://github.com/acme/app/pull/77\n')]);
    expect(found).toMatchObject([{ repo: 'acme/app', number: 77, did: ['viewed'] }]);
  });

  it('reads a tool result given as text blocks', async () => {
    const rows = bash('gh pr create --fill');
    const result = JSON.parse(rows[1] ?? '{}');
    result.message.content[0].content = [{ type: 'text', text: 'https://github.com/acme/app/pull/90' }];
    expect(await prsOf([[rows[0] ?? '', JSON.stringify(result)]])).toMatchObject([{ number: 90, did: ['opened'] }]);
  });
});

describe("a Codex chat's pull requests", () => {
  it('reads a shell call and its output by call id', async () => {
    const meta = JSON.stringify({ type: 'session_meta', timestamp: at(0), payload: { cwd: main } });
    const call = JSON.stringify({
      type: 'response_item',
      timestamp: at(1),
      payload: { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: JSON.stringify({ cmd: 'gh pr create --fill', workdir: main }) },
    });
    const output = JSON.stringify({
      type: 'response_item',
      timestamp: at(2),
      payload: { type: 'function_call_output', call_id: 'c1', output: JSON.stringify({ output: 'https://github.com/acme/app/pull/12\n' }) },
    });
    const merge = JSON.stringify({
      type: 'response_item',
      timestamp: at(3),
      payload: { type: 'function_call', name: 'exec_command', call_id: 'c2', arguments: JSON.stringify({ cmd: 'gh pr merge 12', workdir: main }) },
    });
    const prs = prTracker();
    await editedFromCodexLines([meta, call, output, merge], undefined, prs);
    expect(prs.done()).toEqual([{ repo: 'acme/app', number: 12, url: 'https://github.com/acme/app/pull/12', firstAt: at(2), lastAt: at(3), did: ['opened', 'merged'] }]);
  });
});

describe('reading gh calls', () => {
  it('splits a command into simple commands, quotes off', () => {
    expect(shellCommands(`cd "a b" && gh pr view 3 | head; echo 'x y'`)).toEqual([['cd', 'a b'], ['gh', 'pr', 'view', '3'], ['head'], ['echo', 'x y']]);
  });

  it('names the verb, number and repo of each gh pr call', () => {
    expect(ghPrCalls('gh pr checks --watch --interval 10')).toEqual([{ action: 'checked', number: null, repo: null }]);
    expect(ghPrCalls('GH_REPO=acme/x gh pr merge #4 -m')).toEqual([{ action: 'merged', number: 4, repo: 'acme/x' }]);
    expect(ghPrCalls('gh pr edit 5 --repo=acme/y --title 6')).toEqual([{ action: 'edited', number: 5, repo: 'acme/y' }]);
    expect(ghPrCalls('gh pr list && gh pr status')).toEqual([]);
  });

  it('reads owner/name from what -R or a remote gives', () => {
    expect(repoOf('acme/app')).toBe('acme/app');
    expect(repoOf('git@github.com:acme/app.git')).toBe('acme/app');
    expect(repoOf('https://github.com/acme/app')).toBe('acme/app');
    expect(repoOf('https://gitlab.com/acme/app')).toBeNull();
  });
});
