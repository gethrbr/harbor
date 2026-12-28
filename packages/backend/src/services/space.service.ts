import type { Space } from '@prisma/client';

import { NewSpace } from '@/lib/types/space';
import logger from '@/lib/utils/logger';
import { AppError } from '@/middleware/error-handler';
import { editionPeople } from '@/services/edition-people';
import { OUTSIDE_REPOS_ORIGIN } from '@/utils/origin-url';

import { BaseService } from './base.service';
import { serviceRegistry } from './service-registry';

/** What an update answers with: the Space, and in the cloud its people. */
type UpdatedSpace = Space;

export class SpaceService extends BaseService {
  /**
   * Check if a space with the given name already exists in the workspace
   */
  private async checkDuplicateSpaceName(
    workspaceId: string,
    name: string,
    excludeSpaceId?: string
  ): Promise<void> {
    const existingSpace = await this.prisma.space.findFirst({
      where: {
        workspaceId,
        name: {
          equals: name,
          mode: 'insensitive',
        },
        ...(excludeSpaceId ? { id: { not: excludeSpaceId } } : {}),
      },
    });

    if (existingSpace) {
      throw new AppError(
        'A space with this name already exists in the workspace',
        400
      );
    }
  }

  /**
   * Create a Space. Its only person is the person who made it.
   *
   * Who else is placed in it, and how, is the edition's answer
   * (`editionPeople().addSeat`).
   */
  async createSpace(userId: string, data: NewSpace): Promise<Space> {
    // Check for duplicate space name in the workspace
    await this.checkDuplicateSpaceName(data.workspaceId, data.name);

    // One short transaction: the Space and its maker's place in it (asked of
    // the edition; locally nothing is written).
    return this.prisma.$transaction(async (tx) => {
      const space = await tx.space.create({
        data: {
          name: data.name,
          icon: data.icon,
          workspaceId: data.workspaceId,
          description: data.description,
        },
        select: {
          id: true,
          name: true,
          description: true,
          icon: true,
          workspaceId: true,
          createdAt: true,
          updatedAt: true,
          // Always null on a fresh Space. Selected because this method promises a
          // whole `Space`, so an explicit select has to keep up with the model.
          lastRecallAt: true,
        },
      });
      await editionPeople().addSeat(tx, {
        spaceId: space.id,
        userId,
      });
      return space;
    });
  }

  /**
   * Get a space by ID (lightweight, no access checks)
   */
  async getSpace(spaceId: string) {
    return this.prisma.space.findUnique({
      where: { id: spaceId },
    });
  }

  async getSpaceById(spaceId: string, userId: string): Promise<Space> {
    const space = await this.prisma.space.findFirst({
      where: {
        id: spaceId,
        workspace: { ownerId: userId },
      },
    });

    if (!space) {
      throw new AppError('Space not found', 404);
    }

    return space;
  }

  async updateSpace(
    spaceId: string,
    userId: string,
    data: Space
  ): Promise<UpdatedSpace> {
    // Get existing space to check if name is being changed
    const existingSpace = await this.prisma.space.findUnique({
      where: { id: spaceId },
      select: { name: true, workspaceId: true },
    });

    if (!existingSpace) {
      throw new AppError('Space not found', 404);
    }

    // Check for duplicate space name if name is being changed
    if (data.name && data.name !== existingSpace.name) {
      await this.checkDuplicateSpaceName(
        existingSpace.workspaceId,
        data.name,
        spaceId
      );
    }

    const space = await this.prisma.space.update({
      where: { id: spaceId },
      data,
    });
    return space;
  }

  async deleteSpace(spaceId: string): Promise<void> {
    const space = await this.prisma.space.findUnique({
      where: { id: spaceId },
      select: { workspaceId: true },
    });
    if (!space) {
      throw new AppError('Space not found', 404);
    }

    // A workspace always keeps one Space: it is where the first repo binds and
    // where knowledge with nowhere narrower to go is filed.
    const spaces = await this.prisma.space.count({
      where: { workspaceId: space.workspaceId },
    });
    if (spaces <= 1) {
      throw new AppError(
        "This is the workspace's only Space, so it can't be deleted. Create another Space first, or rename this one.",
        409
      );
    }

    // Preserve multi-Space conventions that also belong to other Spaces so
    // Postgres ON DELETE CASCADE on `spaceId` does not wipe them out.
    await this.prisma.$transaction(async (tx) => {
      const multiSpace = await tx.convention.findMany({
        where: { workspaceId: space.workspaceId, spaceIds: { has: spaceId } },
        select: { id: true, spaceIds: true },
      });
      for (const conv of multiSpace) {
        const remaining = conv.spaceIds.filter((id) => id !== spaceId);
        if (remaining.length > 0) {
          await tx.convention.update({
            where: { id: conv.id },
            data: { spaceIds: remaining, spaceId: remaining[0] },
          });
        }
      }
      await tx.repoBinding.deleteMany({
        where: { spaceId, originUrl: OUTSIDE_REPOS_ORIGIN },
      });
      await tx.space.delete({ where: { id: spaceId } });
    });

    this.fireKnowledgeGraphDeleteHook(space.workspaceId, spaceId);
  }

  /**
   * Fire-and-forget hook: drop the space's entire KG subtree from the object store.
   * Prisma cascades the DB rows; this clears the atoms the cascade missed.
   * Wrapped in try/catch so KG failures never affect the space delete.
   */
  private fireKnowledgeGraphDeleteHook(
    workspaceId: string,
    spaceId: string
  ): void {
    void (async () => {
      try {
        const kg = serviceRegistry.getKnowledgeGraphService();
        await kg.deleteSpaceAtoms({ workspaceId, spaceId });
      } catch (error) {
        logger.error('[kg] space-delete hook failed', {
          workspaceId,
          spaceId,
          error: error instanceof Error ? error.message : 'unknown',
        });
      }
    })();
  }
}
