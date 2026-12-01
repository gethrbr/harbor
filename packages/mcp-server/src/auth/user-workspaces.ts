import { prisma } from '../lib/prisma.js';

/** One workspace a person is in, with its name for the boot banner. */
export interface UserWorkspace {
  readonly workspaceId: string;
  readonly name: string | null;
}

/**
 * The workspaces a person is in.
 *
 * One person owns every workspace on this machine, so the answer comes from
 * `Workspace.ownerId`.
 */
export async function workspacesOf(userId: string): Promise<UserWorkspace[]> {
  const owned = await prisma.workspace.findMany({
    where: { ownerId: userId },
    select: { id: true, name: true },
  });
  return owned.map((workspace) => ({ workspaceId: workspace.id, name: workspace.name }));
}
