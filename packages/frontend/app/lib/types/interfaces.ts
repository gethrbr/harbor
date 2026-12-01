/**
 * Per-user visibility state for the Getting Started checklist. Step
 * completion is never stored: it is derived server-side from real state
 * (`GET .../context/getting-started`). Only *"should this person still see the
 * surface"* lives here.
 */
export interface GettingStartedPreference {
  /**
   * The first time this user was shown a reading of the checklist. It is what
   * makes the cold gate decidable: without it, *"was this workspace already set
   * up before the checklist existed"* and *"has it just been set up"* are the same
   * observation.
   */
  firstSeenAt?: string;
  /**
   * When part one read done, by workspace id. The checklist is a workspace's
   * (its steps are this person's machine, session and learning IN that
   * workspace), so finishing one says nothing about the next.
   */
  completedIn?: Record<string, string>;
  /** When this person hid the surface by hand, by workspace id. */
  dismissedIn?: Record<string, string>;
  /**
   * Read by nothing. It is one value per person, not per workspace, so it
   * cannot say where it was written. Use `completedIn` instead.
   */
  completedAt?: string;
  /** The same, for a hand dismissal. See `completedAt`. */
  dismissedAt?: string;
  /**
   * "General is enough for now", by workspace id: this person's answer to the
   * Spaces step in each workspace. Written only by the server
   * (`POST .../getting-started/spaces-acknowledged`); the client's own
   * whole-object writes leave it standing, because the preferences write on
   * the server is a deep merge.
   */
  spacesAcknowledged?: Record<string, string>;
}

export interface User {
  id: string;
  email: string;
  name?: string | null;
  avatar?: string | null;
  isAIEmployee?: boolean;
  createdAt: Date;
  updatedAt: Date;
  preferences?: {
    lastWorkspaceId?: string;
    lastSpaceId?: string;
    useInitialsAvatar?: boolean;
    /**
     * The first-run checklist's latch. Declared here rather than reached
     * through a cast, unlike `tours`, which every reader still casts to
     * `TourPreferences` because this type never grew the key.
     *
     * Written whole, never patched. `PATCH /users/me/preferences`
     * shallow-merges ONE level (the account controller), so sending
     * `{ gettingStarted: { dismissedIn } }` replaces the object and drops
     * `firstSeenAt` and the other workspaces' latches with it.
     */
    gettingStarted?: GettingStartedPreference;
  };
  // Notification preferences do not live in the zustand user store. The single
  // source of truth is the React Query cache behind
  // `lib/api/notification-preferences.ts`.
}

export interface Space {
  id: string;
  name: string;
  icon?: string | null;
  description?: string | null;
  workspaceId: string;
  prompt?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface Workspace {
  id: string;
  name: string;
  description: string | null;
  icon: string | null;
  spaces: Space[];
  people: WorkspaceMember[];
}

export interface WorkspaceMember {
  user: {
    id: string;
    name: string;
    email: string;
    avatar?: string;
    /**
     * The person's identity-provider user id (`user_…`). The only field this list shares
     * with the identity provider's own list of people: `WorkspaceMember.userId` and `user.id`
     * are Prisma cuids, and the identity provider's person rows carry its own id.
     * Null for a person with no identity-provider id (seeded/demo rows).
     */
    identityId?: string | null;
    isAIEmployee?: boolean;
  };
  role?: string;
  userId?: string;
  metadata?: {
    color?: string;
    [key: string]: unknown;
  };
}
