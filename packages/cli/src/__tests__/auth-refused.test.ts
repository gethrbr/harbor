// What a person reads when Harbor refuses this machine's sign-in (HTTP 401):
// an expired token and a revoked one are told apart by the token's own `exp`,
// and a cause the server states for certain is used as it is.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { refusedCredentialMessage, statedReason, whyRefused } from '../auth/refused.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');

/** An unsigned JWT with this `exp`; only the claims are read. */
function jwt(exp: Date | null): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part(exp === null ? { sub: 'u' } : { exp: Math.floor(exp.getTime() / 1000) })}.sig`;
}

describe('whyRefused', () => {
  it('says a token past its exp expired, and when', () => {
    expect(whyRefused('The sign-in', jwt(new Date('2026-05-29T12:00:00.000Z')), NOW)).toBe('The sign-in expired 3 days ago.');
  });

  it('says a token with time left was revoked, and how that happens', () => {
    const text = whyRefused('The sign-in', jwt(new Date('2026-06-05T12:00:00.000Z')), NOW);
    expect(text).toMatch(/^The sign-in has not expired \(it expires in 4 days\), so Harbor revoked it\. /);
    expect(text).toContain('`harbor logout` or `harbor uninstall`');
  });

  it('says revoked with no expiry when the token carries none or is not a JWT', () => {
    expect(whyRefused('It', jwt(null), NOW)).toMatch(/^It has not expired, so Harbor revoked it\./);
    expect(whyRefused('It', 'not-a-jwt', NOW)).toMatch(/^It has not expired, so Harbor revoked it\./);
  });
});

describe('statedReason', () => {
  it('uses the server\'s sentence only for a code it knows for certain', () => {
    expect(statedReason({ code: 'runner_refresh_reused' }, 'Your renewal was used twice.')).toBe('Your renewal was used twice.');
    expect(statedReason({ code: 'something_else' }, 'x')).toBeNull();
    expect(statedReason({ code: 'runner_refresh_reused' }, '')).toBeNull();
    expect(statedReason(null, 'x')).toBeNull();
    expect(statedReason('text', 'x')).toBeNull();
    expect(statedReason({ code: 7 }, 'x')).toBeNull();
  });
});

describe('refusedCredentialMessage', () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'harbor-refused-'));
    process.env['HARBOR_HOME'] = home;
  });
  afterEach(async () => {
    delete process.env['HARBOR_HOME'];
    await rm(home, { recursive: true, force: true });
  });

  it('names the saved sign-in and why it was refused', async () => {
    await writeFile(
      join(home, 'auth.json'),
      JSON.stringify({ runnerToken: jwt(new Date('2026-05-31T12:00:00.000Z')), workspaceId: 'w', apiUrl: 'http://a/v1' })
    );
    const lines = (await refusedCredentialMessage(process.env, NOW)).split('\n');
    expect(lines).toEqual([
      "Harbor refused this machine's sign-in (HTTP 401).",
      `The sign-in saved in ${join(home, 'auth.json')} expired 1 day ago.`,
      'Run `harbor login` to sign in again.',
    ]);
  });

  it('skips the why when nothing is saved', async () => {
    expect(await refusedCredentialMessage(process.env, NOW)).toBe(
      "Harbor refused this machine's sign-in (HTTP 401).\nRun `harbor login` to sign in again."
    );
  });

  it('uses the stated cause as it is', async () => {
    expect(await refusedCredentialMessage(process.env, NOW, 'Your renewal was used twice.')).toBe(
      "Harbor refused this machine's sign-in (HTTP 401).\nYour renewal was used twice."
    );
  });
});
