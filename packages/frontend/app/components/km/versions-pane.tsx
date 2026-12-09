/**
 * Putting an agent's file back as it was (`harbor restore`), in the side pane
 * every page opens (`side-pane.tsx`). Harbor keeps each file whole before any
 * change it makes, so a file a bug emptied, or one edited since, can still go
 * back. What a file holds now is kept too, so a restore can be taken back.
 *
 * - `ChangeVersionsPane`: the files one History change wrote, as they were
 *   just before it, put back together.
 * - `FileVersionsPane`: every kept version of one file, each put back alone.
 */
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import {
  useFileVersions,
  useRestoreVersions,
  versionSize,
  type KeptVersion,
  type RestoreReply,
} from "./file-versions";
import { dayLabel, timeLabel } from "./model";
import {
  PANE_ACTION,
  PaneBody,
  PaneFooter,
  PaneSection,
  PaneSummary,
  PaneTitle,
} from "./pane-frame";
import { homePath } from "./paths";
import { SidePane } from "./side-pane";

/** "Today 10:42", "Mon 9 Dec 18:03". */
function whenKept(at: string): string {
  return `${dayLabel(at, new Date())} ${timeLabel(at)}`;
}

/** Say how a restore ended. A Cancel says nothing: the person chose it. */
function announce(reply: RestoreReply): void {
  if (reply.ok) {
    const n = reply.restored.length;
    const edited = reply.restored.some((file) => file.changedSince);
    toast.success(
      `Restored ${n === 1 ? "the file" : `${n} files`}.${edited ? " An edit made since was kept as a version too." : ""} What ${n === 1 ? "it" : "they"} held before is kept, so you can take this back.`,
    );
    return;
  }
  if ("cancelled" in reply) return;
  toast.error(reply.error);
}

/** One kept version as a row: where, how big, and whether the file holds it now. */
function VersionRow({
  version,
  showPath,
  action,
}: {
  version: KeptVersion;
  showPath: boolean;
  action?: React.ReactNode;
}): React.ReactElement {
  return (
    <li className="flex min-h-10 items-center gap-3 border-b-[0.5px] border-border py-1.5 last:border-b-0">
      <span className="min-w-0 flex-1">
        <span
          className="block truncate text-xs text-text-primary"
          title={version.path}
        >
          {showPath ? homePath(version.path) : whenKept(version.at)}
        </span>
        <span className="block truncate text-xs text-text-tertiary">
          {showPath
            ? `${versionSize(version)}, kept ${whenKept(version.at)}`
            : `${versionSize(version)}, ${version.reason}`}
        </span>
      </span>
      {version.current ? (
        <Badge
          variant="outline"
          className="flex-none border-border font-normal text-text-tertiary"
        >
          Now
        </Badge>
      ) : (
        action
      )}
    </li>
  );
}

/** The files one History change wrote, as they were just before it. */
export function ChangeVersionsPane({
  historyId,
  summary,
  onClose,
}: {
  historyId: string;
  /** The change, in History's words. */
  summary: string;
  onClose: () => void;
}): React.ReactElement {
  const versions = useFileVersions({ historyId });
  const restore = useRestoreVersions();
  const kept = versions.data ?? [];
  const toPutBack = kept.filter((version) => !version.current);

  const run = (): void => {
    restore.mutate(
      { ids: toPutBack.map((version) => version.id), historyId },
      { onSuccess: announce, onError: (err) => toast.error(err.message) },
    );
  };

  return (
    <SidePane label={`Restore: ${summary}`} kind="Restore" onClose={onClose}>
      <PaneBody>
        <PaneTitle>{summary}</PaneTitle>
        <PaneSummary>
          What Harbor kept just before this change. Restoring puts each file
          back as it was then, even if it changed since. What each file holds
          now is kept too, so you can take it back.
        </PaneSummary>
        <PaneSection
          title="Files"
          aside={
            kept.length > 0 ? (
              <span className="text-xs text-text-tertiary">{kept.length}</span>
            ) : undefined
          }
        >
          {versions.isPending && (
            <p className="text-xs text-text-tertiary">
              Reading what Harbor kept…
            </p>
          )}
          {versions.isError && (
            <p className="text-xs text-text-secondary">
              {versions.error.message}
            </p>
          )}
          {versions.isSuccess && kept.length === 0 && (
            <p className="text-xs leading-relaxed text-text-secondary">
              Harbor made this change before it kept copies of files, so it has
              none for it. Undo may still take it back.
            </p>
          )}
          {kept.length > 0 && (
            <ul>
              {kept.map((version) => (
                <VersionRow key={version.id} version={version} showPath />
              ))}
            </ul>
          )}
        </PaneSection>
      </PaneBody>
      <PaneFooter
        end={
          <Button
            variant="ghost"
            size="sm"
            className={cn(PANE_ACTION, "text-text-secondary")}
            onClick={onClose}
          >
            Close
          </Button>
        }
      >
        <Button
          size="sm"
          className={PANE_ACTION}
          onClick={run}
          disabled={toPutBack.length === 0 || restore.isPending}
        >
          {toPutBack.length > 1
            ? `Restore ${toPutBack.length} files`
            : "Restore the file"}
        </Button>
      </PaneFooter>
    </SidePane>
  );
}

/** Every kept version of one file, newest first, each put back alone. */
export function FileVersionsPane({
  path,
  onClose,
}: {
  path: string;
  onClose: () => void;
}): React.ReactElement {
  const versions = useFileVersions({ path });
  const restore = useRestoreVersions();
  const kept = versions.data ?? [];

  const run = (version: KeptVersion): void => {
    restore.mutate(
      { ids: [version.id], historyId: null },
      { onSuccess: announce, onError: (err) => toast.error(err.message) },
    );
  };

  return (
    <SidePane
      label={`Versions of ${homePath(path)}`}
      kind="Versions"
      onClose={onClose}
    >
      <PaneBody>
        <PaneTitle mono>{homePath(path)}</PaneTitle>
        <PaneSummary>
          Harbor keeps this file whole before every change it makes. Put back
          any version; what the file holds now is kept too.
        </PaneSummary>
        <PaneSection
          title="Versions"
          aside={
            kept.length > 0 ? (
              <span className="text-xs text-text-tertiary">{kept.length}</span>
            ) : undefined
          }
        >
          {versions.isPending && (
            <p className="text-xs text-text-tertiary">
              Reading what Harbor kept…
            </p>
          )}
          {versions.isError && (
            <p className="text-xs text-text-secondary">
              {versions.error.message}
            </p>
          )}
          {versions.isSuccess && kept.length === 0 && (
            <p className="text-xs leading-relaxed text-text-secondary">
              Harbor has kept no versions of this file yet. It keeps one before
              the next change it makes.
            </p>
          )}
          {kept.length > 0 && (
            <ul>
              {kept.map((version) => (
                <VersionRow
                  key={version.id}
                  version={version}
                  showPath={false}
                  action={
                    <Button
                      variant="ghost"
                      size="sm"
                      className={cn(
                        PANE_ACTION,
                        "flex-none text-text-secondary hover:text-text-primary",
                      )}
                      onClick={() => run(version)}
                      disabled={restore.isPending}
                    >
                      Restore
                    </Button>
                  }
                />
              ))}
            </ul>
          )}
        </PaneSection>
      </PaneBody>
    </SidePane>
  );
}
