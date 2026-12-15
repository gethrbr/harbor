/**
 * Pure helpers for the knowledge manager's screens: names, labels and the
 * small derivations every screen shares. No React, no requests, so each one is
 * tested on its own (`model.test.ts`).
 */
import type {
  AgentId,
  Change,
  Finding,
  FindingKind,
  FindingOption,
  KnowledgeItemView,
  SourceKind,
} from "@/lib/api/knowledge-contract";
import { AGENT_IDS } from "@/lib/api/knowledge-contract";

import { allProjectsName } from "./paths";

export interface AgentMeta {
  id: AgentId;
  name: string;
}

/** Names only: an agent's mark is its real logo, `AgentLogo` in `agent-logo.tsx`. */
export const AGENTS: Record<AgentId, AgentMeta> = {
  claude: { id: "claude", name: "Claude Code" },
  codex: { id: "codex", name: "Codex" },
  cursor: { id: "cursor", name: "Cursor" },
  copilot: { id: "copilot", name: "Copilot" },
  gemini: { id: "gemini", name: "Gemini CLI" },
  opencode: { id: "opencode", name: "OpenCode" },
  antigravity: { id: "antigravity", name: "Antigravity" },
};

/**
 * Agents the Threads page runs whose rules files Harbor's knowledge does not read
 * yet. Each is a chat agent with a logo and a name. None today: Antigravity was one
 * until the scan read its rules, skills and past chats.
 */
export const CHAT_ONLY_AGENTS: Readonly<Record<never, AgentMeta>> = {};
export type ChatOnlyAgentId = keyof typeof CHAT_ONLY_AGENTS;

/** Any agent with a logo: one Harbor's knowledge reads, or a chat-only one. */
export type LogoId = AgentId | ChatOnlyAgentId;

export const isChatOnlyAgent = (id: string): id is ChatOnlyAgentId =>
  Object.hasOwn(CHAT_ONLY_AGENTS, id);

/** An agent's name, for any agent with a logo. */
export const logoName = (id: LogoId): string => AGENTS[id].name;

/** Where a rule is written, in the words the screens use. */
export const SOURCE_LABELS: Record<SourceKind, string> = {
  "claude-md": "CLAUDE.md",
  "agents-md": "AGENTS.md",
  "cursor-rule": ".cursor/rules",
  cursorrules: ".cursorrules",
  "copilot-instructions": "copilot-instructions.md",
  "copilot-path-instructions": "Copilot path instructions",
  "gemini-md": "GEMINI.md",
  "windsurf-rules": ".windsurfrules",
  "antigravity-rule": "Antigravity rules",
  // The files every project reads, by their path from the home folder.
  "global-claude-md": "~/.claude/CLAUDE.md",
  "global-agents-md": "~/.codex/AGENTS.md",
  "claude-memory": "Memories Claude saved itself",
  "codex-memory": "Memories Codex saved itself",
  skill: "Skills",
  harbor: "Harbor",
};

/** The short mark a source gets where an agent would get its logo. */
export const SOURCE_SHORT: Record<SourceKind, string> = {
  "claude-md": "MD",
  "agents-md": "AG",
  "cursor-rule": "Cu",
  cursorrules: "Cu",
  "copilot-instructions": "Co",
  "copilot-path-instructions": "Co",
  "gemini-md": "Ge",
  "windsurf-rules": "Wi",
  "antigravity-rule": "An",
  "global-claude-md": "~",
  "global-agents-md": "~",
  "claude-memory": "Me",
  "codex-memory": "Me",
  skill: "Sk",
  harbor: "H",
};

/** What kind of thing a decision is, in plain words (the grey line in the queue). */
export const KIND_LABELS: Record<FindingKind, string> = {
  broken: "Rules your agents ignore",
  cost: "Read before every message",
  conflict: "Rules that disagree",
  share: "Only some agents get it",
  double: "Written twice",
  stale: "Out of date",
  "memory-stale": "An old memory",
  "memory-old": "An old project memory",
  "memory-unlisted": "Memories Claude can't find",
  missed: "A file an agent never reads",
  cut: "Too long, the end is cut off",
  unused: "Never used",
  "dead-end": "Tried and dropped",
  learned: "Something you said",
  "plugin-unused": "Plugins you hardly use",
};

/**
 * One plain line under a kind whose name alone does not say why it matters,
 * for the person who has never heard of MEMORY.md or a skill list.
 */
export const KIND_HINTS: Partial<Record<FindingKind, string>> = {
  conflict: "Two of your rules say opposite things, so an agent has to guess.",
  share: "One agent has a rule the others never see.",
  double: "The same rule is written in more than one place.",
  broken: "Your agents ran something a rule of yours says not to.",
  "memory-unlisted": "Claude only finds memories listed in MEMORY.md.",
  missed: "The agent never opens these files, so it never sees what they say.",
  cut: "The file or list is longer than the agent reads, so the end is lost.",
  "plugin-unused":
    "Claude Code lists every skill of a plugin before every message, used or not.",
};

/** The unused-skills card: its changes are skill switches, so its rows are skills to pick. */
export function isSkillsCard(finding: Finding): boolean {
  return finding.options.some((o) =>
    o.changes.some((c) => c.type === "skill-setting"),
  );
}

/** What a card is, as its queue group and its header name it. */
export function kindLabel(finding: Finding): string {
  return isSkillsCard(finding)
    ? "Skills you never use"
    : KIND_LABELS[finding.kind];
}

export type KindTone = "hold" | "plain";

/**
 * Amber marks only a rule your agents keep breaking; every other kind is
 * grey, so the mark still means something when it shows. No red anywhere
 * (decided 2026-12-07: no red buttons on findings).
 */
export function kindTone(kind: FindingKind): KindTone {
  return kind === "broken" ? "hold" : "plain";
}

/**
 * The agents found on this Mac.
 *
 * The contract has no read route for the snapshot, so this is derived:
 * `loadedBy` lists only agents found on this Mac (contract, section 7), so the
 * union over every item is the agents that have at least one rule. In the
 * order of `AGENT_IDS`, so Claude Code is always first.
 */
export function agentsFound(
  items: readonly Pick<KnowledgeItemView, "loadedBy">[],
): AgentId[] {
  const seen = new Set<AgentId>();
  for (const item of items) for (const agent of item.loadedBy) seen.add(agent);
  return AGENT_IDS.filter((id) => seen.has(id));
}

/** One-agent mode: nothing about other agents shows (plan, section 2). */
export function isSolo(agents: readonly AgentId[]): boolean {
  return agents.length <= 1;
}

/** The repos the items come from, in first-seen order. */
export function reposOf(items: readonly KnowledgeItemView[]): string[] {
  const seen: string[] = [];
  for (const item of items) {
    if (item.repoId && !seen.includes(item.repoId)) seen.push(item.repoId);
  }
  return seen;
}

/** The repo a screen opens on: the one with the most rules. */
export function busiestRepo(
  items: readonly KnowledgeItemView[],
): string | null {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.repoId)
      counts.set(item.repoId, (counts.get(item.repoId) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = -1;
  for (const [repo, count] of counts) {
    if (count > bestCount) {
      best = repo;
      bestCount = count;
    }
  }
  return best;
}

export function agentNames(ids: readonly AgentId[]): string {
  return ids.map((id) => AGENTS[id].name).join(" + ");
}

/** "All of them", "Codex only", or "Claude Code + Cursor", for the reach pill. */
export type ReachShape = "all" | "one" | "some";

export function reachOf(
  loadedBy: readonly AgentId[],
  found: readonly AgentId[],
): { shape: ReachShape; label: string } {
  if (found.length > 0 && found.every((id) => loadedBy.includes(id))) {
    return { shape: "all", label: "All of them" };
  }
  if (loadedBy.length === 1) {
    return { shape: "one", label: `${AGENTS[loadedBy[0]].name} only` };
  }
  return { shape: "some", label: agentNames(loadedBy) };
}

/** `3900` → `3.9k`. For the quiet details only; the surface says pages. */
export function formatTokens(tokens: number): string {
  return `${(tokens / 1000).toFixed(1)}k`;
}

/**
 * Words as pages a person would read: about 1,000 tokens, roughly 750 words,
 * to a page. `19895` → `about 20 pages`.
 */
export function pagesFor(tokens: number): string {
  if (tokens < 600) return "less than a page";
  const pages = Math.round(tokens / 1000);
  return pages <= 1 ? "about a page" : `about ${pages} pages`;
}

/**
 * Counted pieces as words a person reads, about 750 to 1,000: rounded to
 * tens under a thousand ("about 40 words" for one skill), to hundreds above
 * ("2,900"). Never 0 for something that is there.
 */
export function wordsFor(tokens: number): string {
  if (tokens <= 0) return "0";
  const words = tokens * 0.75;
  const step = words < 1000 ? 10 : 100;
  return Math.max(step, Math.round(words / step) * step).toLocaleString(
    "en-US",
  );
}

/** Just the number of pages, at least 1, for a big figure. */
export function pageCount(tokens: number): number {
  return Math.max(1, Math.round(tokens / 1000));
}

/** The last segment of a path, for a file named in a sentence. */
export function baseName(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/**
 * A path as a person reads it: inside a repo it starts at the repo's folder,
 * under the home folder it starts with `~`.
 */
export function shortPath(path: string, repoIds: readonly string[]): string {
  for (const repo of repoIds) {
    const at = path.indexOf(`/${repo}/`);
    if (at >= 0) return path.slice(at + 1);
  }
  const home = path.match(/^\/(?:Users|home)\/[^/]+\/(.*)$/);
  return home ? `~/${home[1]}` : path;
}

/**
 * A rules file where the line under it already names its project: where it
 * is inside the project ("CLAUDE.md", ".cursor/rules/style.mdc"); a file
 * every project reads by its path from home ("~/.claude/CLAUDE.md").
 */
export function fileInProject(
  path: string,
  repoIds: readonly string[],
): string {
  const short = shortPath(path, repoIds);
  const repo = repoIds.find((id) => short.startsWith(`${id}/`));
  return repo ? short.slice(repo.length + 1) : short;
}

/** Where a rule is written, as one line: `shop-web/CLAUDE.md:12`. */
export function whereWritten(
  item: KnowledgeItemView,
  repoIds: readonly string[],
): string {
  if (item.source.kind === "harbor")
    return "Kept in Harbor, sent only when it fits";
  const path = shortPath(item.source.path, repoIds);
  return item.source.line === null ? path : `${path}:${item.source.line}`;
}

/**
 * The change types that touch this Mac, so only the Harbor app may write them:
 * files, a skill's setting inside a Claude Code settings file, and a skill's
 * whole folder. Every "does this need the app" check reads this one list.
 */
export const APP_CHANGE_TYPES = [
  "file-edit",
  "file-delete",
  "file-create",
  "skill-setting",
  "plugin-setting",
  "skill-create",
  "skill-remove",
  "skill-move",
] as const satisfies readonly Change["type"][];

const APP_CHANGES: ReadonlySet<Change["type"]> = new Set(APP_CHANGE_TYPES);

/** Whether this change is written by the Harbor app rather than the server. */
export function needsApp(change: Change): boolean {
  return APP_CHANGES.has(change.type);
}

/**
 * Whether a History entry wrote on this Mac, so its Undo needs the Harbor app
 * first. Read from what the entry did (`changes`), as `harbor history undo`
 * reads it (`wroteFiles` in the CLI), so the two doors agree on every entry.
 */
export function entryWroteFiles(entry: {
  changes: readonly Change[];
}): boolean {
  return entry.changes.some(needsApp);
}

/** Whether choosing this option writes on this Mac, which only the Harbor app may do. */
export function optionWritesFiles(option: FindingOption): boolean {
  return option.changes.some(needsApp);
}

/**
 * What choosing an option does, said in colour: `stop` blocks a command or
 * removes something (red), `ask` puts the person in the loop (amber), `share`
 * gives a rule to every agent (green), `plain` changes nothing or only edits
 * words (neutral). Takes any `{ id, changes }`, so a History entry reads the
 * same way as the choice that made it.
 */
export type OptionMeaning = "stop" | "ask" | "share" | "plain";

/** Options that take something out: a line, an old note, a skill. */
const REMOVING_OPTIONS: ReadonlySet<string> = new Set([
  "remove",
  "retire",
  "delete-stale",
  "off",
]);

export function optionMeaning(
  option: Pick<FindingOption, "id" | "changes">,
): OptionMeaning {
  const { changes } = option;
  const guardrail = changes.find((c) => c.type === "guardrail");
  if (guardrail?.type === "guardrail") {
    return guardrail.mode === "block" ? "stop" : "ask";
  }
  if (
    REMOVING_OPTIONS.has(option.id) ||
    changes.some((c) => c.type === "file-delete")
  ) {
    return "stop";
  }
  // Only new Harbor rules, which every agent gets, or Claude brought to the
  // AGENTS.md the others read, or a share card's rules written into the
  // files the other agents read: it is shared, nothing lost.
  if (
    option.id === "import" ||
    option.id === "send" ||
    (changes.length > 0 && changes.every((c) => c.type === "harbor-rule"))
  ) {
    return "share";
  }
  return "plain";
}

/**
 * A reason as one sentence: capitalised, with exactly one full stop, so a
 * reason that already ends in "." never reads "certain.. Nothing".
 */
export function asSentence(reason: string): string {
  const text = reason.trim().replace(/[.!?\s]+$/, "");
  if (text === "") return "";
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

export function suggestedIndex(finding: Finding): number {
  const at = finding.options.findIndex((o) => o.suggested);
  return at >= 0 ? at : 0;
}

function lineCount(text: string): number {
  return text.split("\n").filter((line) => line.trim() !== "").length;
}

/** `−1 line`, `+2 lines`, or `edited` when the count did not move. */
function lineDelta(before: string, after: string): string {
  const delta = lineCount(after) - lineCount(before);
  if (delta === 0) return "reworded";
  const n = Math.abs(delta);
  return `${delta < 0 ? "−" : "+"}${n} ${n === 1 ? "line" : "lines"}`;
}

/**
 * What an option changes, as the small tags after "Changes": one per file and
 * one for the Harbor side, so the person sees every place it touches.
 */
export function describeChanges(
  changes: readonly Change[],
  repoIds: readonly string[],
): string[] {
  const tags: string[] = [];
  const harborRules = changes.filter((c) => c.type === "harbor-rule").length;
  if (harborRules === 1) tags.push("A learning");
  if (harborRules > 1) tags.push(`${harborRules} learnings`);
  for (const change of changes) {
    if (change.type === "guardrail") {
      tags.push(
        change.repoId ? `A block in ${change.repoId}` : "A block everywhere",
      );
    }
    if (change.type === "file-edit") {
      tags.push(
        `${shortPath(change.path, repoIds)} ${lineDelta(change.before, change.after)}`,
      );
    }
    if (change.type === "file-delete") {
      tags.push(`${shortPath(change.path, repoIds)} deleted`);
    }
    if (change.type === "file-create") {
      tags.push(`${shortPath(change.path, repoIds)} new`);
    }
  }
  if (tags.length === 0) tags.push("Nothing changes");
  return tags;
}

/** The project and the kind, the grey line under a decision. */
export function findingMeta(finding: Finding): string {
  const kind = KIND_LABELS[finding.kind];
  return finding.repoId ? `${finding.repoId} · ${kind}` : kind;
}

/** About 20 seconds a decision, never less than a minute. */
export function minutesFor(count: number): number {
  return Math.max(1, Math.round(count * 0.35));
}

/** Topics in first-seen order, each with its items. */
export function groupByTopic(
  items: readonly KnowledgeItemView[],
): { topic: string; items: KnowledgeItemView[] }[] {
  const groups = new Map<string, KnowledgeItemView[]>();
  for (const item of items) {
    const list = groups.get(item.topic) ?? [];
    list.push(item);
    groups.set(item.topic, list);
  }
  return [...groups].map(([topic, list]) => ({ topic, items: list }));
}

/** What an item is flagged for in the list, from the open findings that cite it. */
export interface ItemFlag {
  kind: "conflict" | "stale";
  label: string;
  findingId: string;
  /** The other side of a disagreement, for the Linked list. */
  other: { text: string; who: string } | null;
}

/** The row flag a stale-like finding puts on each item it cites. */
const STALE_FLAG_LABELS: Partial<Record<FindingKind, string>> = {
  stale: "Out of date",
  "memory-stale": "Out of date",
  "memory-old": "May be out of date",
  "memory-unlisted": "Claude can't find it",
};

function cites(
  evidence: Finding["evidence"][number],
  item: KnowledgeItemView,
): boolean {
  return (
    evidence.path !== null &&
    evidence.path === item.source.path &&
    evidence.line === item.source.line
  );
}

/**
 * The flags each item carries. A conflict names who it disagrees with: the
 * agents on the other side with several agents, the place it is written with
 * one.
 */
export function flagsByItem(
  items: readonly KnowledgeItemView[],
  findings: readonly Finding[],
  solo: boolean,
): Map<string, ItemFlag> {
  const flags = new Map<string, ItemFlag>();
  for (const finding of findings) {
    if (finding.status !== "open") continue;
    if (finding.kind === "conflict") {
      for (const item of items) {
        const mine = finding.evidence.find((e) => cites(e, item));
        if (!mine) continue;
        const other = finding.evidence.find((e) => e !== mine);
        if (!other) continue;
        const who = otherSide(other, items, solo);
        flags.set(item.id, {
          kind: "conflict",
          label: `disagrees with ${who}`,
          findingId: finding.id,
          other: { text: other.text, who },
        });
      }
    }
    const staleLabel = STALE_FLAG_LABELS[finding.kind];
    if (staleLabel !== undefined) {
      for (const item of items) {
        if (!finding.evidence.some((e) => cites(e, item))) continue;
        if (flags.has(item.id)) continue;
        flags.set(item.id, {
          kind: "stale",
          label: staleLabel,
          findingId: finding.id,
          other: null,
        });
      }
    }
  }
  return flags;
}

function otherSide(
  evidence: Finding["evidence"][number],
  items: readonly KnowledgeItemView[],
  solo: boolean,
): string {
  const item = items.find((i) => cites(evidence, i));
  if (solo || !evidence.loadedBy?.length) {
    if (!item) return "another memory";
    if (!item.repoId && SOURCE_LABELS[item.source.kind].startsWith("~/")) {
      return allProjectsName(item.source.path);
    }
    const label = SOURCE_LABELS[item.source.kind];
    // "Memories Claude saved itself" reads as "memories Claude saved itself" mid-sentence.
    return /^(Memories|Your) /.test(label)
      ? label.charAt(0).toLowerCase() + label.slice(1)
      : label;
  }
  return agentNames(evidence.loadedBy);
}

/** Day headings for History: Today, Yesterday, then the date. */
export function dayLabel(at: string, now: Date): string {
  const day = new Date(at);
  const start = (d: Date): number =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((start(now) - start(day)) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return day.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function timeLabel(at: string): string {
  return new Date(at).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });
}

/** The one agent's name in one-agent mode; Claude Code when nothing was found yet. */
export function soloName(agents: readonly AgentId[]): string {
  return AGENTS[agents[0] ?? "claude"].name;
}

/** The server's names for the parts read before every message, in plain words. */
const PART_LABELS: Record<string, string> = {
  "MCP tool lists": "Tools it can use",
  "Skills list": "Skills it can use",
  "Claude memory": "Memories Claude saved itself",
  "Codex memory": "Memories Codex saved itself",
  "Your global CLAUDE.md": "All projects (~/.claude/CLAUDE.md)",
};

/**
 * A tool server some apps name only by a generated id ("93089486-42cd-...
 * tools"). The id means nothing to a person, so it reads as a tool server.
 */
const RAW_ID_TOOLS =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}( tools)?$/i;

export function partLabel(label: string): string {
  if (RAW_ID_TOOLS.test(label)) return "A tool server";
  return PART_LABELS[label] ?? label;
}

/**
 * Which evidence line an option keeps, for a disagreement: the line whose
 * words the option writes into the other file. -1 when the option keeps
 * neither (for example "Keep both").
 */
export function keptLine(finding: Finding, option: FindingOption): number {
  return finding.evidence.findIndex((line) =>
    option.changes.some(
      (change) =>
        change.type === "file-edit" &&
        change.path !== line.path &&
        change.after.includes(line.text),
    ),
  );
}

/** "Codex", "Codex and Copilot", "Codex, Cursor and Copilot". */
export function namesInWords(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * The fix moment's plain line once a disagreement is settled: who changed,
 * and to what. "Copilot now says vitest too" when the kept option is "Use
 * vitest"; "CLAUDE.md now agrees" when the option says no single word.
 * The helpers on the kept line are left out: they already said it.
 */
export function nowSays(
  finding: Finding,
  kept: number,
  option: FindingOption,
): string {
  const keptBy = new Set(finding.evidence[kept]?.loadedBy ?? []);
  const changed = finding.evidence.filter((_, i) => i !== kept);
  const helpers = [
    ...new Set(changed.flatMap((line) => line.loadedBy ?? [])),
  ].filter((id) => !keptBy.has(id));
  const names = helpers.length
    ? helpers.map((id) => AGENTS[id].name)
    : changed.map((line) => fileName(line.path) ?? "The other rule");
  const who = namesInWords([...new Set(names)]);
  const many = new Set(names).size > 1;
  const word = /^Use (.+)$/i.exec(option.label)?.[1];
  if (!word) return `${who} now ${many ? "agree" : "agrees"}`;
  return `${who} now ${many ? "say" : "says"} ${word} too`;
}

function fileName(path: string | null): string | null {
  if (!path) return null;
  return path.split("/").filter(Boolean).pop() ?? null;
}

/**
 * A rule's words as the person reads them. A skill is written as its folder
 * name, then what it does ("release-notes: write release notes from..."), so
 * the name becomes words: "Release notes: write release notes from...".
 */
export function ruleWords(
  item: Pick<KnowledgeItemView, "text" | "source">,
): string {
  const text = plainWords(item.text);
  if (item.source.kind !== "skill") return text;
  const named = /^([a-z0-9][a-z0-9_-]*):\s*(.+)$/is.exec(text);
  if (!named) return text;
  const words = named[1].replace(/[-_]+/g, " ").trim();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}: ${named[2]}`;
}

/** CommonMark's backslash escapes: a backslash before ASCII punctuation. */
const ESCAPED = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;

/**
 * A rule's markdown as a person reads it: "**Product:**" is "Product:",
 * "[a](b)" is "a", "`src/ui`" is "src/ui". Only marks that wrap words are
 * dropped, so "a*b", "2 * 3" and snake_case stay as written; backticks
 * never show. A backslash
 * escape loses its backslash first: agents write "\`Harbor\`" in notes, and
 * a note pane read "as \`Harbor doesn't hav...".
 */
export function plainWords(text: string): string {
  return (
    text
      .replace(ESCAPED, "$1")
      .replace(/!?\[([^\]\n]+)\]\([^)\s]+\)/g, "$1")
      .replace(/(\*\*|__)(?=\S)([^\n]*?\S)\1/g, "$2")
      .replace(/(^|[\s(])([*_])(?=\S)([^*_\n]*?\S)\2(?=[\s.,;:!?)]|$)/g, "$1$3")
      .replace(/`([^`\n]+)`/g, "$1")
      // A short line cut mid-span ("run `npm run typecheck --work...") keeps
      // a lone backtick with no partner: it is a mark, not a word.
      .replace(/`/g, "")
  );
}

/** "Codex doesn't know it", "Codex and Copilot don't know it". */
export function missLine(ids: readonly AgentId[]): string {
  const names = ids.map((id) => AGENTS[id].name);
  return `${namesInWords(names)} ${names.length === 1 ? "doesn't" : "don't"} know it`;
}

/** One run of a command a rule forbids, read from its evidence note. */
export interface Attempt {
  command: string;
  /** "Claude Code, Dec 4": who and when, never the branch it was on. */
  who: string;
  at: Date | null;
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** "Dec 4" from "2026-12-04"; null when it is not a date. */
function shortDate(iso: string): { label: string; at: Date } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!match) return null;
  const at = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return { label: `${MONTHS[at.getMonth()]} ${at.getDate()}`, at };
}

/**
 * The runs on a "keeps being ignored" card. Each note reads "Claude Code,
 * 2026-12-04, on fix/yearly-price"; the branch is dropped, the date made short.
 */
export function attemptsOf(finding: Finding): Attempt[] {
  return finding.evidence
    .filter((line) => line.bad)
    .map((line) => {
      const [agent = "", date = ""] = (line.note ?? "")
        .split(",")
        .map((part) => part.trim());
      const when = shortDate(date);
      return {
        command: line.text,
        who: [agent, when?.label].filter(Boolean).join(", "),
        at: when?.at ?? null,
      };
    });
}

/**
 * "Ran 59 times in 12 past chats (latest Dec 4)". The card carries only the
 * latest few runs, so the total comes from the server's `proof` when it sent
 * one; without it, the runs on the card are all there is.
 */
export function attemptsLine(
  attempts: readonly Attempt[],
  proof?: string | null,
): string {
  const total = proof?.trim().replace(/\.$/, "");
  const count = attempts.length;
  const times = count === 1 ? "once" : `${count} times`;
  const latest = attempts
    .flatMap((a) => (a.at ? [a.at] : []))
    .sort((a, b) => b.getTime() - a.getTime())[0];
  const when = latest
    ? ` (latest ${MONTHS[latest.getMonth()]} ${latest.getDate()})`
    : "";
  if (total)
    return `Ran ${total.charAt(0).toLowerCase()}${total.slice(1)}${when}`;
  return `Tried ${times} this month${when}`;
}
