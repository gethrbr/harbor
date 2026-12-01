/**
 * Page widths and the vertical rhythm.
 *
 * The page primitives (`ContextPage`, `SettingsPage`, `SettingsSection`) read
 * these; a page does not pick its own. To change how wide a kind of page grows,
 * or how far apart its sections sit, change it here.
 */

/**
 * The widest a page grows, by what the page is.
 *
 * - `data`: tables, lists and dashboards. 1440px, so a wide screen does not
 *   stretch a row past what the eye can follow; at laptop widths the page is
 *   narrower than the cap and nothing moves. Left-aligned.
 * - `form`: settings and single-column forms, 896px. Left-aligned.
 * - `reading`: chat and long text, 768px. Centred.
 */
export const pageWidthClass = {
  data: "max-w-[1440px]",
  form: "max-w-4xl",
  reading: "max-w-3xl",
} as const;

/** The three steps of the vertical rhythm, as flex-column gaps. */
export const pageRhythm = {
  /** From a page's title and description to its first content: 24px. */
  header: "gap-6",
  /** Between the sections of a page: 32px. */
  sections: "gap-8",
  /** Inside a section, from its heading to its body and between its parts: 16px. */
  section: "gap-4",
} as const;
