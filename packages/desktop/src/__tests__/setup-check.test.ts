// First-open's "Check setup" and "Update the link", behind the bridge: the
// CLI's own `harbor --version`, `harbor doctor --json` and `harbor update`,
// and `node --version`, all with fake runners.

import { describe, expect, it } from 'vitest';

import { checkSetup, CliError, doctorChecks, nodeVersionOf, runUpdate, type CliResult, type RunCli } from '../harbor-cli.js';

/** A runner that answers by the first argument, and records every call. */
function fakeRun(answers: Record<string, Partial<CliResult>>, ran: (readonly string[])[] = []): RunCli {
  return async (args) => {
    ran.push(args);
    return { code: 0, stdout: '', stderr: '', ...(answers[args[0] ?? ''] ?? {}) };
  };
}

const DOCTOR = JSON.stringify({
  checks: [
    { label: 'Local app', state: 'ok', detail: 'answering at http://localhost:4100' },
    { label: 'Hooks', state: 'warn', detail: 'installed hooks do not match this CLI', fix: 'harbor update' },
    { label: 'Codex', state: 'ok', detail: '7 hooks installed, 7 trusted' },
    { label: 'Odd', state: 'shrug', detail: 'not a state' },
  ],
  metrics: {},
});

describe('checking the setup', () => {
  it('reads the version, Node and doctor, whatever doctor exits with', async () => {
    const ran: (readonly string[])[] = [];
    const run = fakeRun({ '--version': { stdout: '0.7.7\n' }, doctor: { code: 1, stdout: DOCTOR } }, ran);
    const node = fakeRun({ '--version': { stdout: 'v22.12.0\n' } });
    const report = await checkSetup(run, node);
    expect(report.cli).toEqual({ found: true, version: '0.7.7' });
    expect(report.node).toBe('22.12.0');
    expect(report.error).toBeNull();
    expect(report.checks?.map((c) => c.label)).toEqual(['Local app', 'Hooks', 'Codex']);
    expect(report.checks?.[1]).toEqual({
      label: 'Hooks',
      state: 'warn',
      detail: 'installed hooks do not match this CLI',
      fix: 'harbor update',
    });
    // Only reads: nothing that changes the Mac.
    expect(ran).toEqual([['--version'], ['doctor', '--json']]);
  });

  it('says the harbor command is missing, and still reports Node', async () => {
    const report = await checkSetup(fakeRun({ '--version': { code: 127 } }), fakeRun({ '--version': { stdout: 'v20.11.0' } }));
    expect(report.cli.found).toBe(false);
    expect(report.node).toBe('20.11.0');
    expect(report.checks).toBeNull();
    expect(report.error).toMatch(/could not find the harbor command/);
  });

  it('reports no Node when node does not run', async () => {
    const report = await checkSetup(fakeRun({ doctor: { stdout: DOCTOR } }), fakeRun({ '--version': { code: 127 } }));
    expect(report.node).toBeNull();
    expect(report.checks).not.toBeNull();
  });

  it('says why when doctor gives no report, in plain words', async () => {
    const report = await checkSetup(
      fakeRun({ doctor: { code: 1, stderr: 'harbor: something broke.\n' } }),
      fakeRun({ '--version': { stdout: 'v22.12.0' } })
    );
    expect(report.checks).toBeNull();
    expect(report.error).toBe('Harbor could not check your agents: something broke. Run harbor doctor in your terminal to see why.');
    const slow = await checkSetup(fakeRun({ doctor: { code: 124 } }), fakeRun({}));
    expect(slow.error).toMatch(/more than 2 minutes/);
  });

  it('parses only real reports and versions', () => {
    expect(doctorChecks('not json')).toBeNull();
    expect(doctorChecks('{"checks":3}')).toBeNull();
    expect(nodeVersionOf('v26.11.1\n')).toBe('26.11.1');
    expect(nodeVersionOf('nope')).toBeNull();
  });
});

describe('updating Harbor', () => {
  it('runs harbor update', async () => {
    const ran: (readonly string[])[] = [];
    await runUpdate(fakeRun({}, ran));
    expect(ran).toEqual([['update', '--json']]);
  });

  it('says what went wrong and the way out', async () => {
    await expect(runUpdate(fakeRun({ update: { code: 1, stderr: 'harbor: npm install failed.' } }))).rejects.toThrow(
      new CliError('harbor update did not finish: npm install failed. Run it in your terminal to see why.')
    );
    await expect(runUpdate(fakeRun({ update: { code: 127 } }))).rejects.toThrow(/could not find the harbor command/);
  });
});
