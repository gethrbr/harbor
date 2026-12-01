/**
 * Where you are, in at most three words: the model behind the header chrome.
 * The trail is `Section › Page`, without the workspace (the sidebar switcher
 * already shows it). `app-header-bar.tsx` may draw only part of it; this
 * function always returns the full answer.
 *
 * Group crumbs carry no `to`: a group is a sidebar heading with no page behind
 * it. Labels must match the sidebar rows they mirror (`nav-main.tsx`,
 * `settings/_components/settings-sidebar.tsx`, and the edition's own rows).
 *
 * A pure function over a pathname, with no React and no router.
 */

import { HOW_TOS_LIST_PATH } from "../constants/routes";

export interface Crumb {
  /** What the crumb reads, unless `dynamic` overrides it. */
  readonly label: string;
  /** Destination, when a real route sits behind it. Group headings omit it. */
  readonly to?: string;
  /**
   * The tail of a route whose name is data, not a constant - a connector, a
   * repo. `label` is the fallback (a title-cased slug); the live name comes
   * from `stores/breadcrumb.ts`, which the page publishes when it renders its
   * own `<h1>`. See `app-header-bar.tsx` for the substitution.
   */
  readonly dynamic?: boolean;
}

const SETTINGS: Crumb = { label: "Settings", to: "/settings" };

/**
 * Exact-match trails. Every static route registered in `routes.ts` under the
 * app layout appears here - a missing entry falls through to the slug
 * derivation below, which is a safety net, not a substitute.
 */
const STATIC_TRAILS: Readonly<Record<string, readonly Crumb[]>> = {
  // The three verbs + the two queues - top-level sidebar rows, so the trail is
  // the page and nothing above it.
  "/home": [{ label: "Home" }],
  "/review": [{ label: "Review" }],
  "/knowledge": [{ label: "Knowledge" }],
  // Its own row in `nav-main.tsx`'s BrainNav, so its own trail.
  "/graph": [{ label: "Graph" }],
  "/guardrails": [{ label: "Guardrails" }],
  // Its own row under the Agents heading.
  "/handoffs": [{ label: "Handoffs" }],
  "/start": [{ label: "Get started" }],

  // Settings - `settings-sidebar.tsx`'s three groups. "Settings" links, the
  // group headings do not.
  "/settings": [{ label: "Settings" }],
  // No Account group: Profile, Notifications and Coding agents are the Account
  // dialog's sections, and their addresses redirect into it.
  "/settings/workspace/general": [
    SETTINGS,
    { label: "Workspace" },
    { label: "General" },
  ],
  "/settings/workspace/spaces": [
    SETTINGS,
    { label: "Workspace" },
    { label: "Spaces" },
  ],
  "/settings/workspace/brain": [
    SETTINGS,
    { label: "Workspace" },
    { label: "Brain governance" },
  ],
};

/**
 * Routes whose last segment is a slug or an id, keyed by their parent path.
 *
 * `namedByPage` is the distinction that matters: a repo id or a connector slug
 * is not the thing's name, so the bar waits for the page to publish one
 * (`stores/breadcrumb.ts`). A section whose slug is its name takes
 * `namedByPage: false`, so it can never show a stale published label.
 */
export interface EditionBreadcrumbs {
  readonly exact: Readonly<Record<string, readonly Crumb[]>>;
  readonly dynamic: Readonly<
    Record<
      string,
      {
        readonly trail: readonly Crumb[];
        readonly namedByPage: boolean;
      }
    >
  >;
}

const DYNAMIC_PARENTS: EditionBreadcrumbs["dynamic"] = {
  // `/knowledge/how-tos/:howToId`: an id in the URL, the how-to's title on
  // the page. The how-tos are a kind in the Knowledge list,
  // not a page of their own, so the crumb is Knowledge narrowed to them.
  "/knowledge/how-tos": {
    trail: [{ label: "Knowledge", to: HOW_TOS_LIST_PATH }],
    namedByPage: true,
  },
};

/**
 * `google-drive` → `Google Drive`. Used for a dynamic tail before its page has
 * published a name, and as the last-resort label for a route nobody registered.
 */
export function titleCaseSlug(slug: string): string {
  return slug
    .split(/[-_]/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/** Strips the query, the hash and any trailing slash. `""` → `"/"`. */
function normalize(pathname: string): string {
  const path = pathname.split(/[?#]/)[0];
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.startsWith("/") ? trimmed || "/" : `/${trimmed}`;
}

/**
 * The trail for a pathname, outermost crumb first. Never empty for an app
 * route: an unregistered path derives its trail from its own segments rather
 * than rendering a blank bar, because a bar that sometimes disappears reads as
 * a bug in the shell rather than a gap in this table.
 */
export function resolveTrail(
  pathname: string,
  edition?: EditionBreadcrumbs,
): Crumb[] {
  const path = normalize(pathname);

  const exact = STATIC_TRAILS[path] ?? edition?.exact[path];
  if (exact) return [...exact];

  const lastSlash = path.lastIndexOf("/");
  const parent = lastSlash > 0 ? path.slice(0, lastSlash) : "";
  const tail = path.slice(lastSlash + 1);

  const dynamic = DYNAMIC_PARENTS[parent] ?? edition?.dynamic[parent];
  if (dynamic && tail) {
    return [
      ...dynamic.trail,
      { label: titleCaseSlug(tail), dynamic: dynamic.namedByPage },
    ];
  }

  // Unregistered - name it after its own segments so the bar still says
  // something true.
  const segments = path.split("/").filter(Boolean);
  if (segments.length === 0) return [];
  return segments.map((segment) => ({ label: titleCaseSlug(segment) }));
}
