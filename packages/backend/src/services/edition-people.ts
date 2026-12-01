import type { Prisma } from '@prisma/client';

import { prisma } from '@/lib/utils/db';

/**
 * Who is in a workspace or a Space, asked of the edition.
 *
 * In the local edition one person owns every workspace and every Space in
 * it, so each answer comes from `Workspace.ownerId`.
 *
 * The `where` fragments are spread into a query, never nested: another
 * edition's may hold a relation the open-source schema does not have.
 */
export interface EditionPeople {
  /** The people in this workspace, as a `where` on `User`. */
  peopleWhere(workspaceId: string): Prisma.UserWhereInput;
  /** The workspaces this person is in, as a `where` on `Workspace`. */
  workspacesWhere(userId: string): Prisma.WorkspaceWhereInput;
  /**
   * The Spaces this person is placed in, as a `where` on `Space`.
   */
  readableSpacesWhere(userId: string): Prisma.SpaceWhereInput;
  includesPerson(userId: string, workspaceId: string): Promise<boolean>;
  /** Whether this person is placed in the Space. */
  readsSpace(userId: string, spaceId: string): Promise<boolean>;
  /**
   * The person's account standing, read through their place in the
   * workspace: null when they are not in it.
   */
  standing(
    userId: string,
    workspaceId: string
  ): Promise<AccountStanding | null>;
  /** How many people are in the workspace, narrowed by `userWhere`. */
  countPeople(
    workspaceId: string,
    userWhere?: Prisma.UserWhereInput
  ): Promise<number>;
  /** The ids of the workspaces this person is in. */
  workspaceIdsOf(userId: string): Promise<string[]>;
  /**
   * The ids of the Spaces this person is placed in, in one workspace or
   * all, at most `take` of them.
   */
  readableSpaceIds(
    userId: string,
    options?: { workspaceId?: string; take?: number }
  ): Promise<string[]>;
  /**
   * Each workspace's people with their access. `userWhere` narrows by the
   * person (humans only, not blocked).
   */
  people(
    workspaceIds: readonly string[],
    userWhere?: Prisma.UserWhereInput,
    options?: PeopleOptions
  ): Promise<WorkspacePerson[]>;
  /** Each Space's people, oldest first. */
  spaceSeats(spaceIds: readonly string[]): Promise<SpaceSeat[]>;
  /**
   * Inside the creating transaction: makes `userId` the owner of a new
   * workspace and of its first Space. Locally `ownerId` already says so, so
   * it writes nothing.
   */
  addOwner(tx: Prisma.TransactionClient, owner: NewOwner): Promise<void>;
  /** Inside the creating transaction: places the maker in a new Space. */
  addSeat(
    tx: Prisma.TransactionClient,
    placement: { spaceId: string; userId: string; firstSpace?: boolean }
  ): Promise<void>;
}

interface PeopleOptions {
  /** By when they joined, oldest first. Unordered without it. */
  oldestFirst?: boolean;
  /** At most this many (with `oldestFirst`, the first to join). */
  take?: number;
}

/** What a token check needs to know about the person. */
interface AccountStanding {
  isBlocked: boolean;
  agentTokensValidAfter: Date | null;
}

/** The person a row is about. */
export interface PersonUser {
  id: string;
  name: string | null;
  email: string;
  avatar: string | null;
  identityId: string | null;
  isAIEmployee: boolean;
}

/** One person in one workspace. */
export interface WorkspacePerson {
  workspaceId: string;
  userId: string;
  /** Present on hosted access rows. */
  role?: string;
  /** When they joined the workspace (locally: when it was made). */
  joinedAt: Date;
  /** The access's own settings, the colour among them. Null locally. */
  metadata: Prisma.JsonValue | null;
  user: PersonUser;
}

/** One person in one Space. */
export interface SpaceSeat {
  /** The row's own id (locally the Space's, as there is one person). */
  id: string;
  spaceId: string;
  userId: string;
  /** Present on hosted access rows. */
  role?: string;
  user: Pick<PersonUser, 'id' | 'name' | 'email' | 'avatar'>;
}

interface NewOwner {
  workspaceId: string;
  userId: string;
  /** The access's settings, the colour picked at creation. */
  metadata: Prisma.InputJsonValue;
  /** The workspace's first Space, made in the same transaction, if any. */
  firstSpaceId?: string;
}

const PERSON_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  avatar: true,
  identityId: true,
  isAIEmployee: true,
} as const;

/** The local answers: the workspace's owner is the one person in it. */
const localPeople: EditionPeople = {
  peopleWhere: (workspaceId) => ({
    ownedWorkspaces: { some: { id: workspaceId } },
  }),
  workspacesWhere: (userId) => ({ ownerId: userId }),
  readableSpacesWhere: (userId) => ({ workspace: { ownerId: userId } }),
  async includesPerson(userId, workspaceId) {
    const owned = await prisma.workspace.count({
      where: { id: workspaceId, ownerId: userId },
    });
    return owned > 0;
  },
  async readsSpace(userId, spaceId) {
    const owned = await prisma.space.count({
      where: { id: spaceId, workspace: { ownerId: userId } },
    });
    return owned > 0;
  },
  async standing(userId, workspaceId) {
    const workspace = await prisma.workspace.findFirst({
      where: { id: workspaceId, ownerId: userId },
      select: {
        owner: { select: { isBlocked: true, agentTokensValidAfter: true } },
      },
    });
    return workspace?.owner ?? null;
  },
  countPeople: (workspaceId, userWhere = {}) =>
    prisma.workspace.count({ where: { id: workspaceId, owner: userWhere } }),
  async workspaceIdsOf(userId) {
    const workspaces = await prisma.workspace.findMany({
      where: { ownerId: userId },
      select: { id: true },
    });
    return workspaces.map((workspace) => workspace.id);
  },
  async readableSpaceIds(userId, options = {}) {
    const spaces = await prisma.space.findMany({
      where: {
        workspace: { ownerId: userId },
        ...(options.workspaceId && { workspaceId: options.workspaceId }),
      },
      select: { id: true },
      take: options.take,
    });
    return spaces.map((space) => space.id);
  },
  async people(workspaceIds, userWhere = {}, options = {}) {
    const workspaces = await prisma.workspace.findMany({
      where: { id: { in: [...workspaceIds] }, owner: userWhere },
      ...(options.oldestFirst && { orderBy: { createdAt: 'asc' } }),
      ...(options.take !== undefined && { take: options.take }),
      select: {
        id: true,
        createdAt: true,
        owner: { select: PERSON_USER_SELECT },
      },
    });
    return workspaces.map((workspace) => ({
      workspaceId: workspace.id,
      userId: workspace.owner.id,
      joinedAt: workspace.createdAt,
      metadata: null,
      user: workspace.owner,
    }));
  },
  async spaceSeats(spaceIds) {
    const spaces = await prisma.space.findMany({
      where: { id: { in: [...spaceIds] } },
      select: {
        id: true,
        workspace: {
          select: {
            owner: {
              select: { id: true, name: true, email: true, avatar: true },
            },
          },
        },
      },
    });
    return spaces.map((space) => ({
      id: space.id,
      spaceId: space.id,
      userId: space.workspace.owner.id,
      user: space.workspace.owner,
    }));
  },
  addOwner: async () => undefined,
  addSeat: async () => undefined,
};

/** The local answers: {@link localPeople}. */
export function editionPeople(): EditionPeople {
  return localPeople;
}
