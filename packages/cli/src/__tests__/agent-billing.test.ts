/**
 * `agent-billing.ts`: whether a chat ran on the person's plan or an API key, and the plan's
 * limits. Sign-in files are written to scratch folders only (CLAUDE_CONFIG_DIR and CODEX_HOME
 * point there), never the real ones.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { billingFiles, claudeBilling, codexBilling, codexRateLimits, limitLabel, type BillingFiles } from '../agent-billing.js';

describe('limitLabel', () => {
  it('names the windows Codex and Claude plans use, and any other length plainly', () => {
    expect([limitLabel(300), limitLabel(10080), limitLabel(1440), limitLabel(4320), limitLabel(90), limitLabel(null)]).toEqual([
      '5-hour limit',
      'Weekly limit',
      'Daily limit',
      '3-day limit',
      '90-minute limit',
      'Usage limit',
    ]);
  });
});

describe('codexRateLimits', () => {
  it('reads the windows, primary first, with resets_at in Unix seconds', () => {
    const read = codexRateLimits(
      { limit_id: 'codex', primary: { used_percent: 41.67, window_minutes: 300, resets_at: 1_765_476_600 }, secondary: null, plan_type: null },
      '2026-12-11T12:00:00.000Z'
    );
    expect(read).toEqual({
      limits: [{ label: '5-hour limit', usedPercent: 41.7, windowMinutes: 300, resetsAt: new Date(1_765_476_600_000).toISOString() }],
      onPlan: true,
      main: true,
    });
  });

  it('places an older resets_in_seconds after the event, and a per-model limit is not the main one', () => {
    const read = codexRateLimits({ limit_id: 'codex_other', primary: { used_percent: 5, window_minutes: 10080, resets_in_seconds: 3600 } }, '2026-12-11T12:00:00.000Z');
    expect(read?.limits[0]?.resetsAt).toBe('2026-12-11T13:00:00.000Z');
    expect(read?.main).toBe(false);
  });

  it('is on no plan when an API key run leaves every window empty, on one when only the plan type is there', () => {
    // Codex builds a snapshot from headers even when the API sends none: windows null.
    expect(codexRateLimits({ limit_id: 'codex', primary: null, secondary: null, credits: null, plan_type: null }, null)).toEqual({ limits: [], onPlan: false, main: true });
    expect(codexRateLimits({ primary: null, secondary: null, plan_type: 'plus' }, null)?.onPlan).toBe(true);
    expect(codexRateLimits(null, null)).toBeNull();
    expect(codexRateLimits({ primary: { used_percent: 'lots' } }, null)?.limits).toEqual([]);
  });
});

describe('sign-in files', () => {
  let dir: string;
  let files: BillingFiles;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'harbor-billing-'));
    files = billingFiles({ CLAUDE_CONFIG_DIR: join(dir, 'claude'), CODEX_HOME: join(dir, 'codex') }, join(dir, 'home'));
    rmSync(join(dir, 'claude'), { recursive: true, force: true });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('honours CLAUDE_CONFIG_DIR, CODEX_HOME and GEMINI_CLI_HOME, else the home folder', () => {
    expect(files).toMatchObject({ claudeConfig: join(dir, 'claude', '.claude.json'), codexAuth: join(dir, 'codex', 'auth.json') });
    expect(billingFiles({}, '/h')).toEqual({
      claudeConfig: join('/h', '.claude.json'),
      codexAuth: join('/h', '.codex', 'auth.json'),
      geminiSettings: join('/h', '.gemini', 'settings.json'),
    });
    expect(billingFiles({ GEMINI_CLI_HOME: '/g' }, '/h').geminiSettings).toBe(join('/g', '.gemini', 'settings.json'));
  });

  it('tells Claude Code plan sign-in, Console key, environment key and cloud providers apart', async () => {
    const config = join(dir, 'config.json');
    const none = {};
    expect(await claudeBilling(config, none)).toBeNull();
    writeFileSync(config, JSON.stringify({ oauthAccount: { accountUuid: 'a' } }));
    expect(await claudeBilling(config, none)).toBe('subscription');
    expect(await claudeBilling(config, { ANTHROPIC_API_KEY: 'set' })).toBeNull();
    expect(await claudeBilling(config, { CLAUDE_CODE_USE_BEDROCK: '1' })).toBe('api');
    writeFileSync(config, JSON.stringify({ oauthAccount: { accountUuid: 'a' }, primaryApiKey: 'not-read' }));
    expect(await claudeBilling(config, none)).toBe('api');
    writeFileSync(config, JSON.stringify({}));
    expect(await claudeBilling(config, { ANTHROPIC_API_KEY: 'set' })).toBe('api');
    expect(await claudeBilling(config, { CLAUDE_CODE_OAUTH_TOKEN: 'set' })).toBe('subscription');
    writeFileSync(config, 'not json');
    expect(await claudeBilling(config, none)).toBeNull();
  });

  it("reads Codex's auth_mode, and an older auth.json by which field is there", async () => {
    const auth = join(dir, 'auth.json');
    expect(await codexBilling(auth)).toBeNull();
    writeFileSync(auth, JSON.stringify({ auth_mode: 'chatgpt', tokens: {} }));
    expect(await codexBilling(auth)).toBe('subscription');
    writeFileSync(auth, JSON.stringify({ auth_mode: 'apikey' }));
    expect(await codexBilling(auth)).toBe('api');
    writeFileSync(auth, JSON.stringify({ auth_mode: 'agentIdentity' }));
    expect(await codexBilling(auth)).toBeNull();
    writeFileSync(auth, JSON.stringify({ OPENAI_API_KEY: 'not-read', tokens: null }));
    expect(await codexBilling(auth)).toBe('api');
    writeFileSync(auth, JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: 'not-read' } }));
    expect(await codexBilling(auth)).toBe('subscription');
  });
});
