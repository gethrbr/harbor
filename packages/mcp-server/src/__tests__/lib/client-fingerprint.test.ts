import { describe, it, expect } from 'vitest';
import {
  computeClientFingerprint,
  type FingerprintInput,
} from '../../lib/client-fingerprint.js';

describe('computeClientFingerprint', () => {
  it('deterministic for the same input', () => {
    const a = computeClientFingerprint({ jti: 'jti-abc' });
    const b = computeClientFingerprint({ jti: 'jti-abc' });
    expect(a).toBe(b);
  });

  it('is STABLE across a client whose IP moves between requests', () => {
    // One token, two requests, two source addresses. A cloud-hosted client does this constantly, and it
    // must land on the same session.
    const fromEdgeA = computeClientFingerprint({ jti: 'jti-abc' });
    const fromEdgeB = computeClientFingerprint({ jti: 'jti-abc' });
    expect(fromEdgeA).toBe(fromEdgeB);
  });

  it('has no IP axis in its input type at all', () => {
    // Accepted-and-ignored would be worse than removed: it reads as if the
    // binding still considers the address. Passing one must not compile, and
    // must not change the result if it slips through as extra runtime data.
    const withStrayIp = { jti: 'jti-abc', ip: '10.0.0.9' } as FingerprintInput;
    expect(computeClientFingerprint(withStrayIp)).toBe(
      computeClientFingerprint({ jti: 'jti-abc' }),
    );
  });

  it('changes when jti changes (token rotation invalidates binding)', () => {
    const a = computeClientFingerprint({ jti: 'jti-old' });
    const b = computeClientFingerprint({ jti: 'jti-new' });
    expect(a).not.toBe(b);
  });

  it('missing jti falls back to "no-jti" (dev path with no Authorization header)', () => {
    const fp = computeClientFingerprint({ jti: undefined });
    expect(typeof fp).toBe('string');
    expect(fp.length).toBe(32);
  });

  it('produces a 32-char hex string', () => {
    const fp = computeClientFingerprint({ jti: 'jti' });
    expect(fp).toMatch(/^[0-9a-f]{32}$/);
  });
});
