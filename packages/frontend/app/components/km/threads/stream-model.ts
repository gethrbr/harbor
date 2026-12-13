/**
 * What a live answer says about itself, worked out from its parts: which kind
 * of tool each line is, what the agent is doing right now ("Running npm
 * test"), how a run of tools folds into one line ("Ran 6 commands"), and the
 * elapsed time. Pure, so the chat's words are tested without drawing it.
 */
import type { ThreadLearning } from "./model";
import type { LivePart, LiveSave } from "./use-thread-run";

/** The kinds a tool line is drawn as; each has its own icon and verbs. */
export type ToolKind =
  /** Harbor's own save tool (`harbor_record_learning`), said in plain words. */
  | "harbor"
  | "shell"
  | "read"
  | "edit"
  | "search"
  | "web-search"
  | "web-fetch"
  | "agent"
  | "other";

/**
 * Tool names as the six agents send them (Claude Code's `Bash`, Codex's
 * `Shell`, Gemini's `run_shell_command`, Copilot's `bash`), lowercased.
 */
const KIND_BY_NAME: Record<string, ToolKind> = {
  bash: "shell",
  shell: "shell",
  run_shell_command: "shell",
  bashoutput: "shell",
  read: "read",
  view: "read",
  read_file: "read",
  read_many_files: "read",
  list: "read",
  ls: "read",
  list_directory: "read",
  notebookread: "read",
  edit: "edit",
  multiedit: "edit",
  write: "edit",
  create: "edit",
  delete: "edit",
  replace: "edit",
  write_file: "edit",
  str_replace_editor: "edit",
  notebookedit: "edit",
  patch: "edit",
  grep: "search",
  glob: "search",
  search: "search",
  search_file_content: "search",
  codebase_search: "search",
  websearch: "web-search",
  google_web_search: "web-search",
  web_search: "web-search",
  webfetch: "web-fetch",
  web_fetch: "web-fetch",
  fetch: "web-fetch",
  task: "agent",
  agent: "agent",
};

/**
 * Harbor's save tool, however an agent names it: `mcp__harbor__harbor_record_learning`
 * (Claude Code), `harbor_record_learning` (Codex), `harbor_harbor_record_learning` (OpenCode).
 */
export function isHarborSaveTool(name: string): boolean {
  return /(^|_)harbor_record_learning$/i.test(name.trim());
}

export function toolKind(name: string): ToolKind {
  if (isHarborSaveTool(name)) return "harbor";
  return KIND_BY_NAME[name.toLowerCase()] ?? "other";
}

/** A save Harbor answered with no id: nothing new was saved (known already, refused, failed). */
export const notSaved = (save: LiveSave | undefined): boolean =>
  save?.answer !== undefined && save.answer.ref === null;

/**
 * A save in the answer coming in, as the "Harbor learned" card reads it: its words
 * and type from what the agent sent, its id and state from Harbor's answer.
 */
export function liveLearning(save: LiveSave): ThreadLearning {
  const ref = save.answer?.ref ?? null;
  return {
    id: ref ?? `saving ${save.call ?? save.text}`,
    shortId: ref,
    text: save.text,
    kind: ref?.startsWith("pref_") ? "PREFERENCE" : save.type,
    status: save.answer?.live ? "live" : "staged",
    createdAt: "",
    sessionId: "",
    said: null,
    recommendationId: null,
    rule: null,
    messageIndex: null,
  };
}

/** A path as the person reads it: the home folder as `~`. */
export function shortPath(detail: string): string {
  return detail.replace(/\/Users\/[^/\s]+/g, "~");
}

/** The last piece of a path ("thread-view.tsx"), or the words as they are. */
function lastSegment(detail: string): string {
  const trimmed = detail.trim().replace(/\/+$/, "");
  if (/\s/.test(trimmed)) return trimmed;
  const segment = trimmed.split("/").pop();
  return segment && segment !== "" ? segment : trimmed;
}

/** A web address as its site ("github.com"). */
function siteOf(detail: string): string {
  try {
    return new URL(detail.trim()).hostname.replace(/^www\./, "");
  } catch {
    return detail.trim();
  }
}

/** One line long enough to read in the status, never a paragraph. */
function clip(text: string, max = 48): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

interface Verbs {
  /** While it runs: "Running". */
  now: string;
  /** Once it is done: "Ran". */
  done: string;
}

const VERBS: Record<ToolKind, Verbs> = {
  harbor: { now: "Saving to Harbor", done: "Saved to Harbor" },
  shell: { now: "Running", done: "Ran" },
  read: { now: "Reading", done: "Read" },
  edit: { now: "Editing", done: "Edited" },
  search: { now: "Searching", done: "Searched" },
  "web-search": { now: "Looking online", done: "Looked online" },
  "web-fetch": { now: "Reading", done: "Read" },
  agent: { now: "Running an agent", done: "Ran an agent" },
  other: { now: "Using", done: "Used" },
};

/** The verb a tool line opens with: "Running" while it is the live one, else "Ran". */
export function toolVerb(name: string, live: boolean): string {
  const kind = toolKind(name);
  if (kind === "other") return live ? `Using ${name}` : name;
  const verbs = VERBS[kind];
  return live ? verbs.now : verbs.done;
}

/** What the agent is doing, in a few words, for one tool it is using. */
export function toolActivity(name: string, detail: string): string {
  const kind = toolKind(name);
  const what = detail.trim();
  switch (kind) {
    case "harbor":
      return "Saving to Harbor";
    case "shell":
      return what ? `Running ${clip(what, 40)}` : "At the terminal";
    case "read":
      return what ? `Reading ${clip(lastSegment(what))}` : "Reading files";
    case "edit":
      return what ? `Editing ${clip(lastSegment(what))}` : "Editing files";
    case "search":
      return what ? `Searching ${clip(what, 40)}` : "Searching the code";
    case "web-search":
      return "Looking online";
    case "web-fetch":
      return what ? `Reading ${clip(siteOf(what))}` : "Reading a web page";
    case "agent":
      return "Running an agent";
    default:
      return `Using ${clip(name, 32)}`;
  }
}

/**
 * The status word under a live answer: "Thinking" before anything came,
 * the newest tool's activity while one is the last thing that came, and
 * "Writing" while the words stream.
 */
export function activityLabel(parts: readonly LivePart[]): string {
  // Words you sent while it worked do not change what it is doing now.
  const last = parts.filter((part) => part.kind !== "said").at(-1);
  if (!last) return "Thinking";
  if (last.kind === "tool") return toolActivity(last.name, last.detail);
  return "Writing";
}

/** One tool in a live answer, with its place among the parts. */
export interface ToolStep {
  index: number;
  name: string;
  detail: string;
  /** Harbor's save tool: what it saved. */
  saved?: LiveSave;
}

/**
 * A live answer as drawn: runs of text, runs of tools between them, the
 * words you sent while it worked, where they went in, and under a save to
 * Harbor, what was saved ("Harbor learned").
 */
export type StreamSegment =
  | { kind: "text"; index: number; text: string }
  | { kind: "tools"; index: number; steps: ToolStep[] }
  | { kind: "said"; index: number; text: string; at: string }
  | { kind: "saved"; index: number; save: LiveSave };

/** Tools that came one after another fold into one segment. */
export function segmentsOf(parts: readonly LivePart[]): StreamSegment[] {
  const segments: StreamSegment[] = [];
  parts.forEach((part, index) => {
    if (part.kind === "text") {
      segments.push({ kind: "text", index, text: part.text });
      return;
    }
    if (part.kind === "said") {
      segments.push({ kind: "said", index, text: part.text, at: part.at });
      return;
    }
    const step: ToolStep = {
      index,
      name: part.name,
      detail: part.detail,
      ...(part.saved ? { saved: part.saved } : {}),
    };
    const last = segments[segments.length - 1];
    if (last?.kind === "tools") last.steps.push(step);
    else segments.push({ kind: "tools", index, steps: [step] });
    // What Harbor saved shows right under the tool that saved it, unless nothing new was.
    if (part.saved && !notSaved(part.saved)) {
      segments.push({ kind: "saved", index, save: part.saved });
    }
  });
  return segments;
}

/** How a count of one kind reads: verb, singular, plural. */
const SUMMARY: Record<ToolKind, [string, string, string]> = {
  harbor: ["Saved", "learning to Harbor", "learnings to Harbor"],
  shell: ["Ran", "command", "commands"],
  read: ["Read", "file", "files"],
  edit: ["Edited", "file", "files"],
  search: ["Ran", "search", "searches"],
  "web-search": ["Looked online", "time", "times"],
  "web-fetch": ["Read", "web page", "web pages"],
  agent: ["Ran", "agent", "agents"],
  other: ["Used", "tool", "tools"],
};

/**
 * A run of tools in one line, kinds in the order they first came:
 * "Ran 6 commands", "Ran 2 commands, read 3 files".
 */
export function toolSummary(steps: readonly ToolStep[]): string {
  const counts = new Map<ToolKind, number>();
  for (const step of steps) {
    const kind = toolKind(step.name);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const phrases = [...counts].map(([kind, count]) => {
    const [verb, one, many] = SUMMARY[kind];
    if (kind === "web-search") {
      return count === 1 ? verb : `${verb} ${count} ${many}`;
    }
    return `${verb} ${count} ${count === 1 ? one : many}`;
  });
  // The first phrase keeps its capital; the ones after it read on in lower case.
  return phrases
    .map((phrase, index) =>
      index === 0 ? phrase : phrase.charAt(0).toLowerCase() + phrase.slice(1),
    )
    .join(", ");
}

/** A run with this many tools or more folds under one summary line. */
export const FOLD_AT = 4;

/** Elapsed time as a clock reads it: "0:07", "1:42", "1:02:05". */
export function clockText(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  const ss = String(seconds).padStart(2, "0");
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${ss}`;
  return `${minutes}:${ss}`;
}
