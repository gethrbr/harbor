/**
 * Goldens for `timingSafeEqualStr`, the constant-time secret-compare primitive
 * shared by the Outlook `clientState`, Google-Calendar channel-token, and Figma
 * passcode webhook verifiers (P1-B / P1-C / P1-D).
 */

import { timingSafeEqualStr } from '@/lib/utils/constant-time-compare';

describe('timingSafeEqualStr', () => {
  it('returns true for identical strings', () => {
    expect(timingSafeEqualStr('s3cr3t-token-abc', 's3cr3t-token-abc')).toBe(
      true
    );
  });

  it('returns false for equal-length but different strings', () => {
    expect(timingSafeEqualStr('aaaaaaaa', 'aaaaaaab')).toBe(false);
  });

  it('returns false on length mismatch without throwing', () => {
    expect(timingSafeEqualStr('short', 'a-much-longer-secret')).toBe(false);
    expect(timingSafeEqualStr('', 'x')).toBe(false);
  });

  it('returns true for two empty strings', () => {
    expect(timingSafeEqualStr('', '')).toBe(true);
  });

  it('handles multibyte content by byte length', () => {
    expect(timingSafeEqualStr('café', 'café')).toBe(true);
    expect(timingSafeEqualStr('café', 'cafe')).toBe(false);
  });
});
