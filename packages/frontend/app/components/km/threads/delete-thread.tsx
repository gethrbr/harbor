/**
 * The confirm before a thread leaves Harbor's list. Deleting only hides it
 * here: the agent keeps its own chat files, and the dialog says so.
 */
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";

/** What the confirm says about the agent's files. */
export function deleteWords(agent: string): string {
  return `Harbor stops listing it on this computer. ${agent}'s own chat files are not deleted, and the chat carries on there.`;
}

export function DeleteThreadDialog({
  title,
  agent,
  open,
  onOpenChange,
  onDelete,
}: {
  /** The thread's name, as the list shows it. */
  title: string;
  /** The agent's name ("Claude Code"). */
  agent: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDelete: () => void;
}): React.ReactElement {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent className="focus-visible:outline-none">
        <AlertDialogHeader>
          <AlertDialogTitle className="break-words">
            Delete &ldquo;{title}&rdquo; from Harbor?
          </AlertDialogTitle>
          <AlertDialogDescription>{deleteWords(agent)}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button
            variant="destructive"
            onClick={() => {
              onDelete();
              onOpenChange(false);
            }}
          >
            Delete from Harbor
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
