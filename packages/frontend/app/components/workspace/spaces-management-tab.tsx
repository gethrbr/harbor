/**
 * Spaces: the workspace's Space administration (create, rename, delete).
 *
 * The list comes from the knowledge tree's spaces, not from
 * `activeWorkspace.spaces`. The workspace payload only includes spaces the
 * user is in, while the tree lists every space the user may read, so a
 * list built on the store could hide a Space.
 *
 * Copy only: Space is the word; `Space` stays the model, the FK and the API
 * path.
 */
import { useMemo, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { Boxes, Loader2, MoreHorizontal, Pencil, Trash2 } from "lucide-react";

import { LoadError } from "@/components/shared/load-error";
import {
  CreateSpaceDialog,
  SpaceForm,
} from "@/components/spaces/create-space-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useKnowledgeTree } from "@/lib/api/knowledge-tree";
import { useOutsideRepos } from "@/lib/api/outside-repos";
import { useSpaceReach } from "@/lib/api/space-reach";
import { getSpace, useDeleteSpace, useUpdateSpace } from "@/lib/api/spaces";
import { FACTS_NOUN, SPACES_EMPTY_NEXT } from "@/lib/edition-copy";
import { pageRhythm } from "@/lib/page-layout";
import type { Workspace } from "@/lib/types/interfaces";
import { cn } from "@/lib/utils";
import {
  SettingsBlock,
  SettingsSection,
} from "@/routes/app/settings/_components/settings-primitives";

/** One row of the list, assembled from the three reads below. */
interface SpaceRowData {
  id: string;
  name: string;
  icon: string | null;
  /** Sources filed AT this Space - the same set `/knowledge` lists for it. */
  items: number;
  /** ACTIVE rules whose own rung is this Space (never the workspace ones above it). */
  rulesLive: number;
  /** `null` until the reach query resolves. See `reposLabel` for what it counts. */
  repos: number | null;
}

export function SpacesManagementTab({ workspace }: { workspace: Workspace }) {
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<SpaceRowData | null>(null);

  const {
    data: tree,
    isLoading: isTreeLoading,
    isError: isTreeError,
    refetch: refetchTree,
    isFetching: isTreeFetching,
  } = useKnowledgeTree();
  // A failed read shows an error, not "No spaces yet".
  // `!tree` keeps a failed background poll on the rows it had.
  const treeFailed = isTreeError && !tree;
  const { data: reach } = useSpaceReach();
  // What the "Work outside a repo" section above reads; the delete dialog
  // says so when the Space being deleted is the one it names.
  const { data: outsideRepos } = useOutsideRepos();

  const spaces = useMemo(() => tree?.spaces ?? [], [tree?.spaces]);

  const reposById = new Map(reach?.spaces.map((s) => [s.id, s.repos]) ?? []);

  const rows: SpaceRowData[] = spaces.map((space) => ({
    id: space.id,
    name: space.name,
    icon: space.icon,
    items: space.sources.length,
    rulesLive: space.rulesLive,
    repos: reposById.get(space.id) ?? null,
  }));

  return (
    // `pageRhythm.section`: the gap inside a section. The line and the button
    // belong to the list below.
    <div className={cn("flex flex-col", pageRhythm.section)}>
      <div className="flex items-start justify-between gap-4">
        <p className="max-w-xl text-xs text-muted-foreground">
          A Space narrows who a rule reaches and where a document is filed.
          Knowledge with no Space is read by every agent in the workspace.
        </p>
        <Button
          variant="primary"
          className="shrink-0"
          onClick={() => setCreating(true)}
        >
          New space
        </Button>
      </div>
      {/* The line and the New space button above stay tight to this list; they
          are not a section of their own. */}
      <SettingsSection title="Spaces" count={rows.length || undefined}>
        {isTreeLoading && <RowSkeleton />}

        {treeFailed && (
          <LoadError
            bare
            what="your spaces"
            onRetry={() => refetchTree()}
            retrying={isTreeFetching}
          />
        )}

        {!isTreeLoading && !treeFailed && rows.length === 0 && <NoSpaces />}

        {rows.map((row) => (
          <SpaceRow
            key={row.id}
            row={row}
            onEdit={() => setEditingId(row.id)}
            // The only Space stays: a workspace always keeps one.
            onDelete={rows.length > 1 ? () => setDeleting(row) : undefined}
          />
        ))}
      </SettingsSection>
      <CreateSpaceDialog
        open={creating}
        onOpenChange={setCreating}
        workspaceId={workspace.id}
        existingNames={rows.map((row) => row.name)}
      />
      {editingId && (
        <EditSpaceDialog
          // Remounts per Space, so a second Space never opens the previous
          // one's values while its own fetch is in flight.
          key={editingId}
          spaceId={editingId}
          onClose={() => setEditingId(null)}
          existingNames={rows
            .filter((row) => row.id !== editingId)
            .map((row) => row.name)}
        />
      )}

      {deleting && (
        <DeleteSpaceDialog
          space={deleting}
          receivesOutsideRepos={outsideRepos?.spaceId === deleting.id}
          onClose={() => setDeleting(null)}
        />
      )}
    </div>
  );
}

// ── One Space ─────────────────────────────────────────────────────────────

function SpaceRow({
  row,
  onEdit,
  onDelete,
}: {
  row: SpaceRowData;
  onEdit: () => void;
  /** Absent on the workspace's only Space, which can't be deleted. */
  onDelete?: () => void;
}) {
  return (
    <div className="flex items-center gap-4 px-4 py-3 sm:px-5">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-neutral-100 text-base leading-none">
        {row.icon ?? "◆"}
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium text-foreground">
          {row.name}
        </div>
        <div className="mt-0.5 text-xs text-muted-foreground">
          {factsLine(row)}
        </div>
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className="shrink-0"
            aria-label={`${row.name} actions`}
          >
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <DropdownMenuItem onClick={onEdit}>
            <Pencil className="size-3.5" />
            Rename & edit
          </DropdownMenuItem>
          {onDelete && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={onDelete}
                className="text-destructive focus:text-destructive"
              >
                <Trash2 className="size-3.5" />
                Delete space
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * Counts that are not in hand are absent, not zero. `rulesLive` arrives with
 * the row, so it always renders; `repos` is a separate request
 * and their segment is dropped until it resolves, rather than printing a `0`
 * that means "not asked yet".
 */
function factsLine(row: SpaceRowData): string {
  const parts = [`${row.rulesLive} ${row.rulesLive === 1 ? "rule" : "rules"}`];
  if (row.repos !== null) parts.push(reposLabel(row.repos));
  return parts.join(" · ");
}

/**
 * "Reaches", never "has". `SpaceReach.repos` is counted through the scope
 * LADDER, not `binding.spaceId` (`lib/api/space-reach.ts`): an UNBOUND repo
 * resolves to the workspace's single Space and is counted there. Writing
 * *"2 repos"* would read as *two repos are bound to this Space* and promise a
 * smaller blast radius than a rule filed here actually has.
 */
function reposLabel(repos: number): string {
  if (repos === 0) return "reaches no repos";
  return `reaches ${repos} ${repos === 1 ? "repo" : "repos"}`;
}

function NoSpaces() {
  return (
    <SettingsBlock>
      <Empty className="py-8">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Boxes className="size-6" />
          </EmptyMedia>
          <EmptyTitle>No spaces yet</EmptyTitle>
          <EmptyDescription>
            Everything you add lands in the workspace, where every agent reads
            it. {SPACES_EMPTY_NEXT}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    </SettingsBlock>
  );
}

/** Placeholder rows built from the shared `Skeleton`. */
function RowSkeleton() {
  return (
    <div className="flex items-center gap-4 px-4 py-3 sm:px-5">
      <Skeleton className="size-9 shrink-0" />
      <div className="flex flex-1 flex-col gap-2">
        <Skeleton className="h-3 w-32" />
        <Skeleton className="h-2.5 w-48" />
      </div>
    </div>
  );
}

// ── Edit ──────────────────────────────────────────────────────────────────
//
// The form and the create dialog live in `components/spaces/`, shared with Get
// started and `/knowledge`. The edit dialog stays here:
// Settings is the only place a Space is renamed.

/**
 * The edit dialog FETCHES the Space it is editing. The list comes from
 * the knowledge tree, whose space rows carry `id`/`name`/`icon` and no
 * `description` - prefilling from what is on screen would post an empty
 * description over a real one on every rename. The form does not mount until
 * `GET /spaces/:id` answers.
 */
function EditSpaceDialog({
  spaceId,
  onClose,
  existingNames,
}: {
  spaceId: string;
  onClose: () => void;
  existingNames: string[];
}) {
  const { mutate: updateSpace, isPending } = useUpdateSpace();
  const { data: space, isLoading } = useQuery({
    queryKey: ["space", spaceId],
    queryFn: () => getSpace(spaceId),
  });

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (isPending) return;
        if (!next) onClose();
      }}
    >
      <DialogContent className="sm:max-w-[425px]">
        <DialogHeader>
          <DialogTitle>Edit space</DialogTitle>
          <DialogDescription>
            Renaming a Space does not move what is filed in it.
          </DialogDescription>
        </DialogHeader>
        {isLoading && (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Loading this space…
          </div>
        )}

        {!isLoading && !space && (
          <p className="py-6 text-sm text-muted-foreground">
            This space could not be loaded. It may have been deleted.
          </p>
        )}

        {space && (
          <SpaceForm
            defaultValues={{
              name: space.name,
              icon: space.icon ?? "📚",
              description: space.description ?? "",
            }}
            submitLabel="Save changes"
            pendingLabel="Saving…"
            isPending={isPending}
            existingNames={existingNames}
            onSubmit={(values) =>
              updateSpace({ id: space.id, ...values }, { onSuccess: onClose })
            }
            onCancel={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

// ── Delete ────────────────────────────────────────────────────────────────

/**
 * Confirms deleting a Space. The blast-radius list follows the schema's
 * `onDelete` rules: conventions, memories, sources, the Space's people,
 * conversations and staged chunks cascade; repo bindings are set to null.
 *
 * The repo line is shown because it is the usual fear: deleting a Space
 * unbinds repos instead of disconnecting them, and the scope ladder resolves
 * them from there. It does not say "N repos will be unbound" because the count
 * on the row goes through the ladder, and some of those repos were never bound
 * to this Space.
 */
function DeleteSpaceDialog({
  space,
  receivesOutsideRepos,
  onClose,
}: {
  space: SpaceRowData;
  /** Work outside a repo goes here, and deleting the Space turns it off. */
  receivesOutsideRepos: boolean;
  onClose: () => void;
}) {
  const [confirmation, setConfirmation] = useState("");
  const { mutate: deleteSpace, isPending } = useDeleteSpace();
  const canDelete = confirmation.trim() === space.name;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (isPending) return;
        if (!next) onClose();
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Delete “{space.name}”?</DialogTitle>
          <DialogDescription>This cannot be undone.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <div className="rounded-lg bg-muted/50 p-4">
            <p className="mb-2 text-sm font-medium text-foreground">
              This permanently deletes:
            </p>
            {/* A count is a line only when there is something to count. The
                rules count does not speak for memories: `rulesLive` counts
                conventions only, so a Space with zero rules can still hold
                memories. */}
            <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
              {space.rulesLive > 0 && (
                <li>
                  • The {space.rulesLive}{" "}
                  {space.rulesLive === 1 ? "rule" : "rules"} scoped to this
                  Space
                </li>
              )}
              {space.items > 0 && (
                <li>
                  • The {space.items} {space.items === 1 ? "item" : "items"}{" "}
                  filed here
                </li>
              )}
              <li>• Any {FACTS_NOUN} scoped to this Space</li>
            </ul>
            <p className="mt-3 text-xs text-muted-foreground">
              Repos are <span className="font-medium">not</span> disconnected -
              they become unbound and fall back to the workspace. Workspace-wide
              knowledge is untouched: it was never filed here.
            </p>
            {/* The backend deletes the setting with the Space, so Off stays
                "no row" rather than naming a Space that is gone. */}
            {receivesOutsideRepos && (
              <p className="mt-3 text-xs text-muted-foreground">
                Work outside a repo goes to this Space. Deleting it turns that
                off.
              </p>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="delete-space-confirmation" className="text-sm">
              Type <span className="font-medium">{space.name}</span> to confirm
            </Label>
            <Input
              id="delete-space-confirmation"
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
              placeholder={space.name}
              autoComplete="off"
              className="font-mono"
            />
          </div>
        </div>
        <DialogFooter className="gap-2">
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={!canDelete}
            loading={isPending}
            onClick={() => deleteSpace(space.id, { onSuccess: onClose })}
          >
            {isPending ? "Deleting…" : "Delete space"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
