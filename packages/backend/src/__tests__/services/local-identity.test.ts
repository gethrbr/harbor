/**
 * The local install's one person and workspace (`ensureLocalIdentity`),
 * against the real test database.
 *
 * The backend
 * calls it on every local boot, so it must make the rows once and then find
 * them, and the rows must be the ones a cloud sign-up makes: an owned
 * workspace, its General Space, and the default agent.
 */

import { prisma } from '@/lib/utils/db';
import {
  ensureLocalIdentity,
  findLocalUser,
  LOCAL_USER_EMAIL,
} from '@/services/local-edition/local-identity';

async function removeLocalIdentity(): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { email: LOCAL_USER_EMAIL },
    select: { id: true },
  });
  if (!user) return;
  const workspaces = await prisma.workspace.findMany({
    where: { ownerId: user.id },
    select: { id: true },
  });
  const workspaceIds = workspaces.map((w) => w.id);
  await prisma.externalAgent.deleteMany({ where: { userId: user.id } });
  await prisma.space.deleteMany({
    where: { workspaceId: { in: workspaceIds } },
  });
  await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
  await prisma.user.delete({ where: { id: user.id } });
}

describe('ensureLocalIdentity', () => {
  beforeEach(removeLocalIdentity);
  afterAll(async () => {
    await removeLocalIdentity();
    await prisma.$disconnect();
  });

  it('finds nobody before the first boot', async () => {
    expect(await findLocalUser()).toBeNull();
  });

  it('makes the user, an owned workspace, its General Space and the default agent', async () => {
    const { userId, workspaceId } = await ensureLocalIdentity();

    const user = await findLocalUser();
    expect(user).toMatchObject({ id: userId, email: LOCAL_USER_EMAIL });
    expect(user?.isBlocked).toBe(false);

    const workspace = await prisma.workspace.findUnique({
      where: { id: workspaceId },
      include: { spaces: true },
    });
    // Ownership is the access. The owner is the
    // one person in, so the boot writes no person rows.
    expect(workspace?.ownerId).toBe(userId);
    expect(workspace?.spaces.map((p) => p.name)).toEqual(['General']);

    const agents = await prisma.externalAgent.findMany({
      where: { userId, workspaceId },
    });
    expect(agents.map((a) => a.name)).toEqual(['default']);
  });

  it('finds the same rows on every later boot and makes no more', async () => {
    const first = await ensureLocalIdentity();
    const second = await ensureLocalIdentity();
    const third = await ensureLocalIdentity();
    expect(second).toEqual(first);
    expect(third).toEqual(first);

    expect(
      await prisma.user.count({ where: { email: LOCAL_USER_EMAIL } })
    ).toBe(1);
    expect(
      await prisma.workspace.count({ where: { ownerId: first.userId } })
    ).toBe(1);
    expect(
      await prisma.space.count({ where: { workspaceId: first.workspaceId } })
    ).toBe(1);
  });
});
