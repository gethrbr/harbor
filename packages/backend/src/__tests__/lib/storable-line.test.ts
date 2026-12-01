/**
 * `storableLine` is the one pipeline for text a session typed that people
 * will read (an agent's `wrong:` line, a revoke's `reason`): one line, no
 * credentials, no email addresses, capped. Shared so a redaction fix cannot
 * land on one door and miss the other.
 */
import { storableLine } from '@/lib/utils/storable-line';

describe('storableLine', () => {
  it('keeps one line with no email address and no credential, capped', () => {
    const line = storableLine(
      `  Ask dana@acme.io,\n the key is AKIAIOSFODNN7EXAMPLE now  `,
      500
    );
    expect(line).not.toContain('\n');
    expect(line).not.toContain('dana@acme.io');
    expect(line).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(line.startsWith('Ask ')).toBe(true);
  });

  it('cuts to the cap with an ellipsis, and only past it', () => {
    expect(storableLine('x'.repeat(160), 160)).toHaveLength(160);
    const long = storableLine('x'.repeat(200), 160);
    expect(long).toHaveLength(160);
    expect(long.endsWith('…')).toBe(true);
  });

  it('is empty when only whitespace was sent', () => {
    expect(storableLine(' \n\t ', 160)).toBe('');
  });
});
