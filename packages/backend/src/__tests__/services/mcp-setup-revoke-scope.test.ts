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
  provider: string;
  revokedAt: Date | null;
}

const USER = 'user_1';
const OTHER_USER = 'user_2';
const WS = 'ws_1';
const OTHER_WS = 'ws_2';

function makeFakePrisma(rows: ConnectionRow[]) {
  const matches = (
    row: ConnectionRow,
    where: Record<string, unknown>
  ): boolean =>
    row.userId === where.userId &&
    row.workspaceId === where.workspaceId &&
    (where.revokedAt !== null || row.revokedAt === null) &&
    (where.provider === undefined || row.provider === where.provider);

  return {
    rows,
    mcpConnection: {
      findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
        rows
          .filter((row) => matches(row, where))
          .map((row) => ({ tokenJti: row.tokenJti }))
      ),
      updateMany: jest.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: { revokedAt: Date };
        }) => {
          const hit = rows.filter((row) => matches(row, where));
          for (const row of hit) row.revokedAt = data.revokedAt;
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
  provider: 'claude_code',
  revokedAt: null,
  ...over,
});

function capturePush(): { jtis: string[] } {
  const captured: { jtis: string[] } = { jtis: [] };
  global.fetch = jest.fn(async (_url: unknown, init: unknown) => {
    const body = JSON.parse((init as { body: string }).body) as { jti: string };
    captured.jtis.push(body.jti);
    return { ok: true, status: 200 } as Response;
  }) as unknown as typeof fetch;
  return captured;
}

describe('McpSetupService.revokeToken: provider scope', () => {
  const realFetch = global.fetch;

  beforeEach(() => {
    process.env.MCP_BASE_URL = 'http://mcp.test';
    process.env.MCP_SECRET = 'shh';
  });

  afterEach(() => {
    global.fetch = realFetch;
    delete process.env.MCP_BASE_URL;
    delete process.env.MCP_SECRET;
  });

  it('revokes only the named provider and leaves the other one connected', async () => {
    fake = makeFakePrisma([
      connection({ tokenJti: 'jti_cli', provider: 'claude_code' }),
      connection({ tokenJti: 'jti_cursor', provider: 'cursor' }),
      connection({ tokenJti: 'jti_codex', provider: 'codex' }),
    ]);
    const push = capturePush();

    await new McpSetupService().revokeToken(USER, WS, 'claude_code');

    const byJti = Object.fromEntries(
      fake.rows.map((r) => [r.tokenJti, r.revokedAt])
    );
    expect(byJti['jti_cli']).toBeInstanceOf(Date);
    expect(byJti['jti_cursor']).toBeNull();
    expect(byJti['jti_codex']).toBeNull();
    expect(push.jtis).toEqual(['jti_cli']);
  });

  it('revokes every provider when none is named: the lifecycle callers’ contract', async () => {
    fake = makeFakePrisma([
      connection({ tokenJti: 'jti_cli', provider: 'claude_code' }),
      connection({ tokenJti: 'jti_cursor', provider: 'cursor' }),
    ]);
    const push = capturePush();

    await new McpSetupService().revokeToken(USER, WS);

    expect(fake.rows.every((row) => row.revokedAt instanceof Date)).toBe(true);
    expect(push.jtis.sort()).toEqual(['jti_cli', 'jti_cursor']);
  });

  it('never crosses a user or a workspace boundary, scoped or not', async () => {
    fake = makeFakePrisma([
      connection({ tokenJti: 'jti_mine', provider: 'claude_code' }),
      connection({
        tokenJti: 'jti_theirs',
        userId: OTHER_USER,
        provider: 'claude_code',
      }),
      connection({
        tokenJti: 'jti_other_ws',
        workspaceId: OTHER_WS,
        provider: 'claude_code',
      }),
    ]);
    capturePush();

    await new McpSetupService().revokeToken(USER, WS, 'claude_code');

    const byJti = Object.fromEntries(
      fake.rows.map((r) => [r.tokenJti, r.revokedAt])
    );
    expect(byJti['jti_mine']).toBeInstanceOf(Date);
    expect(byJti['jti_theirs']).toBeNull();
    expect(byJti['jti_other_ws']).toBeNull();
  });

  it('does not re-revoke, re-log or re-push an already-revoked connection', async () => {
    const alreadyDead = new Date('2026-01-01T00:00:00Z');
    fake = makeFakePrisma([
      connection({
        tokenJti: 'jti_cli',
        provider: 'claude_code',
        revokedAt: alreadyDead,
      }),
    ]);
    const push = capturePush();

    await new McpSetupService().revokeToken(USER, WS, 'claude_code');

    // The timestamp must be the ORIGINAL one: a second revoke that rewrites it
    // would quietly move the audit trail.
    expect(fake.rows[0].revokedAt).toBe(alreadyDead);
    expect(push.jtis).toEqual([]);
  });

  it('is a no-op for a provider with no connections: not an error, not a push', async () => {
    fake = makeFakePrisma([
      connection({ tokenJti: 'jti_cli', provider: 'claude_code' }),
    ]);
    const push = capturePush();

    await new McpSetupService().revokeToken(USER, WS, 'cursor');

    expect(fake.rows[0].revokedAt).toBeNull();
    expect(push.jtis).toEqual([]);
  });
});
