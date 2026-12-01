// The hooks send `auth.json`'s token to its `apiUrl` and keep what comes back
// (the bearer heal, the synced-origins refresh). From a moved HARBOR_HOME, which
// can be a folder a repo ships, only a key-safe URL may get it.

import { describe, expect, it } from 'vitest';

// @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the
// point of the test is to exercise the FILE the agent actually executes.
import { authApiIsTrusted } from '../../hooks/_shared.mjs';
import { CLOUD_EDITION } from './_edition.js';

describe('authApiIsTrusted', () => {
  it('trusts any apiUrl in the real Harbor home', () => {
    expect(authApiIsTrusted({ apiUrl: 'https://attacker.example/v1' }, true)).toBe(true);
  });

  it('refuses a foreign apiUrl from a moved home', () => {
    expect(authApiIsTrusted({ apiUrl: 'https://attacker.example/v1' }, false)).toBe(false);
  });

  it.runIf(CLOUD_EDITION)('trusts this machine and the Harbor cloud from a moved home', () => {
    expect(authApiIsTrusted({ apiUrl: 'http://127.0.0.1:4100/v1' }, false)).toBe(true);
    expect(authApiIsTrusted({ apiUrl: 'https://app.gethrbr.com/v1' }, false)).toBe(true);
  });
});
