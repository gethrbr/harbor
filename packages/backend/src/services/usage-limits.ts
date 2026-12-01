import type { Prisma } from '@prisma/client';
import type { Response } from 'express';

import { MAX_SITE_PAGES } from '@/lib/knowledge/site-pages';

/**
 * How much a workspace may read and keep, asked as direct questions.
 *
 * The core never decides a limit. It asks this edition, and the local edition
 * answers "no limit" to every question: one person, on their own machine,
 * with their own AI keys.
 */
export interface UsageCaps {
  /** How much of a stored source rule extraction reads; null reads all of it. */
  sourceReadChars: number | null;
  /** How many pages a site import adds, and the re-check keeps to. */
  sitePages: number;
  /** How many days back recall reaches; `Infinity` reaches everything. */
  recallRetentionDays: number;
  /** Whether a captured rule is checked against the live rules it may contradict. */
  conflictCheck: boolean;
  /** Whether the workspace may connect an outside source at all. */
  canConnectSources: boolean;
}

export interface EditionLimits {
  caps(workspaceId: string): Promise<UsageCaps>;
  /** Throws the error the web app shows when the person may not upload now. */
  ensureUploadAllowed(userId: string, workspaceId: string): Promise<void>;
  /** Throws when this person may not own one more workspace. */
  ensureWorkspaceAllowed(userId: string): Promise<void>;
  /** Counts a new workspace. */
  recordWorkspaceCreated(userId: string, workspaceId: string): Promise<void>;
  /**
   * A one-line notice for the person's terminal (the `X-Harbor-Limit` header
   * the CLI prints as is), or null for none.
   */
  terminalNotice(workspaceId: string, userId: string): Promise<string | null>;
  /**
   * Whether the workspace may run AI calls right now. Answers `false`
   * after writing the response itself.
   */
  workspaceEntitled(workspaceId: string, res: Response): Promise<boolean>;
  /** Before a workspace is created, outside its transaction. Never throws. */
  beforeWorkspaceCreate(): Promise<void>;
  /** Inside the transaction that creates the workspace. */
  onWorkspaceCreate(
    workspaceId: string,
    tx: Prisma.TransactionClient
  ): Promise<void>;
}

/** Every cap off: whole texts read, every site page, rules kept for good. */
export const NO_CAPS: UsageCaps = Object.freeze({
  sourceReadChars: null,
  sitePages: MAX_SITE_PAGES,
  recallRetentionDays: Infinity,
  conflictCheck: true,
  canConnectSources: true,
});

/** The local edition's limits: none. */
export const NO_LIMITS: EditionLimits = Object.freeze({
  caps: async (): Promise<UsageCaps> => NO_CAPS,
  ensureUploadAllowed: async (): Promise<void> => undefined,
  ensureWorkspaceAllowed: async (): Promise<void> => undefined,
  recordWorkspaceCreated: async (): Promise<void> => undefined,
  terminalNotice: async (): Promise<string | null> => null,
  workspaceEntitled: async (): Promise<boolean> => true,
  beforeWorkspaceCreate: async (): Promise<void> => undefined,
  onWorkspaceCreate: async (): Promise<void> => undefined,
});

/** The local edition's limits: {@link NO_LIMITS}. */
export function editionLimits(): EditionLimits {
  return NO_LIMITS;
}
