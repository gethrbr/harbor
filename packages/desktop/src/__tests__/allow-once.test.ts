// "Allow once" from a chat, behind the bridge: the CLI's own `harbor allow-once`, with a
// fake CLI. Nothing here writes ~/.harbor; the fake stands in for the command.

import { describe, expect, it } from 'vitest';

import { parseArgs } from '../../../cli/src/index.js';
import { CliError, runAllowOnce, type CliResult, type RunCli } from '../harbor-cli.js';

const GRANTED = JSON.stringify({
  refusal: { code: 'K7Q2MX', ruleId: 'git-push-force', subject: 'git push --force origin main' },
  grant: {
    code: 'K7Q2MX',
    ruleId: 'git-push-force',
    reason: 'release branch',
    at: '2026-12-11T10:00:00.000Z',
    expiresAt: '2026-12-11T10:10:00.000Z',
  },
});

function fakeRun(answer: Partial<CliResult>, ran: (readonly string[])[] = []): RunCli {
  return async (args) => {
    ran.push(args);
    return { code: 0, stdout: '', stderr: '', ...answer };
  };
}

describe('harbor allow-once, run by the app', () => {
  it('runs the verb with the code and the reason, and reads what it let through', async () => {
    const ran: (readonly string[])[] = [];
    const allowed = await runAllowOnce(fakeRun({ stdout: GRANTED }, ran), 'k7q2-mx', '  release   branch ');
    expect(ran).toEqual([['allow-once', 'k7q2mx', '--because=release branch', '--json']]);
    expect(allowed).toEqual({ subject: 'git push --force origin main', minutes: 10 });
  });

  it("hands the CLI's own parser a reason that starts with a dash as the reason", async () => {
    const ran: (readonly string[])[] = [];
    await runAllowOnce(fakeRun({ stdout: GRANTED }, ran), 'K7Q2MX', '--force is fine on release=1');
    const parsed = parseArgs(ran[0]!);
    expect(parsed.verb).toBe('allow-once');
    expect(parsed.rest).toEqual(['K7Q2MX']);
    expect(parsed.flags['because']).toBe('--force is fine on release=1');
    expect(parsed.flags['json']).toBe(true);
  });

  it('refuses a missing reason or a code that is not one, without running anything', async () => {
    const ran: (readonly string[])[] = [];
    await expect(runAllowOnce(fakeRun({}, ran), 'K7Q2MX', '   ')).rejects.toThrow(/Say why/);
    await expect(runAllowOnce(fakeRun({}, ran), 'rm -rf /', 'x')).rejects.toThrow(CliError);
    expect(ran).toEqual([]);
  });

  it("says the CLI's own words when it refuses, and what to do when it is missing or old", async () => {
    await expect(
      runAllowOnce(fakeRun({ code: 1, stderr: 'harbor: No refusal with code K7Q2MX on this machine in the last 24 hours.' }), 'K7Q2MX', 'why')
    ).rejects.toThrow('Harbor did not let it through: No refusal with code K7Q2MX on this machine in the last 24 hours.');
    await expect(runAllowOnce(fakeRun({ code: 127 }), 'K7Q2MX', 'why')).rejects.toThrow(/could not find the harbor command/);
    await expect(
      runAllowOnce(fakeRun({ code: 1, stderr: 'harbor: there is no command "allow-once"' }), 'K7Q2MX', 'why')
    ).rejects.toThrow(/Run harbor update/);
  });
});
