/**
 * What your agents know, as a manager: its filters, who knows a rule, where a
 * rule can go, the search, the range pick and a rule's own history. Plain functions, so the screen stays
 * about layout and the rules here are tested on their own.
 */
import {
  AGENT_IDS,
  type AgentId,
  type GiveFile,
  type HistoryEntry,
  type KnowledgeItemView,
  SOURCE_KINDS,
  type SourceKind,
} from "@/lib/api/knowledge-contract";

import { AGENTS } from "./model";
import {
  ALL_PROJECTS,
  allProjectsName,
  KM_NAMES,
  KM_ONE,
  KM_PATHS,
  knowledgeTypeOf,
  type KnowledgeType,
  upperFirst,
} from "./paths";

/** The four kinds of place a rule can live, as a person names them. */
export type RuleKind = "files" | "notes" | "skills" | "harbor";

export const RULE_KINDS: readonly RuleKind[] = [
  "files",
  "notes",
  "skills",
  "harbor",
];

export const RULE_KIND_LABELS: Record<RuleKind, string> = {
  files: KM_NAMES.instructions,
  notes: KM_NAMES.memory,
  skills: KM_NAMES.skills,
  harbor: KM_NAMES.learnings,
};

/** One item's type, as its row's badge says it: "Note", "Skill". */
export const RULE_KIND_ONE: Record<RuleKind, string> = {
  files: upperFirst(KM_ONE.instructions),
  notes: upperFirst(KM_ONE.memory),
  skills: "Skill",
  harbor: upperFirst(KM_ONE.learnings),
};

/** Each type tab's kind: Instructions are the rules files. */
const TYPE_KIND: Record<KnowledgeType, RuleKind> = {
  instructions: "files",
  notes: "notes",
  skills: "skills",
  learnings: "harbor",
};

/** The type tab the URL is on (`?type=notes`), or null for All. */
export function typeFrom(params: URLSearchParams): KnowledgeType | null {
  return knowledgeTypeOf(params.get("type"));
}

/**
 * The type an address shows. Knowledge opens on Rules, so `/knowledge` with
 * no `?type=` is the rules files; the old `/memory` is notes and the old
 * `/instructions` the rules files, or Harbor's own with `?type=harbor`. Any
 * other address (a test) reads `?type=` as before.
 */
export function typeAt(
  pathname: string,
  params: URLSearchParams,
): KnowledgeType | null {
  const path = pathname.replace(/\/+$/, "");
  if (path === KM_PATHS.memory) return "notes";
  if (path === KM_PATHS.instructions) {
    return typeFrom(params) === "learnings" ? "learnings" : "instructions";
  }
  if (path === KM_PATHS.knowledge) return typeFrom(params) ?? "instructions";
  return typeFrom(params);
}

/**
 * Whether an item belongs on a type tab; every item is on All. Each tab is one
 * source (decided 2026-12-08): Rules files holds only the files, Learnings only
 * the rules Harbor keeps.
 */
export function inType(
  item: KnowledgeItemView,
  type: KnowledgeType | null,
  places?: MergedRules["places"],
): boolean {
  if (type === null) return true;
  return tabKind(item, places) === TYPE_KIND[type];
}

/**
 * The tab a merged rule is listed on. Harbor's copy leads a merged row, but a
 * rule also written in a file stays on Rules files: the copy only gives it to
 * every agent ("Give to every agent" keeps one). Learnings holds what Harbor
 * alone keeps.
 */
export function tabKind(
  rule: KnowledgeItemView,
  places?: MergedRules["places"],
): RuleKind {
  const kind = kindOf(rule.source.kind);
  if (kind !== "harbor") return kind;
  const all = places?.get(rule.id) ?? [rule];
  return all.some((p) => kindOf(p.source.kind) === "files") ? "files" : kind;
}

/** A type tab's name: "Notes". */
export function typeLabel(type: KnowledgeType): string {
  return RULE_KIND_LABELS[TYPE_KIND[type]];
}

export function kindOf(source: SourceKind): RuleKind {
  switch (source) {
    case "harbor":
      return "harbor";
    case "skill":
      return "skills";
    case "claude-memory":
    case "codex-memory":
      return "notes";
    default:
      return "files";
  }
}

/**
 * The one filter the list shows, inside its type tab. Only one at a time,
 * like a mailbox: picking an agent drops the project, so the count in the
 * rail is what the list shows.
 */
export type View =
  | { by: "all" }
  | { by: "attention" }
  /** Notes no agent on this Mac reads (annoyed-user, 12-07: about 135). */
  | { by: "unread" }
  /** `repoId` narrows it to one place: a project, or `everywhere`. */
  | { by: "missing"; id: AgentId; repoId?: string }
  | { by: "agent"; id: AgentId }
  | { by: "repo"; id: string };

/**
 * The URL keeps the view: `?agent=`, `?missing=`, `?repo=`, `?show=`. Only
 * `?missing=` takes a `?repo=` with it (Overview's "See the 36 rules").
 * `?repo=everywhere` is the place with no project.
 */
export function viewFrom(params: URLSearchParams): View {
  const agent = AGENT_IDS.find((id) => id === params.get("agent"));
  if (agent) return { by: "agent", id: agent };
  const missing = AGENT_IDS.find((id) => id === params.get("missing"));
  const repo = params.get("repo");
  if (missing) {
    return repo
      ? { by: "missing", id: missing, repoId: repo }
      : { by: "missing", id: missing };
  }
  if (repo) return { by: "repo", id: repo };
  const show = params.get("show");
  if (show === "attention") return { by: "attention" };
  if (show === "unread") return { by: "unread" };
  return { by: "all" };
}

const VIEW_KEYS = ["agent", "missing", "repo", "show"] as const;

/** The same params with this view in place of the last one. */
export function withView(params: URLSearchParams, view: View): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const key of VIEW_KEYS) next.delete(key);
  switch (view.by) {
    case "all":
      break;
    case "attention":
    case "unread":
      next.set("show", view.by);
      break;
    default:
      next.set(view.by, view.id);
      if (view.by === "missing" && view.repoId) next.set("repo", view.repoId);
  }
  return next;
}

export function sameView(a: View, b: View): boolean {
  if (a.by !== b.by) return false;
  if (a.by === "missing" && b.by === "missing" && a.repoId !== b.repoId) {
    return false;
  }
  return !("id" in a) || !("id" in b) || a.id === b.id;
}

/** What the list says it is showing, in the toolbar and the empty state. */
export function viewName(
  view: View,
  repoNames: ReadonlyMap<string, string>,
): string {
  switch (view.by) {
    case "all":
      return "Everything";
    case "attention":
      return "Needs a look";
    case "unread":
      return "No agent reads";
    case "missing":
      return view.repoId
        ? `Missing for ${AGENTS[view.id].name} in ${placeName(view.repoId, repoNames)}`
        : `Missing for ${AGENTS[view.id].name}`;
    case "agent":
      return AGENTS[view.id].name;
    case "repo":
      return placeName(view.id, repoNames);
  }
}

export interface ViewFacts {
  /** Agents found on this Mac. */
  agents: readonly AgentId[];
  /** Rules with an open card: they disagree, are out of date, or keep being ignored. */
  flagged: ReadonlySet<string>;
}

export function inView(
  item: KnowledgeItemView,
  view: View,
  facts: ViewFacts,
): boolean {
  switch (view.by) {
    case "all":
      return true;
    case "attention":
      return item.brokenCount > 0 || facts.flagged.has(item.id);
    case "unread":
      return readersOf(item, facts.agents).length === 0;
    case "missing":
      return (
        missingFor(item, view.id) &&
        (view.repoId === undefined || inPlace(item, view.repoId))
      );
    case "agent":
      return item.source.kind === "harbor" || item.loadedBy.includes(view.id);
    case "repo":
      return inPlace(item, view.id);
  }
}

/** A place's name: a project's, "All projects", or "landifire, not a project". */
function placeName(id: string, repoNames: ReadonlyMap<string, string>): string {
  if (id === EVERYWHERE) return ALL_PROJECTS;
  if (id.startsWith(FOLDER_PLACE)) {
    return `${id.slice(FOLDER_PLACE.length)}, not a project`;
  }
  return repoNames.get(id) ?? id;
}

/**
 * Whether an item applies in one place: a project, `everywhere` (no project),
 * or a folder that isn't a project (`placeOf`). A file another project's
 * CLAUDE.md imports applies there too, for Claude Code.
 */
/** Whether an item lives in this place: a project, or a folder that isn't one. */
export function inPlace(item: KnowledgeItemView, place: string): boolean {
  if (item.repoId === null) return placeOf(item) === place;
  return item.repoId === place || (item.importedBy ?? []).includes(place);
}

/** How a place id for the notes of a folder that isn't a project starts. */
const FOLDER_PLACE = "folder:";

/**
 * The folder a Claude memory note belongs to when that folder isn't one of
 * your projects: "landifire" for the memory of `-Users-me-landifire`, "your
 * home folder" for `-Users-me` itself. Claude Code keeps memory per folder
 * and reads a note only when it runs in that folder, so such a note is never
 * "All projects" (fresh-eyes F1, 2026-12-07). The name is the folder's as
 * Claude Code stores it, its slashes turned to dashes. Null for anything else.
 */
export function noteFolder(item: KnowledgeItemView): string | null {
  if (item.source.kind !== "claude-memory" || item.repoId !== null) {
    return null;
  }
  const slug = /\/projects\/([^/]+)\/memory\//.exec(item.source.path)?.[1];
  if (!slug) return null;
  const home = /^\/(?:Users|home)\/[^/]+/.exec(item.source.path)?.[0];
  const homeSlug = home?.replace(/[/.]/g, "-");
  if (homeSlug && slug === homeSlug) return "your home folder";
  if (homeSlug && slug.startsWith(`${homeSlug}-`)) {
    return slug.slice(homeSlug.length + 1);
  }
  return slug;
}

/**
 * Where an item applies, as the list groups and counts it: its project's id,
 * `folder:<name>` for a note of a folder that isn't a project, else
 * `everywhere`.
 */
export function placeOf(item: KnowledgeItemView): string {
  if (item.repoId !== null) return item.repoId;
  const folder = noteFolder(item);
  return folder === null ? EVERYWHERE : `${FOLDER_PLACE}${folder}`;
}

/**
 * Who wrote an item: an agent's notes are that agent's own (Claude Code
 * saves its memory itself), every other file is the person's. "You wrote it"
 * on a note Claude wrote was a fresh-eyes finding (F1).
 */
export function authorOf(item: KnowledgeItemView): string {
  if (item.source.kind === "claude-memory") return AGENTS.claude.name;
  if (item.source.kind === "codex-memory") return AGENTS.codex.name;
  return "You";
}

/** One group of the list: everything that applies in one place. */
export interface ScopeGroup {
  /** `everywhere`, or the project's id. */
  id: string;
  /** "All projects", or the project's name. */
  name: string;
  items: KnowledgeItemView[];
  /** The agents that read anything in it, in the app's order. */
  readers: AgentId[];
}

/** The id (and URL value) of the group for a global file or a rule for every project. */
export const EVERYWHERE = "everywhere";

/**
 * The list grouped by where things apply (KM_LOOK_SPEC): "All projects" first
 * (global files, and anything with no project), then one group per project,
 * by name. Inside a group the items keep their order.
 */
export function groupByScope(
  items: readonly KnowledgeItemView[],
  repoNames: ReadonlyMap<string, string>,
  agents: readonly AgentId[],
): ScopeGroup[] {
  const byScope = new Map<string, KnowledgeItemView[]>();
  for (const item of items) {
    const id = placeOf(item);
    const list = byScope.get(id) ?? [];
    list.push(item);
    byScope.set(id, list);
  }
  const nameOf = (id: string): string => placeName(id, repoNames);
  // All projects first, then the projects, then folders that aren't one.
  const rank = (id: string): number =>
    id === EVERYWHERE ? 0 : id.startsWith(FOLDER_PLACE) ? 2 : 1;
  const ids = [...byScope.keys()].sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return nameOf(a).localeCompare(nameOf(b), undefined, {
      sensitivity: "base",
    });
  });
  return ids.map((id) => {
    const list = byScope.get(id) ?? [];
    const read = new Set(list.flatMap((item) => readersOf(item, agents)));
    return {
      id,
      name: nameOf(id),
      items: list,
      readers: agents.filter((agent) => read.has(agent)),
    };
  });
}

/**
 * Every agent on this Mac gets it. Harbor's rules reach every agent (when a
 * task needs them), whatever the scan saw loaded.
 */
export function knownByAll(
  item: KnowledgeItemView,
  agents: readonly AgentId[],
): boolean {
  return (
    item.source.kind === "harbor" ||
    agents.every((id) => item.loadedBy.includes(id))
  );
}

/**
 * "Missing for Codex": a shared rules file that agent does not read. An
 * agent's own notes and skills are its own by nature, so they never count,
 * and Harbor's rules reach every agent. An agent that reads the file only in
 * its folder is not missing it.
 */
export function missingFor(item: KnowledgeItemView, agent: AgentId): boolean {
  return (
    kindOf(item.source.kind) === "files" &&
    !item.loadedBy.includes(agent) &&
    !(item.onlyInFolder ?? []).includes(agent)
  );
}

/** The agents that get it, in the app's order; every agent for a Harbor rule. */
export function readersOf(
  item: KnowledgeItemView,
  agents: readonly AgentId[],
): AgentId[] {
  return agents.filter(
    (id) => item.source.kind === "harbor" || item.loadedBy.includes(id),
  );
}

/** How many rules there are, in all and per agent and per place. */
export interface RuleCounts {
  all: number;
  /** Rules each agent gets: the ones it reads, and every Harbor rule. */
  byAgent: ReadonlyMap<AgentId, number>;
  /** Rules per project id, `everywhere` for the ones in all projects. */
  byPlace: ReadonlyMap<string, number>;
}

/**
 * The one count of rules every screen shows: the sidebar's Knowledge, agent
 * and project rows, the filter chips and the graph's legend. Counted over
 * rules as the list shows them (`mergeRules`: the same words in two files of
 * a project are one rule), so a number reads the same wherever it appears.
 */
export function ruleCounts(
  rules: readonly KnowledgeItemView[],
  agents: readonly AgentId[],
): RuleCounts {
  const byAgent = new Map<AgentId, number>(agents.map((id) => [id, 0]));
  const byPlace = new Map<string, number>();
  for (const rule of rules) {
    for (const id of readersOf(rule, agents)) {
      byAgent.set(id, (byAgent.get(id) ?? 0) + 1);
    }
    const place = placeOf(rule);
    byPlace.set(place, (byPlace.get(place) ?? 0) + 1);
  }
  return { all: rules.length, byAgent, byPlace };
}

/**
 * Where the rule goes when one agent is given it: a rules file that agent
 * reads (`made` when Harbor makes it first), or nowhere, for an agent that
 * keeps no rules file for every project (Cursor, Copilot).
 */
export type GiveTarget =
  | { kind: "file"; path: string; label: string; made: boolean }
  | { kind: "none" };

/** The name an agent reads at a project's root, when the scan sent no `giveFiles`. */
const ROOT_NAME: Record<AgentId, string> = {
  claude: "CLAUDE.md",
  codex: "AGENTS.md",
  cursor: "AGENTS.md",
  copilot: "AGENTS.md",
  gemini: "GEMINI.md",
  opencode: "AGENTS.md",
  antigravity: "AGENTS.md",
};

/** Agents with a rules file of their own for every project. */
const HAS_GLOBAL_FILE: ReadonlySet<AgentId> = new Set([
  "claude",
  "codex",
  "gemini",
  "opencode",
  "antigravity",
]);

/**
 * How to give a rule to one agent that doesn't know it, as the server
 * decides (`relocate.ts`): a rules file in the same project that agent
 * reads (most rules first), so the agents that knew it still do; with none,
 * the file that agent reads there (`giveFiles`), which Harbor makes. Never
 * a copy kept in Harbor (decided 2026-12-08).
 */
export function giveTarget(
  item: KnowledgeItemView,
  agent: AgentId,
  items: readonly KnowledgeItemView[],
  repoNames: ReadonlyMap<string, string>,
  /** Every place the rule is already written, so none is picked again. */
  places: readonly KnowledgeItemView[] = [item],
  /** The scan's `giveFiles`; absent from an older CLI. */
  giveFiles?: readonly GiveFile[],
): GiveTarget {
  const written = new Set(places.map((p) => p.source.path));
  const file = ruleFileChoices(
    items.filter((i) => i.repoId === item.repoId),
    repoNames,
  ).find(
    (f) =>
      f.readers.includes(agent) &&
      !written.has(f.path) &&
      folderOf(items.find((i) => i.source.path === f.path) ?? item, items) ===
        null,
  );
  if (file) {
    return { kind: "file", path: file.path, label: file.label, made: false };
  }
  if (giveFiles === undefined) {
    if (item.repoId === null && !HAS_GLOBAL_FILE.has(agent)) {
      return { kind: "none" };
    }
    return { kind: "file", path: "", label: ROOT_NAME[agent], made: true };
  }
  const path = giveFiles.find(
    (g) => g.agent === agent && g.repoId === item.repoId,
  )?.path;
  if (path === undefined || written.has(path)) return { kind: "none" };
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return {
    kind: "file",
    path,
    label: path.slice(cut + 1),
    made: !items.some((i) => i.source.path === path),
  };
}

/**
 * The search: every word must appear, in the rule, its subject, its file or
 * its project, in any order and any case. "pnpm test" finds "Tests run on
 * vitest: pnpm test".
 */
export function matchesSearch(item: KnowledgeItemView, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = [item.text, item.topic, item.source.path, item.repoId ?? ""]
    .join(" ")
    .toLowerCase();
  return words.every((word) => hay.includes(word));
}

/**
 * Shift-click: everything between the last row clicked and this one, in the
 * order the list shows, is added to the pick.
 */
export function pickRange(
  order: readonly string[],
  anchor: string | null,
  to: string,
  picked: ReadonlySet<string>,
): Set<string> {
  const next = new Set(picked);
  const from = anchor === null ? -1 : order.indexOf(anchor);
  const end = order.indexOf(to);
  if (end < 0) return next;
  if (from < 0) {
    next.add(to);
    return next;
  }
  const [lo, hi] = from < end ? [from, end] : [end, from];
  for (const id of order.slice(lo, hi + 1)) next.add(id);
  return next;
}

/**
 * The changes Harbor made to this rule: a file edit on its file that had or
 * now has its words, a Harbor rule with its words, or a block made from it.
 */
export function historyOf(
  item: KnowledgeItemView,
  history: readonly HistoryEntry[],
): HistoryEntry[] {
  return history.filter((entry) =>
    entry.changes.some((change) => {
      switch (change.type) {
        case "file-edit":
          return (
            change.path === item.source.path &&
            (change.before.includes(item.text) ||
              change.after.includes(item.text))
          );
        case "file-delete":
          return change.path === item.source.path;
        case "harbor-rule":
          return change.text === item.text;
        case "guardrail":
          return entry.summary.includes(item.text);
        default:
          return false;
      }
    }),
  );
}

export interface RuleFileChoice {
  path: string;
  /** In plain words: "CLAUDE.md in shop-api", "All projects (~/.claude/CLAUDE.md)". */
  label: string;
  repoId: string | null;
  /** Who reads the file, in the app's order. */
  readers: AgentId[];
  rules: number;
}

/**
 * The rules files a rule can be written in, each named in plain words with
 * who reads it. Project files first, the busiest file of each project first,
 * then the files every project shares.
 */
export function ruleFileChoices(
  items: readonly KnowledgeItemView[],
  repoNames: ReadonlyMap<string, string>,
): RuleFileChoice[] {
  const byPath = new Map<string, RuleFileChoice>();
  for (const item of items) {
    if (kindOf(item.source.kind) !== "files") continue;
    const path = item.source.path;
    const choice = byPath.get(path) ?? {
      path,
      label: fileLabel(path, item.repoId, repoNames, 1),
      repoId: item.repoId,
      readers: [],
      rules: 0,
    };
    choice.rules += 1;
    for (const id of item.loadedBy) {
      if (!choice.readers.includes(id)) choice.readers.push(id);
    }
    byPath.set(path, choice);
  }
  const list = [...byPath.values()].map((c) => ({
    ...c,
    readers: AGENT_IDS.filter((id) => c.readers.includes(id)),
  }));
  // Two files with one name in one place ("rules.mdc"): add the folder.
  for (const c of list) {
    if (list.some((o) => o !== c && o.label === c.label)) {
      c.label = fileLabel(c.path, c.repoId, repoNames, 2);
    }
  }
  return list.sort(
    (a, b) =>
      Number(a.repoId === null) - Number(b.repoId === null) ||
      (a.repoId ?? "").localeCompare(b.repoId ?? "") ||
      b.rules - a.rules ||
      a.label.localeCompare(b.label),
  );
}

function fileLabel(
  path: string,
  repoId: string | null,
  repoNames: ReadonlyMap<string, string>,
  parts: number,
): string {
  const name = path.split("/").slice(-parts).join("/");
  return repoId
    ? `${name} in ${repoNames.get(repoId) ?? repoId}`
    : allProjectsName(path);
}

/**
 * The list's rules: the same words in several places of one project are one
 * rule, read by everyone who reads any of its places. Giving it to another
 * agent through a second file then never adds a row. Notes and skills are an
 * agent's own and always stand alone.
 */
export interface MergedRules {
  /** One per rule: its first place, with every place's readers. */
  rules: KnowledgeItemView[];
  /** A rule's id to every place it is written, the first one first. */
  places: ReadonlyMap<string, readonly KnowledgeItemView[]>;
  /** Any place's id to its rule's id. */
  ruleOf: ReadonlyMap<string, string>;
}

/**
 * The order of one rule's places: Harbor's copy first, then by kind of file
 * (CLAUDE.md before AGENTS.md before a Cursor rule...), then path and line.
 * Not the order the places arrive in: a scan lists AGENTS.md before CLAUDE.md
 * while the server lists a copy it just gave last, so the lead, and with it
 * the row's id, changed with every scan. The CLI's `knowledge/merge.ts` matches.
 */
function byLead(a: KnowledgeItemView, b: KnowledgeItemView): number {
  return (
    Number(b.source.kind === "harbor") - Number(a.source.kind === "harbor") ||
    SOURCE_KINDS.indexOf(a.source.kind) - SOURCE_KINDS.indexOf(b.source.kind) ||
    // Code-point order, not localeCompare: the page and the terminal must agree.
    (a.source.path < b.source.path
      ? -1
      : a.source.path > b.source.path
        ? 1
        : 0) ||
    (a.source.line ?? 0) - (b.source.line ?? 0)
  );
}

const sameWords = (text: string): string =>
  text.trim().replace(/\s+/g, " ").toLowerCase();

export function mergeRules(items: readonly KnowledgeItemView[]): MergedRules {
  const groups = new Map<string, KnowledgeItemView[]>();
  for (const item of items) {
    const kind = kindOf(item.source.kind);
    const key =
      kind === "files" || kind === "harbor"
        ? `${item.repoId ?? ""}\u0000${sameWords(item.text)}`
        : `\u0001${item.id}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const rules: KnowledgeItemView[] = [];
  const places = new Map<string, KnowledgeItemView[]>();
  const ruleOf = new Map<string, string>();
  for (const group of groups.values()) {
    // Harbor's copy leads (it reaches everyone), then `byLead`. A copy given
    // from CLAUDE.md never takes the lead, so the row keeps its id.
    const ordered = [...group].sort(byLead);
    const [first] = ordered;
    const [oldest] = group;
    if (!first || !oldest) continue;
    const readers = AGENT_IDS.filter((id) =>
      ordered.some((i) => i.loadedBy.includes(id)),
    );
    const folderOnly = AGENT_IDS.filter(
      (id) =>
        !readers.includes(id) &&
        ordered.some((i) => (i.onlyInFolder ?? []).includes(id)),
    );
    const rule: KnowledgeItemView = {
      ...first,
      topic: oldest.topic,
      loadedBy: readers,
      brokenCount: Math.max(...ordered.map((i) => i.brokenCount)),
      ...(folderOnly.length > 0 ? { onlyInFolder: folderOnly } : {}),
    };
    if (folderOnly.length === 0) delete rule.onlyInFolder;
    rules.push(rule);
    places.set(first.id, ordered);
    for (const place of ordered) ruleOf.set(place.id, first.id);
  }
  return { rules, places, ruleOf };
}

/**
 * The folder a rules file covers when it is not the whole project: an
 * agent reads it only there (`onlyInFolder`), or it sits below another file
 * of the same name in the project ("packages/api" under the root AGENTS.md).
 * Null for a file that covers its whole project.
 */
export function folderOf(
  item: KnowledgeItemView,
  items: readonly KnowledgeItemView[],
): string | null {
  if (kindOf(item.source.kind) !== "files") return null;
  const dir = (path: string): string => path.slice(0, path.lastIndexOf("/"));
  const name = item.source.path.slice(item.source.path.lastIndexOf("/") + 1);
  const here = dir(item.source.path);
  const above = items
    .filter(
      (i) =>
        i.repoId === item.repoId &&
        i.source.path !== item.source.path &&
        i.source.path.endsWith(`/${name}`) &&
        here.startsWith(`${dir(i.source.path)}/`),
    )
    .map((i) => dir(i.source.path))
    .sort((a, b) => a.length - b.length)[0];
  if (above) return here.slice(above.length + 1);
  if ((item.onlyInFolder ?? []).length > 0) {
    return here.slice(here.lastIndexOf("/") + 1);
  }
  return null;
}
