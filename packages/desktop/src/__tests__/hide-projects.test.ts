// "Remove from Harbor..." and "Bring back", behind the bridge: the CLI's own
// `harbor projects hide|show`, with a fake CLI and a fake scan. The folder is
// named by the last scan (hide) or the hidden list (show), never by the page.

import { describe, expect, it, vi } from 'vitest';

import type { HiddenProject, ListedProject } from '../bridge.js';
import { readHiddenProjects, runHideProject, runShowProject, type CliResult, type RunCli } from '../harbor-cli.js';
import { hideListedProject, showHiddenProject, type HideDeps } from '../projects.js';

const STOCKS: ListedProject = { id: 'stocks', name: 'stocks', path: '/Users/me/code/stocks' };
const HIDDEN: HiddenProject = { name: 'old', path: '/Users/me/code/old', connected: false, hiddenAt: '2026-12-07T00:00:00.000Z' };

function fakeDeps(overrides: Partial<HideDeps> = {}) {
  const calls: string[] = [];
  const deps: HideDeps = {
    hide: vi.fn(async (path: string) => {
      calls.push(`hide ${path}`);
    }),
    show: vi.fn(async (path: string) => {
      calls.push(`show ${path}`);
    }),
    hidden: async () => [HIDDEN],
    scan: vi.fn(async () => {
      calls.push('scan');
    }),
    scanned: () => [STOCKS],
    ...overrides,
  };
  return { deps, calls };
}

describe('Remove from Harbor', () => {
  it('hides the folder the last scan listed under that id, then scans so the counts drop it', async () => {
    const { deps, calls } = fakeDeps();
    expect(await hideListedProject('stocks', deps)).toEqual({ ok: true });
    expect(calls).toEqual(['hide /Users/me/code/stocks', 'scan']);
  });

  it('hides nothing for an id the last scan did not list, or a path the page made up', async () => {
    const { deps, calls } = fakeDeps();
    expect(await hideListedProject('/etc', deps)).toMatchObject({ ok: false, error: expect.stringContaining('Scan again') });
    expect(await hideListedProject(42, deps)).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });

  it('says what went wrong when the CLI refuses, and does not scan', async () => {
    const { deps, calls } = fakeDeps({
      hide: async () => {
        throw new Error('Harbor could not hide stocks: disk full');
      },
    });
    expect(await hideListedProject('stocks', deps)).toEqual({ ok: false, error: 'Harbor could not hide stocks: disk full' });
    expect(calls).toEqual([]);
  });

  it('says the project is hidden even when the scan after it stops', async () => {
    const { deps } = fakeDeps({
      scan: async () => {
        throw new Error('the scan took too long');
      },
    });
    const reply = await hideListedProject('stocks', deps);
    expect(reply).toMatchObject({ ok: false });
    expect(!reply.ok && reply.error).toContain('Harbor no longer shows stocks, but the scan');
  });
});

describe('Bring back', () => {
  it('shows a folder on the hidden list, then scans', async () => {
    const { deps, calls } = fakeDeps();
    expect(await showHiddenProject('/Users/me/code/old', deps)).toEqual({ ok: true });
    expect(calls).toEqual(['show /Users/me/code/old', 'scan']);
  });

  it('runs nothing for a folder that is not on the hidden list', async () => {
    const { deps, calls } = fakeDeps();
    expect(await showHiddenProject('/Users/me/code/stocks', deps)).toMatchObject({ ok: false });
    expect(await showHiddenProject(undefined, deps)).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });
});

describe('the harbor projects command, from the app', () => {
  const ran: (readonly string[])[] = [];
  const fakeRun =
    (result: Partial<CliResult>): RunCli =>
    async (args) => {
      ran.push(args);
      return { code: 0, stdout: '', stderr: '', ...result };
    };

  it('hides with --yes (the page already asked) and shows by the folder', async () => {
    ran.length = 0;
    await runHideProject(fakeRun({}), '/Users/me/code/stocks');
    await runShowProject(fakeRun({}), '/Users/me/code/stocks');
    expect(ran).toEqual([
      ['projects', 'hide', '/Users/me/code/stocks', '--yes', '--json'],
      ['projects', 'show', '/Users/me/code/stocks', '--json'],
    ]);
  });

  it('reads only the hidden rows, with absolute folders', async () => {
    const stdout = JSON.stringify({
      projects: [
        { id: 'stocks', name: 'stocks', path: '/Users/me/code/stocks', connected: false, hidden: false },
        { id: null, name: 'old', path: '/Users/me/code/old', connected: true, hidden: true, hiddenAt: 'x' },
        { id: null, name: 'bad', path: 'relative', connected: false, hidden: true },
      ],
      done: null,
    });
    expect(await readHiddenProjects(fakeRun({ stdout }))).toEqual([
      { name: 'old', path: '/Users/me/code/old', connected: true, hiddenAt: 'x' },
    ]);
  });

  it('asks for harbor update when the CLI has no projects command', async () => {
    await expect(
      runHideProject(fakeRun({ code: 1, stderr: 'harbor: there is no command "projects"' }), '/x/stocks')
    ).rejects.toThrow('Run harbor update');
  });
});
