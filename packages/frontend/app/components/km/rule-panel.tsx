/**
 * The rule's panel in What your agents know, open on the right once a row is
 * clicked (Esc or ✕ closes it), laid out as a form, like the rule sheet in
 * Harbor's rules: its words in a box that is always ready to type in, one
 * bordered block of facts (From, which also moves it; Applies; Age), who
 * gets it (each agent with "Gets it", or "Give"), where it is written (every
 * place, when the same words are in more than one file), the rules it is
 * linked to and, folded, the changes Harbor made to it. The footer removes
 * it on the left; once the words differ it shows Cancel and Save changes on
 * the right. Built from the shadcn parts only (KM_LOOK_SPEC, "Built from
 * shadcn, every control").
 *
 * With several rules picked, `PickedPanel` lists them; their actions are in
 * the bar under the list.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  Shield,
  X,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import { Link, useNavigate } from "react-router";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { describeApiError } from "@/lib/api/error-message";
import { ERROR_TOAST_MS } from "@/lib/api/error-toast";
import type {
  AgentId,
  Finding,
  GiveFile,
  HistoryEntry,
  ItemTarget,
  KnowledgeItemView,
} from "@/lib/api/knowledge-contract";
import { copyText } from "@/lib/copy-text";
import { shortcut } from "@/lib/platform-words";
import { cn } from "@/lib/utils";

import { AgentLogo } from "./agent-logo";
import {
  CancelledError,
  DecisionError,
  kmKeys,
  saveItemText,
  useApplyDecision,
} from "./api";
import { harborBridge, OPEN_IN_APP, OPEN_IN_APP_HINT } from "./bridge";
import { EVERYWHERE_PLACE, placeOf } from "./copies";
import { versionsBridge } from "./file-versions";
import { IgnoredRule, ignoredCommand } from "./ignored-rule";
import { LockedHint } from "./locked-hint";
import {
  authorOf,
  giveTarget,
  historyOf,
  kindOf,
  knownByAll,
  noteFolder,
  readersOf,
  ruleFileChoices,
} from "./manager";
import { MemoryKindDetail, memoryKindWord } from "./memory-kinds";
import {
  AGENTS,
  dayLabel,
  type ItemFlag,
  ruleWords,
  SOURCE_LABELS,
} from "./model";
import { ageLine, agoLabel, dateLabel, useLine } from "./note-age";
import { OpenFileButtons } from "./open-file";
import {
  PANE_ACTION,
  PANE_TITLE,
  PaneBadge,
  PaneBody,
  PaneFooter,
  PaneHead,
  PaneSection,
} from "./pane-frame";
import {
  ALL_PROJECTS,
  harborRulePath,
  homePath,
  KM_PATHS,
  needsPath,
} from "./paths";
import { costWords } from "./rule-problems";
import { DECISION_TOAST_SPOT, undoHistory } from "./session-store";
import { giveCommand, TerminalLine } from "./terminal-line";

/** Past this many characters a rule is a paragraph, not a line. */
const LONG_RULE = 140;

/**
 * This screen's toasts: one at a time, bottom right like the app's, lifted
 * above the panel's footer so they never cover a row or a button.
 */
const ABOVE_FOOTER = { bottom: "88px" } as const;

export const MANAGER_TOAST = {
  ...DECISION_TOAST_SPOT,
  position: "bottom-right",
  style: ABOVE_FOOTER,
} as const;

/** Something on this screen did not work: said where its other toasts are. */
export function managerError(title: string, description?: string): void {
  toast.error(title, {
    position: "bottom-right",
    style: ABOVE_FOOTER,
    description,
    duration: ERROR_TOAST_MS,
  });
}

/** A request on this screen failed: the server's words, where its toasts are. */
export function managerApiError(
  title: string,
  error: unknown,
  context: string,
): void {
  managerError(title, describeApiError(error, context));
}

export interface RuleActions {
  /** Give to every agent: each rule to Harbor, in its own project. */
  share: (items: readonly KnowledgeItemView[]) => void;
  remove: (items: readonly KnowledgeItemView[]) => void;
  move: (item: KnowledgeItemView, to: ItemTarget) => void;
  /** Give it to one agent that doesn't read it yet. */
  give: (item: KnowledgeItemView, agent: AgentId) => void;
}

/**
 * Which agent session reads a row: its project, All projects, or for a note
 * with no project its own folder, where no other copy is read with it.
 */
function spotOf(row: KnowledgeItemView): string {
  return placeOf(row) ?? row.repoId ?? `folder:${row.source.path}`;
}

/** Where a rule lives, in the words a button can use: "CLAUDE.md", "Harbor". */
export function placeName(item: KnowledgeItemView): string {
  switch (kindOf(item.source.kind)) {
    case "harbor":
      return "Harbor";
    case "skills":
      return "Skill";
    case "notes":
      return item.source.kind === "codex-memory"
        ? "Codex's memory"
        : "Claude's memory";
    default:
      // A file every project reads is named by its real path: OpenCode's
      // global AGENTS.md is the same kind as Codex's, in another folder.
      return SOURCE_LABELS[item.source.kind].startsWith("~/")
        ? homePath(item.source.path)
        : SOURCE_LABELS[item.source.kind];
  }
}

const fileName = (path: string): string =>
  path.slice(path.lastIndexOf("/") + 1);

/** One place a rule is written, in plain words: "CLAUDE.md in shop-web, line 12". */
export function placeLine(
  place: KnowledgeItemView,
  repoNames: ReadonlyMap<string, string>,
): string {
  const repo = place.repoId
    ? (repoNames.get(place.repoId) ?? place.repoId)
    : null;
  switch (kindOf(place.source.kind)) {
    case "harbor":
      return "Kept by Harbor; your agents get it when it's useful";
    case "files": {
      // "Applies" above already says every project; only a project is named.
      const where = repo ? ` in ${repo}` : "";
      const line = place.source.line ? `, line ${place.source.line}` : "";
      return `${fileName(place.source.path)}${where}${line}`;
    }
    default:
      return repo ? `${placeName(place)} in ${repo}` : placeName(place);
  }
}

/** What a rule is, in the words the header's type Badge uses. */
const TYPE_LABELS: Record<ReturnType<typeof kindOf>, string> = {
  files: "Rule",
  notes: "Memory",
  skills: "Skill",
  harbor: "Learning",
};

export function RulePanel({
  item,
  places,
  items,
  findings,
  history,
  flag,
  solo,
  agents,
  repoNames,
  giveFiles,
  editRequest,
  busy,
  actions,
  onSelect,
  linked,
  same = [],
  copied = false,
  locked = false,
  now = new Date(),
  above = null,
  onClose,
}: {
  /** The head's close button; Esc is the page's own key. */
  onClose?: () => void;
  /** The rule, read by everyone who reads any of its places. */
  item: KnowledgeItemView;
  /** Every place it is written; one for most rules. */
  places: readonly KnowledgeItemView[];
  items: readonly KnowledgeItemView[];
  findings: readonly Finding[];
  history: readonly HistoryEntry[] | null;
  flag: ItemFlag | null;
  solo: boolean;
  agents: readonly AgentId[];
  repoNames: ReadonlyMap<string, string>;
  /** Where Give writes for each agent (the scan's `giveFiles`); absent from an older CLI. */
  giveFiles?: readonly GiveFile[];
  /** Goes up by one each time the list asks for the words to open for editing. */
  editRequest: number;
  busy: boolean;
  actions: RuleActions;
  onSelect: (id: string) => void;
  /**
   * The rows a line on the map joins it to, strongest kind first
   * (`knowledge-links.ts`), so a person can walk the map from here.
   */
  linked: readonly LinkedRule[];
  /** Other notes that say the same thing (`note-dupes.ts`): "Keep this one" removes them. */
  same?: readonly KnowledgeItemView[];
  /** A note whose words Harbor already keeps as a rule: every agent has it. */
  copied?: boolean;
  /** In a plain browser a change to its file needs the desktop app: those buttons are off. */
  locked?: boolean;
  /** The clock its age is read against. */
  now?: Date;
  /** Shown first, above the words: the Graph puts the rule's small graph here. */
  above?: React.ReactNode;
}): React.ReactElement {
  const navigate = useNavigate();
  const kind = kindOf(item.source.kind);
  const isSkill = item.source.kind === "skill";
  const isNote = kind === "notes";
  const everyone = solo || knownByAll(item, agents) || copied;
  const readers = copied ? [...agents] : readersOf(item, agents);
  // A Claude note of a folder that isn't a project applies only there, and
  // Claude Code has it there: it is never the one to give it to.
  const folder = noteFolder(item);
  const missing = agents.filter(
    (id) => !readers.includes(id) && !(folder && id === "claude"),
  );
  const age = ageLine(item, now);
  const use = useLine(item);
  const flagFinding = flag
    ? (findings.find((f) => f.id === flag.findingId) ?? null)
    : null;
  // "Claude can't find it": the card's own fix, run from here.
  const addToIndex =
    flagFinding?.kind === "memory-unlisted"
      ? (flagFinding.options.find((o) => o.id === "add-to-index") ?? null)
      : null;
  // The "Linked" list, one group per kind of line, in the order given.
  const linkedGroups = new Map<string, LinkedRule[]>();
  for (const other of linked) {
    linkedGroups.set(other.label, [
      ...(linkedGroups.get(other.label) ?? []),
      other,
    ]);
  }
  const changes = history
    ? dedupe(places.flatMap((place) => historyOf(place, history)))
    : null;
  const brokenFinding = findings.find(
    (f) =>
      f.kind === "broken" && f.status === "open" && f.repoId === item.repoId,
  );
  // Agents ran a command this rule forbids: the pane leads with Block it.
  const ignored =
    item.brokenCount > 0 ? ignoredCommand(places, findings) : null;
  // One main action, named for what it gets done.
  const needs: { label: string; to: string; icon: React.ReactNode } | null =
    ignored !== null
      ? null
      : item.brokenCount > 0
        ? {
            label: "Stop agents ignoring this",
            to: brokenFinding ? needsPath(brokenFinding.id) : "/guardrails",
            icon: <Shield />,
          }
        : flag && !addToIndex
          ? {
              label:
                flag.kind === "conflict"
                  ? "Fix the disagreement"
                  : flagFinding?.kind === "memory-unlisted"
                    ? "Help Claude find it"
                    : "Bring it up to date",
              to: needsPath(flag.findingId),
              icon: null,
            }
          : null;
  const targets = moveTargets(item, places, items, repoNames);
  const edit = useRuleEdit(item, places, editRequest);
  const from =
    places.length > 1
      ? `${places.length} places`
      : kind === "harbor"
        ? "Harbor"
        : placeName(item);
  const scope = item.repoId
    ? (repoNames.get(item.repoId) ?? item.repoId)
    : folder
      ? `${folder}, not a project`
      : ALL_PROJECTS;
  const importedIn = (item.importedBy ?? []).map(
    (id) => repoNames.get(id) ?? id,
  );

  return (
    <TooltipProvider delayDuration={300}>
      {/* The landing mock's head (AppShot `as__n`): the CLI's id, then what
          it is as a pill. */}
      <PaneHead onClose={onClose}>
        <span className="flex-none tabular-nums">#{item.id.slice(-6)}</span>
        <PaneBadge>{memoryKindWord(item) ?? TYPE_LABELS[kind]}</PaneBadge>
      </PaneHead>

      <PaneBody>
        {above}
        <RuleText item={item} places={places} edit={edit} />
        {ignored !== null && (
          <IgnoredRule key={item.id} item={item} command={ignored} />
        )}
        {/* A copy or a disagreement is the first thing to know, so it sits
              right under the words, not down in Linked. */}
        {(
          ["Disagrees with", "Same words as", "Nearly the same as"] as const
        ).map((label) => {
          const group = linkedGroups.get(label);
          const first = group?.[0];
          if (!group || !first) return null;
          const more = group.length - 1;
          const disagree = label === "Disagrees with";
          const near = label === "Nearly the same as";
          // A note its agent cannot find is not read even once.
          const unseen = isNote && item.indexed === false;
          // Where the other copy lives is the news; its words are these.
          const other = items.find((row) => row.id === first.id);
          const where = other ? placeLine(other, repoNames) : first.words;
          // One agent reads both only in one project, or a project and All
          // projects; a copy in another project is read there instead.
          const here = spotOf(item);
          const twice = group.some((copy) => {
            const row = items.find((each) => each.id === copy.id);
            if (!row) return false;
            const there = spotOf(row);
            return (
              there === here ||
              there === EVERYWHERE_PLACE ||
              here === EVERYWHERE_PLACE
            );
          });
          return (
            <div key={label} className="mt-3 grid gap-1">
              <button
                type="button"
                onClick={() => onSelect(first.id)}
                title={first.words}
                className={cn(
                  "flex w-full min-w-0 items-center gap-2 rounded-md border border-border px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-muted",
                  disagree ? "text-status-warning" : "text-text-secondary",
                )}
              >
                <span className="flex-none">
                  {disagree
                    ? "Disagrees with"
                    : near
                      ? "Nearly the same as"
                      : "Also in"}
                </span>
                <span className="min-w-0 truncate text-text-primary">
                  {disagree || near ? first.words : where}
                </span>
                {more > 0 && (
                  <span className="ml-auto flex-none text-xs text-text-tertiary">
                    and {more} more
                  </span>
                )}
              </button>
              {near && (
                <p className="px-0.5 text-xs text-text-tertiary">
                  In {where}. Similar words, not the same: check they say one
                  thing.
                </p>
              )}
              {!disagree && !near && unseen && (
                <p className="px-0.5 text-xs text-text-tertiary">
                  Claude cannot find this memory (see below), so it is not read
                  twice.
                </p>
              )}
              {!disagree && !near && !unseen && twice && (
                <p className="px-0.5 text-xs text-text-tertiary">
                  An agent that reads both gets it twice.{" "}
                  <button
                    type="button"
                    onClick={() => navigate("/overview")}
                    className="underline underline-offset-2 hover:text-text-primary"
                  >
                    Clean up copies in Overview
                  </button>
                </p>
              )}
              {!disagree && !near && !unseen && !twice && (
                <p className="px-0.5 text-xs text-text-tertiary">
                  That is another project. Each project&apos;s agent reads only
                  its own copy, so this is fine.
                </p>
              )}
            </div>
          );
        })}
        {/* One bordered block of rows, label left and value right, like the
            property block of the rule sheet in Harbor's rules. */}
        <PropRows>
          <PropRow label="From" title={targets.length > 0 ? undefined : from}>
            {targets.length > 0 ? (
              // Where it is written is also where it moves from: the row's
              // value opens the places it can go.
              <DropdownMenu>
                {/* Its wrapper may shrink, so a long file name truncates
                    in the button instead of widening the row. */}
                <LockedHint
                  locked={locked}
                  className="inline-flex min-w-0 max-w-full"
                >
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="outline"
                      aria-label={`Move from ${from}`}
                      disabled={busy || locked}
                      className="h-7 max-w-full gap-1.5 px-2 text-xs font-normal [&_svg]:size-3.5"
                    >
                      <span className="min-w-0 truncate">{from}</span>
                      <ChevronDown aria-hidden className="opacity-50" />
                    </Button>
                  </DropdownMenuTrigger>
                </LockedHint>
                <DropdownMenuContent align="end" className="max-w-[320px]">
                  <DropdownMenuLabel className="text-xs font-normal text-text-tertiary">
                    Move it to
                  </DropdownMenuLabel>
                  {targets.map((target) => (
                    <DropdownMenuItem
                      key={target.key}
                      onSelect={() => actions.move(item, target.to)}
                    >
                      <span className="min-w-0">
                        <span className="block truncate">{target.label}</span>
                        <span className="block text-xs text-text-tertiary">
                          {target.detail}
                        </span>
                      </span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              from
            )}
          </PropRow>
          <PropRow label="Applies" title={scope}>
            {scope}
          </PropRow>
          {importedIn.length > 0 && (
            // One file, read in two places: Claude Code follows the other project's import.
            <PropRow
              label="Also read in"
              title={`${importedIn.join(", ")}, by Claude Code through ${importedIn.length === 1 ? "its" : "their"} CLAUDE.md`}
            >
              {importedIn.join(", ")}, by Claude Code through{" "}
              {importedIn.length === 1 ? "its" : "their"} CLAUDE.md
            </PropRow>
          )}
          {age && (
            <PropRow label="Age" title={age}>
              {age}
            </PropRow>
          )}
          {use && (
            <PropRow label="Used" title={use}>
              {use}
            </PropRow>
          )}
        </PropRows>
        <MemoryKindDetail item={item} />

        {addToIndex && flagFinding && (
          <AddToIndex
            finding={flagFinding}
            option={addToIndex}
            locked={locked}
          />
        )}

        {needs && (
          <Button
            variant="outline"
            className="mt-4 w-full justify-start text-sm"
            onClick={() => void navigate(needs.to)}
          >
            <span className="min-w-0 truncate">
              {item.brokenCount > 0
                ? `Ignored ${item.brokenCount === 1 ? "once" : `${item.brokenCount} times`} in the last 30 days`
                : flag?.label}
            </span>
            {/* A status is a tinted word, never a dot (decided 2026-12-09). */}
            <span className="ml-auto inline-flex h-5 flex-none items-center rounded-md bg-status-warning/15 px-1.5 text-xs font-medium text-status-warning">
              Needs you
            </span>
          </Button>
        )}

        {!solo && (
          <PaneSection
            title="Who gets it"
            aside={
              !everyone &&
              (kind === "files" || isNote) && (
                <LockedHint locked={locked} className="inline-flex">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="-mr-2 h-6 gap-1.5 px-2 text-xs font-normal text-text-secondary hover:text-text-primary [&_svg]:size-3.5"
                    disabled={busy || locked}
                    title={
                      isNote
                        ? "Copies it into a rules file each other agent reads (AGENTS.md, GEMINI.md), made when it is missing. The memory stays."
                        : "It stays in its file, and goes into a rules file each other agent reads (AGENTS.md, GEMINI.md), made when it is missing."
                    }
                    onClick={() => actions.share([item])}
                  >
                    {isNote
                      ? "Make this a rule for every agent"
                      : "Give to every agent"}
                  </Button>
                </LockedHint>
              )
            }
          >
            {folder && !copied && (
              // No agent reads it in a project: never "Only its agent
              // reads this" beside a row that says it doesn't (F1).
              <p className="mb-1 text-xs leading-relaxed text-text-secondary">
                No agent reads this in your projects. Claude Code reads it only
                when it runs in {folder}. Give it to every agent?
              </p>
            )}
            {isNote && !everyone && !folder && (
              // Said plainly: only its own agent reads a note.
              <p className="mb-1 text-xs leading-relaxed text-text-secondary">
                Only{" "}
                {readers.map((id) => AGENTS[id].name).join(" and ") ||
                  "its agent"}{" "}
                {readers.length > 1 ? "read" : "reads"} this. Give it to the{" "}
                {missing.length === 1
                  ? AGENTS[missing[0] ?? "codex"].name
                  : "others"}
                ?
              </p>
            )}
            {isNote && copied && (
              <p className="mb-1 text-xs leading-relaxed text-text-secondary">
                Harbor keeps it as a rule, so every agent gets it.
              </p>
            )}
            <ul className="grid">
              {agents.map((id) => {
                const give = giveTarget(
                  item,
                  id,
                  items,
                  repoNames,
                  places,
                  giveFiles,
                );
                return (
                  <AgentRow
                    key={id}
                    agent={id}
                    reads={readers.includes(id)}
                    onlyIn={
                      folder && id === "claude" && !copied ? folder : undefined
                    }
                    // A skill is a whole folder. A rule or a note goes
                    // into a rules file that agent reads, made when it is
                    // missing; an agent with no file for every project
                    // cannot get one.
                    canGive={!isSkill && give.kind === "file"}
                    busy={busy}
                    locked={locked}
                    give={give}
                    keeps={placeName(item)}
                    onGive={() => actions.give(item, id)}
                  />
                );
              })}
            </ul>
            {/* The same Give from the terminal, for the first agent
                    that misses it. A skill is a folder: no line. */}
            {!isSkill && missing.length > 0 && (
              <TerminalLine
                stacked
                className="mt-2"
                command={giveCommand(isNote, item.id, missing[0])}
              />
            )}
          </PaneSection>
        )}

        {same.length > 0 && (
          <SameSection
            same={same}
            busy={busy}
            locked={locked}
            onSelect={onSelect}
            onKeepThis={() => actions.remove(same)}
          />
        )}

        <PaneSection
          title={
            places.length > 1
              ? `Written in ${places.length} places`
              : "Where it is written"
          }
        >
          <ul className="grid gap-1">
            {places.map((place) => (
              <PlaceRow
                key={place.id}
                place={place}
                repoNames={repoNames}
                now={now}
              />
            ))}
          </ul>
        </PaneSection>

        {linked.length > 0 && (
          <PaneSection
            title="Linked"
            aside={
              <span className="text-xs font-normal tabular-nums">
                {linked.length}
              </span>
            }
          >
            <div className="grid gap-2">
              {[...linkedGroups].map(([label, group]) => (
                <LinkedGroup
                  key={label}
                  label={label}
                  group={group}
                  onSelect={onSelect}
                />
              ))}
            </div>
          </PaneSection>
        )}

        <Activity item={item} readers={readers} now={now} />
        <ChangesSection changes={changes} />
      </PaneBody>

      <PaneFooter
        above={
          needs && (
            <Button
              // One filled button in a pane: while the words wait to be
              // saved, that one is Save changes.
              variant={edit.changed ? "outline" : "default"}
              className={PANE_ACTION}
              onClick={() => void navigate(needs.to)}
            >
              {needs.icon}
              {needs.label}
            </Button>
          )
        }
        end={
          edit.changed ? (
            <>
              <Button
                variant="ghost"
                className={PANE_ACTION}
                disabled={edit.pending}
                onClick={edit.cancel}
              >
                Cancel
              </Button>
              <LockedHint locked={edit.needsApp}>
                <Button
                  variant="default"
                  className={PANE_ACTION}
                  disabled={edit.needsApp || edit.pending}
                  aria-busy={edit.pending || undefined}
                  onClick={edit.submit}
                >
                  Save changes
                </Button>
              </LockedHint>
            </>
          ) : null
        }
      >
        {isSkill ? (
          <span className="text-xs text-text-tertiary">
            A skill is a whole folder; change it there.
          </span>
        ) : (
          <LockedHint locked={locked} className="inline-flex">
            <Button
              // A calm grey button, as Linear's settings Delete: the word
              // says what it does, and it asks first.
              variant="secondary"
              disabled={busy || locked}
              // The panel is narrow, so the button says "Remove" (a note:
              // "Delete"); where from is on its tooltip and on the confirm.
              title={`${isNote ? "Delete the memory's file" : removeLabel(places)}. It asks first, and you can undo it.`}
              aria-label={isNote ? "Delete this memory" : removeLabel(places)}
              onClick={() => actions.remove([item])}
              className={PANE_ACTION}
            >
              {isNote ? "Delete" : "Remove"}
            </Button>
          </LockedHint>
        )}
      </PaneFooter>
    </TooltipProvider>
  );
}

/** One row on the other end of a line, as the panel's "Linked" list shows it. */
export interface LinkedRule {
  id: string;
  /** What the line is called from this rule: "Disagrees with", "Same words as". */
  label: string;
  words: string;
}

/** Rows shown per kind before "Show N more". */
const LINKED_SHOWN = 5;

function LinkedGroup({
  label,
  group,
  onSelect,
}: {
  label: string;
  group: readonly LinkedRule[];
  onSelect: (id: string) => void;
}): React.ReactElement {
  const [all, setAll] = useState(false);
  const shown = all ? group : group.slice(0, LINKED_SHOWN);
  return (
    <div role="group" aria-label={label}>
      <p className="mb-0.5 text-xs text-text-tertiary">{label}</p>
      <ul className="-mx-2 grid">
        {shown.map((other) => (
          <li key={other.id} className="min-w-0">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => onSelect(other.id)}
                  className="h-8 w-full min-w-0 justify-start px-2 text-left"
                >
                  <span className="min-w-0 truncate">{other.words}</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent side="left" className="max-w-[320px] text-xs">
                {other.words}
              </TooltipContent>
            </Tooltip>
          </li>
        ))}
      </ul>
      {group.length > LINKED_SHOWN && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setAll((now) => !now)}
          className="-mx-2 h-7 px-2 text-xs text-text-tertiary"
        >
          {all ? "Show fewer" : `Show ${group.length - LINKED_SHOWN} more`}
        </Button>
      )}
    </div>
  );
}

/** "Remove from CLAUDE.md", or "Remove from 2 places". */
export function removeLabel(places: readonly KnowledgeItemView[]): string {
  const [only] = places;
  return places.length === 1 && only
    ? `Remove from ${placeName(only)}`
    : `Remove from ${places.length} places`;
}

function dedupe(entries: HistoryEntry[]): HistoryEntry[] {
  const seen = new Set<string>();
  return entries.filter((e) => !seen.has(e.id) && seen.add(e.id));
}

/** One place it is written, its path under it, with the way to open it. */
function PlaceRow({
  place,
  repoNames,
  now,
}: {
  place: KnowledgeItemView;
  repoNames: ReadonlyMap<string, string>;
  now: Date;
}): React.ReactElement {
  const isHarbor = place.source.kind === "harbor";
  const libraryPath = isHarbor ? harborRulePath(place.source.path) : null;
  const file = `${homePath(place.source.path)}${place.source.line ? `:${place.source.line}` : ""}`;
  // A rules file is read before every message; a note or a skill is not.
  const everyMessage = kindOf(place.source.kind) === "files";
  return (
    <li className="flex min-w-0 flex-col gap-1">
      <span className="block truncate text-sm font-medium text-text-secondary">
        {placeLine(place, repoNames)}
      </span>
      <dl className="grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
        {!isHarbor && (
          <>
            <dt className="text-text-tertiary">File</dt>
            <dd
              title={place.source.path}
              className="break-all font-mono text-xs leading-5 text-text-primary"
            >
              {file}
            </dd>
          </>
        )}
        {place.writtenAt && (
          <>
            <dt className="text-text-tertiary">Changed</dt>
            <dd className="text-text-primary">
              {dateLabel(place.writtenAt, now)}
            </dd>
          </>
        )}
        <dt className="text-text-tertiary">Cost</dt>
        <dd className="text-text-primary">
          {costWords(place.text)}
          {everyMessage && " in every message"}
        </dd>
      </dl>
      {isHarbor && libraryPath && (
        <Button variant="ghost" size="sm" asChild className="-ml-2 self-start">
          <Link to={libraryPath}>Open in Harbor&apos;s rules</Link>
        </Button>
      )}
      {/* The desktop app opens the file; a browser cannot, so it shows the
          path to copy. */}
      {!isHarbor &&
        (harborBridge() ? (
          <OpenFileButtons
            path={place.source.path}
            name={placeLine(place, repoNames)}
            className="-ml-2"
          />
        ) : (
          <CopyPath path={place.source.path} />
        ))}
      {/* Every version Harbor kept of this file, on Changes, to put one back. */}
      {!isHarbor && versionsBridge() && (
        <Button
          variant="ghost"
          size="sm"
          asChild
          className="-ml-2 self-start text-text-secondary"
        >
          <Link
            to={`${KM_PATHS.history}?file=${encodeURIComponent(place.source.path)}`}
          >
            Earlier versions
          </Link>
        </Button>
      )}
    </li>
  );
}

/** The file's path, to copy: a browser cannot open a file on this Mac. */
function CopyPath({ path }: { path: string }): React.ReactElement {
  const [copied, setCopied] = useState(false);
  const copy = async (): Promise<void> => {
    try {
      await copyText(path);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Couldn't copy the path. Select it and copy it by hand.");
    }
  };
  return (
    <Button
      variant="ghost"
      size="sm"
      title={`${path}: open it in your editor`}
      className="-ml-2 h-7 gap-1.5 self-start px-2"
      onClick={() => void copy()}
    >
      {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      {copied ? "Copied" : "Copy the path"}
    </Button>
  );
}

/**
 * One agent in "Who gets it": "Gets it" with a green check, or "Doesn't
 * get it" and the button that gives it ("Give to Codex"). How it gives it
 * ("Copies it into AGENTS.md") is on the button's tooltip.
 */
function AgentRow({
  agent,
  reads,
  canGive,
  busy,
  locked,
  give,
  keeps,
  onlyIn,
  onGive,
}: {
  agent: AgentId;
  reads: boolean;
  /**
   * The folder, not a project, where this agent reads it: its own note, so
   * it "has" it there, and Give would only copy the note into its own notes.
   */
  onlyIn?: string;
  canGive: boolean;
  busy: boolean;
  /** In a plain browser this give writes a file: the button is off. */
  locked: boolean;
  give: ReturnType<typeof giveTarget>;
  /** Where the rule stays: a copy leaves it there too. */
  keeps: string;
  onGive: () => void;
}): React.ReactElement {
  const name = AGENTS[agent].name;
  const how =
    give.kind === "none"
      ? `${name} keeps no rules file for every project.`
      : give.made
        ? `Makes ${give.label}, which ${name} reads, with this in it. ${keeps} keeps it too.`
        : `Adds it to ${give.label}, which ${name} reads. ${keeps} keeps it too.`;
  return (
    // Three columns, all inside the pane's padding: who, whether they have
    // it, and Give. The agent is named on the row, so Give is one word; its
    // accessible name still says who gets it.
    <li className="grid h-8 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 text-xs">
      <span className="flex min-w-0 items-center gap-2">
        <AgentLogo
          id={agent}
          size={14}
          className={cn("flex-none", reads ? "" : "opacity-40 grayscale")}
        />
        <span
          className={cn(
            "truncate",
            reads ? "text-text-primary" : "text-text-tertiary",
          )}
        >
          {name}
        </span>
      </span>
      {reads ? (
        <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs font-normal text-text-tertiary">
          <Check className="size-3.5 text-status-success" aria-hidden />
          Gets it
        </span>
      ) : onlyIn ? (
        // The status column is as wide as its words, so a long place would
        // push the row past the pane: it is capped, and truncates.
        <span
          title={`Only in ${onlyIn}`}
          className="max-w-[10rem] truncate whitespace-nowrap text-xs font-normal text-text-tertiary"
        >
          Only in {onlyIn}
        </span>
      ) : !canGive ? (
        <span className="whitespace-nowrap text-xs font-normal text-text-tertiary">
          Doesn&apos;t get it
        </span>
      ) : (
        <Tooltip>
          <TooltipTrigger asChild>
            {/* A span, so the reason shows on a button that is off. */}
            <span className="inline-flex">
              <Button
                variant="ghost"
                size="sm"
                className="-mr-2 h-6 gap-1 px-2 text-xs font-normal text-text-secondary hover:text-text-primary [&_svg]:size-3.5"
                disabled={busy || locked}
                onClick={onGive}
                aria-label={`Give to ${name}`}
              >
                Give
              </Button>
            </span>
          </TooltipTrigger>
          <TooltipContent side="left" className="max-w-[280px] text-xs">
            {locked ? OPEN_IN_APP_HINT : how}
          </TooltipContent>
        </Tooltip>
      )}
    </li>
  );
}

/** Several rules picked: what they are. What to do with them is in the bar under the list. */
export function PickedPanel({
  picked,
  noun = "rule",
  onClear,
}: {
  picked: readonly KnowledgeItemView[];
  /** What the list holds: Memory picks notes. */
  noun?: "note" | "rule";
  onClear: () => void;
}): React.ReactElement {
  const places = new Map<string, number>();
  for (const item of picked) {
    const name = placeName(item);
    places.set(name, (places.get(name) ?? 0) + 1);
  }
  return (
    <>
      <PaneHead
        actions={
          <Button
            variant="ghost"
            size="sm"
            onClick={onClear}
            className="text-xs"
          >
            <X aria-hidden />
            Clear
          </Button>
        }
      >
        {noun === "note" ? "Picked memories" : "Picked rules"}
      </PaneHead>
      <PaneBody>
        <ul className="grid text-sm font-medium text-text-secondary">
          {[...places].map(([name, n]) => (
            // A long path wraps inside its own row: a fixed 32px row let a
            // two-line "From ~/…/CLAUDE.md" spill over the next (2026-12-09).
            <li
              key={name}
              className="flex min-h-8 items-start justify-between gap-3 py-1.5 leading-5"
            >
              <span className="min-w-0 break-words">From {name}</span>
              <span className="flex-none font-normal tabular-nums text-text-tertiary">
                {n}
              </span>
            </li>
          ))}
        </ul>
        <ul className="mt-5 grid gap-1.5">
          {picked.slice(0, 12).map((item) => (
            <li
              key={item.id}
              className="truncate text-sm leading-5 text-text-tertiary [unicode-bidi:plaintext]"
            >
              {ruleWords(item)}
            </li>
          ))}
          {picked.length > 12 && (
            <li className="text-xs text-text-tertiary">
              and {picked.length - 12} more
            </li>
          )}
        </ul>
      </PaneBody>
    </>
  );
}

/**
 * The mock's Activity (AppShot `as__log`): what the scan knows about the
 * rule, oldest first, as plain sentences on a thin line; the newest dot is
 * filled. History's own changes, with Undo, follow it.
 */
function Activity({
  item,
  readers,
  now,
}: {
  item: KnowledgeItemView;
  readers: readonly AgentId[];
  now: Date;
}): React.ReactElement | null {
  const where = placeName(item);
  const lines: { who: string; what: string; when: string | null }[] = [];
  if (item.addedAt) {
    // An agent's note is its own: Claude Code saved it, not the person (F1).
    const author = authorOf(item);
    lines.push({
      who: author,
      what:
        author === "You" ? `wrote it in ${where}` : "saved it in its memory",
      when: dateLabel(item.addedAt, now),
    });
  }
  if (
    item.writtenAt &&
    item.writtenAt.slice(0, 10) !== item.addedAt?.slice(0, 10)
  ) {
    lines.push({
      who: where,
      what: "last changed",
      when: agoLabel(item.writtenAt, now),
    });
  }
  if (readers.length > 0) {
    lines.push({
      who: readers.map((id) => AGENTS[id].name).join(", "),
      what: readers.length === 1 ? "reads it" : "read it",
      when: null,
    });
  }
  if (item.brokenCount > 0) {
    lines.push({
      who: "An agent",
      what: `ran what it forbids ${item.brokenCount === 1 ? "once" : `${item.brokenCount} times`}`,
      when: "last 30 days",
    });
  }
  if (lines.length === 0) return null;
  return (
    <PaneSection title="Activity">
      <ol className="relative mt-2 grid list-none gap-3.5 pl-[18px] text-xs text-text-tertiary before:absolute before:bottom-1.5 before:left-1 before:top-1.5 before:w-px before:bg-[hsl(var(--edge))]">
        {lines.map((line, index) => (
          <li
            key={`${line.who}-${line.what}`}
            className={cn(
              "relative before:absolute before:-left-[17px] before:top-[5px] before:size-[7px] before:rounded-full before:border before:border-text-tertiary before:bg-background",
              index === lines.length - 1 &&
                "before:border-text-primary before:bg-text-primary",
            )}
          >
            <b className="font-medium text-text-secondary">{line.who}</b>{" "}
            {line.what}
            {line.when && (
              <span className="mt-0.5 block text-xs">{line.when}</span>
            )}
          </li>
        ))}
      </ol>
    </PaneSection>
  );
}

/**
 * "Changes Harbor made", folded: the count on its line, the edits, moves and
 * removals (each with Undo) one click away.
 */
function ChangesSection({
  changes,
}: {
  changes: readonly HistoryEntry[] | null;
}): React.ReactElement {
  const title = "Changes Harbor made";
  return (
    <Collapsible asChild>
      <section
        className="group/changes mt-5 border-t border-border pt-4"
        aria-label={title}
      >
        <CollapsibleTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className="-mx-2 w-[calc(100%+16px)] justify-start px-2 text-sm text-text-tertiary"
          >
            <ChevronRight
              aria-hidden
              className="transition-transform duration-fast ease-apple group-data-[state=open]/changes:rotate-90"
            />
            {title}
            <span className="ml-auto font-normal tabular-nums">
              {changes === null ? "" : changes.length}
            </span>
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-1">
          <Button
            variant="ghost"
            size="sm"
            asChild
            className="-mx-2 mb-1 h-7 px-2 text-xs text-text-tertiary"
          >
            <Link to={KM_PATHS.history}>
              Everything Harbor changed is in History
              <ChevronRight aria-hidden />
            </Link>
          </Button>
          {changes === null ? (
            <p className="text-xs text-text-tertiary">Reading History…</p>
          ) : changes.length === 0 ? (
            <p className="text-xs text-text-tertiary">
              None yet. Edits, moves and removals show here, each with Undo.
            </p>
          ) : (
            <ul className="grid">
              {changes.map((entry) => (
                <HistoryRow key={entry.id} entry={entry} />
              ))}
            </ul>
          )}
        </CollapsibleContent>
      </section>
    </Collapsible>
  );
}

function HistoryRow({ entry }: { entry: HistoryEntry }): React.ReactElement {
  const [pending, setPending] = useState(false);
  const client = useQueryClient();
  const canUndo = entry.undoneAt === null && entry.undo.length > 0;
  const undo = async (): Promise<void> => {
    setPending(true);
    try {
      const wroteFiles = entry.changes.some(
        (c) => c.type === "file-edit" || c.type === "file-delete",
      );
      if (await undoHistory(entry.id, wroteFiles)) {
        toast.success("Undone", {
          ...MANAGER_TOAST,
          description: entry.summary,
        });
      }
    } finally {
      setPending(false);
      // The rules changed back too, not only History.
      void client.invalidateQueries({ queryKey: kmKeys.all });
    }
  };
  return (
    <li className="grid min-h-8 grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-1 text-sm">
      <span className="font-medium leading-5 text-text-secondary">
        {entry.summary}
        <span className="block text-xs font-normal text-text-tertiary">
          {dayLabel(entry.at, new Date())}
          {entry.undoneAt && ", taken back"}
        </span>
      </span>
      {canUndo && (
        <Button
          variant="outline"
          size="sm"
          disabled={pending}
          onClick={() => void undo()}
        >
          {pending && <Loader2 className="animate-spin" />}
          Undo
        </Button>
      )}
    </li>
  );
}

/**
 * "Says the same as": the other notes with these words, each one click away,
 * and "Keep this one", which deletes the others (asked first, with Undo).
 */
function SameSection({
  same,
  busy,
  locked,
  onSelect,
  onKeepThis,
}: {
  same: readonly KnowledgeItemView[];
  busy: boolean;
  locked: boolean;
  onSelect: (id: string) => void;
  onKeepThis: () => void;
}): React.ReactElement {
  const n = same.length;
  return (
    <PaneSection
      title={`${n + 1} memories say the same thing`}
      aside={
        <LockedHint locked={locked}>
          <Button
            // Red text before; the red fill is on the confirm it opens.
            variant="ghost"
            size="sm"
            disabled={busy || locked}
            onClick={onKeepThis}
            className="h-7 px-2 text-xs font-medium"
          >
            Keep this one
          </Button>
        </LockedHint>
      }
    >
      <p className="mb-1 text-xs text-text-tertiary">
        Keep this one deletes the other {n === 1 ? "note" : `${n} notes`}. It
        asks first, and you can undo it.
      </p>
      <ul className="-mx-2 grid">
        {same.slice(0, LINKED_SHOWN).map((other) => (
          <li key={other.id} className="min-w-0">
            <Button
              variant="ghost"
              size="sm"
              title={ruleWords(other)}
              onClick={() => onSelect(other.id)}
              className="h-8 w-full min-w-0 justify-start px-2 text-left"
            >
              <span className="min-w-0 truncate">{ruleWords(other)}</span>
            </Button>
          </li>
        ))}
        {n > LINKED_SHOWN && (
          <li className="px-2 text-xs text-text-tertiary">
            and {n - LINKED_SHOWN} more
          </li>
        )}
      </ul>
    </PaneSection>
  );
}

/**
 * "Claude can't find it": MEMORY.md does not list the note. The Needs you
 * card's own fix, run from here (the same code as `harbor needs fix`): a row
 * for it, and for the other unlisted notes of its folder on the same card,
 * at the end of MEMORY.md. The Harbor app shows the diff first.
 */
function AddToIndex({
  finding,
  option,
  locked,
}: {
  finding: Finding;
  option: Finding["options"][number];
  locked: boolean;
}): React.ReactElement {
  const apply = useApplyDecision();
  const client = useQueryClient();
  const others = finding.evidence.length - 1;
  const run = (): void => {
    apply.mutate(
      { finding, option },
      {
        onSuccess: ({ historyId, wroteFiles }) => {
          void client.invalidateQueries({ queryKey: kmKeys.all });
          toast.success("Added to MEMORY.md", {
            ...MANAGER_TOAST,
            description: "Claude sees it listed from its next chat.",
            action: historyId
              ? {
                  label: "Undo",
                  onClick: () =>
                    void undoHistory(historyId, wroteFiles).finally(() => {
                      void client.invalidateQueries({ queryKey: kmKeys.all });
                    }),
                }
              : undefined,
          });
        },
        onError: (error) => {
          if (error instanceof CancelledError) return;
          if (error instanceof DecisionError) {
            managerError("MEMORY.md was not changed", error.message);
            return;
          }
          managerApiError(
            "MEMORY.md was not changed",
            error,
            "km add to index",
          );
        },
      },
    );
  };
  return (
    <div className="mt-3 flex items-center gap-2">
      <LockedHint locked={locked}>
        <Button
          variant="outline"
          size="sm"
          disabled={locked || apply.isPending}
          aria-busy={apply.isPending || undefined}
          onClick={run}
        >
          Add to MEMORY.md
        </Button>
      </LockedHint>
      {others > 0 && (
        <span className="text-xs text-text-tertiary">
          With {others} more {others === 1 ? "note" : "notes"} Claude can&apos;t
          find in this folder
        </span>
      )}
    </div>
  );
}

interface MoveTarget {
  key: string;
  label: string;
  detail: string;
  to: ItemTarget;
}

/** Where a rule can go from here: Harbor (every agent), or another rules file in its project. */
export function moveTargets(
  item: KnowledgeItemView,
  places: readonly KnowledgeItemView[],
  items: readonly KnowledgeItemView[],
  repoNames: ReadonlyMap<string, string>,
): MoveTarget[] {
  if (kindOf(item.source.kind) !== "files" && item.source.kind !== "harbor") {
    return [];
  }
  const written = new Set(places.map((p) => p.source.path));
  const targets: MoveTarget[] = [];
  if (!places.some((p) => p.source.kind === "harbor")) {
    targets.push({
      key: "harbor",
      label: "Harbor",
      detail: "Every agent gets it when it's useful",
      to: { kind: "harbor", repoId: item.repoId },
    });
  }
  const sameProject = items.filter((i) => i.repoId === item.repoId);
  for (const file of ruleFileChoices(sameProject, repoNames)) {
    if (written.has(file.path)) continue;
    targets.push({
      key: file.path,
      label: file.label,
      detail: `Read by ${file.readers.map((id) => AGENTS[id].name).join(", ") || "no agent yet"}`,
      to: { kind: "file", path: file.path },
    });
  }
  return targets;
}

/** Past this many lines a body folds, with "Show all" under it. */
const FOLD_LINES = 10;
/** The body's line height, px: 22px lines, so 10 lines are 220px. */
const BODY_LINE_PX = 22;

/** A note or a long rule: shown as a body (markdown, paragraphs, folded), not a title. */
function isBody(text: string): boolean {
  return text.length > LONG_RULE || text.includes("\n");
}

/**
 * Long one-paragraph text (most notes are one line in their file) in
 * paragraphs of about three sentences, so it reads. Text that already has
 * its own lines keeps them.
 */
export function readableParagraphs(text: string): string {
  if (text.includes("\n") || text.length <= 320) return text;
  const sentences = text.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/);
  const out: string[] = [];
  for (let at = 0; at < sentences.length; at += 3) {
    out.push(sentences.slice(at, at + 3).join(" "));
  }
  return out.join("\n\n");
}

/**
 * An image in a rule shows as its alt text, never loaded: a rules file from a
 * cloned repo could hold `![](https://someone.example/x)` and learn each time
 * the rule is opened, and from where.
 */
export function RuleImage({
  alt,
}: {
  alt?: string;
}): React.ReactElement | null {
  const words = alt?.trim();
  return words ? <span className="text-text-secondary">[{words}]</span> : null;
}

const RULE_MARKDOWN_PARTS = { img: RuleImage };

/**
 * A note's or a long rule's words: its markdown rendered (lists, bold,
 * code, links; never raw HTML, never a remote image), folded after
 * {@link FOLD_LINES} lines.
 */
function RuleBody({ text }: { text: string }): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = box.current;
    if (el) setLong(el.scrollHeight > FOLD_LINES * BODY_LINE_PX + 4);
  }, [text]);
  return (
    <div>
      <div
        ref={box}
        style={open ? undefined : { maxHeight: FOLD_LINES * BODY_LINE_PX }}
        className={cn(
          "overflow-hidden break-words text-sm leading-[22px] text-text-primary",
          "[&_a]:underline [&_a]:underline-offset-2 [&_li]:mb-0.5 [&_ol]:mb-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_p:last-child]:mb-0 [&_p]:mb-2 [&_strong]:font-semibold [&_ul]:mb-2 [&_ul]:list-disc [&_ul]:pl-5",
          "[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:text-xs",
          "[&_h1]:mb-1 [&_h1]:font-semibold [&_h2]:mb-1 [&_h2]:font-semibold [&_h3]:mb-1 [&_h3]:font-semibold",
        )}
      >
        <ReactMarkdown components={RULE_MARKDOWN_PARTS}>
          {readableParagraphs(text)}
        </ReactMarkdown>
      </div>
      {(long || open) && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setOpen((now) => !now)}
          className="-mx-2 mt-1 h-7 px-2 text-xs text-text-tertiary"
        >
          {open ? "Show less" : "Show all"}
        </Button>
      )}
    </div>
  );
}

/** The block of facts: one bordered box, a row per fact. */
function PropRows({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <dl className="mt-3 divide-y divide-border rounded-lg border border-border text-xs">
      {children}
    </dl>
  );
}

/** One fact, 36px: its label on the left, its value or its control on the right. */
function PropRow({
  label,
  title,
  children,
}: {
  label: string;
  /** The whole value, for a row too narrow to show it. */
  title?: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="flex h-9 items-center gap-3 px-3">
      <dt className="flex-none text-text-tertiary">{label}</dt>
      <dd
        title={title}
        className="m-0 ml-auto min-w-0 truncate text-right text-text-primary"
      >
        {children}
      </dd>
    </div>
  );
}

/** The words box is at least this tall, px: about six lines. */
const WORDS_MIN_PX = 132;
/** It grows with its words up to this share of the window, then scrolls. */
const WORDS_MAX_SHARE = 0.6;

/** The words being typed, and what the box and the footer do with them. */
interface RuleEdit {
  /** Whether its words can be changed here: a skill is a whole folder. */
  editable: boolean;
  draft: string;
  setDraft: (text: string) => void;
  /** The words differ from the saved ones: the footer offers Save changes. */
  changed: boolean;
  pending: boolean;
  /** It is in a file and this is a plain browser: saving needs the desktop app. */
  needsApp: boolean;
  /** At least one place is a file (not only Harbor). */
  inFile: boolean;
  box: React.RefObject<HTMLTextAreaElement | null>;
  submit: () => void;
  /** Puts the saved words back. */
  cancel: () => void;
}

/**
 * The rule's words, edited in place: they are always in a box, so typing is
 * the edit. ⌘Enter or Save changes saves, Escape or Cancel puts them back.
 * Every place it is written gets the new words. A Harbor rule is saved by
 * the server; a rule in a file is written by the Harbor app, which shows the
 * change first. E in the list, or Edit in a row's menu, puts the cursor in
 * the box. Skills are whole files, so they are not edited here.
 */
function useRuleEdit(
  item: KnowledgeItemView,
  places: readonly KnowledgeItemView[],
  editRequest: number,
): RuleEdit {
  const [draft, setDraft] = useState(item.text);
  // The words the draft started from, and the ones just sent to be saved.
  const [base, setBase] = useState(item.text);
  const [sent, setSent] = useState<string | null>(null);
  const client = useQueryClient();
  const save = useMutation({
    // Every place the rule is written is saved in one change: one question
    // from the Harbor app, one entry in History, one Undo.
    mutationFn: async (text: string): Promise<string[]> => {
      const [first, ...rest] = places;
      if (!first) return [];
      const { historyId } = await saveItemText(first, text, rest);
      return historyId ? [historyId] : [];
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: kmKeys.all });
    },
  });
  const box = useRef<HTMLTextAreaElement>(null);
  const editable = item.source.kind !== "skill";
  const inFile = places.some((p) => p.source.kind !== "harbor");
  const needsApp = inFile && !harborBridge();
  const words = draft.trim();
  const changed = words !== "" && words !== item.text && words !== sent;
  const lastRequest = useRef(editRequest);

  // The saved words changed under the box (a save landed, an Undo): a box
  // nobody typed in since follows them; typed words stay.
  if (base !== item.text) {
    setBase(item.text);
    if (words === base || words === sent) setDraft(item.text);
    setSent(null);
  }

  // E in the list, or Edit in a row's menu, puts the cursor at the end of
  // the words; only a new request does.
  useEffect(() => {
    if (editRequest === lastRequest.current) return;
    lastRequest.current = editRequest;
    const el = box.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [editRequest]);

  const submit = (): void => {
    if (!changed || save.isPending) return;
    if (needsApp) {
      managerError(OPEN_IN_APP, OPEN_IN_APP_HINT);
      return;
    }
    save.mutate(words, {
      onSuccess: (historyIds) => {
        setSent(words);
        toast.success("Saved", {
          ...MANAGER_TOAST,
          description: inFile
            ? places.length > 1
              ? `All ${places.length} places have the new words.`
              : "The file has the new words."
            : "Your agents get the new words from now on.",
          action:
            historyIds.length > 0
              ? {
                  label: "Undo",
                  onClick: () =>
                    void (async () => {
                      for (const id of [...historyIds].reverse()) {
                        if (!(await undoHistory(id, inFile))) break;
                      }
                    })().finally(() => {
                      void client.invalidateQueries({ queryKey: kmKeys.all });
                    }),
                }
              : undefined,
        });
      },
      onError: (error) => {
        // Cancel in the diff dialog is the person's choice: no error toast.
        if (error instanceof CancelledError) return;
        if (error instanceof DecisionError) {
          managerError("That was not saved", error.message);
          return;
        }
        managerApiError("That was not saved", error, "km rule edit");
      },
    });
  };

  return {
    editable,
    draft,
    setDraft,
    changed,
    pending: save.isPending,
    needsApp,
    inFile,
    box,
    submit,
    cancel: () => setDraft(item.text),
  };
}

/**
 * The words at the top of the pane: a box to type in for a rule or a note,
 * with one quiet line under it that says where a save goes. A skill's words
 * are read only: a title, or its markdown when it is long.
 */
function RuleText({
  item,
  places,
  edit,
}: {
  item: KnowledgeItemView;
  places: readonly KnowledgeItemView[];
  edit: RuleEdit;
}): React.ReactElement {
  const { box, draft } = edit;

  // The box is as tall as its words, between about six lines and 60% of the
  // window; past that it scrolls. A height the person dragged it to holds.
  const dragged = useRef<number | null>(null);
  const fitted = useRef(0);
  const fit = useCallback((): void => {
    const el = box.current;
    if (!el || dragged.current !== null || el.clientWidth === 0) return;
    el.style.height = "auto";
    const max = Math.max(WORDS_MIN_PX, window.innerHeight * WORDS_MAX_SHARE);
    // scrollHeight leaves out the 1px border on each side.
    const height = Math.min(Math.max(el.scrollHeight + 2, WORDS_MIN_PX), max);
    el.style.height = `${height}px`;
    fitted.current = height;
  }, [box]);
  useEffect(fit, [fit, draft]);
  // The pane eases open from no width, so the first measure can come too
  // early: measure again whenever the box's width changes.
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const watch = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit();
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, [box, fit]);

  if (!edit.editable) {
    // A long skill reads as a body: its markdown, folded.
    if (isBody(item.text)) return <RuleBody text={ruleWords(item)} />;
    return (
      <p dir="auto" className={PANE_TITLE}>
        {ruleWords(item)}
      </p>
    );
  }
  const saves = edit.inFile
    ? places.length > 1
      ? `to all ${places.length} places`
      : "to the file"
    : "in Harbor";
  return (
    <div>
      <Label htmlFor={`rule-${item.id}`} className="sr-only">
        {kindOf(item.source.kind) === "notes"
          ? "The memory\u2019s words"
          : "The rule\u2019s words"}
      </Label>
      <Textarea
        id={`rule-${item.id}`}
        ref={box}
        value={draft}
        onChange={(event) => edit.setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            // The first Escape is the box's: it puts the words back, or
            // leaves the box. The next one closes the pane.
            event.stopPropagation();
            if (edit.changed) edit.cancel();
            else event.currentTarget.blur();
          }
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            edit.submit();
          }
        }}
        onPointerUp={(event) => {
          // A drag on the corner handle: keep the height the person chose.
          const height = event.currentTarget.offsetHeight;
          if (Math.abs(height - fitted.current) > 2) dragged.current = height;
        }}
        rows={6}
        aria-describedby={`rule-${item.id}-status`}
        className="min-h-[132px] resize-y px-2.5 py-1.5 text-xs leading-5 text-text-primary md:text-xs"
      />
      <p
        id={`rule-${item.id}-status`}
        className="mt-1.5 text-xs text-text-tertiary"
      >
        {edit.needsApp
          ? OPEN_IN_APP_HINT
          : edit.changed
            ? `Not saved yet. ${shortcut("Enter")} saves ${saves}.`
            : `Type to change it. It saves ${saves}.`}
      </p>
    </div>
  );
}
