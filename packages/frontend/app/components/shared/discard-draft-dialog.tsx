import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

export interface DiscardDraftDialogProps {
  open: boolean;
  onKeepEditing: () => void;
  onDiscard: () => void;
}

/**
 * The question a form asks before a dismissal throws away what was typed in it.
 * Driven by `useDiscardGuard`, which decides when to ask; spread its
 * `confirmProps` here.
 *
 * Render it INSIDE the guarded `DialogContent` / `SheetContent`. It portals
 * to `<body>` either way, but Radix treats a pointer-down in its own React
 * subtree as inside the parent layer, so clicking a button here can never read
 * as an outside click on the form underneath.
 *
 * "Keep editing" is the `AlertDialogCancel`, which Radix focuses on open, so
 * Enter or a second Escape returns to the draft. Losing work takes a click on
 * the red button, never a reflex.
 */
export function DiscardDraftDialog({
  open,
  onKeepEditing,
  onDiscard,
}: DiscardDraftDialogProps) {
  return (
    <AlertDialog
      open={open}
      // Escape and Cancel both arrive here as a close. So does Discard, after
      // its own handler, which is harmless: it has already stopped asking.
      onOpenChange={(next) => {
        if (!next) onKeepEditing();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Discard this draft?</AlertDialogTitle>
          <AlertDialogDescription>
            What you typed here hasn&rsquo;t been saved. Discarding it
            can&rsquo;t be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep editing</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onDiscard}>
            Discard
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
