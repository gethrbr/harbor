import { describe, expect, it } from 'vitest';

import { ORIGIN_HEADER, readOriginHeader } from '../../lib/origin-header.js';

describe('readOriginHeader', () => {
  it('is the header the CLI writes', () => {
    // The two halves live in different packages, so the only thing keeping them
    // together is this constant being spelled once per side and asserted here.
    expect(ORIGIN_HEADER).toBe('x-harbor-origin');
  });

  it('reads a normalised origin through', () => {
    expect(readOriginHeader('https://github.com/acme/harbor')).toBe(
      'https://github.com/acme/harbor'
    );
  });

  it('trims, because a header value is whitespace the proxy chose', () => {
    expect(readOriginHeader('  https://github.com/acme/harbor  ')).toBe(
      'https://github.com/acme/harbor'
    );
  });

  it.each([undefined, '', '   ', 42, null, {}])(
    'answers undefined for %p rather than an empty stated origin',
    (value) => {
      expect(readOriginHeader(value)).toBeUndefined();
    }
  );

  // Node hands a repeated header through as an array. Take the first rather
  // than joining: a comma-joined pair is a string that is neither origin.
  it('takes the first value when a header is repeated', () => {
    expect(readOriginHeader(['https://github.com/a/b', 'https://github.com/c/d'])).toBe(
      'https://github.com/a/b'
    );
  });

  it('refuses an over-long header instead of clipping it', () => {
    expect(readOriginHeader(`https://github.com/${'a'.repeat(1024)}`)).toBeUndefined();
    expect(readOriginHeader(`https://x/${'a'.repeat(1000)}`)).toBeDefined();
  });
});
