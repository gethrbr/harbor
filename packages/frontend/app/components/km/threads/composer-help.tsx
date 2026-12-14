/**
 * What the box offers as you type, and what it keeps for you:
 *
 * - `/` at the start opens a short menu: Harbor's own commands (/rule saves
 *   a rule for this project, /howto asks the agent to follow one of Harbor's
 *   how-tos, picked from a second menu, /recall (or /memory) searches
 *   Harbor's memory and puts a line naming what it found in the box, /handoff asks the agent for a handoff
 *   note, /clear starts a new chat in the same folder), then the agent's built-in
 *   commands that work headless (`agent-builtins.ts`: some go to the agent,
 *   some Harbor answers itself), then the agent's own custom commands
 *   (Claude Code's `.claude/commands`, read by the desktop app, never
 *   written), which go to the agent as typed.
 * - `@` opens the chat folder's files (the desktop app's `git ls-files`),
 *   filtered as you type; picking one puts its path in.
 * - The words not sent yet are kept per chat (`drafts.ts`).
 *
 * The page hands the box what it needs through `ComposerHelpContext`, so the
 * chat view in between does not have to.
 */
import { createContext, Fragment, useEffect, useRef, useState } from "react";

import {
  ArrowUpRight,
  AtSign,
  BookOpen,
  CornerDownLeft,
  Search,
  SquareSlash,
} from "lucide-react";
import { Link } from "react-router";

import { type AgentBuiltin, builtinsFor } from "./agent-builtins";
import type { MemoryHit, MemorySearch } from "./memory-search";
import type { AgentCommand, ThreadUsage } from "./model";
import { agentName, threadsBridge } from "./model";
import { type HowToHere, howToInstruction } from "./work-here";

/** What the page gives the box under one chat. */
export interface ComposerHelp {
  /** Where this box's unsent words are kept: the chat's id, or "new". Null keeps none. */
  draftKey: string | null;
  vendor: string | null;
  /** The chat's folder: its files for `@`, its commands for `/`. */
  cwd: string | null;
  /** `/rule <words>`: save them as a rule. Resolves true when it was saved. */
  onRule?: (text: string) => Promise<boolean>;
  /** `/clear`: a new chat in the same folder. */
  onClear?: () => void;
  /** `/second [agent]`: ask another agent the last question, look only. Answers why not, or null when it asked. */
  onSecond?: (words: string) => string | null;
  /** What the chat used so far, for `/usage` and `/context`; absent for a new chat. */
  usage?: ThreadUsage | null;
  /** The how-tos that reach this folder, for `/howto`; absent offers no `/howto`. */
  howTos?: readonly HowToHere[];
}

export const ComposerHelpContext = createContext<ComposerHelp | null>(null);

/** One line of the menu. */
export interface MenuItem {
  key: string;
  /** What shows: `/rule`, or a file's path. */
  label: string;
  hint: string;
  kind: "harbor" | "builtin" | "agent" | "file" | "howto" | "recall";
  /** The words it puts in the box, or null for one that acts at once (/clear). */
  insert: string | null;
  /** The heading it sits under in the `/` menu: "Harbor", the agent's name, "Your commands". */
  group?: string;
  /** Other names typing finds it by (`/cost` for `/usage`). */
  aliases?: readonly string[];
  /** A found rule's or how-to's page, for the line's Open (`/recall`). */
  href?: string;
}

/**
 * Which menu the words at the cursor open: `/` at the start, `/howto ` or
 * `/recall ` (`/memory `) and the words after it, or an `@` word.
 */
export type MenuQuery =
  | { kind: "slash"; query: string }
  | { kind: "howto"; query: string }
  | { kind: "recall"; query: string }
  | { kind: "mention"; query: string; start: number };

/** `/recall <words>` or `/memory <words>`: search Harbor's memory (`memory-search.ts`). */
const RECALL = /^\/(?:recall|memory)[ \t]+([^\n]*)$/;

export function menuQuery(text: string, caret: number): MenuQuery | null {
  const before = text.slice(0, caret);
  const howto = /^\/howto[ \t]+([^\n]*)$/.exec(before);
  if (howto) return { kind: "howto", query: howto[1] ?? "" };
  const recall = RECALL.exec(before);
  if (recall) return { kind: "recall", query: recall[1] ?? "" };
  if (/^\/[^\s/]*$/.test(before)) {
    return { kind: "slash", query: before.slice(1) };
  }
  const at = /(^|\s)@([^\s@]*)$/.exec(before);
  if (at) {
    return {
      kind: "mention",
      query: at[2] ?? "",
      start: before.length - (at[2] ?? "").length - 1,
    };
  }
  return null;
}

/**
 * How well `path` matches `query`, or null when it does not: every letter of
 * the query in order. Letters in the file's own name, letters in a row, and a
 * short path all count for more.
 */
export function fuzzyScore(path: string, query: string): number | null {
  if (query === "") return 1000 - path.length;
  const hay = path.toLowerCase();
  const needle = query.toLowerCase();
  const nameStart = hay.lastIndexOf("/") + 1;
  let score = 0;
  let from = 0;
  let last = -2;
  for (const letter of needle) {
    const found = hay.indexOf(letter, from);
    if (found === -1) return null;
    score += found === last + 1 ? 8 : 1;
    if (found >= nameStart) score += 4;
    last = found;
    from = found + 1;
  }
  if (hay.slice(nameStart).startsWith(needle)) score += 30;
  else if (hay.includes(needle)) score += 15;
  return score * 10 - path.length / 10;
}

/** The best `limit` files for the query, best first. */
export function filterFiles(
  files: readonly string[],
  query: string,
  limit = 8,
): string[] {
  const scored: { path: string; score: number }[] = [];
  for (const path of files) {
    const score = fuzzyScore(path, query);
    if (score !== null) scored.push({ path, score });
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return scored.slice(0, limit).map((each) => each.path);
}

/** Harbor's own commands, in the words the menu shows. */
export function harborCommands(help: ComposerHelp): MenuItem[] {
  const items: MenuItem[] = [];
  if (help.onRule) {
    items.push({
      key: "harbor:rule",
      label: "/rule",
      hint: "Save a rule for this project",
      kind: "harbor",
      insert: "/rule ",
      group: "Harbor",
    });
  }
  if (help.howTos !== undefined) {
    items.push({
      key: "harbor:howto",
      label: "/howto",
      hint: "Ask the agent to follow a how-to",
      kind: "harbor",
      insert: "/howto ",
      group: "Harbor",
    });
  }
  if (help.cwd) {
    items.push({
      key: "harbor:recall",
      label: "/recall",
      hint: "Search Harbor's memory",
      kind: "harbor",
      insert: "/recall ",
      group: "Harbor",
      aliases: ["memory"],
    });
  }
  items.push({
    key: "harbor:handoff",
    label: "/handoff",
    hint: "Ask the agent for a handoff note",
    kind: "harbor",
    insert: "/handoff",
    group: "Harbor",
  });
  if (help.onSecond) {
    items.push({
      key: "harbor:second",
      label: "/second",
      hint: "Ask another agent the same question, look only",
      kind: "harbor",
      insert: "/second ",
      group: "Harbor",
    });
  }
  if (help.onClear) {
    items.push({
      key: "harbor:clear",
      label: "/clear",
      hint: "New chat in this folder",
      kind: "harbor",
      insert: null,
      group: "Harbor",
    });
  }
  return items;
}

/**
 * The agent's built-ins for the menu, under the agent's name. One the person
 * made a custom command of the same name for is left out: theirs is the one
 * that runs.
 */
export function builtinItems(
  vendor: string | null,
  commands: readonly AgentCommand[],
): MenuItem[] {
  const own = new Set(commands.map((command) => command.name.toLowerCase()));
  return builtinsFor(vendor)
    .filter((command) => !own.has(command.name))
    .map(
      (command: AgentBuiltin): MenuItem => ({
        key: `builtin:${command.name}`,
        label: `/${command.name}`,
        hint: command.hint,
        kind: "builtin",
        insert: command.takesWords ? `/${command.name} ` : `/${command.name}`,
        group: agentName(vendor ?? ""),
        ...(command.aliases ? { aliases: command.aliases } : {}),
      }),
    );
}

/**
 * The slash menu's lines for a query: Harbor's first, then the agent's
 * built-ins, then the person's own commands. A line matches on its name or
 * on one of its other names.
 */
export function slashItems(
  help: ComposerHelp,
  commands: readonly AgentCommand[],
  query: string,
): MenuItem[] {
  const needle = query.toLowerCase();
  const own = commands.map(
    (command): MenuItem => ({
      key: `agent:${command.name}`,
      label: `/${command.name}`,
      hint:
        command.description ||
        (command.scope === "project" ? "Project command" : "Your command"),
      kind: "agent",
      insert: `/${command.name} `,
      group: "Your commands",
    }),
  );
  return [
    ...harborCommands(help),
    ...builtinItems(help.vendor, commands),
    ...own,
  ].filter((item) =>
    [item.label.slice(1), ...(item.aliases ?? [])].some((name) =>
      name.toLowerCase().includes(needle),
    ),
  );
}

/**
 * The `/howto` menu's lines: the how-tos whose title or when-line holds the
 * words, best first; picking one puts a short ask to follow it in the box.
 */
export function howToItems(
  howTos: readonly HowToHere[],
  query: string,
  limit = 8,
): MenuItem[] {
  const needle = query.trim().toLowerCase();
  const scored: { howTo: HowToHere; score: number }[] = [];
  howTos.forEach((howTo, index) => {
    const title = howTo.title.toLowerCase();
    const score =
      needle === ""
        ? 0
        : title.startsWith(needle)
          ? 0
          : title.includes(needle)
            ? 1
            : howTo.whenToUse.toLowerCase().includes(needle)
              ? 2
              : null;
    // The list's own order (most used first) breaks a tie.
    if (score !== null) scored.push({ howTo, score: score * 10_000 + index });
  });
  return scored
    .sort((a, b) => a.score - b.score)
    .slice(0, limit)
    .map(({ howTo }) => ({
      key: `howto:${howTo.id}`,
      label: howTo.title,
      hint: howTo.whenToUse,
      kind: "howto" as const,
      insert: howToInstruction(howTo.title),
    }));
}

/**
 * The `/recall` menu's lines: what Harbor's memory found for the words
 * (`memory-search.ts`). Picking one puts a short line naming it in the box;
 * its Open goes to its page.
 */
/** What the `/recall` menu says with no lines. */
export function recallEmpty(search: MemorySearch): string {
  if (search.state === "idle") return "Type what to look for.";
  if (search.state === "loading") return "Asking Harbor's memory…";
  if (search.state === "none") return search.why;
  return "Nothing in Harbor's memory matches those words.";
}

export function recallItems(hits: readonly MemoryHit[]): MenuItem[] {
  return hits.map((hit) => ({
    key: hit.key,
    label: hit.text,
    hint: hit.where,
    kind: "recall" as const,
    insert: hit.reference,
    href: hit.href,
  }));
}

/** What a sent message asks of Harbor itself, or null for words for the agent. */
export type HarborCommand =
  | { kind: "rule"; text: string }
  | { kind: "handoff"; text: string }
  | { kind: "howto"; text: string }
  | { kind: "recall"; text: string }
  | { kind: "second"; text: string }
  | { kind: "clear" };

export function harborCommand(text: string): HarborCommand | null {
  const words = text.trim();
  const rule = /^\/rule(?:\s+([\s\S]*))?$/.exec(words);
  if (rule) return { kind: "rule", text: (rule[1] ?? "").trim() };
  const handoff = /^\/handoff(?:\s+([\s\S]*))?$/.exec(words);
  // Harbor's hooks read a prompt that is "handoff" (or "handoff pick").
  if (handoff) {
    const rest = (handoff[1] ?? "").trim();
    return {
      kind: "handoff",
      text: rest === "" ? "handoff" : `handoff ${rest}`,
    };
  }
  const howto = /^\/howto(?:\s+([\s\S]*))?$/.exec(words);
  if (howto) return { kind: "howto", text: (howto[1] ?? "").trim() };
  const recall = /^\/(?:recall|memory)(?:\s+([\s\S]*))?$/.exec(words);
  if (recall) return { kind: "recall", text: (recall[1] ?? "").trim() };
  const second = /^\/second(?:\s+([\s\S]*))?$/.exec(words);
  if (second) return { kind: "second", text: (second[1] ?? "").trim() };
  if (/^\/clear$/.test(words)) return { kind: "clear" };
  return null;
}

/** Read once per folder (and again after this long), shared by every box. */
const FRESH_MS = 30_000;

interface Kept<T> {
  at: number;
  value: Promise<T>;
}

const filesKept = new Map<string, Kept<FilesState>>();
const commandsKept = new Map<string, Kept<AgentCommand[]>>();

/** Forget what was read: for tests. */
export function resetComposerHelp(): void {
  filesKept.clear();
  commandsKept.clear();
}

function kept<T>(
  map: Map<string, Kept<T>>,
  key: string,
  read: () => Promise<T>,
): Promise<T> {
  const have = map.get(key);
  if (have && Date.now() - have.at < FRESH_MS) return have.value;
  const value = read();
  map.set(key, { at: Date.now(), value });
  return value;
}

/** The folder's files as the `@` menu knows them. */
export type FilesState =
  | { state: "loading" }
  | { state: "ready"; files: string[] }
  | { state: "none"; why: string };

/** The chat folder's files, read when `wanted` first turns true. */
export function useFolderFiles(
  cwd: string | null,
  wanted: boolean,
): FilesState | null {
  const [files, setFiles] = useState<{ cwd: string; value: FilesState } | null>(
    null,
  );
  // Whether the app can list files; the call itself is looked up when used,
  // so a bridge that hands out a new function each time does not loop.
  const canList = Boolean(threadsBridge()?.threadFiles);
  useEffect(() => {
    const list = threadsBridge()?.threadFiles;
    if (!wanted || !cwd || !list) return;
    let live = true;
    void kept(filesKept, cwd, async (): Promise<FilesState> => {
      try {
        const reply = await list({ cwd });
        if (!reply.ok) return { state: "none", why: reply.error };
        if (reply.state === "not-a-repo") {
          return { state: "none", why: "Files show in a git folder only." };
        }
        return { state: "ready", files: reply.files };
      } catch {
        return { state: "none", why: "Harbor could not list the files." };
      }
    }).then((value) => {
      if (live) setFiles({ cwd, value });
    });
    return () => {
      live = false;
    };
  }, [cwd, wanted, canList]);
  if (!wanted) return null;
  if (!cwd)
    return { state: "none", why: "Pick a folder to mention its files." };
  if (!canList) {
    return { state: "none", why: "Restart Harbor to mention files." };
  }
  return files?.cwd === cwd ? files.value : { state: "loading" };
}

/** The agent's own custom commands for this folder; none for an agent without them. */
export function useAgentCommands(
  vendor: string | null,
  cwd: string | null,
  wanted: boolean,
): AgentCommand[] {
  const [commands, setCommands] = useState<{
    key: string;
    list: AgentCommand[];
  } | null>(null);
  const canRead = Boolean(threadsBridge()?.agentCommands);
  const key = vendor && cwd ? `${vendor}\0${cwd}` : null;
  useEffect(() => {
    const read = threadsBridge()?.agentCommands;
    if (!wanted || !key || !vendor || !cwd || !read) return;
    let live = true;
    void kept(commandsKept, key, async () => {
      try {
        const reply = await read({ cwd, vendor });
        return reply.ok ? reply.commands : [];
      } catch {
        return [];
      }
    }).then((list) => {
      if (live) setCommands({ key, list });
    });
    return () => {
      live = false;
    };
  }, [key, vendor, cwd, wanted, canRead]);
  return commands && commands.key === key ? commands.list : [];
}

/**
 * The menu over the box: a short list, the active line marked, with a line
 * saying why it is empty. The words keep the focus; the box's keys move it.
 */
export function ComposerMenu({
  id,
  kind,
  items,
  active,
  empty,
  onPick,
  onHover,
}: {
  id: string;
  kind: MenuQuery["kind"];
  items: readonly MenuItem[];
  active: number;
  /** What shows with no lines. */
  empty: string;
  onPick: (item: MenuItem) => void;
  onHover: (index: number) => void;
}): React.ReactElement {
  const Icon =
    kind === "slash"
      ? SquareSlash
      : kind === "howto"
        ? BookOpen
        : kind === "recall"
          ? Search
          : AtSign;
  const heading =
    kind === "slash"
      ? "Commands"
      : kind === "howto"
        ? "How-tos here"
        : kind === "recall"
          ? "Found in Harbor's memory"
          : "Files in this folder";
  const list = useRef<HTMLUListElement>(null);
  // The arrow keys move the line from the words, so the list follows it:
  // the active line (and its group heading, when it opens a group) stays in view.
  useEffect(() => {
    const line = list.current?.querySelector<HTMLElement>(
      `[id="${id}-${active}"]`,
    );
    if (!line) return;
    const before = line.previousElementSibling;
    // jsdom has no scrollIntoView.
    if (before?.getAttribute("role") === "presentation") {
      before.scrollIntoView?.({ block: "nearest" });
    }
    line.scrollIntoView?.({ block: "nearest" });
  }, [active, id]);
  return (
    <div
      className="absolute inset-x-0 bottom-full z-20 mb-1.5 overflow-hidden rounded-3xl border border-edge bg-popover py-1 text-popover-foreground shadow-float"
      // A press in the menu must not take the focus from the words.
      onPointerDown={(event) => event.preventDefault()}
    >
      <p className="flex items-center gap-1.5 px-3 pb-1 pt-1 text-2xs font-medium text-text-tertiary">
        <Icon aria-hidden className="size-3" />
        {heading}
      </p>
      {items.length === 0 ? (
        <p className="px-3 pb-1.5 pt-0.5 text-xs text-text-tertiary">{empty}</p>
      ) : (
        <ul
          ref={list}
          id={id}
          role="listbox"
          aria-label={
            kind === "slash"
              ? "Commands"
              : kind === "howto"
                ? "How-tos"
                : kind === "recall"
                  ? "Found in Harbor's memory"
                  : "Files"
          }
          className="quiet-scrollbar flex max-h-[16rem] flex-col overflow-y-auto px-1"
        >
          {items.map((item, index) => {
            const on = index === active;
            // A heading where a new group starts, when the menu holds more than one.
            const heading =
              item.group !== undefined &&
              item.group !== items[index - 1]?.group &&
              items.some((other) => other.group !== item.group)
                ? item.group
                : null;
            return (
              <Fragment key={item.key}>
                {heading !== null && (
                  <li
                    role="presentation"
                    className="px-2 pb-0.5 pt-1.5 text-2xs font-medium text-text-tertiary"
                  >
                    {heading}
                  </li>
                )}
                <li
                  id={`${id}-${index}`}
                  role="option"
                  aria-selected={on}
                  onClick={(event) => {
                    // A line's Open goes to its page; it does not pick the line.
                    if ((event.target as HTMLElement).closest("a")) return;
                    onPick(item);
                  }}
                  // The words keep the focus and move the list; this is for a
                  // line that got it another way.
                  onKeyDown={(event) => {
                    if (event.key === "Enter") onPick(item);
                  }}
                  onPointerMove={() => {
                    if (!on) onHover(index);
                  }}
                  className={
                    on
                      ? "flex cursor-default items-center gap-2.5 rounded-lg bg-highlight px-2 py-1.5"
                      : "flex cursor-default items-center gap-2.5 rounded-lg px-2 py-1.5"
                  }
                >
                  <span
                    className={
                      item.kind === "file"
                        ? "min-w-0 flex-1 truncate font-mono text-xs text-text-primary"
                        : item.kind === "howto" || item.kind === "recall"
                          ? "min-w-0 max-w-[60%] flex-none truncate text-xs text-text-primary"
                          : "flex-none font-mono text-xs text-text-primary"
                    }
                  >
                    {item.label}
                  </span>
                  {item.kind !== "file" && (
                    <span className="min-w-0 flex-1 truncate text-xs text-text-tertiary">
                      {item.hint}
                    </span>
                  )}
                  {item.href && (
                    <Link
                      to={item.href}
                      aria-label={`Open ${item.label}`}
                      className="grid size-5 flex-none place-items-center rounded text-text-tertiary hover:text-text-primary"
                    >
                      <ArrowUpRight aria-hidden className="size-3" />
                    </Link>
                  )}
                  {on && (
                    <CornerDownLeft
                      aria-hidden
                      className="size-3 flex-none text-text-tertiary"
                    />
                  )}
                </li>
              </Fragment>
            );
          })}
        </ul>
      )}
    </div>
  );
}
