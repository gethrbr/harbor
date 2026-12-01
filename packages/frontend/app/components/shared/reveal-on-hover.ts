/**
 * Tools that rest hidden in a row or a message and come up on hover.
 *
 * They come up on hover, whenever the row or message holds focus, and are
 * always drawn on a screen that cannot hover (`hover: none`: a phone, a
 * tablet). A wide screen at rest stays quiet.
 *
 * Whole literal strings, so Tailwind's scan sees every class.
 */

/** Inside an element marked `group`. */
export const REVEAL_IN_ROW =
  "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100";
