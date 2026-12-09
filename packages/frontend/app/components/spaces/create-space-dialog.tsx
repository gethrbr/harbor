/**
 * Creating a Space, and the form a Space is named in.
 *
 * Settings and Get started both use it, and Settings' edit dialog keeps using
 * `SpaceForm`.
 * its edit dialog keeps using `SpaceForm`.
 *
 * Copy only: Space is the word, `Space` stays the model, the FK and the
 * API path.
 */
import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2 } from "lucide-react";
import { useForm } from "react-hook-form";
import * as z from "zod";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmojiSelector } from "@/components/ui/emoji-selector";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useCreateSpace } from "@/lib/api/spaces";
import { FACTS_NOUN } from "@/lib/edition-copy";
import type { Space } from "@/lib/types/interfaces";

export const spaceFormSchema = z.object({
  name: z.string().min(1, "Name your Space.").max(100, "100 characters max."),
  icon: z.string(),
  description: z.string().max(500, "500 characters max.").optional(),
});

export type SpaceFormValues = z.infer<typeof spaceFormSchema>;

/**
 * ONE form for both verbs, create here and rename in Settings. The surface
 * this replaced had two (a create dialog in `components/space/` and a rename
 * form under `routes/app/space/settings/`), which is how the create path grew
 * a duplicate-name check that the rename path never had.
 */
export function SpaceForm({
  defaultValues,
  submitLabel,
  pendingLabel,
  isPending,
  existingNames,
  onSubmit,
  onCancel,
}: {
  defaultValues: SpaceFormValues;
  submitLabel: string;
  pendingLabel: string;
  isPending: boolean;
  existingNames: string[];
  onSubmit: (values: SpaceFormValues) => void;
  onCancel: () => void;
}) {
  const form = useForm<SpaceFormValues>({
    resolver: zodResolver(spaceFormSchema),
    // Judged when the field is left, then on every change, like the other
    // settings forms; never on the first keystroke.
    mode: "onTouched",
    defaultValues,
  });

  const handleSubmit = (values: SpaceFormValues) => {
    const taken = existingNames.some(
      (name) => name.toLowerCase() === values.name.trim().toLowerCase(),
    );
    if (taken) {
      form.setError("name", {
        type: "manual",
        message: "A space with this name already exists in the workspace.",
      });
      return;
    }
    onSubmit({ ...values, name: values.name.trim() });
  };

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(handleSubmit)} className="space-y-4">
        <div className="flex flex-col gap-3">
          {/* Names the icon and name pair, so it sits outside any one
              FormField; stock FormLabel throws there. */}
          <Label>Name</Label>
          <div className="flex items-start gap-2">
            <FormField
              control={form.control}
              name="icon"
              render={({ field }) => (
                <FormItem className="flex-shrink-0">
                  <FormLabel className="sr-only">Icon</FormLabel>
                  <FormControl>
                    <EmojiSelector
                      value={field.value}
                      onChange={field.onChange}
                    />
                  </FormControl>
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="name"
              render={({ field }) => (
                <FormItem className="flex-grow space-y-0">
                  <FormControl>
                    <Input
                      placeholder="Engineering"
                      disabled={isPending}
                      {...field}
                    />
                  </FormControl>
                </FormItem>
              )}
            />
          </div>
          {form.formState.errors.name && (
            <p className="text-sm font-medium text-destructive">
              {form.formState.errors.name.message}
            </p>
          )}
        </div>
        <FormField
          control={form.control}
          name="description"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Description</FormLabel>
              <FormControl>
                <Textarea
                  placeholder="What belongs in this Space?"
                  className="min-h-[80px] resize-none"
                  disabled={isPending}
                  {...field}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <DialogFooter>
          <Button
            type="button"
            variant="secondary"
            disabled={isPending}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button type="submit" variant="default" disabled={isPending}>
            {isPending && <Loader2 className="animate-spin" />}
            {isPending ? pendingLabel : submitLabel}
          </Button>
        </DialogFooter>
      </form>
    </Form>
  );
}

/**
 * The one "New space" dialog: Settings, Spaces, the Spaces step of Get
 * started, and `/knowledge`'s Space menu all open this (so
 * creating a Space is never Settings-only).
 *
 * Offer it only when `space.manage` is allowed, the action
 * `POST /workspaces/:id/spaces` asks; otherwise the server answers 403.
 */
export function CreateSpaceDialog({
  open,
  onOpenChange,
  workspaceId,
  existingNames,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string;
  existingNames: string[];
  /** After the Space exists, with the server's row. */
  onCreated?: (space: Space) => void;
}) {
  const { mutate: createSpace, isPending } = useCreateSpace();

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (isPending && !next) return;
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-[425px]">
        <DialogHeader>
          <DialogTitle>New space</DialogTitle>
          <DialogDescription>
            Rules and {FACTS_NOUN} filed here reach only the repos and people
            this Space covers.
          </DialogDescription>
        </DialogHeader>
        {/* Remounted per open so a cancelled draft never reappears. */}
        {open && (
          <SpaceForm
            key="create"
            defaultValues={{ name: "", icon: "📚", description: "" }}
            submitLabel="Create space"
            pendingLabel="Creating…"
            isPending={isPending}
            existingNames={existingNames}
            onSubmit={(values) =>
              createSpace(
                { ...values, workspaceId },
                {
                  onSuccess: (space) => {
                    onOpenChange(false);
                    onCreated?.(space);
                  },
                },
              )
            }
            onCancel={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
