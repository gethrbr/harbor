/**
 * The app's four type roles.
 *
 * Instrument Sans (`font-display`, the face the buttons and the landing use)
 * marks these four roles and nothing else. Rows, menus, labels and body copy
 * stay Inter. To change the face of every title in the app, change it here.
 */

/** The `<h1>` of a page: 24px semibold. `AppPageTitle` draws it. */
export const pageTitleClass =
  "font-display text-3xl font-semibold leading-tight text-foreground";

/** A heading that names a section of a page or a card: 16px semibold. */
export const sectionTitleClass =
  "font-display text-lg font-semibold leading-snug text-text-primary";

/** The title of a dialog, sheet, drawer or confirm: 16px semibold. */
export const overlayTitleClass =
  "font-display text-lg font-semibold leading-snug text-foreground";

/**
 * A metric's number. Medium, not semibold: beside Inter labels a heavier
 * number reads as shouting. Size comes from `statValueSize`.
 */
export const statValueClass =
  "font-display font-medium leading-none tabular-nums text-text-primary";

/**
 * Two sizes, and the larger one stays at the page title's 24px so a number
 * never outranks the page it sits on.
 */
export const statValueSize = {
  default: "text-2xl",
  hero: "text-3xl",
} as const;

export type StatValueSize = keyof typeof statValueSize;
