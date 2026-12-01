import { prisma } from '@/lib/utils/db';
import { ensureDefaultExternalAgent } from '@/lib/utils/ensure-default-agent';
import logger from '@/lib/utils/logger';

/**
 * The one person and the one workspace of a local install.
 *
 * The backend creates the local user at boot. `Workspace.ownerId` gives that
 * user access to the workspace and its General Space. `identityId` stays empty.
 *
 * Nothing here is limited: the local edition's usage limits answer "no
 * limit" to every question (`services/usage-limits.ts`), and its AI runs on
 * the person's own keys.
 *
 * Holding the install secret (`POST /auth/local-token`) is what makes a caller
 * this user. Nothing signs a request in without it.
 */

/** Not a mailbox. `User.email` is required and unique, and this marks the row. */
export const LOCAL_USER_EMAIL = 'you@local.harbor';

interface LocalIdentity {
  userId: string;
  workspaceId: string;
}

/** Find or make the local user, workspace, General Space and default agent. Safe on every boot. */
export async function ensureLocalIdentity(): Promise<LocalIdentity> {
  return prisma.$transaction(async (tx) => {
    const user =
      (await tx.user.findUnique({
        where: { email: LOCAL_USER_EMAIL },
        select: { id: true },
      })) ??
      (await tx.user.create({
        data: { email: LOCAL_USER_EMAIL, name: 'You' },
        select: { id: true },
      }));

    const existing = await tx.workspace.findFirst({
      where: { ownerId: user.id },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    if (existing) {
      return { userId: user.id, workspaceId: existing.id };
    }

    const workspace = await tx.workspace.create({
      data: {
        name: 'My Harbor',
        ownerId: user.id,
        spaces: {
          create: {
            name: 'General',
            description:
              'Everything that is not scoped to a narrower area yet.',
            icon: '🗂️',
          },
        },
      },
      select: { id: true },
    });
    await ensureDefaultExternalAgent(tx, user.id, workspace.id);

    logger.info('[edition] local: created the local user and workspace', {
      userId: user.id,
      workspaceId: workspace.id,
    });
    return { userId: user.id, workspaceId: workspace.id };
  });
}

/** The local user, for the sign-in routes. Null before `ensureLocalIdentity` ran. */
export async function findLocalUser(): Promise<{
  id: string;
  email: string;
  name: string | null;
  isBlocked: boolean;
} | null> {
  return prisma.user.findUnique({
    where: { email: LOCAL_USER_EMAIL },
    select: { id: true, email: true, name: true, isBlocked: true },
  });
}
