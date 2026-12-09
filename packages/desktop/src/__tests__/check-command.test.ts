// "Would this be stopped?", behind the bridge: the CLI's own `harbor check
// --json`, with a fake CLI. The folder is named by the last scan, never by the
// page, and nothing here runs the command that is asked about.

import { describe, expect, it } from 'vitest';

import { checkedCommand, parseArgs } from '../../../cli/src/index.js';
import type { ListedProject } from '../bridge.js';
import { CliError, commandMatches, runCommandCheck, type CliResult, type RunCli } from '../harbor-cli.js';
import { checkCommand, type CheckDeps } from '../projects.js';

const STOCKS: ListedProject = { id: 'stocks', name: 'stocks', path: '/Users/me/code/stocks' };
const SHOP: ListedProject = { id: 'shop', name: 'shop', path: '/Users/me/code/shop' };

const STOPPED = JSON.stringify({
  command: 'git push --force',
  originUrl: 'github.com/me/stocks',
  toolGuard: true,
  matches: [
    { ruleId: 'git-force-push', mode: 'block', reason: 'It rewrites what others pulled.\n\nBlocked by the git-force-push guardrail.', tooWide: null },
  ],
});

interface Ran {
  args: readonly string[];
  cwd: string | undefined;
}

function fakeRun(answer: Partial<CliResult>, ran: Ran[] = []): RunCli {
  return async (args, _timeoutMs, _env, cwd) => {
    ran.push({ args, cwd });
    return { code: 0, stdout: '', stderr: '', ...answer };
  };
}

describe('harbor check, run by the app', () => {
  it('asks the CLI about the command in the project folder, and reads its answer', async () => {
    const ran: Ran[] = [];
    const check = await runCommandCheck(fakeRun({ stdout: STOPPED }, ran), STOCKS.path, 'git push --force');
    expect(ran).toEqual([{ args: ['check', '--json', '--cwd', STOCKS.path, '--', 'git push --force'], cwd: STOCKS.path }]);
    expect(check).toEqual({
      guardOn: true,
      matches: [
        { rule: 'git-force-push', mode: 'block', told: 'It rewrites what others pulled.\n\nBlocked by the git-force-push guardrail.' },
      ],
    });
  });

  it("hands the CLI's own parser the whole command, its flags included, and the folder", async () => {
    const ran: Ran[] = [];
    await runCommandCheck(fakeRun({ stdout: STOPPED }, ran), STOCKS.path, 'rm -rf --json --cwd /tmp x');
    const argv = ran[0]!.args;
    const parsed = parseArgs(argv);
    expect(parsed.verb).toBe('check');
    expect(parsed.flags['json']).toBe(true);
    expect(parsed.flags['cwd']).toBe(STOCKS.path);
    expect(checkedCommand(argv, parsed.afterDashes)).toBe('rm -rf --json --cwd /tmp x');
  });

  it('reads no match as an answer, and a rule that only counts as one that does not stop', async () => {
    const none = await runCommandCheck(fakeRun({ stdout: '{"matches":[],"toolGuard":true}' }), STOCKS.path, 'ls');
    expect(none).toEqual({ guardOn: true, matches: [] });
    const counted = commandMatches('{"matches":[{"ruleId":"npm-publish","mode":"observe","reason":""},{"ruleId":"odd","mode":"shrug"},{"mode":"block"}],"toolGuard":false}');
    expect(counted).toEqual({
      guardOn: false,
      matches: [
        { rule: 'npm-publish', mode: 'observe', told: '' },
        { rule: 'odd', mode: 'observe', told: '' },
      ],
    });
    expect(commandMatches('not json')).toBeNull();
    expect(commandMatches('{"matches":3}')).toBeNull();
  });

  it('answers "nothing applies" for a folder no rule follows', async () => {
    const run = fakeRun({
      code: 1,
      stderr: 'harbor: /Users/me/code/stocks is not in a git repo with a remote, and guardrails follow a repo, so none applies here. Run harbor check inside a repo to see what its rules would do.\n',
    });
    expect(await runCommandCheck(run, STOCKS.path, 'ls')).toEqual({ guardOn: true, matches: [] });
  });

  it('says what went wrong and the way out, in plain words', async () => {
    const failure = (answer: Partial<CliResult>): Promise<string> =>
      runCommandCheck(fakeRun(answer), STOCKS.path, 'ls').then(
        () => 'no error',
        (err: unknown) => {
          expect(err).toBeInstanceOf(CliError);
          return (err as Error).message;
        }
      );
    expect(await failure({ code: 127 })).toMatch(/could not find the harbor command/);
    expect(await failure({ code: 1, stderr: 'harbor: there is no command "check".\n' })).toMatch(/Run harbor update/);
    expect(await failure({ code: 124 })).toBe('Checking this command in stocks took more than a minute and was stopped. Try again.');
    expect(await failure({ code: 1, stderr: 'harbor: the rules file is damaged.\n' })).toBe(
      'Harbor could not check this command in stocks: the rules file is damaged. Run harbor doctor in your terminal to see why.'
    );
    expect(await failure({ code: 0, stdout: 'hello' })).toMatch(/gave no answer/);
  });
});

describe('Would this be stopped?', () => {
  function fakeDeps(overrides: Partial<CheckDeps> = {}): { deps: CheckDeps; asked: string[] } {
    const asked: string[] = [];
    const deps: CheckDeps = {
      check: async (folder, command) => {
        asked.push(`${folder}: ${command}`);
        return { guardOn: true, matches: folder === STOCKS.path ? [{ rule: 'git-force-push', mode: 'block', told: 'No.' }] : [] };
      },
      scanned: () => [STOCKS, SHOP],
      ...overrides,
    };
    return { deps, asked };
  }

  it('checks the one project the page names by id, in the folder the last scan listed', async () => {
    const { deps, asked } = fakeDeps();
    expect(await checkCommand('  git push --force ', 'stocks', deps)).toEqual({
      ok: true,
      projects: [{ project: 'stocks', guardOn: true, matches: [{ rule: 'git-force-push', mode: 'block', told: 'No.' }] }],
    });
    expect(asked).toEqual(['/Users/me/code/stocks: git push --force']);
  });

  it('checks every listed project when the page names none, in the listed order', async () => {
    const { deps, asked } = fakeDeps();
    const reply = await checkCommand('git push --force', null, deps);
    expect(reply.ok && reply.projects.map((each) => [each.project, each.matches.length])).toEqual([
      ['stocks', 1],
      ['shop', 0],
    ]);
    expect(asked).toHaveLength(2);
  });

  it('checks nothing for an empty command, a path the page made up, or before any scan', async () => {
    const { deps, asked } = fakeDeps();
    expect(await checkCommand('   ', 'stocks', deps)).toEqual({ ok: false, error: 'Type the command to check first, like git push --force.' });
    expect(await checkCommand(42, 'stocks', deps)).toMatchObject({ ok: false });
    expect(await checkCommand('x'.repeat(4001), 'stocks', deps)).toMatchObject({ ok: false, error: expect.stringMatching(/too long/) });
    expect(await checkCommand('ls', '/Users/me/code/stocks', deps)).toMatchObject({ ok: false, error: expect.stringMatching(/Scan again/) });
    expect(await checkCommand('ls', undefined, deps)).toMatchObject({ ok: false });
    expect(await checkCommand('ls', null, fakeDeps({ scanned: () => [] }).deps)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/no project to check this in yet/),
    });
    expect(asked).toEqual([]);
  });

  it("answers with the CLI's own words when a check fails", async () => {
    const { deps } = fakeDeps({
      check: async () => {
        throw new CliError('Harbor could not check this command in stocks: the rules file is damaged.');
      },
    });
    expect(await checkCommand('ls', 'stocks', deps)).toEqual({
      ok: false,
      error: 'Harbor could not check this command in stocks: the rules file is damaged.',
    });
  });
});
