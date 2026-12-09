import dns from 'node:dns';
import net from 'node:net';

import {
  Agent,
  fetch as undiciFetch,
  type RequestInit as UndiciRequestInit,
  type Response as UndiciResponse,
} from 'undici';

/**
 * SSRF protection.
 *
 * The invariant: the address set we vetted is the address set we connect to.
 * `vetUrl` resolves both IPv4 and IPv6 records and returns the addresses, and
 * `safeFetch` hands exactly those to undici through a per-request `Agent`
 * whose `connect.lookup` resolves nothing and replays the vetted list. There is
 * no second resolution to race (DNS rebinding), and no family that is checked
 * but not connected to. The `Host` header and TLS SNI still carry the real
 * hostname, so certificate validation is unaffected.
 *
 * The request goes through undici's own `fetch`, never Node's global one: the
 * `Agent` must come from the same undici as the `fetch` that drives it. Node's
 * global `fetch` bundles its own undici (6 on Node 22, newer on 24 and 26), and
 * a dispatcher from another major breaks the call ("invalid onError method").
 * `harbor local` runs the server on whatever node is on PATH, so this matters.
 */

/** The options `safeFetch` takes: undici's, less the two it forces. */
export type SafeFetchInit = Omit<UndiciRequestInit, 'redirect' | 'dispatcher'>;

/** What `safeFetch` answers: undici's `Response`. */
export type SafeFetchResponse = UndiciResponse;

/** Is a dotted-quad private, loopback, link-local, or otherwise not routable? */
function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return true; // unparseable, so refuse
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // RFC 1918
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local + IMDS 169.254.169.254 / ECS .170.2
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT (RFC 6598)
  if (a >= 224) return true; // 224/4 multicast + 240/4 reserved + 255.255.255.255
  return false;
}

/**
 * Expand any valid IPv6 textual form to its eight 16-bit groups.
 *
 * Normalizing beats matching each spelling with a regex: one address has many
 * spellings (`64:ff9b::7f00:1`, `64:ff9b:0:0:0:0:7f00:1`), and a per-spelling
 * matcher is only as complete as its list. Expanding once and comparing numbers
 * makes the spelling irrelevant.
 *
 * Returns null for anything it cannot expand. Callers reach it only behind
 * `net.isIPv6`, so null means "malformed", and every caller refuses on null.
 */
function ipv6Groups(lower: string): number[] | null {
  let text = lower;

  // A trailing dotted quad (`::ffff:127.0.0.1`) is the one place IPv6 borrows
  // IPv4 syntax. Fold it into two hex groups so everything below is uniform.
  const tail = /:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (tail) {
    const octets = tail.slice(1, 5).map(Number);
    if (octets.some((n) => n > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    text = `${text.slice(0, tail.index + 1)}${hi}:${lo}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null; // `::` may appear at most once
  const head = halves[0] ? halves[0].split(':') : [];
  const rest =
    halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : [];

  let parts: string[];
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 0) return null;
    parts = [...head, ...new Array<string>(fill).fill('0'), ...rest];
  } else {
    parts = head;
  }
  if (parts.length !== 8) return null;

  const groups = parts.map((g) => parseInt(g || '0', 16));
  return groups.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)
    ? null
    : groups;
}

/**
 * Pull the embedded IPv4 out of an IPv6 address that carries one: every
 * address it could reach, since one prefix below has more than one reading.
 *
 * Covers the prefixes that put a v4 address inside a v6 one:
 *   `::ffff:0:0/96`    IPv4-mapped: `::ffff:127.0.0.1`, `::ffff:7f00:1`
 *   `::/96`            IPv4-compatible (RFC 4291 section 2.5.5.1, deprecated):
 *                      `::127.0.0.1`, `::7f00:1`. Current kernels do not route
 *                      these to IPv4, so this arm is defense in depth.
 *   `::ffff:0:0:0/96`  IPv4-translated (RFC 2765 SIIT), `::ffff:0:a9fe:a9fe`
 *   `64:ff9b::/96`     NAT64 well-known prefix (RFC 6052)
 *   `64:ff9b::/32`     the rest of it, local-use NAT64 (`64:ff9b:1::/48`,
 *                      RFC 8215). The operator picks the prefix length there,
 *                      and with it where the v4 sits (RFC 6052 section 2.2): the
 *                      last 32 bits for a /96, bits 72-103 for a /64. The
 *                      shorter lengths leave the last 32 bits zero, which reads
 *                      as 0.0.0.0 and is refused. Both readings are returned.
 *   `2002::/16`        6to4 (RFC 3056), which carries the v4 in groups 1-2
 */
function embeddedIPv4s(lower: string): string[] {
  const g = ipv6Groups(lower);
  if (!g) return [];

  const dotted = (hi: number, lo: number): string =>
    `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;

  const zerosBetween = (from: number, to: number): boolean => {
    for (let i = from; i < to; i += 1) if (g[i] !== 0) return false;
    return true;
  };

  // `::/96` and `::ffff:0:0/96` differ only in group 5, and both put the
  // address in the last two groups.
  if (zerosBetween(0, 5) && (g[5] === 0x0000 || g[5] === 0xffff)) {
    return [dotted(g[6], g[7])];
  }

  if (zerosBetween(0, 4) && g[4] === 0xffff && g[5] === 0x0000) {
    return [dotted(g[6], g[7])];
  }

  if (g[0] === 0x0064 && g[1] === 0xff9b) {
    if (zerosBetween(2, 6)) return [dotted(g[6], g[7])];
    // A /64 puts the v4 after the reserved octet at bits 64-71.
    const slash64 = `${g[4] & 0xff}.${g[5] >> 8}.${g[5] & 0xff}.${g[6] >> 8}`;
    return [dotted(g[6], g[7]), slash64];
  }

  if (g[0] === 0x2002) return [dotted(g[1], g[2])];

  return [];
}

function isPrivateIPv6(ip: string): boolean {
  // Strip any zone index (`fe80::1%eth0`) before classifying.
  const lower = ip.toLowerCase().split('%')[0];

  const v4s = embeddedIPv4s(lower);
  if (v4s.length > 0) return v4s.some(isPrivateIPv4);

  // Both of these are inside `::/96`, so `embeddedIPv4s` already caught them.
  // Kept as an explicit check so they do not depend on the expander.
  if (lower === '::' || lower === '0:0:0:0:0:0:0:0') return true; // unspecified
  if (lower === '::1' || lower === '0:0:0:0:0:0:0:1') return true; // loopback
  if (/^fe[89ab]/.test(lower)) return true; // fe80::/10 link-local
  if (/^f[cd]/.test(lower)) return true; // fc00::/7 unique-local
  if (/^ff/.test(lower)) return true; // ff00::/8 multicast
  return false;
}

export function isPrivateIP(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, '');
  if (net.isIPv4(bare)) return isPrivateIPv4(bare);
  if (net.isIPv6(bare)) return isPrivateIPv6(bare);
  return true; // not an address we can classify, so refuse
}

/** One vetted destination: exactly what `dns.lookup(…, {all:true})` returns. */
interface VettedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

/** URL hostnames carry brackets for IPv6 literals; sockets and DNS do not. */
const unbracket = (host: string): string => host.replace(/^\[|\]$/g, '');

/**
 * Every address `hostname` resolves to, across both families.
 *
 * Returns `[]` on total resolution failure, and every caller treats `[]` as
 * "refuse". `resolve4`/`resolve6` reject with ENODATA when a family is absent,
 * which is normal for a single-stack host - hence `allSettled` rather than
 * `all`, so one missing family does not discard the other.
 */
async function resolveHostAddresses(
  hostname: string
): Promise<VettedAddress[]> {
  const bare = unbracket(hostname);

  const literal = net.isIP(bare);
  if (literal) {
    return [{ address: bare, family: literal === 4 ? 4 : 6 }];
  }

  const [v4, v6] = await Promise.allSettled([
    dns.promises.resolve4(bare),
    dns.promises.resolve6(bare),
  ]);

  const out: VettedAddress[] = [];
  if (v4.status === 'fulfilled') {
    for (const address of v4.value) out.push({ address, family: 4 });
  }
  if (v6.status === 'fulfilled') {
    for (const address of v6.value) out.push({ address, family: 6 });
  }
  return out;
}

type VetResult =
  | { readonly ok: true; readonly addresses: VettedAddress[] }
  | { readonly ok: false };

/**
 * Protocol check + full-family resolution + private-range check.
 *
 * Returns the addresses on success, because the caller has to connect to
 * exactly these.
 */
async function vetUrl(urlString: string): Promise<VetResult> {
  let url: URL;
  try {
    url = new URL(urlString);
  } catch {
    return { ok: false };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return { ok: false };

  const bare = unbracket(url.hostname).toLowerCase();
  if (bare === 'localhost' || bare === 'localhost.localdomain')
    return { ok: false };

  const addresses = await resolveHostAddresses(bare);
  if (addresses.length === 0) return { ok: false };
  // All must be public: one private answer in the set is enough to be the one
  // the socket picks, so "some are public" is not a safe reading.
  if (addresses.some((a) => isPrivateIP(a.address))) return { ok: false };

  return { ok: true, addresses };
}

/**
 * Validates a URL is safe to fetch (not targeting private/internal resources).
 *
 * Pre-flight only. It answers "was this safe a moment ago?", which is not the
 * same as "is the socket going to that address?" - use `safeFetch` for anything
 * that actually connects.
 */
export async function validateUrlForFetch(urlString: string): Promise<boolean> {
  return (await vetUrl(urlString)).ok;
}

/** Max redirect hops followed by `safeFetch` before giving up. */
const MAX_REDIRECT_HOPS = 5;

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

export class SsrfBlockedError extends Error {
  constructor(url: string) {
    super(`Refusing to fetch a private or invalid address: ${url}`);
    this.name = 'SsrfBlockedError';
  }
}

/**
 * An `Agent` that connects only to `addresses`, resolving nothing.
 *
 * `connect.lookup` has Node's `dns.lookup` signature, and
 * undici calls it with `{ all: true }`, so it hands back the vetted list
 * verbatim. The hostname is still used for the `Host` header and TLS SNI, so
 * certificate validation is unchanged - we pin where we connect, not who we
 * claim to be talking to.
 */
export function createPinnedAgent(addresses: readonly VettedAddress[]): Agent {
  return new Agent({
    connect: {
      lookup: (
        _hostname: string,
        options: { all?: boolean },
        callback: (
          err: NodeJS.ErrnoException | null,
          address: string | VettedAddress[],
          family?: number
        ) => void
      ): void => {
        if (options.all) {
          callback(null, [...addresses]);
          return;
        }
        callback(null, addresses[0].address, addresses[0].family);
      },
    },
  });
}

/**
 * `fetch` with SSRF protection that survives redirects and rebinding.
 *
 * Every hop is vetted, and every hop connects to the addresses that vetting
 * returned. Callers must not override `redirect` or `dispatcher`; both are
 * forced.
 *
 * Throws `SsrfBlockedError` when any hop resolves to a private/link-local
 * address, and a plain `Error` when the chain exceeds `MAX_REDIRECT_HOPS`.
 */
export async function safeFetch(
  urlString: string,
  init: SafeFetchInit = {}
): Promise<SafeFetchResponse> {
  let currentUrl = urlString;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const vetted = await vetUrl(currentUrl);
    if (!vetted.ok) {
      throw new SsrfBlockedError(currentUrl);
    }

    const agent = createPinnedAgent(vetted.addresses);
    let response: SafeFetchResponse;
    try {
      response = await undiciFetch(currentUrl, {
        ...init,
        redirect: 'manual',
        dispatcher: agent,
      });
    } finally {
      // One agent per hop - do not leak a socket pool per outbound request.
      void agent.close().catch(() => undefined);
    }

    if (!REDIRECT_STATUS.has(response.status)) {
      return response;
    }

    const location = response.headers.get('location');
    if (!location) {
      // A 3xx with no Location isn't a redirect we can follow - hand it back
      // and let the caller treat it as a non-OK response.
      return response;
    }

    // Relative Locations are legal (RFC 9110 section 10.2.2); resolve against the
    // current url so the next hop is absolute before we re-validate it.
    currentUrl = new URL(location, currentUrl).toString();
  }

  throw new Error(
    `Exceeded ${MAX_REDIRECT_HOPS} redirects while fetching ${urlString}`
  );
}
