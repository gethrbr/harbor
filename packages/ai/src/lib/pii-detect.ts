/**
 * Personal-identifier detection for the LLM egress boundary: is a bare string a
 * person, or infrastructure? `PIIMaskingContext` masks the people it was told
 * about; this covers the rest.
 *
 * Public DNS resolvers (`8.8.8.8`), the cloud metadata endpoint
 * (`169.254.169.254`) and role addresses such as `alerts@gethrbr.com` are
 * knowledge, not personal data, so they are a negative set pinned in
 * `pii-detect.test.ts`. It does not detect names in free text: no regex has
 * useful precision on names. Outside names are masked only where a source hands
 * them over as structured data and the caller registers them first.
 */

export type PersonalIdentifierKind = 'email' | 'ipv4' | 'phone';

export interface DetectedIdentifier {
  kind: PersonalIdentifierKind;
  /** The matched substring, verbatim. */
  value: string;
  /** Start offset in the scanned string. */
  index: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Emails
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Local-parts that address a role rather than a person. Mail to these reaches a
 * function ("whoever is on call"), so the address identifies an organisation,
 * not a human, and masking it destroys an operational fact while protecting
 * nobody.
 *
 * Conservative by construction: an unknown local-part is treated as personal.
 * The failure directions are not symmetric - masking `alerts@` costs a runbook
 * one useful string, while passing `jane.doe@client.com` costs a disclosure that
 * cannot be undone.
 */
const ROLE_LOCAL_PARTS = new Set([
  'abuse', 'accounting', 'accounts', 'admin', 'administrator', 'alert',
  'alerts', 'api', 'billing', 'bot', 'bounce', 'bounces', 'build', 'careers',
  'ci', 'contact', 'daemon', 'dev', 'devops', 'do-not-reply', 'donotreply',
  'feedback', 'help', 'hello', 'hi', 'hr', 'info', 'invoice', 'invoices',
  'it', 'jobs', 'legal', 'mail', 'mailer-daemon', 'marketing', 'monitoring',
  'no-reply', 'noreply', 'notification', 'notifications', 'oncall', 'on-call',
  'ops', 'order', 'orders', 'partners', 'postmaster', 'press', 'privacy',
  'root', 'sales', 'security', 'service', 'status', 'support', 'system',
  'team', 'webmaster',
]);

/** `user+tag@host` and `alerts.prod@host` still address the same role. */
function normalizeLocalPart(localPart: string): string {
  return localPart.toLowerCase().split('+')[0].split('.')[0];
}

/**
 * Does this address name a function rather than a person?
 *
 * Returns false for anything unrecognised. "I do not know this local-part"
 * must resolve to "treat as personal", never to "assume it is a robot".
 */
export function isRoleAddress(email: string): boolean {
  const at = email.lastIndexOf('@');
  if (at <= 0) return false;
  return ROLE_LOCAL_PARTS.has(normalizeLocalPart(email.slice(0, at)));
}

// ─────────────────────────────────────────────────────────────────────────────
// IPv4
// ─────────────────────────────────────────────────────────────────────────────

/** `[firstOctet, prefixLength, networkAsInt]` - checked with a mask compare. */
const RESERVED_V4: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8], // this network
  ['10.0.0.0', 8], // RFC1918 private
  ['100.64.0.0', 10], // RFC6598 carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local - this is where 169.254.169.254 lives
  ['172.16.0.0', 12], // RFC1918 private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // RFC5737 TEST-NET-1
  ['192.168.0.0', 16], // RFC1918 private
  ['198.18.0.0', 15], // RFC2544 benchmarking
  ['198.51.100.0', 24], // RFC5737 TEST-NET-2
  ['203.0.113.0', 24], // RFC5737 TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved / broadcast
];

/**
 * Public resolvers and anycast services. Not reserved space, but never a
 * person: they are documentation in every runbook that mentions DNS. `8.8.8.8`
 * is one of the eight measured false positives.
 */
const WELL_KNOWN_PUBLIC_V4 = new Set([
  '8.8.8.8', '8.8.4.4', // Google
  '1.1.1.1', '1.0.0.1', // Cloudflare
  '9.9.9.9', '149.112.112.112', // Quad9
  '208.67.222.222', '208.67.220.220', // OpenDNS
  '4.2.2.1', '4.2.2.2', // Level3
]);

function v4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out = out * 256 + n;
  }
  return out;
}

/**
 * Is this address a piece of infrastructure rather than a person's endpoint?
 *
 * An IP CAN be personal data (a client's connecting address in a log line), so
 * the default is personal. This carves out only the ranges that provably are
 * not: reserved space, and the anycast resolvers every runbook cites.
 */
export function isInfrastructureIp(ip: string): boolean {
  if (WELL_KNOWN_PUBLIC_V4.has(ip)) return true;
  const value = v4ToInt(ip);
  if (value === null) return true; // not a well-formed v4 - not ours to mask
  for (const [network, prefix] of RESERVED_V4) {
    const base = v4ToInt(network);
    if (base === null) continue;
    // `>>> 0` keeps the shift unsigned; a /8 mask overflows a signed int32.
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    if ((value & mask) >>> 0 === (base & mask) >>> 0) return true;
  }
  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// Scanning
// ─────────────────────────────────────────────────────────────────────────────

/**
 * An email address, with its local part read at most 64 characters back from
 * the `@` (the RFC limit).
 *
 * The bound keeps the scan linear: an unbounded `[...]+@` retries every start
 * position in a long run of letters and dots. The domain and TLD stay unbounded.
 *
 * There is no lookbehind, because one would make a local part over 64 characters
 * match nothing. `emailsIn` instead extends each match left over the rest of its
 * local part, so every span covers the whole address.
 */
const EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const EMAIL_LOCAL_CHAR = /[A-Za-z0-9._%+-]/;

/** Every address in `text`, in order, each with its whole local part. */
function emailsIn(text: string): Array<{ value: string; index: number }> {
  const found: Array<{ value: string; index: number }> = [];
  let previousEnd = 0;
  for (const m of text.matchAll(EMAIL_RE)) {
    if (m.index === undefined) continue;
    let start = m.index;
    while (start > previousEnd && EMAIL_LOCAL_CHAR.test(text[start - 1]!)) start -= 1;
    const end = m.index + m[0].length;
    found.push({ value: text.slice(start, end), index: start });
    previousEnd = end;
  }
  return found;
}

const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g;
const PHONE_RE = /(?:\+\d{1,3}[ .-]?)?(?:\(\d{3}\)|\b\d{3})[ .-]\d{3}[ .-]\d{4}\b/g;

/**
 * A dotted quad right after a `v`, or inside a longer dot-separated run, is a
 * version, not an address: `v1.2.3.4` and `1.2.3.4.5`. A bare `1.2.3.4` cannot
 * be told from a public IP and is still masked, since a mangled version is
 * cosmetic and an unmasked client IP is a disclosure. A trailing dot counts only
 * when a digit follows, so an IP that ends a sentence is still masked.
 */
function looksLikeVersion(text: string, index: number, value: string): boolean {
  const before = text[index - 1];
  if (before === 'v' || before === 'V') return true;
  if (before === '.') return true;
  if (text[index + value.length] !== '.') return false;
  // The character past that dot decides it: a digit continues a dotted run
  // (`1.2.3.4.5`), anything else is punctuation ending a sentence.
  return /\d/.test(text[index + value.length + 1] ?? '');
}

/**
 * Find every identifier in `text` that should be treated as belonging to a
 * person. Infrastructure is filtered out here, so a caller can mask everything
 * returned without a second thought.
 *
 * Offsets are into the string as given; results are ordered by position so a
 * caller can rewrite right-to-left without recomputing them.
 */
export function detectPersonalIdentifiers(text: string): DetectedIdentifier[] {
  if (!text) return [];
  const found: DetectedIdentifier[] = [];

  for (const email of emailsIn(text)) {
    if (isRoleAddress(email.value)) continue;
    found.push({ kind: 'email', ...email });
  }

  for (const m of text.matchAll(IPV4_RE)) {
    if (m.index === undefined) continue;
    if (isInfrastructureIp(m[0])) continue;
    if (looksLikeVersion(text, m.index, m[0])) continue;
    // An IP inside an address we already matched is part of that address.
    if (found.some((f) => m.index! >= f.index && m.index! < f.index + f.value.length)) {
      continue;
    }
    found.push({ kind: 'ipv4', value: m[0], index: m.index });
  }

  for (const m of text.matchAll(PHONE_RE)) {
    if (m.index === undefined) continue;
    if (found.some((f) => m.index! >= f.index && m.index! < f.index + f.value.length)) {
      continue;
    }
    found.push({ kind: 'phone', value: m[0], index: m.index });
  }

  return found.sort((a, b) => a.index - b.index);
}

// ─────────────────────────────────────────────────────────────────────────────
// Masking
// ─────────────────────────────────────────────────────────────────────────────

/** Stable, non-enumerated stand-ins. See `maskForEmbedding`. */
const TYPE_TOKEN: Record<PersonalIdentifierKind, string> = {
  email: '<email>',
  ipv4: '<ip>',
  phone: '<phone>',
};

/**
 * Replace personal identifiers with a type token.
 *
 * For the embedding arm only. `PIIMaskingContext`'s enumerated pseudonyms are minted per request, so the same person embeds under
 * `Client A` today and `Client C` tomorrow and the vectors stop matching. A type
 * token is deterministic, so an atom and a later query mask identically, and
 * semantic retrieval does not need to tell one person from another to find the
 * knowledge in a sentence.
 *
 * Not reversible, by design and by necessity: an embedding cannot be
 * unmasked, so this arm has no safety net and no way to detect a mistake later.
 */
export function maskForEmbedding(text: string): string {
  const found = detectPersonalIdentifiers(text);
  if (found.length === 0) return text;
  let out = text;
  // Right-to-left so earlier offsets stay valid.
  for (let i = found.length - 1; i >= 0; i -= 1) {
    const f = found[i];
    out = out.slice(0, f.index) + TYPE_TOKEN[f.kind] + out.slice(f.index + f.value.length);
  }
  return out;
}
