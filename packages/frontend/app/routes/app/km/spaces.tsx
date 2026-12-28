/**
 * `/spaces`: each Space and the repos bound to it, in the sidebar where it is
 * seen (decided 2026-12-08: managing Spaces and binding repos
 * must be easy to find), not in Settings.
 *
 * One row per Space opens it beside the list: its repos, binding one more,
 * moving a repo to another Space or out of its Space, renaming and deleting.
 * "Repos in no Space" and "Work outside a repo" are rows of their own.
 *
 * Every action is a `harbor` command doing the same thing on the same route:
 * New space is `harbor spaces add`, Rename `harbor spaces rename`, Delete
 * `harbor spaces rm`, Move `harbor spaces move`, Take out `harbor spaces
 * unbind`, and Bind a repo `harbor bind --space`, which the desktop app runs
 * in the repo's folder. A Space only decides which repos share which
 * learnings; recall, hooks and guardrails are unchanged by this page.
 */
import { useCallback, useMemo, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Boxes,
  ChevronRight,
  FolderOpen,
  FolderGit2,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { toast } from "sonner";

import { kmKeys } from "@/components/km/api";
import type {
  ConnectReply,
  ListedProject,
  ProjectBridge,
} from "@/components/km/connect-project";
import { EmptyState } from "@/components/km/empty-state";
import { QUIET_BUTTON } from "@/components/km/filter-bar";
import { SkeletonHead, SkeletonRows } from "@/components/km/list-skeleton";
import { SortHead, sortRows, useListSort } from "@/components/km/list-sort";
import {
  LIST_GRID,
  LIST_ROW,
  LIST_ROW_OPEN,
  LIST_ROW_TITLE,
  ListGroupHead,
  ListHead,
  PAGE_GUTTER,
  PageScroll,
} from "@/components/km/page-frame";
import {
  PANE_ACTION,
  PaneBody,
  PaneFooter,
  PaneSection,
  PaneSummary,
  PaneTitle,
} from "@/components/km/pane-frame";
import { useMainCapabilities } from "@/components/km/project-menu";
import { SidePane, SidePaneLayout } from "@/components/km/side-pane";
import { SPACES_LINE } from "@/components/navigation/places";
import { LoadError } from "@/components/shared/load-error";
import { CreateSpaceDialog } from "@/components/spaces/create-space-dialog";
import {
  DeleteSpaceDialog,
  EditSpaceDialog,
  type SpaceToDelete,
} from "@/components/spaces/space-dialogs";
import {
  bindChoices,
  repoViews,
  spaceViews,
  type RepoView,
  type SpaceView,
} from "@/components/spaces/space-model";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { OutsideReposSection } from "@/components/workspace/outside-repos-section";
import { toastError } from "@/lib/api/error-toast";
import { useKnowledgeTree } from "@/lib/api/knowledge-tree";
import { useOutsideRepos } from "@/lib/api/outside-repos";
import {
  REPO_BINDINGS_QUERY_KEY,
  useMoveRepo,
  useRepoBindings,
} from "@/lib/api/repo-bindings";
import { REPO_REACH_QUERY_KEY } from "@/lib/api/space-reach";
import { KM_NAMES } from "@/lib/constants/km-names";
import { cn } from "@/lib/utils";
import { OUTSIDE_REPOS_LABEL } from "@/lib/utils/outside-repos";
import { useWorkspaceStore } from "@/stores/workspaces";

import { HarborPage } from "../context/_components/harbor-page";

export function meta(): { title: string }[] {
  return [{ title: "Spaces | Harbor" }];
}

const TITLE = KM_NAMES.spaces;

/** `?open=` for the two rows that are not a Space. */
const OPEN_NO_SPACE = "no-space";
const OPEN_OUTSIDE = "outside-repos";

/** Space, its repos, its learnings, and the chevron. */
const SPACE_COLS = "grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_96px_16px]";
const CELL = "min-w-0 truncate text-xs text-text-tertiary";

/** The bridge, read at call time so a test can install one. */
function projectBridge(): ProjectBridge | null {
  if (typeof window === "undefined") return null;
  return window.harbor ?? null;
}

/** The projects the app's last scan listed; empty in a plain browser. */
function useListedProjects(): ListedProject[] {
  const bridge = projectBridge();
  const list = bridge?.listedProjects;
  const { data } = useQuery({
    queryKey: [...kmKeys.all, "listed-projects"],
    queryFn: async () => (list ? await list.call(bridge) : []),
    enabled: Boolean(list),
  });
  return data ?? [];
}

/** Whether this app can bind a project into a Space; why not, in words, when not. */
function useBindSupport(): { ok: true } | { ok: false; why: string } {
  const bridge = projectBridge();
  const capabilities = useMainCapabilities();
  if (!bridge) {
    return {
      ok: false,
      why: "Binding a new repo needs the Harbor desktop app. Here, run harbor bind --space in the repo.",
    };
  }
  if (!bridge.bindProject) {
    return {
      ok: false,
      why: "This Harbor app is too old to bind a repo here. Run harbor update, then open it again.",
    };
  }
  if (Array.isArray(capabilities) && !capabilities.includes("bindProject")) {
    return {
      ok: false,
      why: "Restart Harbor to get this. It was added in this update.",
    };
  }
  return { ok: true };
}

/** The page's `?open=`: a Space's id, the no-Space row, or work outside a repo. */
function useOpen(): [string | null, (next: string | null) => void] {
  const [params, setParams] = useSearchParams();
  const open = params.get("open");
  const setOpen = useCallback(
    (next: string | null): void => {
      setParams(
        (prev) => {
          const out = new URLSearchParams(prev);
          if (next) out.set("open", next);
          else out.delete("open");
          return out;
        },
        { replace: true },
      );
    },
    [setParams],
  );
  return [open, setOpen];
}

/** Move a repo, or take it out of its Space, and say what happened. */
function useMoveAndSay(spaces: readonly SpaceView[]): {
  move: (repo: RepoView, spaceId: string | null) => void;
  busy: boolean;
} {
  const moveRepo = useMoveRepo();
  const move = (repo: RepoView, spaceId: string | null): void => {
    const from = spaces.find((space) => space.id === repo.spaceId)?.name;
    const to = spaces.find((space) => space.id === spaceId)?.name;
    moveRepo.mutate(
      { bindingId: repo.bindingId, spaceId },
      {
        onSuccess: () => {
          toast.success(
            spaceId === null
              ? `Took ${repo.name} out of ${from ?? "its Space"}. Harbor stays on there.`
              : `Moved ${repo.name} to ${to ?? "the Space"}.`,
          );
        },
      },
    );
  };
  return { move, busy: moveRepo.isPending };
}

// ── The list ──────────────────────────────────────────────────────────────

const SPACE_SORTS = ["space", "repos", "learnings"] as const;

function SpaceRow({
  space,
  open,
  onOpen,
}: {
  space: SpaceView;
  open: boolean;
  onOpen: (id: string) => void;
}): React.ReactElement {
  const names = space.repos.map((repo) => repo.name).join(", ");
  return (
    <li>
      <button
        type="button"
        className={cn(
          LIST_GRID,
          SPACE_COLS,
          LIST_ROW,
          open && LIST_ROW_OPEN,
          "w-full cursor-pointer text-left",
        )}
        onClick={() => onOpen(space.id)}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <span aria-hidden className="w-4 shrink-0 text-center leading-none">
            {space.icon ?? "◆"}
          </span>
          <span className={LIST_ROW_TITLE}>{space.name}</span>
        </span>
        <span className={CELL} title={names || undefined}>
          {names || "No repos yet"}
        </span>
        <span className={cn(CELL, "text-right tabular-nums")}>
          {space.rulesLive.toLocaleString("en-US")}
        </span>
        <ChevronRight aria-hidden className="size-3.5 text-text-tertiary" />
      </button>
    </li>
  );
}

/** A row that is not a Space: repos in none, or work outside a repo. */
function OtherRow({
  label,
  detail,
  open,
  onOpen,
  icon: Icon,
}: {
  label: string;
  detail: string;
  open: boolean;
  onOpen: () => void;
  icon: React.ComponentType<{ className?: string }>;
}): React.ReactElement {
  return (
    <li>
      <button
        type="button"
        className={cn(
          LIST_GRID,
          SPACE_COLS,
          LIST_ROW,
          open && LIST_ROW_OPEN,
          "w-full cursor-pointer text-left",
        )}
        onClick={onOpen}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <Icon className="size-4 shrink-0 text-text-tertiary" />
          <span className={LIST_ROW_TITLE}>{label}</span>
        </span>
        <span className={CELL} title={detail}>
          {detail}
        </span>
        <span />
        <ChevronRight aria-hidden className="size-3.5 text-text-tertiary" />
      </button>
    </li>
  );
}

function SpacesList({
  spaces,
  unplaced,
  outsideName,
  open,
  onOpen,
}: {
  spaces: SpaceView[];
  unplaced: RepoView[];
  /** Where work outside a repo goes; null for Off; undefined while reading. */
  outsideName: string | null | undefined;
  open: string | null;
  onOpen: (next: string) => void;
}): React.ReactElement {
  const { sort, onSort } = useListSort(SPACE_SORTS);
  const rows = sortRows(spaces, sort, {
    space: (space) => space.name.toLowerCase(),
    repos: (space) => space.repos.length,
    learnings: (space) => space.rulesLive,
  });
  const head = { sort, onSort };
  return (
    <>
      <ListHead cols={SPACE_COLS} sortable>
        <SortHead label="Space" col="space" {...head} />
        <SortHead label="Repos" col="repos" first="desc" {...head} />
        <SortHead
          label="Learnings"
          col="learnings"
          first="desc"
          align="end"
          {...head}
        />
        <span />
      </ListHead>
      <section aria-label="Spaces">
        <ul>
          {rows.map((space) => (
            <SpaceRow
              key={space.id}
              space={space}
              open={open === space.id}
              onOpen={onOpen}
            />
          ))}
        </ul>
      </section>
      <section aria-label="Not in a Space">
        <ListGroupHead as="h2" label="Not in a Space" />
        <ul>
          {unplaced.length > 0 && (
            <OtherRow
              label="Repos in no Space"
              detail={unplaced.map((repo) => repo.name).join(", ")}
              icon={FolderGit2}
              open={open === OPEN_NO_SPACE}
              onOpen={() => onOpen(OPEN_NO_SPACE)}
            />
          )}
          <OtherRow
            label="Work outside a repo"
            detail={
              outsideName === undefined
                ? ""
                : outsideName === null
                  ? "Off"
                  : `Goes to ${outsideName}`
            }
            icon={FolderOpen}
            open={open === OPEN_OUTSIDE}
            onOpen={() => onOpen(OPEN_OUTSIDE)}
          />
        </ul>
      </section>
    </>
  );
}

// ── A Space's pane ────────────────────────────────────────────────────────

/** One repo in a pane: its name, its folder, and Move. */
function RepoLine({
  repo,
  spaces,
  onMove,
  busy,
}: {
  repo: RepoView;
  spaces: readonly SpaceView[];
  onMove: (repo: RepoView, spaceId: string | null) => void;
  busy: boolean;
}): React.ReactElement {
  const others = spaces.filter((space) => space.id !== repo.spaceId);
  return (
    <li className="group/repo flex min-w-0 items-center gap-2 py-1.5">
      <FolderGit2
        aria-hidden
        className="size-3.5 shrink-0 text-text-tertiary"
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-xs text-text-primary">{repo.name}</span>
        <span
          className="truncate font-mono text-[11px] text-text-tertiary"
          title={repo.path ?? repo.originUrl}
        >
          {repo.path ?? repo.originUrl}
        </span>
      </span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="size-7 shrink-0"
            aria-label={`Move ${repo.name}`}
            disabled={busy}
          >
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          {others.length > 0 && (
            <DropdownMenuLabel className="text-xs font-normal text-text-tertiary">
              Move to
            </DropdownMenuLabel>
          )}
          {others.map((space) => (
            <DropdownMenuItem
              key={space.id}
              onSelect={() => onMove(repo, space.id)}
            >
              <span aria-hidden className="w-3.5 text-center leading-none">
                {space.icon ?? "◆"}
              </span>
              <span className="truncate">{space.name}</span>
            </DropdownMenuItem>
          ))}
          {repo.spaceId !== null && (
            <>
              {others.length > 0 && <DropdownMenuSeparator />}
              <DropdownMenuItem onSelect={() => onMove(repo, null)}>
                Take out of this Space
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}

/** Bind a repo into a Space: one with Harbor on, or a folder from the picker. */
function BindRepoMenu({
  space,
  spaces,
  repos,
  onMove,
}: {
  space: SpaceView;
  spaces: readonly SpaceView[];
  repos: readonly RepoView[];
  onMove: (repo: RepoView, spaceId: string | null) => void;
}): React.ReactElement {
  const client = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const support = useBindSupport();
  const [busy, setBusy] = useState(false);
  const choices = bindChoices(space, spaces, repos);

  const bind = async (projectId: string | null): Promise<void> => {
    const bridge = projectBridge();
    if (!support.ok || !bridge?.bindProject) {
      if (!support.ok) toastError("Can't bind a repo here", support.why);
      return;
    }
    setBusy(true);
    try {
      const reply: ConnectReply = await bridge.bindProject(projectId, space.id);
      if (reply.ok) {
        await Promise.all([
          client.invalidateQueries({
            queryKey: REPO_BINDINGS_QUERY_KEY(workspaceId),
          }),
          client.invalidateQueries({
            queryKey: REPO_REACH_QUERY_KEY(workspaceId),
          }),
          client.invalidateQueries({ queryKey: kmKeys.all }),
        ]);
        toast.success(`${reply.project.name} is in ${space.name} now.`);
      } else if (!("cancelled" in reply)) {
        toastError(`Couldn't bind the repo to ${space.name}`, reply.error);
      }
    } catch (err) {
      toastError(
        `Couldn't bind the repo to ${space.name}`,
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          size="sm"
          variant="secondary"
          className={PANE_ACTION}
          disabled={busy}
        >
          <Plus aria-hidden />
          {busy ? "Binding…" : "Bind a repo"}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72">
        <DropdownMenuLabel className="text-xs font-normal text-text-tertiary">
          Projects with Harbor on
        </DropdownMenuLabel>
        {choices.length === 0 && (
          <p className="px-2 py-1.5 text-xs text-text-tertiary">
            Every project with Harbor on is in {space.name} already.
          </p>
        )}
        {choices.map((choice) => (
          <DropdownMenuItem
            key={choice.key}
            onSelect={() => onMove(choice.repo, space.id)}
          >
            <span className="min-w-0 flex-1 truncate">{choice.name}</span>
            <span className="shrink-0 text-xs text-text-tertiary">
              {choice.where}
            </span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuItem asChild>
          <Link to="/projects" className="text-xs text-text-secondary">
            Projects with Harbor off are on Projects.
          </Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={!support.ok}
          onSelect={() => void bind(null)}
        >
          <FolderOpen aria-hidden />
          Pick a folder…
        </DropdownMenuItem>
        {!support.ok && (
          <p className="px-2 py-1.5 text-xs text-text-tertiary">
            {support.why}
          </p>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SpacePane({
  space,
  spaces,
  repos,
  receivesOutsideRepos,
  onClose,
}: {
  space: SpaceView;
  spaces: SpaceView[];
  repos: RepoView[];
  receivesOutsideRepos: boolean;
  onClose: () => void;
}): React.ReactElement {
  const { move, busy } = useMoveAndSay(spaces);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const last = spaces.length === 1;
  const toDelete: SpaceToDelete = {
    id: space.id,
    name: space.name,
    rulesLive: space.rulesLive,
    items: space.items,
    repos: space.repos.length,
  };
  const learnings = `${space.rulesLive} ${space.rulesLive === 1 ? "learning" : "learnings"}`;
  const repoCount = `${space.repos.length} ${space.repos.length === 1 ? "repo" : "repos"}`;

  return (
    <SidePane
      label={space.name}
      kind="Space"
      status={repoCount}
      onClose={onClose}
      escape={!renaming && !deleting}
    >
      <PaneBody>
        <PaneTitle>
          <span aria-hidden className="mr-1.5">
            {space.icon ?? "◆"}
          </span>
          {space.name}
        </PaneTitle>
        <PaneSummary>
          {learnings} filed here. Each repo below gets them, and what its agents
          learn is saved here.
        </PaneSummary>
        <PaneSection
          title="Repos"
          aside={
            <BindRepoMenu
              space={space}
              spaces={spaces}
              repos={repos}
              onMove={move}
            />
          }
        >
          {space.repos.length === 0 ? (
            <p className="text-xs leading-relaxed text-text-tertiary">
              No repos yet. Bind one, and its agents get {space.name}&apos;s
              learnings.
            </p>
          ) : (
            <ul className="flex flex-col">
              {space.repos.map((repo) => (
                <RepoLine
                  key={repo.bindingId}
                  repo={repo}
                  spaces={spaces}
                  onMove={move}
                  busy={busy}
                />
              ))}
            </ul>
          )}
        </PaneSection>
        <p className="mt-4 text-xs leading-relaxed text-text-tertiary">
          In a terminal:{" "}
          <code className="font-mono">
            harbor spaces show &quot;{space.name}&quot;
          </code>
        </p>
      </PaneBody>
      <PaneFooter
        end={
          <Button
            size="sm"
            variant="secondary"
            className={PANE_ACTION}
            disabled={last}
            title={
              last
                ? "Harbor keeps at least one Space, so this one stays."
                : undefined
            }
            onClick={() => setDeleting(true)}
          >
            <Trash2 aria-hidden />
            Delete space
          </Button>
        }
      >
        <Button
          size="sm"
          variant="secondary"
          className={PANE_ACTION}
          onClick={() => setRenaming(true)}
        >
          <Pencil aria-hidden />
          Rename
        </Button>
      </PaneFooter>
      {renaming && (
        <EditSpaceDialog
          spaceId={space.id}
          onClose={() => setRenaming(false)}
          existingNames={spaces
            .filter((each) => each.id !== space.id)
            .map((each) => each.name)}
        />
      )}
      {deleting && (
        <DeleteSpaceDialog
          space={toDelete}
          receivesOutsideRepos={receivesOutsideRepos}
          onClose={() => setDeleting(false)}
          onDeleted={onClose}
        />
      )}
    </SidePane>
  );
}

function NoSpacePane({
  repos,
  spaces,
  onClose,
}: {
  repos: RepoView[];
  spaces: SpaceView[];
  onClose: () => void;
}): React.ReactElement {
  const { move, busy } = useMoveAndSay(spaces);
  return (
    <SidePane label="Repos in no Space" kind="Repos" onClose={onClose}>
      <PaneBody>
        <PaneTitle>Repos in no Space</PaneTitle>
        <PaneSummary>
          Harbor is on in these repos. They get the learnings meant for every
          Space, and none of one Space&apos;s own. Move one into a Space to give
          it that Space&apos;s learnings.
        </PaneSummary>
        <PaneSection title="Repos">
          <ul className="flex flex-col">
            {repos.map((repo) => (
              <RepoLine
                key={repo.bindingId}
                repo={repo}
                spaces={spaces}
                onMove={move}
                busy={busy}
              />
            ))}
          </ul>
        </PaneSection>
      </PaneBody>
    </SidePane>
  );
}

function OutsideReposPane({
  onClose,
}: {
  onClose: () => void;
}): React.ReactElement {
  return (
    <SidePane label="Work outside a repo" kind="Setting" onClose={onClose}>
      <PaneBody>
        <PaneTitle>Work outside a repo</PaneTitle>
        <PaneSummary>
          Where your agents&apos; work goes when they run in a folder that
          isn&apos;t a git repo with a remote, like a scratch folder or a
          notebook. {OUTSIDE_REPOS_LABEL} are off unless you pick a Space.
        </PaneSummary>
        <div className="-mx-4 mt-3">
          <OutsideReposSection inPane />
        </div>
      </PaneBody>
    </SidePane>
  );
}

// ── The page ──────────────────────────────────────────────────────────────

function SpacesSkeleton(): React.ReactElement {
  return (
    <div role="status">
      <span className="sr-only">Reading your Spaces…</span>
      <SkeletonHead cols={SPACE_COLS} />
      <SkeletonRows cols={SPACE_COLS} rows={3} />
    </div>
  );
}

export default function SpacesPage(): React.ReactElement {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const tree = useKnowledgeTree();
  const bindings = useRepoBindings();
  const outside = useOutsideRepos();
  const listed = useListedProjects();
  const [open, setOpen] = useOpen();
  const [creating, setCreating] = useState(false);
  const close = useCallback((): void => setOpen(null), [setOpen]);

  const repos = useMemo(
    () => repoViews(bindings.data ?? [], listed),
    [bindings.data, listed],
  );
  const spaces = useMemo(
    () => spaceViews(tree.data?.spaces ?? [], repos),
    [tree.data?.spaces, repos],
  );
  const unplaced = useMemo(
    () =>
      repos.filter(
        (repo) =>
          repo.spaceId === null ||
          !spaces.some((space) => space.id === repo.spaceId),
      ),
    [repos, spaces],
  );
  const openSpace = spaces.find((space) => space.id === open) ?? null;
  const loading =
    tree.isLoading ||
    bindings.isLoading ||
    (tree.isPending && !tree.isError) ||
    (bindings.isPending && !bindings.isError);
  const failed =
    (tree.isError && !tree.data) || (bindings.isError && !bindings.data);
  const outsideName =
    outside.data === undefined ? undefined : (outside.data.space?.name ?? null);

  return (
    <HarborPage
      title={TITLE}
      // No count after the title: in a place with tabs it lands after the
      // last tab and reads as that tab's count ("Who gets what 1").
      description={
        // One line under the bar, not two: what a Space is, then, with one
        // Space, why you might add a second.
        spaces.length === 1
          ? `${SPACES_LINE} You have one Space, so every repo shares the same learnings. Add a second when two projects need different ones, like work and a side project.`
          : SPACES_LINE
      }
      actions={
        <Button
          variant="ghost"
          onClick={() => setCreating(true)}
          className={QUIET_BUTTON}
        >
          <Plus aria-hidden className="size-3.5" />
          New space
        </Button>
      }
      fullBleed
      sidePane
    >
      <SidePaneLayout>
        <PageScroll>
          {loading ? (
            <SpacesSkeleton />
          ) : failed ? (
            <div className={cn("pt-8", PAGE_GUTTER)}>
              <LoadError
                what="your Spaces"
                onRetry={() => {
                  void tree.refetch();
                  void bindings.refetch();
                }}
                retrying={tree.isFetching || bindings.isFetching}
              />
            </div>
          ) : spaces.length === 0 ? (
            <EmptyState
              icon={Boxes}
              title="No Spaces yet"
              description="Everything Harbor learns is shared by every repo. Make a Space to keep one project's learnings apart, then bind its repos to it."
              action={
                <Button size="sm" onClick={() => setCreating(true)}>
                  <Plus aria-hidden />
                  New space
                </Button>
              }
            />
          ) : (
            <SpacesList
              spaces={spaces}
              unplaced={unplaced}
              outsideName={outsideName}
              open={open}
              onOpen={setOpen}
            />
          )}
        </PageScroll>
        {openSpace ? (
          <SpacePane
            key={openSpace.id}
            space={openSpace}
            spaces={spaces}
            repos={repos}
            receivesOutsideRepos={outside.data?.spaceId === openSpace.id}
            onClose={close}
          />
        ) : open === OPEN_NO_SPACE && unplaced.length > 0 ? (
          <NoSpacePane repos={unplaced} spaces={spaces} onClose={close} />
        ) : open === OPEN_OUTSIDE ? (
          <OutsideReposPane onClose={close} />
        ) : null}
      </SidePaneLayout>
      <CreateSpaceDialog
        open={creating}
        onOpenChange={setCreating}
        workspaceId={workspaceId}
        existingNames={spaces.map((space) => space.name)}
        onCreated={(space) => setOpen(space.id)}
      />
    </HarborPage>
  );
}
