// What differs between macOS, Windows and Linux in the app's own chrome.

/**
 * The tray icon's file in `assets/`. macOS takes a black template glyph and
 * tints it to the menu bar; Windows taskbars and Linux panels draw an image as
 * it is, so a black glyph vanishes on a dark panel. There the full-colour mark
 * is used. Electron picks the `@2x` file beside each on a high-density screen.
 */
export function trayIconFile(platform: NodeJS.Platform): string {
  return platform === 'darwin' ? 'trayTemplate.png' : 'tray.png';
}
