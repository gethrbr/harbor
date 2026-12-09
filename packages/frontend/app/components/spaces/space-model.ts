/**
 * The Spaces page's model, pure: each bound repo with the name a person knows
 * it by, each Space with its repos, and what "Bind a repo" offers.
 */
import type { ListedProject } from "@/components/km/connect-project";
import type { KnowledgeTreeSpace } from "@/lib/api/knowledge-tree";
import type { RepoBindingRow } from "@/lib/api/repo-bindings";

/** A bound repo as the page shows it: its name, and its folder when this computer has it. */
export interface RepoView {
  bindingId: string;
  originUrl: string;
  spaceId: string | null;
  name: string;
  /** Its folder on this computer; null when the app's scan does not list it. */
  path: string | null;
}

/** A Space's row: the tree's counts and its repos. */
export interface SpaceView {
  id: string;
  name: string;
  icon: string | null;
  rulesLive: number;
  items: number;
  repos: RepoView[];
}

/** The last part of a remote, without `.git`: `github.com/acme/shop-api` is `shop-api`. */
export function remoteName(originUrl: string): string {
  const last = originUrl.replace(/\/+$/, "").split("/").at(-1) ?? originUrl;
  return last.replace(/\.git$/i, "");
}

/**
 * Each bound repo with the name a person knows it by: the folder the scan
 * found it in, else the name Harbor stored for a repo with no remote, else its
 * remote's last part. The same names `harbor spaces show` prints.
 */
export function repoViews(
  bindings: readonly RepoBindingRow[],
  listed: readonly ListedProject[],
): RepoView[] {
  return bindings.map((binding) => {
    const found = listed.find(
      (project) => project.origin === binding.originUrl,
    );
    return {
      bindingId: binding.id,
      originUrl: binding.originUrl,
      spaceId: binding.spaceId,
      name: found?.name ?? binding.displayName ?? remoteName(binding.originUrl),
      path: found?.path ?? null,
    };
  });
}

/** Each Space with its repos, in the tree's order. */
export function spaceViews(
  spaces: readonly KnowledgeTreeSpace[],
  repos: readonly RepoView[],
): SpaceView[] {
  return spaces.map((space) => ({
    id: space.id,
    name: space.name,
    icon: space.icon,
    rulesLive: space.rulesLive,
    items: space.sources.length,
    repos: repos.filter((repo) => repo.spaceId === space.id),
  }));
}

/**
 * The repos with Harbor on that a Space could take, with where each is now.
 * Projects with Harbor off are not offered here (decided 2026-12-09): they are
 * turned on from Projects, which the menu links to.
 */
export interface BindChoice {
  key: string;
  name: string;
  /** "In Web", "In no Space". */
  where: string;
  /** Moved over the route, as `harbor spaces move`. */
  repo: RepoView;
}

export function bindChoices(
  space: SpaceView,
  spaces: readonly SpaceView[],
  repos: readonly RepoView[],
): BindChoice[] {
  const spaceName = (id: string | null): string =>
    id === null
      ? "In no Space"
      : `In ${spaces.find((each) => each.id === id)?.name ?? "another Space"}`;
  return repos
    .filter((repo) => repo.spaceId !== space.id)
    .map((repo) => ({
      key: repo.bindingId,
      name: repo.name,
      where: spaceName(repo.spaceId),
      repo,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
