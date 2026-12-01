/**
 * How many site pages one workspace may read through "Every page under this
 * address" in an hour.
 *
 * Security.
 * The route's write limiter counts a site add once, but one add fetches up to
 * 37 addresses from Harbor's network and starts up to 30 model extractions, so
 * the 20 adds an hour a person may make were 600 page fetches and 600
 * extractions. This counts the pages themselves. Sixty is two whole sites.
 *
 * In memory, like the route limiters: production runs one backend process.
 * A fixed window, as `express-rate-limit`'s store keeps.
 */
export const SITE_PAGES_PER_HOUR = 60;

const WINDOW_MS = 60 * 60 * 1000;

interface Window {
  startedAt: number;
  pages: number;
}

const windows = new Map<string, Window>();

function windowOf(workspaceId: string, now: number): Window {
  const current = windows.get(workspaceId);
  if (current && now - current.startedAt < WINDOW_MS) return current;
  // A new window: forget every workspace whose hour is over, so the map holds
  // only the workspaces that added a site in the last hour.
  for (const [id, window] of windows) {
    if (now - window.startedAt >= WINDOW_MS) windows.delete(id);
  }
  const fresh = { startedAt: now, pages: 0 };
  windows.set(workspaceId, fresh);
  return fresh;
}

/** Pages this workspace may still read this hour. */
export function sitePagesLeft(workspaceId: string, now = Date.now()): number {
  return SITE_PAGES_PER_HOUR - windowOf(workspaceId, now).pages;
}

/**
 * Take up to `wanted` pages from this hour's budget and return how many were
 * granted. Synchronous, so two adds at once cannot both spend the same pages.
 */
export function takeSitePages(
  workspaceId: string,
  wanted: number,
  now = Date.now()
): number {
  const window = windowOf(workspaceId, now);
  const granted = Math.max(
    0,
    Math.min(wanted, SITE_PAGES_PER_HOUR - window.pages)
  );
  window.pages += granted;
  return granted;
}

export function __resetSitePageBudgetForTests(): void {
  windows.clear();
}
