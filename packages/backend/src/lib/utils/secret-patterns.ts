/**
 * The credential catalog now lives in `packages/ai/src/lib/secret-patterns.ts`,
 * next to the LLM egress chokepoint that has to run it on every outbound
 * prompt. This file stays so the four boundaries that already guarded against
 * secrets - the log sink, the atom write, the source-ref fetch, the distill
 * candidate - keep importing the path they always did.
 *
 * The SUBPATH import, deliberately, not the package root. Two reasons, and
 * both bite silently:
 *
 *   • `logger.ts` sits on this. Importing the root would pull `@ai-sdk/*`,
 *     `ai` and the Prisma client in behind every log line.
 *   • backend jest maps `^@harbor/ai$` - anchored - to a hand-written
 *     mock. A root import would resolve to that mock in every backend test, so
 *     `redactSecretsInString` would be `undefined` and the log boundary would
 *     throw, or worse, quietly stop redacting under test. The subpath misses
 *     the anchor and loads the real module.
 *
 * the moved file for why the catalog had to move down a package.
 */
export { REDACTED, redactSecretsInString } from '@harbor/ai/secret-patterns';
