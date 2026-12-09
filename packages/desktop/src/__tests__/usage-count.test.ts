import { describe, expect, it, vi } from 'vitest';

import type { UsageCount } from '../bridge.js';
import { parseUsageCount, runUsageCount, type CliResult } from '../harbor-cli.js';
import { askUsageOnce, USAGE_DOCS_URL, USAGE_QUESTION, type UsageQuestionDeps } from '../usage-question.js';

const NEVER_ASKED: UsageCount = {
  enabled: false,
  asked: false,
  blockedBy: 'off',
  envVariable: null,
  next: null,
  nextAt: null,
};

/** What the CLI's `harbor telemetry status --json` prints (`cli/src/telemetry.ts#usageStatus`). */
const CLI_STATUS = {
  enabled: true,
  asked: true,
  blockedBy: null,
  envVariable: null,
  next: { id: 'id-1', version: '0.7.0', os: 'darwin', arch: 'arm64', agents: ['claude'], sessionsHelped: 3 },
  nextAt: '2026-12-15T12:00:00.000Z',
  lastAttemptAt: '2026-12-08T12:00:00.000Z',
  destination: 'https://us.i.posthog.com/i/v0/e/',
  file: '/home/someone/.harbor/telemetry.json',
};

describe('the app reads the CLI\'s own setting', () => {
  it('runs harbor telemetry with --json, and reads what it prints', async () => {
    const run = vi.fn(async (): Promise<CliResult> => ({ code: 0, stdout: JSON.stringify(CLI_STATUS), stderr: '' }));

    const usage = await runUsageCount(run, 'on');

    expect(run).toHaveBeenCalledWith(['telemetry', 'on', '--json'], 60_000);
    expect(usage).toEqual({
      enabled: true,
      asked: true,
      blockedBy: null,
      envVariable: null,
      next: CLI_STATUS.next,
      nextAt: CLI_STATUS.nextAt,
    });
  });

  it('says to update when the harbor command is older than the count', async () => {
    const run = vi.fn(async (): Promise<CliResult> => ({
      code: 2, stdout: '', stderr: 'harbor: there is no command "telemetry".',
    }));
    await expect(runUsageCount(run, 'status')).rejects.toThrow(/Run harbor update/);
  });

  it('takes nothing that is not the answer', () => {
    expect(parseUsageCount('not json')).toBeNull();
    expect(parseUsageCount(JSON.stringify({ enabled: 'yes', asked: true }))).toBeNull();
  });
});

describe('the question on first open', () => {
  const deps = (usage: UsageCount, pressed = 0, env: NodeJS.ProcessEnv = {}) => ({
    read: vi.fn(async () => usage),
    set: vi.fn(async (on: boolean) => ({ ...usage, enabled: on, asked: true })),
    ask: vi.fn(async (_options: Parameters<UsageQuestionDeps['ask']>[0]) => pressed),
    env,
  });

  it('asks once, with No as the default, and saves the answer through the CLI', async () => {
    const yes = deps(NEVER_ASKED, 1);
    expect(await askUsageOnce(yes)).toBe('yes');
    expect(yes.set).toHaveBeenCalledWith(true);
    const shown = yes.ask.mock.calls[0]?.[0];
    expect(shown).toMatchObject({ message: USAGE_QUESTION, buttons: ['No', 'Yes'], defaultId: 0, cancelId: 0 });
    expect(shown?.detail).toContain(USAGE_DOCS_URL);

    const no = deps(NEVER_ASKED, 0);
    expect(await askUsageOnce(no)).toBe('no');
    expect(no.set).toHaveBeenCalledWith(false);
  });

  it('never asks again once answered, here or in the terminal', async () => {
    const answered = deps({ ...NEVER_ASKED, asked: true });
    expect(await askUsageOnce(answered)).toBe('not-asked');
    expect(answered.ask).not.toHaveBeenCalled();
  });

  it('never asks in CI or when an env variable turns the count off', async () => {
    const ci = deps(NEVER_ASKED, 1, { CI: 'true' });
    expect(await askUsageOnce(ci)).toBe('not-asked');
    expect(ci.read).not.toHaveBeenCalled();

    const env = deps({ ...NEVER_ASKED, blockedBy: 'env', envVariable: 'DO_NOT_TRACK' });
    expect(await askUsageOnce(env)).toBe('not-asked');
    expect(env.ask).not.toHaveBeenCalled();
  });

  it('a harbor command that cannot answer means no question, and no change', async () => {
    const broken = {
      ...deps(NEVER_ASKED),
      read: vi.fn(async (): Promise<UsageCount> => {
        throw new Error('no harbor');
      }),
    };
    expect(await askUsageOnce(broken)).toBe('not-asked');
    expect(broken.ask).not.toHaveBeenCalled();
    expect(broken.set).not.toHaveBeenCalled();
  });
});
