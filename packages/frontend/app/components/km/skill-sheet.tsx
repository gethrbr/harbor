/**
 * One skill, opened from the Skills screen in a pane beside the list (the
 * landing mock's detail pane, as a rule opens): what it is, where it applies,
 * how much it is used and costs, and its whole SKILL.md. A Claude Code skill
 * in its own `.claude/skills` folder can be edited, moved between all projects
 * and a project, or removed; a plugin's or a built-in skill is shown with
 * why it can't be (Claude Code would put it back).
 *
 * Every change is an item write (`useWriteItems`): the server answers the
 * file changes, the Harbor app shows the diff and writes them, and History
 * gets an entry with Undo. Afterwards the app reads the skills again, so the
 * list shows what is on disk.
 */
import { useContext, useEffect, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { UNSAFE_DataRouterContext, useBlocker } from "react-router";
import { toast } from "sonner";

import { AgentLogo } from "@/components/km/agent-logo";
import {
  CancelledError,
  DecisionError,
  kmKeys,
  useSkillFile,
} from "@/components/km/api";
import {
  harborBridge,
  OPEN_IN_APP,
  OPEN_IN_APP_HINT,
} from "@/components/km/bridge";
import {
  EXPIRED,
  type ItemWrite,
  useWriteItems,
} from "@/components/km/item-writes";
import { LockedHint } from "@/components/km/locked-hint";
import { AGENTS, wordsFor } from "@/components/km/model";
import { OpenFileButtons } from "@/components/km/open-file";
import {
  PANE_ACTION,
  PaneBadge,
  PaneBody,
  PaneFact,
  PaneFacts,
  PaneFooter,
  PaneHead,
  PaneSection,
  PaneShell,
  PaneSummary,
  PaneTitle,
} from "@/components/km/pane-frame";
import {
  DECISION_TOAST_SPOT,
  undoHistory,
} from "@/components/km/session-store";
import {
  folderLock,
  lockReason,
  noDescription,
  skillIsOn,
  type SkillPlace,
  skillTitle,
  usesSentence,
  whereLine,
  writeLock,
} from "@/components/km/skills";
import {
  skillSwitchCommand,
  TerminalLine,
} from "@/components/km/terminal-line";
import { DiscardDraftDialog } from "@/components/shared/discard-draft-dialog";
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
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { extractErrorMessage } from "@/lib/api/api-error";
import { toastApiError, toastError } from "@/lib/api/error-toast";
import { SKILL_TEXT_MAX, type SkillView } from "@/lib/api/knowledge-contract";
import { KM_NAMES } from "@/lib/constants/km-names";
import { thisComputer } from "@/lib/platform-words";
import { cn } from "@/lib/utils";

/**
 * A SKILL.md without its frontmatter: the `name:` and `description:` block
 * at the top repeats the pane's own title and description.
 */
export function skillBody(text: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return (match ? text.slice(match[0].length) : text).trim();
}

/** What a toast says about one skill write. */
interface WriteWords {
  done: string;
  description: string;
  failed: string;
}

/**
 * Ask the Harbor app to read the skills again (a folder made, moved or taken
 * away is only on disk until then), then refetch every km read.
 */
export function useReadSkillsAgain(): () => void {
  const client = useQueryClient();
  return () => {
    const bridge = harborBridge();
    const scan = bridge ? bridge.scanNow() : Promise.resolve();
    void scan
      .catch((error: unknown) => {
        console.error("[km] reading the skills again failed:", error);
      })
      .finally(() => {
        void client.invalidateQueries({ queryKey: kmKeys.all });
      });
  };
}

/** Undo every History entry of one write, newest first. */
export async function undoAll(
  historyIds: readonly string[],
  wroteFiles: boolean,
): Promise<void> {
  for (const id of [...historyIds].reverse()) {
    if (!(await undoHistory(id, wroteFiles))) return;
  }
  toast.success("Undone", DECISION_TOAST_SPOT);
}

/**
 * Run one skill write, with the toasts every skill write shows: done with
 * Undo, nothing for a Cancel in the diff dialog, or why it did not happen.
 */
export function useSkillWrite(): {
  run: (write: ItemWrite, words: WriteWords, onDone?: () => void) => void;
  pending: boolean;
} {
  const write = useWriteItems();
  const readAgain = useReadSkillsAgain();
  const run = (
    item: ItemWrite,
    words: WriteWords,
    onDone?: () => void,
  ): void => {
    if (!harborBridge()) {
      toastError(OPEN_IN_APP, OPEN_IN_APP_HINT);
      return;
    }
    write.mutate(item, {
      onSuccess: ({ historyIds, wroteFiles }) => {
        onDone?.();
        readAgain();
        toast.success(words.done, {
          ...DECISION_TOAST_SPOT,
          description: words.description,
          action:
            historyIds.length > 0
              ? {
                  label: "Undo",
                  onClick: () =>
                    void undoAll(historyIds, wroteFiles).finally(readAgain),
                }
              : undefined,
        });
      },
      onError: (error) => {
        // Cancel in the diff dialog is the person's choice: no error toast.
        if (error instanceof CancelledError) return;
        const title =
          error instanceof DecisionError && error.message === EXPIRED
            ? `Not kept in ${KM_NAMES.history}`
            : words.failed;
        if (error instanceof DecisionError) {
          toastError(title, error.message);
          return;
        }
        toastApiError(title, error, "km skill write");
      },
    });
  };
  return { run, pending: write.isPending };
}

/**
 * The open skill, beside the list. The page owns the unsaved-edit guard
 * (`useSkillPane`): closing it, Esc, opening another skill or leaving the
 * page with an edit not saved asks first, as the Sheet did.
 */
export function SkillPane({
  skill,
  places,
  repoNames,
  onClose,
  onDirty,
  on,
  onSwitch,
}: {
  skill: SkillView;
  /** Whether the skill is on now, as its row's switch shows it. */
  on?: boolean;
  /** The row's own switch, so the pane turns the skill on or off the same way. */
  onSwitch?: (on: boolean) => void;
  /** All projects and each project: where a skill can be moved. */
  places: readonly SkillPlace[];
  repoNames: ReadonlyMap<string, string>;
  /** The ✕: asks first when the SKILL.md has an edit not saved. */
  onClose: () => void;
  onDirty: (dirty: boolean) => void;
}): React.ReactElement {
  return (
    <PaneShell label={skillTitle(skill.name)}>
      <SkillDetail
        key={`${skill.agent}:${skill.path}`}
        skill={skill}
        places={places}
        repoNames={repoNames}
        on={on ?? skillIsOn(skill)}
        onSwitch={onSwitch}
        onDirty={onDirty}
        onClose={onClose}
        onGone={() => {
          onDirty(false);
          onClose();
        }}
      />
    </PaneShell>
  );
}

function SkillDetail({
  skill,
  places,
  repoNames,
  on,
  onSwitch,
  onDirty,
  onClose,
  onGone,
}: {
  skill: SkillView;
  on: boolean;
  onSwitch?: (on: boolean) => void;
  places: readonly SkillPlace[];
  repoNames: ReadonlyMap<string, string>;
  onDirty: (dirty: boolean) => void;
  /** The head's close button. */
  onClose: () => void;
  /** The skill left this place (removed or moved): the pane closes. */
  onGone: () => void;
}): React.ReactElement {
  const title = skillTitle(skill.name);
  const agent = AGENTS[skill.agent].name;
  const locked = writeLock(skill);
  // A linked skill: its SKILL.md can be edited, its folder not moved or removed.
  const folderLocked = folderLock(skill);
  const hasFile = skill.source !== "built-in";
  // The file an edit writes and Open shows: the shared one, for a linked skill.
  const filePath = skill.realPath ?? skill.path;
  const file = useSkillFile(hasFile ? skill.path : null);
  const [draft, setDraft] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [editing, setEditing] = useState(false);
  const { run, pending } = useSkillWrite();
  const switchLock = lockReason(skill);

  const saved = file.data?.text ?? null;
  const text = draft ?? saved ?? "";
  const dirty = draft !== null && draft !== saved;
  useEffect(() => onDirty(dirty), [dirty, onDirty]);

  const here: string | null | undefined =
    skill.source === "user"
      ? null
      : skill.source === "project"
        ? skill.repoId
        : undefined;
  // Its SKILL.md can be edited; its folder can be moved or removed.
  const canEdit = locked === null && hasFile;
  const canMove = folderLocked === null && here !== undefined;

  const save = (): void => {
    if (!dirty || draft === null) return;
    run(
      { type: "skill-edit", path: skill.path, text: draft },
      {
        done: `Saved ${title}`,
        description: `${agent} reads the new text from its next message.`,
        failed: `${title} was not saved`,
      },
      () => {
        setDraft(null);
        setEditing(false);
      },
    );
  };

  const move = (place: SkillPlace): void => {
    run(
      { type: "skill-move", path: skill.path, repoId: place.repoId },
      {
        done: `Moved ${title} to ${place.label}`,
        description:
          place.repoId === null
            ? `${agent} can use it in every project now.`
            : `${agent} uses it only in ${place.label} now.`,
        failed: `${title} was not moved`,
      },
      onGone,
    );
  };

  const remove = (): void => {
    setRemoving(false);
    run(
      { type: "skill-remove", path: skill.path },
      {
        done: `Removed ${title}`,
        description: `${agent} no longer has it. Undo puts the whole folder back.`,
        failed: `${title} was not removed`,
      },
      onGone,
    );
  };

  return (
    <>
      {/* The rule pane's head (AppShot `as__n`): what it is as a pill, then
          whose it is. */}
      <PaneHead onClose={onClose}>
        <PaneBadge>Skill</PaneBadge>
        <span className="min-w-0 truncate">{agent}</span>
      </PaneHead>

      <PaneBody>
        <PaneTitle>{title}</PaneTitle>
        <PaneSummary>
          {skill.description ?? noDescription(skill, agent)}
        </PaneSummary>
        <PaneFacts>
          <PaneFact label="Applies">
            {whereLine(skill, repoNames, agent)}
          </PaneFact>
          <PaneFact label="Agent">
            <span className="inline-flex items-center gap-1.5">
              <AgentLogo id={skill.agent} size={14} />
              {agent}
            </span>
          </PaneFact>
          <PaneFact label="Use">
            <span className={cn(skill.uses30 === 0 && "text-status-warning")}>
              {usesSentence(skill.uses30)}
            </span>
          </PaneFact>
          <PaneFact label="Words">
            About {wordsFor(skill.tokens)} words before every message
          </PaneFact>
          <PaneFact label="On or off">
            {onSwitch && switchLock === null ? (
              <span className="inline-flex items-center gap-2">
                <LockedHint locked={!harborBridge()}>
                  <Switch
                    checked={on}
                    disabled={!harborBridge()}
                    onCheckedChange={onSwitch}
                    aria-label={`${title}: ${on ? "on" : "off"}`}
                  />
                </LockedHint>
                {on ? "On" : "Off"}
              </span>
            ) : (
              <span className="truncate" title={switchLock ?? undefined}>
                {on ? "On" : "Off"}
              </span>
            )}
          </PaneFact>
        </PaneFacts>
        <TerminalLine
          stacked
          className="mt-3"
          command={skillSwitchCommand(on, skill.name)}
        />

        {hasFile && (
          <PaneSection title="What it tells the agent">
            <div className="grid gap-2">
              {/* The file, and the buttons that open it, on one line. */}
              <div className="flex min-w-0 items-center gap-2">
                <p
                  className="min-w-0 flex-1 truncate font-mono text-xs text-text-tertiary"
                  title={filePath}
                >
                  {filePath}
                </p>
                <OpenFileButtons
                  path={filePath}
                  name={skillTitle(skill.name)}
                />
              </div>
              {folderLocked && (
                <p
                  data-testid="skill-read-only"
                  className="text-sm leading-relaxed text-text-tertiary"
                >
                  {folderLocked}
                </p>
              )}
              {file.isPending ? (
                <Skeleton className="h-[320px] w-full" />
              ) : file.isError ? (
                <p className="rounded-md border border-border px-3 py-6 text-sm text-text-tertiary">
                  {extractErrorMessage(
                    file.error,
                    "Harbor could not read this skill's file.",
                  )}
                </p>
              ) : editing || dirty ? (
                <Textarea
                  aria-label={`${title}: SKILL.md`}
                  value={text}
                  readOnly={locked !== null}
                  maxLength={SKILL_TEXT_MAX}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "s" && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      save();
                    }
                  }}
                  spellCheck={false}
                  className="min-h-[320px] resize-y font-mono text-xs leading-relaxed"
                />
              ) : (
                <div
                  data-testid="skill-body"
                  className="max-h-[420px] overflow-y-auto whitespace-pre-wrap rounded-lg border border-border bg-card px-4 py-3 text-sm leading-6 text-text-secondary"
                >
                  {skillBody(text) || "This skill has no steps yet."}
                </div>
              )}
            </div>
          </PaneSection>
        )}
      </PaneBody>

      {(canEdit || canMove) && (
        <PaneFooter
          end={
            canMove && (
              <Button
                variant="secondary"
                className={PANE_ACTION}
                disabled={pending}
                onClick={() => setRemoving(true)}
              >
                Remove
              </Button>
            )
          }
        >
          {canEdit && (editing || dirty) && (
            <>
              <Button
                className={PANE_ACTION}
                onClick={save}
                disabled={!dirty || pending || text.trim() === ""}
                title={harborBridge() ? undefined : OPEN_IN_APP_HINT}
              >
                Save
              </Button>
              {dirty && (
                <Button
                  variant="ghost"
                  className={PANE_ACTION}
                  onClick={() => {
                    setDraft(null);
                    setEditing(false);
                  }}
                >
                  Discard
                </Button>
              )}
            </>
          )}
          {canEdit && !editing && !dirty && !file.isPending && (
            <Button
              variant="outline"
              className={PANE_ACTION}
              onClick={() => setEditing(true)}
            >
              Edit
            </Button>
          )}
          {canMove && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  className={PANE_ACTION}
                  disabled={pending || dirty}
                  title={dirty ? "Save or discard your edit first." : undefined}
                >
                  Move
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                {places.map((place) => {
                  const current = place.repoId === here;
                  return (
                    <DropdownMenuItem
                      key={place.repoId ?? "everywhere"}
                      disabled={current}
                      onSelect={() => move(place)}
                    >
                      {place.label}
                      {current && <Check className="ml-auto" />}
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </PaneFooter>
      )}

      <AlertDialog open={removing} onOpenChange={setRemoving}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {title}?</AlertDialogTitle>
            <AlertDialogDescription>
              Harbor takes the skill&rsquo;s whole folder off {thisComputer()},
              so {agent} no longer has it. Harbor keeps the folder, and Undo in{" "}
              {KM_NAMES.history} puts every file back.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="secondary" onClick={remove}>
              Remove skill
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** What the Skills page needs to open one skill beside the list. */
export interface SkillPaneState {
  /** The open skill's path, or null when no pane is open. */
  openPath: string | null;
  /** Opens a skill, or closes with null; asks first over an unsaved edit. */
  open: (path: string | null) => void;
  /** The pane says whether its SKILL.md has an edit not saved. */
  onDirty: (dirty: boolean) => void;
  /** The "Discard your edit?" question, and the guard on leaving the page. */
  guard: React.ReactElement;
}

/**
 * The open skill, and the guard a Sheet gave for free: with an edit not
 * saved, closing the pane, opening another skill or leaving the page asks
 * before it throws the edit away. `initial` is a skill a link asked to open.
 */
export function useSkillPane(initial: string | null = null): SkillPaneState {
  const [openPath, setOpenPath] = useState<string | null>(initial);
  const [dirty, setDirty] = useState(false);
  // Where the person asked to go while the edit was open (null: close).
  const [asked, setAsked] = useState<{ to: string | null } | null>(null);
  const inDataRouter = useContext(UNSAFE_DataRouterContext) !== null;

  const open = (path: string | null): void => {
    if (path === openPath) return;
    if (dirty) {
      setAsked({ to: path });
      return;
    }
    setOpenPath(path);
  };

  // Esc closes the pane, as it closes the rule pane, unless a field, a
  // menu or a dialog has it.
  useEffect(() => {
    if (openPath === null) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest("input, textarea, [role=dialog], [role=menu]")
      ) {
        return;
      }
      open(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return {
    openPath,
    open,
    onDirty: setDirty,
    guard: (
      <>
        <DiscardDraftDialog
          open={asked !== null}
          onKeepEditing={() => setAsked(null)}
          onDiscard={() => {
            setDirty(false);
            setOpenPath(asked?.to ?? null);
            setAsked(null);
          }}
        />
        {inDataRouter && <LeaveGuard dirty={dirty} />}
      </>
    ),
  };
}

/**
 * Leaving the page with an edit not saved asks first. `useBlocker` needs the
 * app's data router, so this renders only inside one.
 */
function LeaveGuard({ dirty }: { dirty: boolean }): React.ReactElement {
  const blocker = useBlocker(dirty);
  return (
    <DiscardDraftDialog
      open={blocker.state === "blocked"}
      onKeepEditing={() => blocker.reset?.()}
      onDiscard={() => blocker.proceed?.()}
    />
  );
}
