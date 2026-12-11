import { beforeEach, describe, expect, it, vi } from 'vitest';

const { findUser, findWorkspaces } = vi.hoisted(() => ({
  findUser: vi.fn(),
  findWorkspaces: vi.fn(),
}));

vi.mock('../../lib/prisma.js', () => ({
  prisma: {
    user: { findUnique: findUser },
    workspace: { findMany: findWorkspaces },
  },
}));

vi.mock('../../lib/logger.js', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import {
  clearActiveWorkspaceCache,
  followsUserSelection,
  resolveActiveWorkspace,
} from '../../auth/active-workspace.js';
import { workspacesOf } from '../../auth/user-workspaces.js';

const OWNED = [
  { id: 'ws-token', name: 'Minted' },
  { id: 'ws-other', name: 'Other' },
];

describe('resolveActiveWorkspace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearActiveWorkspaceCache();
    findWorkspaces.mockResolvedValue(OWNED);
  });

  it('returns the token workspace without a DB read when there is no user', async () => {
    const out = await resolveActiveWorkspace(undefined, 'ws-token');

    expect(out).toEqual({ workspaceId: 'ws-token', name: undefined, switched: false });
    expect(findUser).not.toHaveBeenCalled();
  });

  it('follows a preference that names a workspace the person owns', async () => {
    findUser.mockResolvedValue({ preferences: { lastWorkspaceId: 'ws-other' } });

    const out = await resolveActiveWorkspace('user-1', 'ws-token');

    expect(out).toEqual({ workspaceId: 'ws-other', name: 'Other', switched: true });
    expect(findWorkspaces).toHaveBeenCalledWith({
      where: { ownerId: 'user-1' },
      select: { id: true, name: true },
    });
  });

  it('ignores a preference for a workspace the person is not in', async () => {
    findUser.mockResolvedValue({ preferences: { lastWorkspaceId: 'ws-stranger' } });

    const out = await resolveActiveWorkspace('user-1', 'ws-token');

    expect(out).toEqual({ workspaceId: 'ws-token', name: 'Minted', switched: false });
  });

  it('stays on the token workspace when the preference is missing or not a string', async () => {
    findUser.mockResolvedValueOnce({ preferences: null });
    expect(await resolveActiveWorkspace('user-a', 'ws-token')).toMatchObject({ switched: false });

    findUser.mockResolvedValueOnce({ preferences: { lastWorkspaceId: 42 } });
    expect(await resolveActiveWorkspace('user-b', 'ws-token')).toMatchObject({
      workspaceId: 'ws-token',
      switched: false,
    });
  });

  it('falls back to the token workspace when the user row is gone', async () => {
    findUser.mockResolvedValue(null);

    const out = await resolveActiveWorkspace('user-1', 'ws-token');

    expect(out).toEqual({ workspaceId: 'ws-token', name: undefined, switched: false });
    expect(findWorkspaces).not.toHaveBeenCalled();
  });

  it('falls back to the token workspace on a DB error, never the preference', async () => {
    findUser.mockRejectedValue(new Error('connection reset'));

    const out = await resolveActiveWorkspace('user-1', 'ws-token');

    expect(out).toEqual({ workspaceId: 'ws-token', name: undefined, switched: false });
  });

  it('reuses a resolution inside the cache window, per user and token workspace', async () => {
    findUser.mockResolvedValue({ preferences: { lastWorkspaceId: 'ws-other' } });

    await resolveActiveWorkspace('user-1', 'ws-token');
    await resolveActiveWorkspace('user-1', 'ws-token');
    expect(findUser).toHaveBeenCalledTimes(1);

    await resolveActiveWorkspace('user-1', 'ws-other');
    expect(findUser).toHaveBeenCalledTimes(2);
  });
});

describe('workspacesOf', () => {
  it('maps owned workspaces to id and name', async () => {
    findWorkspaces.mockResolvedValue([{ id: 'w1', name: null }]);

    expect(await workspacesOf('user-1')).toEqual([{ workspaceId: 'w1', name: null }]);
  });
});

describe('followsUserSelection', () => {
  it('is true only for a PUBLIC connection', () => {
    expect(followsUserSelection('PUBLIC', 'claude_ai')).toBe(true);
    expect(followsUserSelection('LOCAL', 'claude_code')).toBe(false);
  });
});
