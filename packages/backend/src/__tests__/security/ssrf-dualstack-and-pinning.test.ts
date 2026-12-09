import dns from 'node:dns';
import http from 'node:http';

import * as undici from 'undici';

// safeFetch drives undici's own fetch. Its export is a getter jest cannot spy on,
// so the module is mocked with a fetch that calls the real one until a test
// answers for it.
jest.mock('undici', () => {
  const actual = jest.requireActual<typeof import('undici')>('undici');
  return { ...actual, fetch: jest.fn(actual.fetch) };
});
const undiciFetch = jest.mocked(undici.fetch);

import {
  createPinnedAgent,
  isPrivateIP,
  safeFetch,
  SsrfBlockedError,
  validateUrlForFetch,
} from '@/lib/utils/ssrf-protection';

const mockResolve = (
  v4: string[] | Error,
  v6: string[] | Error
): { resolve4: jest.SpyInstance; resolve6: jest.SpyInstance } => {
  const enodata = (): Promise<never> =>
    Promise.reject(Object.assign(new Error('ENODATA'), { code: 'ENODATA' }));
  const resolve4 = jest
    .spyOn(dns.promises, 'resolve4')
    .mockImplementation((() =>
      v4 instanceof Error ? enodata() : Promise.resolve(v4)) as never);
  const resolve6 = jest
    .spyOn(dns.promises, 'resolve6')
    .mockImplementation((() =>
      v6 instanceof Error ? enodata() : Promise.resolve(v6)) as never);
  return { resolve4, resolve6 };
};

afterEach(() => {
  jest.restoreAllMocks();
});

describe('both address families are checked', () => {
  it('BLOCKS a dual-stack host whose AAAA is loopback (the actual bypass)', async () => {
    // Public A, private AAAA. A guard that checks only the A record allows it,
    // and Node then connects over IPv6, which it prefers.
    mockResolve(['93.184.216.34'], ['::1']);
    await expect(
      validateUrlForFetch('https://dual.example.com/')
    ).resolves.toBe(false);
  });

  it('BLOCKS a dual-stack host whose AAAA is unique-local (fd00::/8)', async () => {
    mockResolve(['93.184.216.34'], ['fd12:3456:789a::1']);
    await expect(
      validateUrlForFetch('https://dual.example.com/')
    ).resolves.toBe(false);
  });

  it('BLOCKS an AAAA-only host pointing at link-local', async () => {
    mockResolve(new Error('ENODATA'), ['fe80::1']);
    await expect(validateUrlForFetch('https://v6.example.com/')).resolves.toBe(
      false
    );
  });

  it('consults resolve6, not just resolve4: the omission behind the first finding', async () => {
    const { resolve4, resolve6 } = mockResolve(
      ['93.184.216.34'],
      ['2606:2800::1']
    );
    await validateUrlForFetch('https://example.com/');
    expect(resolve4).toHaveBeenCalled();
    expect(resolve6).toHaveBeenCalled();
  });

  it('still ALLOWS a genuinely public dual-stack host', async () => {
    mockResolve(['93.184.216.34'], ['2606:2800:220:1:248:1893:25c8:1946']);
    await expect(validateUrlForFetch('https://example.com/')).resolves.toBe(
      true
    );
  });

  it('allows a single-stack IPv4 host (missing AAAA is not a failure)', async () => {
    mockResolve(['93.184.216.34'], new Error('ENODATA'));
    await expect(
      validateUrlForFetch('https://v4only.example.com/')
    ).resolves.toBe(true);
  });

  it('fails CLOSED when the name resolves in neither family', async () => {
    mockResolve(new Error('ENOTFOUND'), new Error('ENOTFOUND'));
    await expect(validateUrlForFetch('https://nx.example.com/')).resolves.toBe(
      false
    );
  });
});

describe('IPv6 classification that plain string checks miss', () => {
  it.each([
    ['::1', 'loopback'],
    ['::', 'unspecified'],
    ['fe80::1', 'link-local'],
    ['fd00::1', 'unique-local'],
    ['ff02::1', 'multicast'],
    ['::ffff:127.0.0.1', 'IPv4-mapped, dotted'],
    ['::ffff:7f00:1', 'IPv4-mapped, HEX: a prefix check misses this'],
    ['::ffff:a9fe:a9fe', 'IMDS 169.254.169.254 in hex-mapped form'],
    ['64:ff9b::7f00:1', 'NAT64-embedded loopback'],
    ['2002:7f00:1::', '6to4-embedded loopback'],
    ['fe80::1%eth0', 'link-local with a zone index'],
    ['::127.0.0.1', 'IPv4-compatible, dotted'],
    ['::7f00:1', 'IPv4-compatible, HEX'],
    ['::a9fe:a9fe', 'IMDS in IPv4-compatible form'],
    // The same three addresses again, SPELLED DIFFERENTLY. These are what a
    // per-spelling regex misses and normalizing to groups catches: extra
    // explicit zero groups, and the fully written-out form with no `::` at all.
    ['::0:7f00:1', 'IPv4-compatible with an explicit leading zero group'],
    ['0:0:0:0:0:0:7f00:1', 'IPv4-compatible, fully expanded'],
    ['0:0:0:0:0:ffff:7f00:1', 'IPv4-mapped, fully expanded'],
    ['64:ff9b:0:0:0:0:7f00:1', 'NAT64, fully expanded'],
    ['::ffff:0.0.0.0', 'mapped "this network"'],
    ['::ffff:1', 'IPv4-compatible 255.255.0.1, not mapped 0.0.0.1'],
    ['::ffff:0:a9fe:a9fe', 'IPv4-translated IMDS'],
    ['::ffff:0:7f00:1', 'IPv4-translated loopback'],
    ['0:0:0:0:ffff:0:a9fe:a9fe', 'IPv4-translated, fully expanded'],
    // Local-use NAT64 (`64:ff9b:1::/48`, RFC 8215), inside `64:ff9b::/32`.
    ['64:ff9b:1::a9fe:a9fe', 'local-use NAT64 IMDS, /96 layout'],
    ['64:ff9b:1::7f00:1', 'local-use NAT64 loopback, /96 layout'],
    // The same prefix with a /64 layout (RFC 6052 section 2.2) puts 10.0.0.1 in bits
    // 72-103, where the last-32-bits reading sees only the public 1.0.0.0.
    ['64:ff9b:1:0:a:0:100:0', 'local-use NAT64, /64 layout, carrying 10.0.0.1'],
  ])('treats %s as private (%s)', (ip) => {
    expect(isPrivateIP(ip)).toBe(true);
  });

  it.each([
    ['2606:2800:220:1:248:1893:25c8:1946'],
    ['2001:4860:4860::8888'],
    // Guards the widened `::/96` arm against over-refusal. It must EXTRACT and
    // classify the embedded v4, not blanket-refuse everything spelled `::…`:
    // this one carries 8.8.8.8 and has to come back public, exactly as the
    // mapped `::ffff:8.8.8.8` does.
    ['::808:808'],
    // #173: the new arms extract and classify, they do not blanket-refuse:
    // IPv4-translated 8.8.8.8, and the WELL-KNOWN NAT64 prefix, which is what
    // DNS64 hands an IPv6-only host for every IPv4-only site.
    ['::ffff:0:808:808'],
    ['64:ff9b::808:808'],
  ])('treats public %s as public', (ip) => {
    expect(isPrivateIP(ip)).toBe(false);
  });

  it('still classifies the IPv4 ranges, including the ones newly added', () => {
    for (const ip of [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '169.254.170.2',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
    ]) {
      expect(isPrivateIP(ip)).toBe(true);
    }
    expect(isPrivateIP('93.184.216.34')).toBe(false);
  });
});

describe('the connection is pinned to the vetted addresses', () => {
  it('sends the socket to the pinned address, not to where the name resolves', async () => {
    const server = http.createServer((req, res) => {
      res.end(`reached:${req.headers.host}`);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve())
    );
    const { port } = server.address() as import('node:net').AddressInfo;

    const agent = createPinnedAgent([{ address: '127.0.0.1', family: 4 }]);
    try {
      // undici's own fetch, as safeFetch uses: Node's global fetch carries its
      // own undici, and on Node 24+ an Agent from this one breaks it.
      const res = await undici.fetch(`http://example.com:${port}/`, {
        dispatcher: agent,
      });
      const body = await res.text();

      expect(res.status).toBe(200);
      // Host header preserved, so TLS SNI / certificate validation is unaffected:
      // we pin WHERE we connect, not WHO we claim to be talking to.
      expect(body).toBe(`reached:example.com:${port}`);
    } finally {
      await agent.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);

  it('offers every vetted address to the socket layer, both families', async () => {
    // A pin that lists only an unroutable address must FAIL to connect rather
    // than silently fall back to real DNS for the hostname.
    const agent = createPinnedAgent([{ address: '192.0.2.1', family: 4 }]); // TEST-NET-1
    try {
      const failed = await undici
        .fetch('http://example.com/', {
          dispatcher: agent,
          signal: AbortSignal.timeout(2000),
        })
        .then(
          () => null,
          (error: unknown) => error
        );
      expect(failed).not.toBeNull();
      // It failed to connect, not because the agent and fetch disagree.
      const cause = (failed as { cause?: { message?: string } }).cause;
      expect(String(cause?.message ?? failed)).not.toMatch(/onError/);
    } finally {
      await agent.close();
    }
  }, 15_000);

  it('safeFetch passes a dispatcher on every hop', async () => {
    mockResolve(['93.184.216.34'], new Error('ENODATA'));
    undiciFetch.mockClear();
    undiciFetch.mockResolvedValueOnce(
      new undici.Response(null, { status: 200 })
    );

    await safeFetch('https://example.com/');

    expect(undiciFetch).toHaveBeenCalledTimes(1);
    const init = undiciFetch.mock.calls[0][1];
    expect(init?.redirect).toBe('manual');
    expect(init?.dispatcher).toBeInstanceOf(undici.Agent);
  });

  it('re-vets AFTER a redirect, so a public host cannot bounce into loopback', async () => {
    const resolve4 = jest
      .spyOn(dns.promises, 'resolve4')
      .mockResolvedValueOnce(['93.184.216.34'] as never)
      .mockResolvedValueOnce(['127.0.0.1'] as never);
    jest
      .spyOn(dns.promises, 'resolve6')
      .mockRejectedValue(
        Object.assign(new Error('ENODATA'), { code: 'ENODATA' }) as never
      );

    undiciFetch.mockClear();
    undiciFetch.mockResolvedValueOnce(
      new undici.Response(null, {
        status: 302,
        headers: { location: 'http://rebound.example.com/' },
      })
    );

    await expect(safeFetch('https://example.com/start')).rejects.toBeInstanceOf(
      SsrfBlockedError
    );
    // The second hop was refused before any request went out.
    expect(undiciFetch).toHaveBeenCalledTimes(1);
    expect(resolve4).toHaveBeenCalledTimes(2);
  });
});

describe('literal-IP URLs need no DNS and are still classified', () => {
  it('blocks an IPv6 loopback literal in bracket form', async () => {
    await expect(validateUrlForFetch('http://[::1]:8000/')).resolves.toBe(
      false
    );
  });

  it('blocks the hex-mapped IMDS literal', async () => {
    await expect(
      validateUrlForFetch('http://[::ffff:a9fe:a9fe]/latest/meta-data/')
    ).resolves.toBe(false);
  });

  it('blocks the IMDS dotted literal', async () => {
    await expect(
      validateUrlForFetch('http://169.254.169.254/latest/meta-data/')
    ).resolves.toBe(false);
  });

  it('rejects a non-http(s) scheme outright', async () => {
    await expect(validateUrlForFetch('file:///etc/passwd')).resolves.toBe(
      false
    );
    await expect(validateUrlForFetch('gopher://example.com/')).resolves.toBe(
      false
    );
  });
});
