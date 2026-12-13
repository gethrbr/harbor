/**
 * The chat's Memory view: every rule this project's agents get, from inside
 * Threads. Each row says who taught it (the agent and the chat it was learned
 * in, one click away), which agents got it in a chat here and which get it
 * but have not been sent it yet, and its record (sent, broke, stopped a
 * command). The most useful sit on top; a pick narrows it to one agent.
 *
 * Every number is a record: Knowledge's own items and counts
 * (`useKnowledgeItems`), what the project's recent chats got
 * (`session-rules`, at most 10 chats, the newest of each agent first), and
 * the chat each rule was learned in (`session-rules/origins`).
 *
 * One click each, with Undo: edit the words, turn it off, move it between
 * this project and every project. Harbor rules reach every agent by design;
 * there is no per-agent target in the data, so there is no "Not for Codex".
 * A rule written in a file opens on Knowledge, where its file is edited.
 */
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { motion, useReducedMotion } from "framer-motion";
import { useNavigate } from "react-router";
import { toast } from "sonner";

import { AgentLogo } from "@/components/km/agent-logo";
import { useKnowledgeItems, useSummary } from "@/components/km/api";
import { useWriteItems } from "@/components/km/item-writes";
import { AGENTS, SOURCE_LABELS } from "@/components/km/model";
import { KM_FOCUS } from "@/components/km/parts";
import { KM_PATHS } from "@/components/km/paths";
import { undoAll } from "@/components/km/skill-sheet";
import { useFoundAgents } from "@/components/km/summary";
import { Button } from "@/components/ui/button";
import { SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { describeApiError } from "@/lib/api/error-message";
import type { AgentId } from "@/lib/api/knowledge-contract";
import { useEditRule, useTurnRule } from "@/lib/api/rule-actions";
import { useRuleOrigins, useSessionRules } from "@/lib/api/session-rules";
import { cn } from "@/lib/utils";

import { CROSSFADE } from "./chat-motion";
import { learningPath } from "./memory-preview";
import {
  chatProjectOf,
  chatsToRead,
  conventionIdOf,
  type MemoryRow,
  memoryRows,
  recordParts,
  rowsFor,
  shortDay,
} from "./memory-reach";
import type { AgentThread } from "./model";
import { ROW_SPRING } from "./motion";
import {
  useListedThreads,
  useOpenChat,
  useSessionAgents,
} from "./use-session-agents";

/** At most this many of the project's chats are read for who got what. */
const CHATS_READ = 10;

/** The view's data: the project's rules with their reach and record. */
function useMemoRows(thread: AgentThread): {
  projectName: string | null;
  projectId: string | null;
  rows: MemoryRow[] | null;
  agents: AgentId[];
  chatsRead: number;
  error: boolean;
} {
  const summary = useSummary();
  const items = useKnowledgeItems();
  const { agents } = useFoundAgents();
  const threads = useListedThreads();
  const agentOf = useSessionAgents();
  const repos = useMemo(() => summary.data?.repos ?? [], [summary.data]);
  const project = chatProjectOf(thread, repos);
  const sessions = useMemo(() => {
    const projectId = chatProjectOf(thread, repos)?.id ?? null;
    const here = threads.filter((each) =>
      projectId
        ? chatProjectOf(each, repos)?.id === projectId
        : each.cwd === thread.cwd,
    );
    // This chat is always read, so its own rules count.
    const list = chatsToRead(here, CHATS_READ);
    return list.includes(thread.id)
      ? list
      : [thread.id, ...list].slice(0, CHATS_READ);
  }, [threads, repos, thread]);
  const served = useSessionRules(sessions);
  const harborIds = useMemo(
    () =>
      (items.data ?? [])
        .map(conventionIdOf)
        .filter((id): id is string => id !== null),
    [items.data],
  );
  const origins = useRuleOrigins(harborIds);
  const rows = useMemo(
    () =>
      items.data
        ? memoryRows(
            items.data,
            project?.id ?? null,
            agents,
            served.data?.rules ?? [],
            agentOf,
            origins.data ?? {},
          )
        : null,
    [items.data, project?.id, agents, served.data, agentOf, origins.data],
  );
  return {
    projectName: project?.name ?? null,
    projectId: project?.id ?? null,
    rows,
    agents,
    chatsRead: sessions.length,
    error: items.isError,
  };
}

/** The view, inside the sheet `memory-button.tsx` opens. Loaded only when opened. */
export function MemoryView({
  thread,
  focus = null,
}: {
  thread: AgentThread;
  /** Open on this one Harbor rule (a click on the chat's memory rail); null for all. */
  focus?: string | null;
}): React.ReactElement {
  const { projectName, projectId, rows, agents, chatsRead, error } =
    useMemoRows(thread);
  const [agent, setAgent] = useState<AgentId | null>(null);
  const [focused, setFocused] = useState<string | null>(focus);
  // A focused rule the list does not hold (another project's) shows them all.
  const focusRow = focused
    ? rows?.find((row) => row.conventionId === focused)
    : undefined;
  const shown = rows ? (focusRow ? [focusRow] : rowsFor(rows, agent)) : null;
  return (
    <>
      <header className="flex flex-none flex-col gap-3 border-b border-border px-5 pb-3 pt-4">
        <div className="pr-8">
          <SheetTitle className="text-sm font-medium text-text-primary">
            Memory
          </SheetTitle>
          <SheetDescription className="mt-0.5 text-xs text-text-tertiary">
            {projectName
              ? `Every rule your agents get in ${projectName}, and every project.`
              : "This chat's folder is not a Harbor project, so these are the rules for every project."}
          </SheetDescription>
        </div>
        {focusRow && rows && (
          <p className="flex items-center gap-2 text-2xs text-text-tertiary">
            One rule, from this chat.
            <button
              type="button"
              onClick={() => setFocused(null)}
              className={cn(
                "rounded text-text-secondary hover:text-text-primary",
                KM_FOCUS,
              )}
            >
              Show all {rows.length}
            </button>
          </p>
        )}
        {!focusRow && rows && rows.length > 0 && (
          <AgentFilter
            rows={rows}
            agents={agents}
            picked={agent}
            onPick={setAgent}
          />
        )}
      </header>
      <div className="quiet-scrollbar min-h-0 flex-1 overflow-y-auto">
        {error ? (
          <p className="px-5 py-6 text-xs text-text-secondary">
            Harbor could not read your rules. Open Knowledge to try again.
          </p>
        ) : !shown ? (
          <ListLoading />
        ) : shown.length === 0 ? (
          <p className="px-5 py-6 text-xs text-text-secondary">
            {agent
              ? `${AGENTS[agent].name} gets no rules here yet.`
              : "No rules here yet. Correct an agent in a chat, or use Save as rule on a message, and Harbor gives it to every agent."}
          </p>
        ) : (
          <ul aria-label="Rules your agents get">
            {shown.map((row) => (
              <MemoryRuleRow
                key={row.item.id}
                row={row}
                agents={agents}
                projectId={projectId}
                projectName={projectName}
              />
            ))}
          </ul>
        )}
      </div>
      <footer className="flex flex-none items-center gap-3 border-t border-border px-5 py-2.5 text-2xs text-text-tertiary">
        <span className="min-w-0 flex-1">
          A bright logo got it in a chat here (the last{" "}
          {chatsRead === 1 ? "chat" : `${chatsRead} chats`}). A faded one gets
          it and has not been sent it yet.
        </span>
        <FooterLink to={KM_PATHS.coverage}>Who gets what</FooterLink>
        <FooterLink to={KM_PATHS.knowledge}>Knowledge</FooterLink>
      </footer>
    </>
  );
}

function FooterLink({
  to,
  children,
}: {
  to: string;
  children: React.ReactNode;
}): React.ReactElement {
  const navigate = useNavigate();
  return (
    <button
      type="button"
      onClick={() => navigate(to)}
      className={cn(
        "flex-none rounded text-text-secondary hover:text-text-primary",
        KM_FOCUS,
      )}
    >
      {children}
    </button>
  );
}

/** All, then each agent with its count: the one filter. */
function AgentFilter({
  rows,
  agents,
  picked,
  onPick,
}: {
  rows: readonly MemoryRow[];
  agents: readonly AgentId[];
  picked: AgentId | null;
  onPick: (agent: AgentId | null) => void;
}): React.ReactElement {
  const pill = (on: boolean): string =>
    cn(
      "flex h-7 flex-none items-center gap-1.5 rounded-full px-2.5 text-2xs font-medium transition-colors duration-press",
      on
        ? "bg-neutral-200 text-text-primary"
        : "text-text-tertiary hover:bg-accent hover:text-text-secondary",
      KM_FOCUS,
    );
  return (
    <div
      role="group"
      aria-label="Show the rules of"
      className="-mx-1 flex flex-wrap items-center gap-1"
    >
      <button
        type="button"
        aria-pressed={picked === null}
        onClick={() => onPick(null)}
        className={pill(picked === null)}
      >
        All <span className="text-text-tertiary">{rows.length}</span>
      </button>
      {agents.map((id) => (
        <button
          key={id}
          type="button"
          aria-pressed={picked === id}
          onClick={() => onPick(picked === id ? null : id)}
          className={pill(picked === id)}
        >
          <AgentLogo id={id} size={14} className="size-3" />
          {AGENTS[id].name}{" "}
          <span className="text-text-tertiary">
            {rows.filter((row) => row.readers.includes(id)).length}
          </span>
        </button>
      ))}
    </div>
  );
}

function ListLoading(): React.ReactElement {
  return (
    // `.skeleton-group` (app.css): shown after 150ms, so a quick read never
    // flashes; the pulse stops under reduced motion.
    <div
      role="status"
      aria-label="Reading your rules"
      className="skeleton-group flex flex-col gap-4 px-5 py-4 motion-safe:animate-pulse"
    >
      {[0, 1, 2, 3].map((at) => (
        <div key={at} aria-hidden className="flex flex-col gap-1.5">
          <span className="h-3 w-4/5 rounded bg-muted" />
          <span className="h-2.5 w-2/5 rounded bg-muted" />
        </div>
      ))}
    </div>
  );
}

/** Each agent's logo: bright when a chat here got it, faded when it gets it but was not sent it yet. */
function Reach({
  row,
  agents,
}: {
  row: MemoryRow;
  agents: readonly AgentId[];
}): React.ReactElement {
  const words = agents
    .filter((id) => row.readers.includes(id))
    .map(
      (id) =>
        `${AGENTS[id].name} ${row.received.includes(id) ? "got it" : "not yet"}`,
    )
    .join(", ");
  return (
    <span
      role="img"
      aria-label={words || "No agent reads it"}
      className="mt-0.5 flex flex-none items-center gap-[5px]"
    >
      {agents.map((id) => {
        const reads = row.readers.includes(id);
        const got = row.received.includes(id);
        return (
          <span
            key={id}
            title={
              !reads
                ? `${AGENTS[id].name} does not read it`
                : got
                  ? `${AGENTS[id].name} got it in a chat here`
                  : `${AGENTS[id].name} gets it, not sent in a chat here yet`
            }
            className={cn(
              "inline-flex transition-opacity duration-fast",
              !reads && "invisible",
              reads && !got && "opacity-30 grayscale",
            )}
          >
            <AgentLogo id={id} size={14} className="size-[13px]" />
          </span>
        );
      })}
    </span>
  );
}

/** One rule: its words, who taught it, its record, and the one-click changes. */
function MemoryRuleRow({
  row,
  agents,
  projectId,
  projectName,
}: {
  row: MemoryRow;
  agents: readonly AgentId[];
  projectId: string | null;
  projectName: string | null;
}): React.ReactElement {
  const reduced = useReducedMotion() ?? false;
  const navigate = useNavigate();
  const openChat = useOpenChat();
  const [editing, setEditing] = useState(false);
  const { item, conventionId } = row;
  const source =
    item.source.kind === "harbor"
      ? null
      : (SOURCE_LABELS[item.source.kind] ?? item.source.path);
  // The actions lie over the record line's end on hover; the line keeps that
  // much room free then (`--actions-w`), so it ends in an ellipsis, not under them.
  const metaBox = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = metaBox.current;
    const actions = box?.querySelector<HTMLElement>("[data-row-actions]");
    if (box && actions) {
      box.style.setProperty("--actions-w", `${actions.offsetWidth}px`);
    }
  }, [editing, row, projectName]);
  const origin = row.origin
    ? `Learned in ${row.origin.from ? AGENTS[row.origin.from].name : "a chat"}${
        shortDay(row.origin.at) ? ` on ${shortDay(row.origin.at)}` : ""
      }`
    : null;
  const metaWords = [
    origin ?? (source ? `In ${source}` : "Harbor rule"),
    ...recordParts(row),
    row.here ? (projectName ?? "This project") : "Every project",
  ].join(" · ");
  return (
    <motion.li
      layout={reduced ? false : "position"}
      transition={reduced ? CROSSFADE : ROW_SPRING}
      className="group/rule relative border-b border-border px-5 py-2.5 last:border-b-0 focus-within:bg-accent hover:bg-accent"
    >
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          {editing && conventionId ? (
            <EditWords
              conventionId={conventionId}
              text={item.text}
              onDone={() => setEditing(false)}
            />
          ) : (
            <p
              dir="auto"
              className="line-clamp-3 text-xs leading-5 text-text-primary"
            >
              {item.text}
            </p>
          )}
          {/* The record line, with the row's actions laid over its own last
              line so both share one baseline. */}
          <div ref={metaBox} className="relative mt-0.5">
            <p
              title={metaWords}
              className="flex min-w-0 items-center gap-x-1.5 whitespace-nowrap text-2xs leading-5 text-text-tertiary group-focus-within/rule:pr-[var(--actions-w)] group-hover/rule:pr-[var(--actions-w)]"
            >
              {/* Where it came from gives way last: the record behind it shrinks first. */}
              {row.origin ? (
                <button
                  type="button"
                  onClick={() => openChat(row.origin!.sessionId)}
                  title="Open the chat it was learned in"
                  className={cn(
                    "min-w-0 truncate rounded text-text-secondary hover:text-text-primary",
                    KM_FOCUS,
                  )}
                >
                  {row.origin.from && (
                    <AgentLogo
                      id={row.origin.from}
                      size={14}
                      className="mr-1 inline-block size-3 align-[-2px]"
                    />
                  )}
                  Learned in{" "}
                  {row.origin.from ? AGENTS[row.origin.from].name : "a chat"}
                  {shortDay(row.origin.at) && ` on ${shortDay(row.origin.at)}`}
                </button>
              ) : (
                <span className="min-w-0 truncate">
                  {source ? `In ${source}` : "Harbor rule"}
                </span>
              )}
              <span className="min-w-0 shrink-[100] truncate [&>*+*]:ml-1.5">
                <span aria-hidden>·</span>
                {recordParts(row).map((part, at) => (
                  <Fragment key={part}>
                    {at > 0 && <span aria-hidden>·</span>}
                    <span
                      className={cn(
                        part.startsWith("Stopped") && "text-text-secondary",
                      )}
                    >
                      {part}
                    </span>
                  </Fragment>
                ))}
                <span aria-hidden>·</span>
                <span>
                  {row.here ? (projectName ?? "This project") : "Every project"}
                </span>
              </span>
            </p>
            {!editing && (
              <RowActions
                row={row}
                projectId={projectId}
                projectName={projectName}
                onEdit={() => setEditing(true)}
                onOpen={() => navigate(learningPath(item.id))}
              />
            )}
          </div>
        </div>
        <Reach row={row} agents={agents} />
      </div>
    </motion.li>
  );
}

/** The row's changes, shown on hover or focus: one click each, each with Undo. */
function RowActions({
  row,
  projectId,
  projectName,
  onEdit,
  onOpen,
}: {
  row: MemoryRow;
  projectId: string | null;
  projectName: string | null;
  onEdit: () => void;
  onOpen: () => void;
}): React.ReactElement {
  const turn = useTurnRule();
  const write = useWriteItems();
  const { conventionId, item } = row;
  const turnOff = (): void => {
    if (!conventionId) return;
    turn.mutate(
      { conventionId, on: false },
      {
        onSuccess: () =>
          toast.success("Turned off. No agent gets it now.", {
            action: {
              label: "Undo",
              onClick: () =>
                turn.mutate(
                  { conventionId, on: true },
                  {
                    onError: (err) =>
                      toast.error(
                        `The rule is still off: ${describeApiError(err, "turn rule on")}`,
                      ),
                  },
                ),
            },
          }),
        onError: (err) =>
          toast.error(
            `The rule is still on: ${describeApiError(err, "turn rule off")}`,
          ),
      },
    );
  };
  // A Harbor rule moves between this project and every project.
  const moveTo = row.here ? null : projectId;
  const canMove = conventionId !== null && (row.here || projectId !== null);
  const move = (): void => {
    write.mutate(
      { type: "move", items: [item], to: { kind: "harbor", repoId: moveTo } },
      {
        onSuccess: ({ historyIds, wroteFiles }) =>
          toast.success(
            moveTo
              ? `Moved to ${projectName ?? "this project"}. Only its chats get it now.`
              : "Moved to every project. Every chat gets it now.",
            {
              action:
                historyIds.length > 0
                  ? {
                      label: "Undo",
                      onClick: () => void undoAll(historyIds, wroteFiles),
                    }
                  : undefined,
            },
          ),
        onError: (err) =>
          toast.error(
            `The rule was not moved: ${describeApiError(err, "move rule")}`,
          ),
      },
    );
  };
  const action = cn(
    "rounded text-text-tertiary hover:text-text-primary disabled:opacity-50",
    KM_FOCUS,
  );
  return (
    <div
      data-row-actions
      className="absolute bottom-0 right-0 flex h-5 items-center gap-3 bg-accent pl-3 text-2xs leading-5 opacity-0 transition-opacity duration-press focus-within:opacity-100 group-hover/rule:opacity-100"
    >
      {conventionId && (
        <button type="button" onClick={onEdit} className={action}>
          Edit
        </button>
      )}
      {conventionId && (
        <button
          type="button"
          onClick={turnOff}
          disabled={turn.isPending}
          className={action}
        >
          Turn off
        </button>
      )}
      {canMove && (
        <button
          type="button"
          onClick={move}
          disabled={write.isPending}
          className={action}
        >
          {moveTo
            ? `Move to ${projectName ?? "this project"}`
            : "Move to every project"}
        </button>
      )}
      <button type="button" onClick={onOpen} className={action}>
        Open in Knowledge
      </button>
    </div>
  );
}

/** The rule's words in place, saved for every agent, with Undo back to the old words. */
function EditWords({
  conventionId,
  text,
  onDone,
}: {
  conventionId: string;
  text: string;
  onDone: () => void;
}): React.ReactElement {
  const edit = useEditRule();
  const [words, setWords] = useState(text);
  const box = useRef<HTMLTextAreaElement>(null);
  // Edit was clicked to type: the words take the focus, caret at the end.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const trimmed = words.trim();
  const unchanged = trimmed === text.trim();
  const save = (): void => {
    if (trimmed === "" || unchanged) return;
    edit.mutate(
      { conventionId, text: trimmed },
      {
        onSuccess: () => {
          onDone();
          toast.success(
            "Rule changed. Agents get the new words from their next session.",
            {
              action: {
                label: "Undo",
                onClick: () =>
                  edit.mutate(
                    { conventionId, text },
                    {
                      onError: (err) =>
                        toast.error(
                          `The new words stay: ${describeApiError(err, "edit rule")}`,
                        ),
                    },
                  ),
              },
            },
          );
        },
        onError: (err) =>
          toast.error(`Not saved: ${describeApiError(err, "edit rule")}`),
      },
    );
  };
  return (
    <div className="flex flex-col gap-2">
      <Textarea
        ref={box}
        aria-label="Rule"
        value={words}
        onChange={(event) => setWords(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            onDone();
          }
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) save();
        }}
        className="min-h-16 text-xs"
      />
      <div className="flex items-center justify-end gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onDone}
          className="h-7 text-xs"
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={edit.isPending || trimmed === "" || unchanged}
          onClick={save}
          className="h-7 text-xs"
        >
          {edit.isPending ? "Saving" : "Save"}
        </Button>
      </div>
    </div>
  );
}
