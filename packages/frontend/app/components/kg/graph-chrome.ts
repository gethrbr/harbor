/**
 * The geometry `/graph`'s floating inspector is drawn at, in one place because
 * `kg-graph-view.tsx` and `graph-skeleton.tsx` must agree on it.
 *
 * The number and the class are separate declarations on purpose: Tailwind scans
 * source for literal class names, so `w-[${SIDE_PANEL_WIDTH}px]` would emit no
 * CSS. Keep them adjacent and change both together.
 */

/**
 * Width of the floating info panel, in CSS pixels.
 *
 * The panel is an overlay and does not shrink the canvas, so `fitToView`
 * cannot measure the space it covers and has to be told.
 */
export const SIDE_PANEL_WIDTH = 304;

/**
 * The card's surface: hung under the Insights button, as tall as its content
 * up to the canvas's bottom inset, glass, and gone below `md` where the canvas
 * needs the whole pane. There the same card opens as a bottom sheet instead
 * (`kg-graph-view.tsx`).
 *
 * `glass-lg` over `glass`: a bigger surface reads as a thicker material, so the
 * card blurs harder than the pill-sized controls on the same canvas.
 */
export const INSPECTOR_PANEL_CLASS =
  "glass glass-lg absolute right-4 top-16 z-20 hidden max-h-[calc(100%-5rem)] w-[304px] flex-col overflow-hidden rounded-2xl md:flex";
