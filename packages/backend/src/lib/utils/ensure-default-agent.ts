// Shared upsert for the per-(user, workspace) `name="default"` ExternalAgent
// row. Used both during workspace creation (inside the create transaction)
// and lazily by dispatch endpoints when the row is missing (a person who joined
// after creation, say), which would otherwise 409.
//
// Idempotent via the `@@unique([userId, workspaceId, name])` constraint, so
// concurrent dispatches are safe.
//
// The function accepts either a transaction client or the top-level Prisma
// client - both expose the same `externalAgent` / `user` model methods we
// touch here.

import type { Prisma, PrismaClient } from '@prisma/client';

type Db = Prisma.TransactionClient | PrismaClient;

export async function ensureDefaultExternalAgent(
  db: Db,
  userId: string,
  workspaceId: string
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
