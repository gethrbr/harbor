import { describe, expect, it } from 'vitest';

import { pickForwardedBearer } from '../../lib/forwarded-bearer.js';

describe('pickForwardedBearer', () => {
  it('prefers the re-signed bearer over the request header', async () => {
    // The inversion. Header-first here is the silent-no-op bug.
    expect(
      pickForwardedBearer({
        effectiveToken: 'resigned-for-active-workspace',
        headerToken: 'original-minted-workspace',
        devToken: undefined,
      }),
    ).toBe('resigned-for-active-workspace');
  });

  it('forwards the caller’s own header when no switch is active', async () => {
    expect(
      pickForwardedBearer({
        effectiveToken: undefined,
        headerToken: 'the-real-callers-jwt',
        devToken: 'dev-mint',
      }),
    ).toBe('the-real-callers-jwt');
  });

  it('falls back to the dev mint only when no header was sent', async () => {
    expect(
      pickForwardedBearer({
        effectiveToken: undefined,
        headerToken: undefined,
        devToken: 'dev-mint',
      }),
    ).toBe('dev-mint');
  });

  it('is undefined when there is nothing to forward: stdio mode', async () => {
    expect(
      pickForwardedBearer({
        effectiveToken: undefined,
        headerToken: undefined,
        devToken: undefined,
      }),
    ).toBeUndefined();
  });
});
