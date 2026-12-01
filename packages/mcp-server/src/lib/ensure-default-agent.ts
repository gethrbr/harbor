// The default ExternalAgent per (user, workspace). A copy of the backend's
// `lib/utils/ensure-default-agent.ts`, since this package imports nothing
// outside `src/`. Change both.
//
// The JWT `sub` is a User id, but `AgentContext.agentId` must be an
// `ExternalAgent.id`, which every `/v1/mcp-proxy/*` body sends. A new session
// resolves the user's default agent once and keeps its id on the context.
// Idempotent through `@@unique([userId, workspaceId, name])`.

import type { Prisma, PrismaClient } from '@prisma/client';

type Db = Prisma.TransactionClient | PrismaClient;

export async function ensureDefaultExternalAgent(
  db: Db,
  userId: string,
  workspaceId: string,
): Promise<{ id: string }> {
  return db.externalAgent.upsert({
    where: {
      userId_workspaceId_name: {
        userId,
        workspaceId,
        name: 'default',
      },
    },
    update: {},
    create: {
      name: 'default',
      userId,
      workspaceId,
      createdById: userId,
      connectionType: 'MCP_POLL',
      status: 'ACTIVE',
    },
    select: { id: true },
  });
}
