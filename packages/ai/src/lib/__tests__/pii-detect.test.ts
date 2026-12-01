import {
  detectPersonalIdentifiers,
  isInfrastructureIp,
  isRoleAddress,
  maskForEmbedding,
} from '../pii-detect.js';

/** Verbatim from the original scan, with the context each was found in. */
const MEASURED_FALSE_POSITIVES: readonly [string, string][] = [
  ['Set the resolver to 8.8.8.8 before failing over.', 'DNS runbook'],
  ['Block 169.254.169.254 at the egress proxy.', 'SSRF convention #1'],
  ['The metadata endpoint 169.254.169.254 must never be reachable.', 'SSRF convention #2'],
  ['Bounces route to alerts@gethrbr.com via SES.', 'SES runbook'],
  ['Health checks hit 127.0.0.1 on the sidecar port.', 'infra doc'],
  ['Use 192.168.1.1 as the gateway in the sample config.', 'eval fixture'],
  ['Escalate to support@gethrbr.com during business hours.', 'support runbook'],
  ['TEST-NET addresses like 203.0.113.5 are safe in examples.', 'eval fixture'],
];

describe('the measured false positives stay unmasked', () => {
  it.each(MEASURED_FALSE_POSITIVES)(
    'leaves %s untouched (%s)',
    (text) => {
      expect(detectPersonalIdentifiers(text)).toEqual([]);
      expect(maskForEmbedding(text)).toBe(text);
    }
  );
});

describe('isRoleAddress', () => {
  it.each(['alerts@gethrbr.com', 'noreply@x.io', 'support@acme.com', 'security@acme.com'])(
    'treats %s as a role',
    (email) => expect(isRoleAddress(email)).toBe(true)
  );

  it('sees through plus-tags and dotted role names', () => {
    expect(isRoleAddress('alerts+prod@gethrbr.com')).toBe(true);
    expect(isRoleAddress('alerts.prod@gethrbr.com')).toBe(true);
  });

  it.each(['jane.doe@client.com', 'j.smith@vendor.co.uk', 'dana@example.com'])(
    'treats %s as a person',
    (email) => expect(isRoleAddress(email)).toBe(false)
  );

  /**
   * The asymmetry that decides this module's default. Masking `alerts@` costs a
   * runbook one string; passing a client's address costs a disclosure that
   * cannot be undone. So an unrecognised local-part is PERSONAL.
   */
  it('treats an unrecognised local-part as personal, never as a robot', () => {
    expect(isRoleAddress('pipeline-notifier@acme.com')).toBe(false);
  });
});

describe('isInfrastructureIp', () => {
  it.each([
    ['127.0.0.1', 'loopback'],
    ['10.1.2.3', 'RFC1918'],
    ['172.16.5.4', 'RFC1918'],
    ['192.168.0.1', 'RFC1918'],
    ['169.254.169.254', 'link-local cloud metadata'],
    ['100.64.0.1', 'carrier-grade NAT'],
    ['192.0.2.1', 'TEST-NET-1'],
    ['198.51.100.7', 'TEST-NET-2'],
    ['203.0.113.9', 'TEST-NET-3'],
    ['198.19.0.1', 'benchmarking'],
    ['224.0.0.1', 'multicast'],
    ['8.8.8.8', 'public resolver'],
    ['1.1.1.1', 'public resolver'],
    ['9.9.9.9', 'public resolver'],
  ])('classifies %s as infrastructure (%s)', (ip) => {
    expect(isInfrastructureIp(ip)).toBe(true);
  });

  it.each(['203.0.114.9', '52.94.236.248', '198.20.0.1'])(
    'classifies routable %s as possibly personal',
    (ip) => expect(isInfrastructureIp(ip)).toBe(false)
  );

  /** A /8 mask overflows a signed int32 - this is the shift that needed `>>> 0`. */
  it('handles wide prefixes without sign overflow', () => {
    expect(isInfrastructureIp('10.255.255.255')).toBe(true);
    expect(isInfrastructureIp('11.0.0.1')).toBe(false);
  });
});

describe('detectPersonalIdentifiers', () => {
  it('finds a client address in prose', () => {
    const found = detectPersonalIdentifiers('Escalated by jane.doe@client.com last week.');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ kind: 'email', value: 'jane.doe@client.com' });
  });

  it('finds a routable IP and a phone number', () => {
    const found = detectPersonalIdentifiers('Client at 52.94.236.248, callback 415-555-0142.');
    expect(found.map((f) => f.kind)).toEqual(['ipv4', 'phone']);
  });

  it('returns results ordered by position, so a caller can rewrite right-to-left', () => {
    const found = detectPersonalIdentifiers('a@client.com then b@vendor.com then c@other.com');
    expect(found.map((f) => f.index)).toEqual([...found.map((f) => f.index)].sort((x, y) => x - y));
  });

  it('does not double-report an IP that sits inside an address it already matched', () => {
    const found = detectPersonalIdentifiers('mail to ops1@52.94.236.248.example.com now');
    expect(found.filter((f) => f.kind === 'ipv4')).toHaveLength(0);
  });

  it.each(['Upgraded to v1.2.3.4 yesterday.', 'Build 9.8.7.6.5 shipped.'])(
    'does not mask a version string (%s)',
    (text) => {
      expect(detectPersonalIdentifiers(text).filter((f) => f.kind === 'ipv4')).toEqual([]);
    }
  );

  it.each([
    ['Client connected from 54.239.28.85.', '54.239.28.85'],
    ['Blocked 203.0.114.9.', '203.0.114.9'],
    ['The origin was 198.51.101.7!', '198.51.101.7'],
    ['Traffic came from 54.239.28.85, then stopped.', '54.239.28.85'],
    ['Origin "52.94.236.248".', '52.94.236.248'],
  ])('masks a routable address that ends a sentence (%s)', (text, ip) => {
    const ips = detectPersonalIdentifiers(text).filter((f) => f.kind === 'ipv4');
    expect(ips.map((f) => f.value)).toEqual([ip]);
  });

  it('still spares a dotted run that CONTINUES past the quad', () => {
    expect(
      detectPersonalIdentifiers('Build 9.8.7.6.5 shipped.').filter((f) => f.kind === 'ipv4')
    ).toEqual([]);
  });

  it('handles empty input', () => {
    expect(detectPersonalIdentifiers('')).toEqual([]);
  });
});

describe('maskForEmbedding', () => {
  it('substitutes stable type tokens, not enumerated pseudonyms', () => {
    expect(maskForEmbedding('Ping jane.doe@client.com about the outage.')).toBe(
      'Ping <email> about the outage.'
    );
  });

  /**
   * DP6: the whole reason this arm uses type tokens. Enumerated pseudonyms are
   * minted per request, so an atom and a later query would mask to different
   * strings and their vectors would stop matching.
   */
  it('is deterministic across calls, so an atom and a query mask identically', () => {
    const atom = maskForEmbedding('Owner is jane.doe@client.com');
    const query = maskForEmbedding('who is jane.doe@client.com');
    expect(atom).toContain('<email>');
    expect(query).toContain('<email>');
    expect(maskForEmbedding('Owner is jane.doe@client.com')).toBe(atom);
  });

  it('rewrites multiple identifiers without corrupting offsets', () => {
    expect(
      maskForEmbedding('a@client.com and b@vendor.com and 52.94.236.248')
    ).toBe('<email> and <email> and <ip>');
  });

  it('leaves knowledge-bearing infrastructure intact', () => {
    const runbook = 'Resolver 8.8.8.8, metadata 169.254.169.254, page alerts@gethrbr.com.';
    expect(maskForEmbedding(runbook)).toBe(runbook);
  });
});
