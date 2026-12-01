// Session binding fingerprint: a hash of the verified token's `jti`.
//
// It deliberately leaves out the client IP and the UA / Accept headers. The
// headers are attacker-controllable, and the IP belongs to the network path,
// not the client, so it can change between requests of one session.
//
// The binding ties a session to one token instance. It stops token B from
// driving a session opened by token A and forces a fresh session on rotation.
// `ip` is absent from the input type, so reintroducing it fails to compile.

import { createHash } from 'node:crypto';

export interface FingerprintInput {
  /**
   * The verified token's `jti`. Absent only on the dev fallback path, which has
   * no Authorization header at all - there the binding degrades to a single
   * shared value, which is honest: with no token there is no identity to bind.
   */
  jti: string | undefined;
}

export function computeClientFingerprint(input: FingerprintInput): string {
  const jti = input.jti ?? 'no-jti';
  return createHash('sha256').update(`jti:${jti}`).digest('hex').slice(0, 32);
}
