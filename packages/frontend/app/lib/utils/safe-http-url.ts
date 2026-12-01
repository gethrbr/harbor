/**
 * The URL itself when it is http(s), otherwise null. Every link built from a
 * stored value goes through this before it reaches an `<a href>`.
 *
 * A connector's `sourceUrl`, a sub-unit's `url` and a repo's `originUrl` are
 * generic strings, and `originUrl` is typed by anyone in the workspace. A `javascript:` or
 * `data:` value in an href runs as whoever clicks it, and the CSP's
 * `script-src` is report-only, so nothing else stops it (security findings
 * #45, #49).
 */
export function safeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}
