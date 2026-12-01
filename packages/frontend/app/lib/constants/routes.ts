/** Canonical in-app destinations. */

/**
 * The web app opens on `/home`: it says what waits for a new person, what
 * the brain did this week and what is broken.
 */
export const APP_HOME_PATH = "/home";

/** The triage queue, `/review`. A constant so a rename is one line here. */
export const CONTEXT_REVIEW_PATH = "/review";

/**
 * Knowledge - the corpus itself, and the destination of every notice about
 * one specific rule.
 *
 * A constant for the same reason as its neighbour above, and the backend
 * already has its own copy at `lib/constants/app-paths.ts` (which is what the
 * email CTAs read). Two spellings of one path across two packages is a link
 * that half-works after a rename.
 */
export const CONTEXT_KNOWLEDGE_PATH = "/knowledge";

/**
 * How-tos: one page per job the agents repeat.
 * Knowledge lists them as a kind; a page is `${HOW_TOS_PATH}/:howToId`, and
 * the bare path is not a route.
 */
export const HOW_TOS_PATH = `${CONTEXT_KNOWLEDGE_PATH}/how-tos`;

export function howToPath(howToId: string): string {
  return `${HOW_TOS_PATH}/${encodeURIComponent(howToId)}`;
}

/**
 * Where the how-tos are listed: Knowledge, narrowed to the kind. The value is
 * what the Kind menu writes (`setKind`), so the crumb and the menu agree.
 */
export const HOW_TOS_LIST_PATH = `${CONTEXT_KNOWLEDGE_PATH}?kind=HOW_TO`;

/**
 * One live rule or memory, opened. The backend's `LINKS.rule`
 * builds the same URL for the mail.
 */
export const rulePath = (entityId: string): string =>
  `${CONTEXT_KNOWLEDGE_PATH}?edit=${encodeURIComponent(entityId)}`;

/** First run: where a brand-new workspace lands. A landing, not a gate. */
export const FIRST_RUN_PATH = "/start";

/** Where Spaces are created, renamed and deleted (Settings, Workspace). */
export const SPACES_SETTINGS_PATH = "/settings/workspace/spaces";
