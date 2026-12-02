/**
 * A new workspace's first captures run in parallel (a rules import), and each
 * one reads the agent settings, creating the row. Only one create can win; the
 * rest must read the row it made. In 0.7.3 they threw, and every losing rule
 * was held in review as "a check failed".
 */
import type { WorkspaceAgentSettings } from '@prisma/client';

const upsert = jest.fn();
const findUniqueOrThrow = jest.fn();

jest.mock('@/lib/utils/db', () => ({
  prisma: { workspaceAgentSettings: { upsert, findUniqueOrThrow } },
}));

import { WorkspaceAgentGovernanceService } from '@/services/workspace-agent-governance.service';

const row = { workspaceId: 'ws-1' } as WorkspaceAgentSettings;

describe('getOrCreateSettings on a new workspace', () => {
  beforeEach(() => {
    upsert.mockReset();
    findUniqueOrThrow.mockReset();
  });

  it('reads the row another first read just created', async () => {
    upsert.mockRejectedValue(
      Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
    );
    findUniqueOrThrow.mockResolvedValue(row);

    await expect(
      new WorkspaceAgentGovernanceService().getOrCreateSettings('ws-1')
    ).resolves.toBe(row);
    expect(findUniqueOrThrow).toHaveBeenCalledWith({
      where: { workspaceId: 'ws-1' },
    });
  });

  it('still throws any other error', async () => {
    upsert.mockRejectedValue(
      Object.assign(new Error('connection lost'), { code: 'P1001' })
    );

    await expect(
      new WorkspaceAgentGovernanceService().getOrCreateSettings('ws-1')
    ).rejects.toThrow('connection lost');
    expect(findUniqueOrThrow).not.toHaveBeenCalled();
  });
});
