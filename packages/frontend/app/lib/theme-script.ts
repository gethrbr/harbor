/**
 * Runs before React hydration so the first paint already has the right theme.
 *
 * Dark is the default. Light is used only when the person picked it, or picked "system" on a
 * light OS. Must agree with `ThemeProvider`'s fallback, or the page flashes.
 */
export function themeScript(storageKey: string = "vite-ui-theme"): string {
  return `
    try {
      var theme = localStorage.getItem('${storageKey}');
      var systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      var light = theme === 'light' || (theme === 'system' && !systemDark);
      document.documentElement.classList.add(light ? 'light' : 'dark');
    } catch (e) {
      document.documentElement.classList.add('dark');
    }
  `;
}
