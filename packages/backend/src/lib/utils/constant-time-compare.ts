import crypto from 'crypto';

/**
 * Constant-time string equality for secret/token comparison (webhook
 * `clientState`, channel tokens, passcodes). A naive `a === b` short-circuits on
 * the first differing byte, leaking the secret one character at a time via
 * response timing. `crypto.timingSafeEqual` compares in constant time but throws
 * on length mismatch - this wrapper returns `false` instead, so callers can use
 * it directly in a boolean check.
 *
 * Length is not itself secret here (the tokens are fixed-length random values),
 * so the early length return is safe and matches the repo's other webhook
 * verifiers.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
