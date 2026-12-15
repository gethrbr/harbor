// A chat's folder on Threads: `harbor status` there, Harbor on or off in its
// project, and connecting one agent, all with fake runners and scratch folders.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { NO_OPT_OUTS } from '../../../cli/src/install-choices.js';
import { connectAgent, connectAgentArgs, readFolderSetup, setHarborHere, statusChecks } from '../folder-setup.js';
import type { CliResult, RunCli } from '../harbor-cli.js';

interface Call {
  args: readonly string[];
  cwd: string | undefined;
}

/** A runner that answers by the first argument, and records every call with its folder. */
function fakeRun(answers: Record<string, Partial<CliResult>>, ran: Call[] = []): RunCli {
  return async (args, _timeout, _env, cwd) => {
    ran.push({ args, cwd });
    return { code: 0, stdout: '', stderr: '', ...(answers[args[0] ?? ''] ?? {}) };
  };
}

/** A scratch git repo, with a folder inside it. */
function scratchRepo(): { root: string; inner: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-folder-setup-')));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const inner = join(root, 'src');
  mkdirSync(inner);
  return { root, inner };
}

const STATUS = JSON.stringify([
  { label: 'Workspace', state: 'ok', detail: 'Local' },
  { label: 'Repo', state: 'ok', detail: 'github.com/acme/shop' },
  { label: 'Hooks', state: 'ok', detail: 'installed' },
  { label: 'Cursor', state: 'fail', detail: 'MCP configured, but no hooks', fix: 'harbor init' },
  { label: 'Recording', state: 'paused', detail: 'paused, on purpose' },
  { label: 'Odd', state: 'shrug', detail: '' },
]);

describe("reading a chat's folder", () => {
  it('reads harbor status there, whatever it exits with, and the guard', async () => {
    const { root } = scratchRepo();
    const ran: Call[] = [];
    const run = fakeRun({ status: { code: 1, stdout: STATUS }, check: { stdout: '{"matches":[],"toolGuard":false}' } }, ran);
    const reply = await readFolderSetup(run, root);
    expect(reply.ok).toBe(true);
    if (!reply.ok) return;
    expect(reply.checks.map((check) => check.label)).toEqual(['Workspace', 'Repo', 'Hooks', 'Cursor', 'Recording']);
    expect(reply.checks[3]).toEqual({ label: 'Cursor', state: 'fail', detail: 'MCP configured, but no hooks', fix: 'harbor init' });
    expect(reply.checks[4]?.state).toBe('paused');
    expect(reply.guardOn).toBe(false);
    // Only reads, in the folder itself.
    expect(ran[0]).toEqual({ args: ['status', '--json'], cwd: root });
    expect(ran[1]?.args.slice(0, 2)).toEqual(['check', '--json']);
  });

  it('refuses a folder that is not a full path to a folder', async () => {
    const run = fakeRun({});
    expect(await readFolderSetup(run, 'relative/path')).toMatchObject({ ok: false });
    expect(await readFolderSetup(run, join(tmpdir(), 'harbor-no-such-folder-x9'))).toMatchObject({ ok: false });
    expect(await readFolderSetup(run, 42)).toMatchObject({ ok: false });
  });

  it('says why when status gives no answer', async () => {
    const { root } = scratchRepo();
    const reply = await readFolderSetup(fakeRun({ status: { code: 1, stderr: 'boom' } }), root);
    expect(reply).toEqual({ ok: false, error: expect.stringMatching(/Run harbor status there/) });
  });

  it('parses only a list of lines', () => {
    expect(statusChecks('{"checks":[]}')).toBeNull();
    expect(statusChecks('nope')).toBeNull();
  });
});

describe('Harbor on or off in a chat project', () => {
  it('runs harbor off at the root of the listed project the folder is in', async () => {
    const { root, inner } = scratchRepo();
    const ran: Call[] = [];
    const run = fakeRun({ off: { stdout: '{"scope":"repo","recall":false,"capture":false}' } }, ran);
    const reply = await setHarborHere(run, inner, false, { scanned: () => [{ id: 'shop', name: 'shop', path: root }] });
    expect(reply).toEqual({ ok: true, on: false });
    expect(ran).toEqual([{ args: ['off', '--json'], cwd: root }]);
  });

  it('runs harbor on, and reads it back', async () => {
    const { root } = scratchRepo();
    const run = fakeRun({ on: { stdout: '{"scope":"repo","recall":true,"capture":true}' } });
    expect(await setHarborHere(run, root, true, { scanned: () => [{ id: 'shop', name: 'shop', path: root }] })).toEqual({ ok: true, on: true });
  });

  it('refuses a folder no listed project holds, and runs nothing', async () => {
    const { root } = scratchRepo();
    const ran: Call[] = [];
    const reply = await setHarborHere(fakeRun({}, ran), root, false, { scanned: () => [] });
    expect(reply).toEqual({ ok: false, error: expect.stringMatching(/Add it to Harbor first/) });
    expect(ran).toEqual([]);
  });

  it('refuses anything but on or off', async () => {
    const { root } = scratchRepo();
    expect(await setHarborHere(fakeRun({}), root, 'yes', { scanned: () => [] })).toMatchObject({ ok: false });
  });
});

describe('connecting one agent', () => {
  it("is update's init with the agent named and no folder bound", () => {
    expect(connectAgentArgs('cursor', NO_OPT_OUTS)).toEqual(['init', '--no-import-rules', '--cursor', '--no-bind', '--json']);
    expect(connectAgentArgs('claude', NO_OPT_OUTS)).toEqual(['init', '--no-import-rules', '--no-bind', '--json']);
    expect(connectAgentArgs('antigravity', NO_OPT_OUTS)).toEqual(['init', '--no-import-rules', '--antigravity', '--no-bind', '--json']);
  });

  it('lifts an earlier --no-antigravity when Antigravity is the one being connected', () => {
    const args = connectAgentArgs('antigravity', { ...NO_OPT_OUTS, antigravity: false });
    expect(args).not.toContain('--no-antigravity');
    expect(args).toContain('--antigravity');
  });

  it('keeps the other opt-outs and lifts the one for this agent', () => {
    const args = connectAgentArgs('cursor', { codex: false, cursor: false, gemini: false });
    expect(args).toContain('--no-codex');
    expect(args).toContain('--no-gemini');
    expect(args).not.toContain('--no-cursor');
    expect(args).toContain('--cursor');
  });

  it('knows only the seven agents', () => {
    expect(connectAgentArgs('vim', NO_OPT_OUTS)).toBeNull();
  });

  it('runs it and says how it went', async () => {
    const ran: Call[] = [];
    const choices = async (): Promise<typeof NO_OPT_OUTS> => NO_OPT_OUTS;
    expect(await connectAgent(fakeRun({}, ran), 'codex', { choices })).toEqual({ ok: true });
    expect(ran[0]?.args).toEqual(['init', '--no-import-rules', '--codex', '--no-bind', '--json']);
    // The toast names what init said, not only that it failed.
    const said = { code: 1, stderr: 'harbor: setting up Codex\nharbor: the hooks file is not valid JSON\n' };
    expect(await connectAgent(fakeRun({ init: said }), 'codex', { choices })).toEqual({
      ok: false,
      error: 'Harbor could not connect it: the hooks file is not valid JSON',
    });
    expect(await connectAgent(fakeRun({}), 'vim', { choices })).toMatchObject({ ok: false });
  });
});
