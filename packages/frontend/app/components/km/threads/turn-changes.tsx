/**
 * The quiet lines under a turn Harbor ran: "3 files changed" that opens what
 * that one turn changed, "Revert to before this turn" that asks inline and
 * shows what would be lost first, and after a revert, "Reverted to before
 * turn 2" with Undo. Data comes from the desktop app's checkpoints
 * (`turn-checkpoints.ts`); a turn run outside Harbor has none and shows nothing.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import {
  type UseQueryResult,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { ChevronRight, FileDiff, RotateCcw, Undo2 } from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { cn } from "@/lib/utils";

import {
  type ChangedFile,
  skipReason,
  splitPath,
  statusWord,
} from "./changes-model";
import { LineCounts } from "./changes-panel";
import { DiffView } from "./diff-view";
import {
  type CheckpointRevert,
  type CheckpointTurn,
  checkpointsBridge,
  filesChanged,
  mergeSessions,
  type ThreadTurnsReply,
  type TurnDiffReply,
} from "./turn-checkpoints";
import { CHANGES_KEY } from "./use-thread-changes";

export const TURNS_KEY = ["km", "threads", "turns"] as const;

const EMPTY: { turns: CheckpointTurn[]; reverts: CheckpointRevert[] } = {
  turns: [],
  reverts: [],
};

/**
 * The turns Harbor ran in this chat, in every agent session it moved through
 * (`threadIds`), read when the chat opens and again when a run in it ends.
 * Empty where the app cannot keep checkpoints.
 */
export function useTurnCheckpoints(
  threadIds: readonly string[],
  cwd: string | null,
  running: boolean,
): {
  data: { turns: CheckpointTurn[]; reverts: CheckpointRevert[] } | undefined;
} {
  const enabled = Boolean(cwd && checkpointsBridge()?.threadTurns);
  // Stable, so the merged turns stay the same object until a read changes them.
  const combine = useCallback(
    (
      results: readonly {
        data?: typeof EMPTY;
        refetch: () => Promise<unknown>;
      }[],
    ) => ({
      data: results.some((result) => result.data !== undefined)
        ? mergeSessions(
            threadIds.map((threadId, index) => ({
              threadId,
              ...(results[index]?.data ?? EMPTY),
            })),
          )
        : undefined,
      refetch: (): void => {
        for (const result of results) void result.refetch();
      },
    }),
    [threadIds],
  );
  const { data, refetch } = useQueries({
    queries: threadIds.map((threadId) => ({
      queryKey: [...TURNS_KEY, threadId, cwd],
      queryFn: async (): Promise<typeof EMPTY> => {
        const read = checkpointsBridge()?.threadTurns;
        if (!read || !cwd) return EMPTY;
        const reply: ThreadTurnsReply = await read({ threadId, cwd });
        if (!reply.ok) throw new Error(reply.error);
        return { turns: reply.turns, reverts: reply.reverts };
      },
      enabled,
      staleTime: 2_000,
      retry: false,
    })),
    combine,
  });
  const again = useRef(refetch);
  again.current = refetch;
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) again.current();
    wasRunning.current = running;
  }, [running]);
  return { data };
}

const QUIET_BUTTON = cn(
  "inline-flex h-6 items-center gap-1.5 rounded-md px-1.5 text-xs text-text-tertiary transition-colors duration-press hover:bg-accent hover:text-text-primary disabled:pointer-events-none disabled:opacity-50",
  KM_FOCUS,
);

/** One file of a turn's diff: its row, and its diff when open. */
function TurnFile({
  file,
  chatId,
}: {
  file: ChangedFile;
  /** The chat whose comments the diff shows and takes; absent, no comments. */
  chatId?: string;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const { folder, name } = splitPath(file.path);
  const reason = skipReason(file);
  return (
    <div className="border-b border-border last:border-b-0">
      <button
        type="button"
        aria-expanded={open}
        title={`${statusWord(file)}: ${file.path}`}
        onClick={() => setOpen((now) => !now)}
        className={cn(
          "flex h-7 w-full items-center gap-2 px-2.5 text-left text-xs transition-colors duration-press hover:bg-text-primary/[0.04]",
          KM_FOCUS,
        )}
      >
        <ChevronRight
          aria-hidden
          className={cn(
            "size-3 flex-none text-text-tertiary transition-transform duration-press",
            open && "rotate-90",
          )}
        />
        <span className="sr-only">{statusWord(file)}:</span>
        <span className="flex min-w-0 flex-1 items-baseline">
          {folder && (
            <span className="min-w-0 shrink truncate text-text-tertiary">
              {folder}
            </span>
          )}
          <span
            className={cn(
              "max-w-full flex-none truncate",
              file.status === "deleted"
                ? "text-text-secondary line-through decoration-text-tertiary/60"
                : "text-text-primary",
            )}
          >
            {name}
          </span>
        </span>
        <LineCounts additions={file.additions} deletions={file.deletions} />
      </button>
      {open &&
        (reason ? (
          <p className="px-3 py-2 text-xs text-text-tertiary">{reason}</p>
        ) : (
          file.patch && (
            <DiffView
              patch={file.patch}
              cut={file.cut}
              comments={chatId ? { chatId, path: file.path } : undefined}
            />
          )
        ))}
    </div>
  );
}

/** A list of files with diffs, or why it cannot be shown. */
function FileBox({
  query,
  empty,
  chatId,
}: {
  query: UseQueryResult<TurnDiffReply>;
  empty: string;
  /** The chat whose comments the diffs show and take; absent, no comments. */
  chatId?: string;
}): React.ReactElement {
  if (query.isPending) {
    return <p className="px-3 py-2 text-xs text-text-tertiary">Reading…</p>;
  }
  const reply = query.data;
  if (query.isError || !reply || !reply.ok) {
    const error =
      reply && !reply.ok
        ? reply.error
        : query.error instanceof Error
          ? query.error.message
          : "Harbor could not read this turn.";
    return <p className="px-3 py-2 text-xs text-status-danger">{error}</p>;
  }
  if (reply.files.length === 0) {
    return <p className="px-3 py-2 text-xs text-text-tertiary">{empty}</p>;
  }
  return (
    <div className="max-h-[28rem] overflow-y-auto">
      {reply.files.map((file) => (
        <TurnFile
          key={`${file.oldPath ?? ""}>${file.path}`}
          file={file}
          chatId={chatId}
        />
      ))}
      {reply.truncated && (
        <p className="border-t border-border px-3 py-2 text-xs text-text-tertiary">
          Some changes are left out: they are over the 200 KB Harbor shows.
        </p>
      )}
    </div>
  );
}

/** Messages a revert or an Undo ends with, when files could not be written. */
function failedNote(
  failed: readonly { path: string; reason: string }[],
): string {
  if (failed.length === 0) return "";
  const first = failed[0];
  const more = failed.length > 1 ? ` and ${failed.length - 1} more` : "";
  return `${first.path}${more} could not be written back: ${first.reason}`;
}

/**
 * Under a finished turn Harbor ran: what it changed, and the way back to
 * before it. Shows nothing for a turn that changed no files.
 */
export function TurnChanges({
  threadId,
  cwd,
  checkpoint,
  chatTurn,
  busy,
  chatId,
}: {
  threadId: string;
  cwd: string;
  checkpoint: CheckpointTurn;
  /** The turn's number in the chat, as the revert line says it. */
  chatTurn: number;
  /** The agent is answering in this chat: nothing can be reverted now. */
  busy: boolean;
  /** The chat (not the agent session) whose diff comments the files take; absent, none. */
  chatId?: string;
}): React.ReactElement | null {
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const client = useQueryClient();
  const turn = checkpoint.turn;
  const diff = useQuery({
    queryKey: [...TURNS_KEY, threadId, cwd, "diff", turn],
    queryFn: async (): Promise<TurnDiffReply> => {
      const read = checkpointsBridge()?.threadTurnDiff;
      if (!read) throw new Error("This copy of the app cannot read a turn.");
      return read({ threadId, cwd, turn });
    },
    enabled: open,
    staleTime: Infinity,
    retry: false,
  });
  const preview = useQuery({
    queryKey: [...TURNS_KEY, threadId, cwd, "preview", turn],
    queryFn: async (): Promise<TurnDiffReply> => {
      const read = checkpointsBridge()?.threadRevertPreview;
      if (!read) throw new Error("This copy of the app cannot revert.");
      return read({ threadId, cwd, turn });
    },
    enabled: asking,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const revert = useMutation({
    mutationFn: async () => {
      const run = checkpointsBridge()?.threadRevert;
      if (!run) throw new Error("This copy of the app cannot revert.");
      const reply = await run({ threadId, cwd, turn });
      if (!reply.ok) throw new Error(reply.error);
      return reply;
    },
    onSuccess: (reply) => {
      setAsking(false);
      setNote(failedNote(reply.failed) || null);
      void client.invalidateQueries({ queryKey: [...TURNS_KEY, threadId] });
      void client.invalidateQueries({ queryKey: CHANGES_KEY });
    },
  });

  if (checkpoint.files === 0) return null;
  const canRevert = Boolean(checkpointsBridge()?.threadRevert);
  const lost = preview.data?.ok ? preview.data.files.length : 0;

  return (
    <div className="mt-1 px-1" data-turn={turn}>
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((now) => !now)}
          className={cn(QUIET_BUTTON, "-ml-1.5")}
        >
          <FileDiff aria-hidden strokeWidth={1.75} className="size-3.5" />
          {filesChanged(checkpoint.files)}
          <LineCounts
            additions={checkpoint.additions}
            deletions={checkpoint.deletions}
          />
        </button>
        {canRevert && !asking && (
          <button
            type="button"
            disabled={busy || revert.isPending}
            title={
              busy
                ? "The agent is still answering. Stop it first."
                : "Put the files back as they were before this turn"
            }
            onClick={() => {
              revert.reset();
              setNote(null);
              setAsking(true);
            }}
            className={QUIET_BUTTON}
          >
            <RotateCcw aria-hidden strokeWidth={1.75} className="size-3.5" />
            Revert to before this turn
          </button>
        )}
      </div>

      {open && (
        <div className="mt-1.5 overflow-hidden rounded-lg border border-border">
          <FileBox
            query={diff}
            empty="This turn changed no files."
            chatId={chatId}
          />
        </div>
      )}

      {asking && (
        <div
          role="group"
          aria-label={`Revert to before turn ${chatTurn}`}
          className="mt-1.5 overflow-hidden rounded-lg border border-border"
        >
          <div className="px-3 pb-2 pt-2.5">
            <p className="text-xs font-medium text-text-primary">
              Revert to before turn {chatTurn}?
            </p>
            <p className="mt-0.5 text-xs leading-5 text-text-tertiary">
              The files the agent changed from this turn on go back to how they
              were before it. Files it made are removed. Your other files stay
              as they are, and Undo brings this back. What would be lost:
            </p>
          </div>
          <div className="border-t border-border">
            <FileBox
              query={preview}
              empty="Nothing: these files are already as they were before this turn."
            />
          </div>
          {revert.isError && (
            <p className="border-t border-border px-3 py-2 text-xs text-status-danger">
              {revert.error instanceof Error
                ? revert.error.message
                : "Harbor could not revert."}
            </p>
          )}
          <div className="flex items-center justify-end gap-1 border-t border-border px-2 py-1.5">
            <button
              type="button"
              onClick={() => setAsking(false)}
              className={QUIET_BUTTON}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={
                busy || revert.isPending || !preview.data?.ok || lost === 0
              }
              onClick={() => revert.mutate()}
              className={cn(
                QUIET_BUTTON,
                "text-status-danger hover:bg-status-danger/10 hover:text-status-danger",
              )}
            >
              {revert.isPending
                ? "Reverting…"
                : `Revert ${lost} ${lost === 1 ? "file" : "files"}`}
            </button>
          </div>
        </div>
      )}
      {note && <p className="mt-1 text-xs text-status-warning">{note}</p>}
    </div>
  );
}

/** A revert that happened in this chat, with Undo while it is kept. */
export function RevertedLine({
  threadId,
  cwd,
  revert,
  chatTurn,
  busy,
}: {
  threadId: string;
  cwd: string;
  revert: CheckpointRevert;
  chatTurn: number | null;
  busy: boolean;
}): React.ReactElement {
  const client = useQueryClient();
  const [note, setNote] = useState<string | null>(null);
  const undo = useMutation({
    mutationFn: async () => {
      const run = checkpointsBridge()?.threadUndoRevert;
      if (!run) throw new Error("This copy of the app cannot undo.");
      const reply = await run({ threadId, cwd, revertId: revert.id });
      if (!reply.ok) throw new Error(reply.error);
      return reply;
    },
    onSuccess: (reply) => {
      setNote(failedNote(reply.failed) || null);
      void client.invalidateQueries({ queryKey: [...TURNS_KEY, threadId] });
      void client.invalidateQueries({ queryKey: CHANGES_KEY });
    },
  });
  return (
    <div className="mt-1 px-1" data-revert={revert.id}>
      <div className="flex items-center gap-1 text-xs text-text-tertiary">
        <RotateCcw aria-hidden strokeWidth={1.75} className="size-3.5" />
        <span>
          {chatTurn === null
            ? "Reverted to before an earlier turn"
            : `Reverted to before turn ${chatTurn}`}
          {` (${filesChanged(revert.files).replace(" changed", "")})`}
        </span>
        <button
          type="button"
          disabled={busy || undo.isPending}
          onClick={() => undo.mutate()}
          title={
            busy ? "The agent is still answering. Stop it first." : undefined
          }
          className={QUIET_BUTTON}
        >
          <Undo2 aria-hidden strokeWidth={1.75} className="size-3.5" />
          {undo.isPending ? "Undoing…" : "Undo"}
        </button>
      </div>
      {undo.isError && (
        <p className="mt-1 text-xs text-status-danger">
          {undo.error instanceof Error
            ? undo.error.message
            : "Harbor could not undo."}
        </p>
      )}
      {note && <p className="mt-1 text-xs text-status-warning">{note}</p>}
    </div>
  );
}
