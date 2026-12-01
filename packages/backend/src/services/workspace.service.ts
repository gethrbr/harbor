import { Prisma, Space, Workspace } from '@prisma/client';

import { avatarColors } from '@/lib/constants';
import { ensureDefaultExternalAgent } from '@/lib/utils/ensure-default-agent';
import { AppError } from '@/middleware/error-handler';

import { BaseService } from './base.service';
import {
  editionPeople,
  type WorkspacePerson,
  type PersonUser,
  type SpaceSeat,
} from './edition-people';
import { serviceRegistry } from './service-registry';
import { editionLimits } from './usage-limits';

interface NewWorkspace {
  name: string;
  description?: string;
  icon?: string;
  ownerId: string;
  logo?: string;
  image?: string;
}

/** The workspace columns every read below selects. */
type WorkspaceSummary = Pick<
  Workspace,
  'id' | 'name' | 'description' | 'icon' | 'logo' | 'ownerId' | 'image'
>;

/** The people a new workspace answers with: its maker. */
type CreatedPeople = Array<{
  userId: string;
  role?: string;
  user: { avatar: string | null; name: string | null; email: string };
}>;

/** The people of one workspace, as its read answers them. */
type OnePeople = Array<{
  userId: string;
  role?: string;
  metadata: unknown;
  user: {
    id: string;
    avatar: string | null;
    name: string | null;
    email: string;
    isAIEmployee: boolean;
  };
}>;

export class WorkspaceService extends BaseService {
  constructor() {
    super();
  }

  async createWorkspace(
    data: NewWorkspace,
    userId: string
  ): Promise<
    WorkspaceSummary & {
      people: CreatedPeople;
      spaces: Array<{
        id: string;
        name: string;
        description: string | null;
        icon: string | null;
      }>;
    }
  > {
    // Select a random color for the workspace owner
    const randomColorIndex = Math.floor(Math.random() * avatarColors.length);
    const selectedColor = avatarColors[randomColorIndex];

    // Outside the transaction, so no network call the edition makes holds its locks.
    await editionLimits().beforeWorkspaceCreate();

    const workspace = await this.prisma.$transaction(
      async (tx) => {
        // A new workspace gets a PROJECT (a Space).
        const newWorkspace = await tx.workspace.create({
          data: {
            ...data,
            spaces: {
              create: {
                // A workspace's default Space is General until someone
                // renames it. It is where the first repo binds and the
                // first rules land, so it is not a demo row.
                name: 'General',
                description:
                  'Everything that is not scoped to a narrower area yet.',
                icon: '🗂️',
              },
            },
          },
          include: { spaces: true },
        });

        // The owner's place in the workspace and its first Space, asked of
        // the edition; locally `ownerId` says it all.
        await editionPeople().addOwner(tx, {
          workspaceId: newWorkspace.id,
          userId,
          metadata: { color: selectedColor },
          firstSpaceId: newWorkspace.spaces[0]?.id,
        });

        await ensureDefaultExternalAgent(tx, userId, newWorkspace.id);

        if (!newWorkspace.spaces[0]) {
          throw new AppError('Failed to create initial space structure', 500);
        }

        // The edition's own rows for the new workspace, in the same transaction.
        await editionLimits().onWorkspaceCreate(newWorkspace.id, tx);

        return newWorkspace;
      },
      {
        timeout: 90000, // 90 seconds timeout for AI processing
      }
    );

    // Fetch the workspace with the same structure as getWorkspaces
    const workspaceWithDetails = await this.prisma.workspace.findUnique({
      where: { id: workspace.id },
      select: {
        id: true,
        name: true,
        description: true,
        icon: true,
        logo: true,
        ownerId: true,
        image: true,
        spaces: {
          select: {
            id: true,
            name: true,
            description: true,
            icon: true,
          },
        },
      },
    });

    if (!workspaceWithDetails) {
      throw new AppError('Failed to create workspace', 500);
    }
    const [created] = await withPeople([workspaceWithDetails], {
      spacePeople: false,
    });

    const workspaceId = workspace.id;

    // First, get the current preferences
    const userPreferences = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { preferences: true },
    });

    // Parse the current preferences
    const currentPreferences = userPreferences?.preferences
      ? JSON.parse(JSON.stringify(userPreferences.preferences))
      : {};

    // Update the lastWorkspaceId field
    currentPreferences.lastWorkspaceId = workspaceId;

    // Now update the user with the updated preferences
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        preferences: currentPreferences,
      },
    });

    const creator = created.people.filter((person) => person.userId === userId);
    return {
      ...created,
      people: creator,
    };
  }

  async getWorkspaces(userId: string): Promise<Array<WorkspaceSummary>> {
    const bare = await this.prisma.workspace.findMany({
      where: editionPeople().workspacesWhere(userId),
      select: {
        id: true,
        name: true,
        description: true,
        icon: true,
        logo: true,
        image: true,
        ownerId: true,
        spaces: {
          where: editionPeople().readableSpacesWhere(userId),
          select: {
            id: true,
            name: true,
            description: true,
            icon: true,
          },
          orderBy: {
            createdAt: 'asc',
          },
        },
      },
    });

    // The people and each Space's people, asked of the edition. Each person
    // keeps their identity id: `userId` is a Prisma cuid, and the identity
    // provider's person rows carry `user_…`.
    const workspaces = await withPeople(bare);

    // Convert stored image URLs to presigned URLs and add user plan to people
    const imageLinks = serviceRegistry.getImageLinks();
    const workspacesWithPresignedUrls = await Promise.all(
      workspaces.map(async (workspace) => {
        const presignedImageUrl = await imageLinks.convertToPresignedUrl(
          workspace.image,
          { kind: 'workspace', workspaceId: workspace.id },
          3600 * 24 * 1 // 1 day
        );

        // AI employees are not real people, so they are left out.
        const humans = workspace.people.filter((m) => !m.user.isAIEmployee);

        // Resolve user avatars to presigned URLs
        const people = await Promise.all(
          humans.map(async (person) => ({
            ...person,
            user: {
              ...person.user,
              avatar: person.user.avatar
                ? await imageLinks.convertToPresignedUrl(person.user.avatar, {
                    kind: 'user',
                    userId: person.user.id,
                  })
                : person.user.avatar,
            },
          }))
        );

        return {
          ...workspace,
          image: presignedImageUrl,
          people,
        };
      })
    );

    return workspacesWithPresignedUrls;
  }

  async getWorkspace(
    workspaceId: string,
    userId?: string
  ): Promise<
    | (WorkspaceSummary & {
        people: OnePeople;
      })
    | null
  > {
    // If userId is provided, verify access
    if (
      userId &&
      !(await editionPeople().includesPerson(userId, workspaceId))
    ) {
      throw new AppError('User does not have access to this workspace', 403);
    }

    const bare = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        id: true,
        name: true,
        description: true,
        icon: true,
        logo: true,
        ownerId: true,
        image: true,
        spaces: {
          select: {
            id: true,
            name: true,
            description: true,
            icon: true,
          },
          orderBy: {
            createdAt: 'asc',
          },
        },
      },
    });

    if (!bare) {
      return null;
    }
    const [workspace] = await withPeople([bare]);

    // Convert the stored image URL to a presigned URL
    const imageLinks = serviceRegistry.getImageLinks();
    const presignedImageUrl = await imageLinks.convertToPresignedUrl(
      workspace.image,
      { kind: 'workspace', workspaceId: workspace.id }
    );

    // AI employees are not real people, so they are left out.
    const humans = workspace.people.filter((m) => !m.user.isAIEmployee);

    const people = await Promise.all(
      humans.map(async (person) => ({
        ...person,
        user: {
          ...person.user,
          avatar: person.user.avatar
            ? await imageLinks.convertToPresignedUrl(person.user.avatar, {
                kind: 'user',
                userId: person.user.id,
              })
            : person.user.avatar,
        },
      }))
    );

    return {
      ...workspace,
      image: presignedImageUrl,
      people,
    };
  }

  async updateWorkspace(
    workspaceId: string,
    data: Partial<Workspace>
  ): Promise<Workspace> {
    return this.prisma.workspace.update({
      where: { id: workspaceId },
      data,
    });
  }

  async getWorkspaceSpaces(workspaceId: string): Promise<Space[]> {
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        spaces: {},
      },
    });

    if (!workspace) {
      throw new AppError('Workspace not found', 404);
    }

    return workspace.spaces || [];
  }
}

/** A person in a workspace, as these answers always carried them. */
interface WorkspacePersonRow {
  userId: string;
  role?: string;
  metadata: Prisma.JsonValue | null;
  user: Pick<
    PersonUser,
    'id' | 'avatar' | 'identityId' | 'name' | 'email' | 'isAIEmployee'
  >;
}

/** A person in a Space, as these answers always carried them. */
type SpacePersonRow = Omit<SpaceSeat, 'spaceId'>;

/**
 * Adds each workspace's people and each of its Spaces' people, asked of the
 * edition. The shapes are the ones the nested person selects returned, so
 * the web app reads the same answer in both editions. Two reads for any
 * number of workspaces.
 */
async function withPeople<
  W extends { id: string; spaces: Array<{ id: string }> },
>(
  workspaces: W[],
  options: { spacePeople?: boolean } = {}
): Promise<
  Array<
    W & {
      people: WorkspacePersonRow[];
      spaces: Array<
        W['spaces'][number] & {
          people?: SpacePersonRow[];
        }
      >;
    }
  >
> {
  const withSpacePeople = options.spacePeople !== false;
  const [people, inSpaces] = await Promise.all([
    editionPeople().people(workspaces.map((workspace) => workspace.id)),
    withSpacePeople
      ? editionPeople().spaceSeats(
          workspaces.flatMap((workspace) =>
            workspace.spaces.map((space) => space.id)
          )
        )
      : Promise.resolve([]),
  ]);
  return workspaces.map((workspace) => ({
    ...workspace,
    spaces: withSpacePeople
      ? workspace.spaces.map((space) => {
          const placed = inSpaces
            .filter((row) => row.spaceId === space.id)
            .map(({ spaceId: _spaceId, ...row }) => row);
          return {
            ...space,
            people: placed,
          };
        })
      : workspace.spaces,
    people: people
      .filter((person) => person.workspaceId === workspace.id)
      .map((person) => ({
        userId: person.userId,
        ...(person.role !== undefined && { role: person.role }),
        metadata: person.metadata,
        user: person.user,
      })),
  }));
}
