import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { ensureDefaultExternalAgent } from '../../lib/ensure-default-agent.js';

interface UpsertArgs {
  where: { userId_workspaceId_name: { userId: string; workspaceId: string; name: string } };
  update: Record<string, unknown>;
  create: Record<string, unknown>;
  select: { id: boolean };
}

describe('ensureDefaultExternalAgent', () => {
  const upsert = vi.fn();
  const db = { externalAgent: { upsert } } as unknown as PrismaClient;

  beforeEach(() => {
    upsert.mockReset();
    upsert.mockResolvedValue({ id: 'agent-1' });
  });

  it('returns the resolved agent id', async () => {
    expect(await ensureDefaultExternalAgent(db, 'user-1', 'ws-1')).toEqual({ id: 'agent-1' });
  });

  it('keys the upsert on the (user, workspace, "default") unique index', async () => {
    // The index is what makes this safe under concurrent connects; a different
    // `where` would race two agents into existence for one user.
    await ensureDefaultExternalAgent(db, 'user-1', 'ws-1');
    const args = upsert.mock.calls[0][0] as UpsertArgs;
    expect(args.where).toEqual({
      userId_workspaceId_name: { userId: 'user-1', workspaceId: 'ws-1', name: 'default' },
    });
  });

  it('is a no-op update, so a reconnect never mutates an existing agent', async () => {
    await ensureDefaultExternalAgent(db, 'user-1', 'ws-1');
    expect((upsert.mock.calls[0][0] as UpsertArgs).update).toEqual({});
  });

  it('creates the agent with the MCP connection shape', async () => {
    await ensureDefaultExternalAgent(db, 'user-1', 'ws-1');
    expect((upsert.mock.calls[0][0] as UpsertArgs).create).toEqual({
      name: 'default',
      userId: 'user-1',
      workspaceId: 'ws-1',
      createdById: 'user-1',
      connectionType: 'MCP_POLL',
      status: 'ACTIVE',
    });
  });

  it('selects only the id: no incidental row data reaches the context', async () => {
    await ensureDefaultExternalAgent(db, 'user-1', 'ws-1');
    expect((upsert.mock.calls[0][0] as UpsertArgs).select).toEqual({ id: true });
  });

  it('scopes per workspace, not per user', async () => {
    await ensureDefaultExternalAgent(db, 'user-1', 'ws-1');
    await ensureDefaultExternalAgent(db, 'user-1', 'ws-2');
    const first = (upsert.mock.calls[0][0] as UpsertArgs).where.userId_workspaceId_name;
    const second = (upsert.mock.calls[1][0] as UpsertArgs).where.userId_workspaceId_name;
    expect(first.workspaceId).toBe('ws-1');
    expect(second.workspaceId).toBe('ws-2');
  });

  it('propagates a database failure rather than returning a bogus id', async () => {
    upsert.mockRejectedValue(new Error('connection refused'));
    await expect(ensureDefaultExternalAgent(db, 'user-1', 'ws-1')).rejects.toThrow(
      'connection refused',
    );
  });
});
