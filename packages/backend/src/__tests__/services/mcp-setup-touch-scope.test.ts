export {};

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

interface ConnectionRow {
  tokenJti: string;
  userId: string;
  workspaceId: string;
  revokedAt: Date | null;
  lastActiveAt: Date | null;
  injectionCount: number;
}

const USER = 'user_1';
const OTHER_USER = 'user_2';
const WS = 'ws_1';

function makeFakePrisma(rows: ConnectionRow[]) {
  const matches = (
    row: ConnectionRow,
    where: Record<string, unknown>
  ): boolean =>
    row.userId === where.userId &&
    row.workspaceId === where.workspaceId &&
    (where.revokedAt !== null || row.revokedAt === null) &&
    (where.tokenJti === undefined || row.tokenJti === where.tokenJti);

  return {
    rows,
    mcpConnection: {
      updateMany: jest.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: { lastActiveAt: Date; injectionCount: { increment: number } };
        }) => {
          const hit = rows.filter((row) => matches(row, where));
          for (const row of hit) {
            row.lastActiveAt = data.lastActiveAt;
            row.injectionCount += data.injectionCount.increment;
          }
          return { count: hit.length };
        }
      ),
    },
  };
}

let fake: ReturnType<typeof makeFakePrisma>;

jest.mock('@/lib/utils/db', () => ({
  get prisma() {
    return fake;
  },
}));

// ts-jest lifts `jest.mock` above every import, so this loads against the fake.
import { McpSetupService } from '@/services/mcp-setup.service';

const connection = (over: Partial<ConnectionRow> = {}): ConnectionRow => ({
  tokenJti: 'jti_default',
  userId: USER,
  workspaceId: WS,
  revokedAt: null,
  lastActiveAt: null,
  injectionCount: 0,
  ...over,
});

/** `touchLastActive` is fire-and-forget; let its promise settle. */
const settle = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

describe('McpSetupService.touchLastActive: which surface was used', () => {
  it('bumps ONLY the connection that made the call', async () => {
    fake = makeFakePrisma([
      connection({ tokenJti: 'jti_cli' }),
      connection({ tokenJti: 'jti_app' }),
    ]);

    new McpSetupService().touchLastActive(USER, WS, 'jti_app');
    await settle();

    const [cli, app] = fake.rows;
    expect(app.injectionCount).toBe(1);
    expect(app.lastActiveAt).not.toBeNull();
    expect(cli.injectionCount).toBe(0);
    expect(cli.lastActiveAt).toBeNull();
  });

  it('bumps every live connection when no jti is given: the pre-claim tokens', async () => {
    fake = makeFakePrisma([
      connection({ tokenJti: 'jti_cli' }),
      connection({ tokenJti: 'jti_app' }),
    ]);

    new McpSetupService().touchLastActive(USER, WS);
    await settle();

    expect(fake.rows.map((row) => row.injectionCount)).toEqual([1, 1]);
  });

  it('keeps the per-user scope beside the jti: an id is not an authorisation', async () => {
    fake = makeFakePrisma([
      connection({ tokenJti: 'jti_theirs', userId: OTHER_USER }),
    ]);

    new McpSetupService().touchLastActive(USER, WS, 'jti_theirs');
    await settle();

    expect(fake.rows[0].injectionCount).toBe(0);
  });

  it('leaves a revoked row alone', async () => {
    fake = makeFakePrisma([
      connection({ tokenJti: 'jti_dead', revokedAt: new Date() }),
    ]);

    new McpSetupService().touchLastActive(USER, WS, 'jti_dead');
    await settle();

    expect(fake.rows[0].injectionCount).toBe(0);
  });
});
