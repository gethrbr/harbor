/**
 * One toast for an archive, with its Undo.
 *
 * One gesture on `/knowledge` can fan out to three hooks (rules, memories,
 * documents). Those hooks take `{ quiet: true }` and the caller toasts once
 * here after every write has landed.
 *
 * Undo restores each item exactly: a draft as a draft, with its original
 * `lastReviewedAt`. A plain restore to ACTIVE stamps the review date
 * server-side (`restoreReviewStamp`), which would count as a review. So it is
 * one PATCH per item, never `bulk-status`, which cannot carry the date.
 */
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { FACTS_NOUN, FACT_LABEL } from "@/lib/edition-copy";

import { invalidateRuleCaches, updateConvention } from "./conventions";
import { toastApiError } from "./error-toast";
import { updateFact } from "./facts";
import { useWorkspaceStore } from "../../stores/workspaces";

/**
 * For a hook whose caller says its own success toast, so a gesture across
 * several hooks is one sentence. Failures still toast from the hook.
 */
export interface QuietOption {
  quiet?: boolean;
}

export interface ArchivedItem {
  kind: "rule" | "memory" | "document";
  id: string;
  /**
   * Its status before the archive, which is what Undo puts back. ARCHIVED is
   * a row the gesture found already archived: counted, and left as it is.
   */
  status: "ACTIVE" | "DRAFT" | "ARCHIVED";
  /** Its review date before the archive, so an Undo is not a review. */
  lastReviewedAt: string | null;
}

/** As long as the Review and Notifications undo windows. */
const UNDO_WINDOW_MS = 10_000;

const NOUNS: Record<ArchivedItem["kind"], { one: string; many: string }> = {
  rule: { one: "Rule", many: "rules" },
  memory: { one: FACT_LABEL, many: FACTS_NOUN },
  document: { one: "Document", many: "documents" },
};

/**
 * "Rule archived", "3 rules archived", and "3 items archived" for a mix.
 * `verb` is the past tense the gesture took ("archived", "activated").
 */
export function kindsSentence(
  kinds: readonly ArchivedItem["kind"][],
  verb: string,
): string {
  const [first] = kinds;
  if (kinds.length === 1) return `${NOUNS[first].one} ${verb}`;
  const noun = kinds.every((kind) => kind === first)
    ? NOUNS[first].many
    : "items";
  return `${kinds.length} ${noun} ${verb}`;
}

function restore(workspaceId: string, item: ArchivedItem): Promise<unknown> {
  if (item.status === "ARCHIVED") return Promise.resolve();
  const data = { status: item.status, lastReviewedAt: item.lastReviewedAt };
  switch (item.kind) {
    case "rule":
      return updateConvention(workspaceId, item.id, data);
    case "memory":
      return updateFact(workspaceId, item.id, data);
    case "document":
      // Never reached: a batch holding a document offers no Undo.
      return Promise.resolve();
  }
}

/**
 * Say an archive that has landed, with an Undo.
 *
 * A document gets no Undo: archiving one pauses it AND archives every rule
 * read from it, and nothing on the API puts those back as they were. A batch
 * holding one says the sentence alone rather than offer an Undo that would
 * leave the document behind.
 */
export function useArchiveUndo(): (items: readonly ArchivedItem[]) => void {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  // Every list an archived item can come back to, `/review`'s queues too.
  const refresh = (): void => {
    invalidateRuleCaches(queryClient, workspaceId);
    for (const key of ["facts", "fact-stats", "context-queues"]) {
      queryClient.invalidateQueries({ queryKey: [key, workspaceId] });
    }
  };

  const undo = (items: readonly ArchivedItem[]): void => {
    Promise.all(items.map((item) => restore(workspaceId, item)))
      .catch((error: unknown) => {
        const them = items.length === 1 ? "it" : "them";
        toastApiError(
          `Could not undo the archive. Activate ${them} from Knowledge instead.`,
          error,
          "undo archive",
        );
      })
      .finally(refresh);
  };

  return (items) => {
    if (items.length === 0) return;
    const undoable = items.every((item) => item.kind !== "document");
    toast(
      kindsSentence(
        items.map((item) => item.kind),
        "archived",
      ),
      {
        duration: UNDO_WINDOW_MS,
        action: undoable
          ? { label: "Undo", onClick: () => undo(items) }
          : undefined,
      },
    );
  };
}
