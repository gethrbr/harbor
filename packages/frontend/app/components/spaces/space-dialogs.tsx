/**
 * Rename and delete a Space: the two dialogs the Spaces page opens
 * (`routes/app/km/spaces.tsx`). New space is `create-space-dialog.tsx`.
 *
 * Both call the routes `harbor spaces rename` and `harbor spaces rm` call, so
 * the app and the terminal do the same thing. Delete is a grey button that
 * names the action, as Linear does: never red (decided 2026-12-08).
 */
import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { Loader2, Trash2 } from "lucide-react";

import { SpaceForm } from "@/components/spaces/create-space-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { getSpace, useDeleteSpace, useUpdateSpace } from "@/lib/api/spaces";
import { FACTS_NOUN } from "@/lib/edition-copy";

/** What the delete dialog says a Space holds. */
export interface SpaceToDelete {
  id: string;
  name: string;
  /** Rules filed in this Space. */
  rulesLive: number;
  /** Documents and other items filed here. */
  items: number;
  /** Repos bound to it; they stay on, in no Space. */
  repos: number;
}

/**
 * Rename a Space. It FETCHES the Space first: the list carries no
 * description, and prefilling from it would save an empty one over a real
 * one on every rename. The form mounts once `GET /spaces/:id` answers.
 */
export function EditSpaceDialog({
  spaceId,
  onClose,
  existingNames,
}: {
  spaceId: string;
  onClose: () => void;
  existingNames: string[];
}): React.ReactElement {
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
          <DialogTitle>Rename space</DialogTitle>
          <DialogDescription>
            Renaming a Space does not move what is filed in it, or its repos.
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

/** Whether a Space holds anything a delete would take with it. */
export function spaceIsEmpty(space: SpaceToDelete): boolean {
  return space.rulesLive === 0 && space.items === 0;
}

/**
 * Confirm deleting a Space. An empty one is one click; one that holds rules
 * or documents says what goes with it and asks for its name typed back, as
 * `harbor spaces rm` does. Repos are never disconnected: they stay on, in no
 * Space (the schema sets their Space to null).
 */
export function DeleteSpaceDialog({
  space,
  receivesOutsideRepos,
  onClose,
  onDeleted,
}: {
  space: SpaceToDelete;
  /** Work outside a repo goes here, and deleting the Space turns that off. */
  receivesOutsideRepos: boolean;
  onClose: () => void;
  onDeleted?: () => void;
}): React.ReactElement {
  const [confirmation, setConfirmation] = useState("");
  const { mutate: deleteSpace, isPending } = useDeleteSpace();
  const empty = spaceIsEmpty(space);
  const canDelete = empty || confirmation.trim() === space.name;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (isPending) return;
        if (!next) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Delete “{space.name}”?</DialogTitle>
          <DialogDescription>
            {empty
              ? "Nothing is filed in it, so nothing else is deleted."
              : "This cannot be undone."}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 text-xs text-muted-foreground">
          {!empty && (
            <div className="rounded-lg bg-muted/50 p-3">
              <p className="mb-1.5 text-sm font-medium text-foreground">
                This also deletes:
              </p>
              <ul className="flex flex-col gap-1">
                {space.rulesLive > 0 && (
                  <li>
                    • The {space.rulesLive}{" "}
                    {space.rulesLive === 1 ? "rule" : "rules"} filed in it
                  </li>
                )}
                {space.items > 0 && (
                  <li>
                    • The {space.items} {space.items === 1 ? "item" : "items"}{" "}
                    filed in it
                  </li>
                )}
                <li>• Any {FACTS_NOUN} filed in it</li>
              </ul>
            </div>
          )}
          {space.repos > 0 && (
            <p>
              Its{" "}
              {space.repos === 1 ? "repo stays" : `${space.repos} repos stay`}{" "}
              on, in no Space. Harbor keeps working there.
            </p>
          )}
          {receivesOutsideRepos && (
            <p>
              Work outside a repo goes to this Space. Deleting it turns that
              off.
            </p>
          )}
          {!empty && (
            <div className="flex flex-col gap-2">
              <Label
                htmlFor="delete-space-confirmation"
                className="text-sm text-foreground"
              >
                Type <span className="font-medium">{space.name}</span> to delete
                it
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
          )}
        </div>
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={onClose} disabled={isPending}>
            Keep it
          </Button>
          <Button
            variant="secondary"
            disabled={!canDelete || isPending}
            onClick={() =>
              deleteSpace(space.id, {
                onSuccess: () => {
                  onDeleted?.();
                  onClose();
                },
              })
            }
          >
            {isPending ? (
              <Loader2 className="animate-spin" />
            ) : (
              <Trash2 aria-hidden />
            )}
            {isPending ? "Deleting…" : "Delete space"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
