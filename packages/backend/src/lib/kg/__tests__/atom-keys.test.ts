import { CONVENTION_ATOM_PREFIX, conventionAtomKey } from '@/lib/kg/atom-keys';

describe('conventionAtomKey', () => {
  it('prefixes a raw Convention id with ka_conv_', () => {
    expect(conventionAtomKey('abc')).toBe('ka_conv_abc');
  });

  it('is idempotent: an already-prefixed id is returned unchanged (no double prefix)', () => {
    expect(conventionAtomKey('ka_conv_abc')).toBe('ka_conv_abc');
    // Guard against the exact footgun this bridge exists to prevent.
    expect(conventionAtomKey('ka_conv_abc')).not.toBe('ka_conv_ka_conv_abc');
  });

  it('uses the exported prefix constant', () => {
    expect(conventionAtomKey('abc')).toBe(`${CONVENTION_ATOM_PREFIX}abc`);
  });

  it('bridges an empty string to the bare prefix (documents current behavior)', () => {
    expect(conventionAtomKey('')).toBe('ka_conv_');
  });
});
