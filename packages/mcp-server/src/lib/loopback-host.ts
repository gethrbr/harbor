// Is a hostname the local machine? `new URL('https://[::1]/cb').hostname` is
// `'[::1]'`, with brackets, so a plain compare misses IPv6. Used for checking
// `API_URL` at boot and the `Host` of every request.
//
// Covers brackets, the whole `127.0.0.0/8` block, `::1` compressed or in full,
// IPv4-mapped loopback (`[::ffff:7f00:1]`), and `.localhost` subdomains, which
// RFC 6761 reserves for loopback.

/** 127.0.0.0/8 - the entire loopback block, not just `127.0.0.1`. */
function isIPv4Loopback(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const octets = match.slice(1, 5).map(Number);
  if (octets.some((octet) => octet > 255)) return false;
  return octets[0] === 127;
}

/**
 * Expand an IPv6 literal to its eight 16-bit groups, or null if it does not
 * parse. Handles `::` compression and a trailing dotted-quad.
 */
function expandIPv6(host: string): number[] | null {
  if (!host.includes(':')) return null;

  let text = host;
  // A trailing IPv4 quad (`::ffff:127.0.0.1`) becomes two hex groups.
  const dotted = /:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(text);
  if (dotted) {
    const octets = dotted[1].split('.').map(Number);
    if (octets.some((octet) => Number.isNaN(octet) || octet > 255)) return null;
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    text = `${text.slice(0, dotted.index)}:${high}:${low}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;

  const parse = (part: string): number[] | null => {
    if (part === '') return [];
    const groups: number[] = [];
    for (const chunk of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(chunk)) return null;
      groups.push(parseInt(chunk, 16));
    }
    return groups;
  };

  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if (head === null || tail === null) return null;

  if (halves.length === 1) return head.length === 8 ? head : null;

  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...head, ...Array.from({ length: fill }, () => 0), ...tail];
}

function isIPv6Loopback(host: string): boolean {
  const groups = expandIPv6(host);
  if (!groups) return false;

  // ::1
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true;

  // ::ffff:127.x.x.x - IPv4-mapped loopback.
  const mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  return mapped && groups[6] >> 8 === 127;
}

/**
 * True when `hostname` names the local machine.
 *
 * Pass `new URL(value).hostname` - brackets around an IPv6 literal are handled,
 * so callers do not need to strip them (and the bug above is precisely what
 * happens when a caller assumes they are absent).
 */
export function isLoopbackHostname(hostname: string): boolean {
  let host = (hostname ?? '').trim().toLowerCase();
  if (host === '') return false;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);

  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (isIPv4Loopback(host)) return true;
  return isIPv6Loopback(host);
}
