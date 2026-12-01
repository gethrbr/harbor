import { PrismaClient } from '@prisma/client';

declare global {
  var prisma: PrismaClient | undefined;
}

/**
 * Pool sizing, applied here rather than left to whatever `DATABASE_URL` the
 * deploy happens to carry. Prisma's default pool size is derived from the host
 * CPU count, which on a small host is only a few connections, so a burst of
 * concurrent transactions can starve.
 */
const POOL_DEFAULTS: ReadonlyArray<readonly [string, string]> = [
  ['connection_limit', '20'],
  ['pool_timeout', '10'],
];

/**
 * Append the pool defaults that are not already present.
 *
 * Deliberately string surgery, not `new URL()`. The value holds the
 * database credential, and round-tripping it through the WHATWG parser can
 * re-encode the password. A connection string is the wrong place to be clever.
 *
 * An explicitly configured parameter always wins. The deploy stays able to
 * override either number without a code change, which is what makes this a
 * default rather than a hard-coding.
 */
export function withPoolDefaults(url: string): string {
  const queryStart = url.indexOf('?');
  const query = queryStart === -1 ? '' : url.slice(queryStart + 1);
  const present = new Set(
    query
      .split('&')
      .filter(Boolean)
      .map((pair) => pair.split('=')[0])
  );

  const additions = POOL_DEFAULTS.filter(([key]) => !present.has(key)).map(
    ([key, value]) => `${key}=${value}`
  );
  if (additions.length === 0) return url;

  return `${url}${queryStart === -1 ? '?' : '&'}${additions.join('&')}`;
}

const databaseUrl = process.env.DATABASE_URL;

export const prisma =
  global.prisma ||
  new PrismaClient({
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
    ...(databaseUrl ? { datasourceUrl: withPoolDefaults(databaseUrl) } : {}),
    /**
     * Both transaction bounds are stated explicitly rather than left at
     * Prisma's defaults (`maxWait: 2_000`, `timeout: 5_000`). `maxWait` is how
     * long a transaction waits for a connection; `timeout` is how long it may
     * run.
     *
     * These are a safety margin: a bulk approve runs its rows one at a time
     * (`bulkApproveRecommendations`), so a healthy approval stays well inside
     * both. They are not larger on purpose: a transaction allowed to hold a
     * connection for a minute turns one stuck row into an outage.
     */
    transactionOptions: {
      maxWait: 10_000,
      timeout: 15_000,
    },
  });

if (process.env.NODE_ENV !== 'production') {
  global.prisma = prisma;
}
