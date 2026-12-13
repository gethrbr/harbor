/**
 * "Save as how-to": a person writes down the steps of a job that repeats, so
 * every agent can open them the next time it comes up. Opened from a chat
 * (your message, or an agent's reply, with its words filled in) and from
 * Knowledge's New how-to (empty). A person's how-to is live as soon as it is
 * saved, as a rule a person writes is.
 *
 * The drawer is Knowledge's own chrome (`drawer-chrome.tsx`), so it reads as
 * the same family as Write a rule.
 */
import { useId, useState } from "react";

import { useNavigate } from "react-router";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { describeApiError } from "@/lib/api/error-message";
import {
  HOW_TO_LIMITS,
  type SavedHowTo,
  useSaveHowTo,
} from "@/lib/api/how-tos";
import { howToPath } from "@/lib/constants/routes";
import { cn } from "@/lib/utils";
import {
  DrawerBody,
  DrawerFooter,
  DrawerHeader,
  KNOWLEDGE_DRAWER_PANEL,
} from "@/routes/app/context/_kb/drawer-chrome";

import type { HowToDraft } from "./how-to-draft";

/** Where the how-to goes: a Space named, or the chat's repo for Harbor to place. */
export interface HowToPlace {
  spaceId?: string | null;
  originUrl?: string | null;
}

type Field = keyof HowToDraft;

/** What a field still needs before it can be saved, or null when it is fine. */
export function howToFieldProblem(field: Field, value: string): string | null {
  const { min, max } = HOW_TO_LIMITS[field];
  const length = value.trim().length;
  if (length > max) return `At most ${max.toLocaleString()} characters.`;
  if (length < min) return `At least ${min} characters.`;
  return null;
}

/** The toast after a save, with a way to the page. */
function savedToast(saved: SavedHowTo, open: (id: string) => void): void {
  const description = saved.unchanged
    ? "It already said exactly this, so nothing changed."
    : saved.created
      ? "Every agent can open it now."
      : `Updated to version ${saved.version}. Every agent gets this version now.`;
  toast.success(saved.unchanged ? "How-to unchanged" : "How-to saved", {
    description,
    action: { label: "Open", onClick: () => open(saved.id) },
  });
}

const PLACEHOLDER: HowToDraft = {
  title: "Release the CLI to npm",
  whenToUse: "When a new CLI version is ready to ship",
  body: "1. Bump the version in packages/cli/package.json.\n2. Run npm publish from packages/cli.\n3. Check the new version on npmjs.com.",
};

function HowToForm({
  draft,
  place,
  onSaved,
  onClose,
}: {
  draft: HowToDraft;
  place: HowToPlace;
  onSaved?: (saved: SavedHowTo) => void;
  onClose: () => void;
}): React.ReactElement {
  const [values, setValues] = useState<HowToDraft>(draft);
  const [failure, setFailure] = useState<string | null>(null);
  const save = useSaveHowTo();
  const navigate = useNavigate();
  const ids = useId();
  const problems: Record<Field, string | null> = {
    title: howToFieldProblem("title", values.title),
    whenToUse: howToFieldProblem("whenToUse", values.whenToUse),
    body: howToFieldProblem("body", values.body),
  };
  const ready = !problems.title && !problems.whenToUse && !problems.body;

  const set = (field: Field) => (value: string) => {
    setFailure(null);
    setValues((current) => ({ ...current, [field]: value }));
  };

  const submit = (event: React.FormEvent): void => {
    event.preventDefault();
    if (!ready || save.isPending) return;
    save.mutate(
      {
        title: values.title.trim(),
        whenToUse: values.whenToUse.trim(),
        body: values.body.trim(),
        ...(place.spaceId ? { spaceId: place.spaceId } : {}),
        ...(place.originUrl ? { originUrl: place.originUrl } : {}),
      },
      {
        onSuccess: (saved) => {
          savedToast(saved, (id) => navigate(howToPath(id)));
          onSaved?.(saved);
          onClose();
        },
        onError: (error) => setFailure(describeApiError(error, "save how-to")),
      },
    );
  };

  /** A field's hint: what it still needs once something is typed, else its count. */
  const hint = (field: Field): React.ReactElement => {
    const problem = values[field].trim() === "" ? null : problems[field];
    return (
      <p
        id={`${ids}-${field}-hint`}
        className={cn(
          "text-xs tabular-nums",
          problem ? "text-status-warning" : "text-text-tertiary",
        )}
      >
        {problem ??
          `${values[field].trim().length.toLocaleString()} / ${HOW_TO_LIMITS[field].max.toLocaleString()}`}
      </p>
    );
  };

  return (
    <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
      <DrawerHeader
        kind="HOW_TO"
        title="Save as how-to"
        subtitle="The steps for a job that repeats. Every agent can open them the next time it comes up."
      />
      <SheetDescription className="sr-only">
        A title, when to use it, and the numbered steps. It is live as soon as
        you save it.
      </SheetDescription>
      <DrawerBody>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${ids}-title`} className="text-xs">
            Title
          </Label>
          <Input
            id={`${ids}-title`}
            dir="auto"
            value={values.title}
            maxLength={HOW_TO_LIMITS.title.max + 40}
            placeholder={PLACEHOLDER.title}
            aria-describedby={`${ids}-title-hint`}
            onChange={(event) => set("title")(event.target.value)}
          />
          {hint("title")}
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${ids}-when`} className="text-xs">
            When to use it
          </Label>
          <Input
            id={`${ids}-when`}
            dir="auto"
            value={values.whenToUse}
            placeholder={PLACEHOLDER.whenToUse}
            aria-describedby={`${ids}-whenToUse-hint`}
            onChange={(event) => set("whenToUse")(event.target.value)}
          />
          {hint("whenToUse")}
        </div>
        <div className="flex min-h-0 flex-col gap-1.5">
          <Label htmlFor={`${ids}-body`} className="text-xs">
            Steps
          </Label>
          <Textarea
            id={`${ids}-body`}
            dir="auto"
            rows={12}
            value={values.body}
            placeholder={PLACEHOLDER.body}
            aria-describedby={`${ids}-body-hint`}
            onChange={(event) => set("body")(event.target.value)}
            className="min-h-48 resize-y font-mono text-xs leading-5"
          />
          {hint("body")}
        </div>
        {failure && (
          <p
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs leading-5 text-text-primary"
          >
            The how-to was not saved. {failure}
          </p>
        )}
      </DrawerBody>
      <DrawerFooter>
        <p className="text-xs text-text-tertiary">
          Live as soon as you save it.
        </p>
        <div className="flex items-center gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={!ready || save.isPending}>
            {save.isPending ? "Saving..." : "Save how-to"}
          </Button>
        </div>
      </DrawerFooter>
    </form>
  );
}

/**
 * The drawer. Open while `draft` is set; each open starts from that draft,
 * since the form mounts with the drawer's content.
 */
export function SaveHowToSheet({
  draft,
  place,
  onClose,
  onSaved,
}: {
  /** The words to start from; null keeps it closed. */
  draft: HowToDraft | null;
  place: HowToPlace;
  onClose: () => void;
  onSaved?: (saved: SavedHowTo) => void;
}): React.ReactElement {
  return (
    <Sheet
      open={draft !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent side="right" className={KNOWLEDGE_DRAWER_PANEL}>
        {draft && (
          <HowToForm
            draft={draft}
            place={place}
            onSaved={onSaved}
            onClose={onClose}
          />
        )}
      </SheetContent>
    </Sheet>
  );
}
