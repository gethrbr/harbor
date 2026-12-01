import {
  redactTransportIdentifiers,
  TRANSPORT_IDENTIFIER_RULES,
} from '@/lib/kg/transport-identifiers';

describe('redactTransportIdentifiers', () => {
  it.each([
    ['AWS account 400200100300 blocks it.', '<aws-account>'],
    ['Role arn:aws:iam::400200100300:role/deploy is assumed.', '<arn>'],
    ['Uploads land in s3://hrbr-prod-uploads/inbox.', '<bucket>'],
    ['Charge cus_Qa8sLmZ1PqR7xK failed.', '<object-id>'],
    ['See INV-2026-004417 for the amount.', '<invoice>'],
    ['Primary is db-primary.internal.example.com today.', '<internal-host>'],
    ['The subnet is 10.4.2.0/24 in us-east-1.', '<cidr>'],
  ])('replaces the identifier in %s with %s', (text, token) => {
    const out = redactTransportIdentifiers(text);
    expect(out).toContain(token);
    // The sentence around it survives, which is the whole point of a type token.
    expect(out.split(' ').length).toBe(text.split(' ').length);
  });

  it('claims an ARN whole rather than punching the account id out of its middle', () => {
    const out = redactTransportIdentifiers(
      'arn:aws:lambda:us-east-1:400200100300:function:distill'
    );
    expect(out).toBe('<arn>');
    expect(out).not.toContain('function:distill');
  });

  it('leaves the upstream pseudonym domain alone', () => {
    const masked = 'Ask client_a@external.local, cc Person B.';
    expect(redactTransportIdentifiers(masked)).toBe(masked);
  });

  /**
   * The `pii-detect` golden NEGATIVE set, verbatim. These are knowledge, and a
   * transport rule that starts eating them is the same regression that module
   * pins against - just one layer out.
   */
  it.each([
    'Set the resolver to 8.8.8.8 before failing over.',
    'Block 169.254.169.254 at the egress proxy.',
    'The metadata endpoint 169.254.169.254 must never be reachable.',
    'Bounces route to alerts@gethrbr.com via SES.',
    'Health checks hit 127.0.0.1 on the sidecar port.',
    'Use 192.168.1.1 as the gateway in the sample config.',
    'Escalate to support@gethrbr.com during business hours.',
    'TEST-NET addresses like 203.0.113.5 are safe in examples.',
  ])('does not touch the golden negative %s', (text) => {
    expect(redactTransportIdentifiers(text)).toBe(text);
  });

  it('is idempotent, so a double pass cannot nest tokens', () => {
    const once = redactTransportIdentifiers('account 400200100300, s3://b/k');
    expect(redactTransportIdentifiers(once)).toBe(once);
  });

  it('leaves ordinary numbers that are not 12 digits alone', () => {
    const text = 'Retry after 30000 ms; epoch 1756900000; build 4821.';
    expect(redactTransportIdentifiers(text)).toBe(text);
  });

  it('every rule carries a stated reason, so the catalog stays reviewable', () => {
    for (const rule of TRANSPORT_IDENTIFIER_RULES) {
      expect(rule.why.length).toBeGreaterThan(20);
      expect(rule.token).toMatch(/^<[a-z-]+>$/);
    }
  });
});

describe('structured identifier rules do not eat ordinary prose', () => {
  it.each([
    // The prefixes are English stems, so snake_cased words matched the
    // prefixed object-id rule and reached agents as `<object-id>`.
    'Rename prod_database and sub_projects',
    'inv_pending and ch_pending are enum values',
    'price_monthly is the column name',
    // A property access is not an internal hostname.
    'read this.internal to get the flag',
    'the config.internal map is not the wire format',
  ])('leaves %s untouched', (text) => {
    expect(redactTransportIdentifiers(text)).toBe(text);
  });

  it.each([
    ['customer cus_NffrFeUfNV2Hib is on annual', '<object-id>'],
    ['sub_1MowQVLkdIwHu7ixeRlqHVzs renews next month', '<object-id>'],
    // A single-label host is STILL redacted: only bindings are excluded.
    ['point it at vault.internal', '<internal-host>'],
    ['db.prod.internal is the writer', '<internal-host>'],
    ['the box is app-01.corp', '<internal-host>'],
  ])('still redacts %s', (text, token) => {
    expect(redactTransportIdentifiers(text)).toContain(token);
  });
});
