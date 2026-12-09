/**
 * First look's report: up to five lines about what goes wrong on this Mac,
 * each shown only when it is true here, in order of harm (onboarding plan,
 * moment 3):
 *
 * 1. rules the agents broke, and the worst one;
 * 2. the plugin that costs most for how little it is used;
 * 3. AGENTS.md files Claude Code never reads;
 * 4. the words read before every message, and your own skills that never ran;
 * 5. rules written twice, and notes Claude cannot see.
 *
 * Each line opens one open finding in Needs you; the first line's is the one
 * "Fix the first one" opens.
 */
import type {
  AgentId,
  Finding,
  FindingKind,
  KnowledgeItemView,
  KnowledgeSummary,
} from "@/lib/api/knowledge-contract";

import { AGENTS, namesInWords, plainWords, wordsFor } from "./model";
import { KM_PATHS } from "./paths";

export interface ReportLine {
  key: "broken" | "plugin" | "missed" | "cost" | "double";
  /** The kind whose mark the line carries. */
  kind: FindingKind;
  title: string;
  detail: string | null;
  /** The finding its button opens in Needs you. */
  findingId: string;
  /** The button's words. */
  action: string;
}

/** How many past days the session counts cover when the summary does not say. */
const DEFAULT_DAYS = 30;

const plural = (n: number, one: string, many: string): string =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** How many times the rule a broken finding is about was broken: its first evidence is the rule. */
export function timesBroken(
  finding: Finding,
  items: readonly KnowledgeItemView[],
): number {
  const rule = finding.evidence[0];
  if (!rule) return 0;
  const item = items.find(
    (i) => i.source.path === rule.path && i.source.line === rule.line,
  );
  return item?.brokenCount ?? 0;
}

/** A rule's words for one line: no Markdown ticks, cut at a word near `max`. */
export function ruleQuote(text: string, max = 40): string {
  const plain = plainWords(text).replace(/\s+/g, " ").trim();
  if (plain.length <= max) return plain;
  const cut = plain.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * The worst broken rule in words that lead to its button: the command the
 * agents ran, then the rule it went against. Without a command to block, the
 * finding's own short line.
 */
export function brokenDetail(finding: Finding, times: number): string {
  const blocked = finding.options
    .flatMap((o) => o.changes)
    .find((c) => c.type === "guardrail");
  const rule = finding.evidence[0];
  if (blocked?.type !== "guardrail" || !rule || times <= 0) {
    return plainWords(finding.short);
  }
  return `Agents ran "${blocked.pattern}" ${plural(times, "time", "times")}, though a rule says "${ruleQuote(rule.text)}"`;
}

function brokenLine(
  open: readonly Finding[],
  items: readonly KnowledgeItemView[],
  days: number,
): ReportLine | null {
  const broken = open.filter((f) => f.kind === "broken");
  if (broken.length === 0) return null;
  const worst = broken.reduce((a, b) =>
    timesBroken(b, items) > timesBroken(a, items) ? b : a,
  );
  const total = items.reduce((sum, i) => sum + i.brokenCount, 0);
  const suggested = worst.options.find((o) => o.suggested);
  return {
    key: "broken",
    kind: "broken",
    title:
      total > 0
        ? `Your agents broke your own rules ${plural(total, "time", "times")} in ${days} days`
        : `Your agents keep breaking ${broken.length === 1 ? "one of your rules" : `${broken.length} of your rules`}`,
    detail: brokenDetail(worst, timesBroken(worst, items)),
    findingId: worst.id,
    action: suggested?.label ?? "Fix it",
  };
}

/**
 * The costliest plugin card, as the server ranks them (first is worst), with
 * how many more there are.
 */
function pluginLine(open: readonly Finding[]): ReportLine | null {
  const plugins = open.filter((f) => f.kind === "plugin-unused");
  const worst = plugins[0];
  if (!worst) return null;
  const more = plugins.length - 1;
  return {
    key: "plugin",
    kind: "plugin-unused",
    title: worst.question,
    detail:
      more > 0
        ? `${plural(more, "more plugin", "more plugins")} you hardly use`
        : null,
    findingId: worst.id,
    action: "Turn it off",
  };
}

function missedLine(open: readonly Finding[]): ReportLine | null {
  const missed = open.filter((f) => f.kind === "missed");
  const first = missed[0];
  if (!first) return null;
  const rules = missed.reduce((sum, f) => sum + f.evidence.length, 0);
  return {
    key: "missed",
    kind: "missed",
    title:
      missed.length === 1
        ? plainWords(first.short)
        : `Claude Code never reads ${plural(rules, "rule", "rules")} in ${missed.length} AGENTS.md files`,
    detail: null,
    findingId: first.id,
    action:
      missed.length === 1 ? "Make Claude read it" : "Make Claude read them",
  };
}

/** The finding about skills that did not run: the skills `cost` one, or `unused`. */
function isUnusedSkills(finding: Finding): boolean {
  if (finding.kind === "unused") return true;
  return finding.kind === "cost" && /\bskills? not used\b/.test(finding.short);
}

function costLine(
  open: readonly Finding[],
  summary: KnowledgeSummary | null,
): ReportLine | null {
  const skills = open.find(isUnusedSkills);
  const target = skills ?? open.find((f) => f.kind === "cost");
  if (!target) return null;
  // The agent that reads the most before every message.
  const heaviest = (
    Object.entries(summary?.tokensPerPrompt ?? {}) as [AgentId, number][]
  ).reduce<[AgentId, number] | null>(
    (best, entry) => (best === null || entry[1] > best[1] ? entry : best),
    null,
  );
  const unusedSkills = open
    .filter(isUnusedSkills)
    .reduce((sum, f) => sum + (f.kind === "unused" ? 1 : f.evidence.length), 0);
  // The skills card counts your own Claude Code skills, each once: plugins
  // have their own line, and other agents' uses are not measured.
  const skillsPart =
    unusedSkills > 0
      ? `${plural(unusedSkills, "of your own skills", "of your own skills")} never ran in ${DEFAULT_DAYS} days`
      : null;
  if (heaviest === null || heaviest[1] <= 0) {
    return {
      key: "cost",
      kind: target.kind,
      title: skillsPart ?? plainWords(target.short),
      detail: null,
      findingId: target.id,
      action: "See them",
    };
  }
  return {
    key: "cost",
    kind: target.kind,
    title: `About ${wordsFor(heaviest[1])} words read before every ${AGENTS[heaviest[0]].name} message`,
    detail: skillsPart,
    findingId: target.id,
    action: "See them",
  };
}

function doubleLine(open: readonly Finding[]): ReportLine | null {
  const doubles = open.filter((f) => f.kind === "double");
  const unlisted = open.filter((f) => f.kind === "memory-unlisted");
  const target = doubles[0] ?? unlisted[0];
  if (!target) return null;
  const notes = unlisted.reduce((sum, f) => sum + f.evidence.length, 0);
  const parts = [
    doubles.length > 0
      ? `${plural(doubles.length, "rule", "rules")} written twice`
      : null,
    notes > 0
      ? `${plural(notes, "memory", "memories")} Claude can't see`
      : null,
  ].filter((part): part is string => part !== null);
  return {
    key: "double",
    kind: target.kind,
    title: parts.join(", "),
    detail: null,
    findingId: target.id,
    action: doubles.length > 0 ? "Keep one copy" : "Show Claude",
  };
}

/** The report's lines for this Mac, most harmful first; empty when nothing is wrong. */
export function reportLines(
  open: readonly Finding[],
  items: readonly KnowledgeItemView[],
  summary: KnowledgeSummary | null,
): ReportLine[] {
  const counted = summary?.sessions.days ?? 0;
  const days = counted > 0 ? counted : DEFAULT_DAYS;
  return [
    brokenLine(open, items, days),
    pluginLine(open),
    missedLine(open),
    costLine(open, summary),
    doubleLine(open),
  ].filter((line): line is ReportLine => line !== null);
}

/**
 * The line about corrections, which has no finding behind it:
 *
 * - When Claude keeps corrections the other agents never load: how many, and
 *   "Give them to every agent", which opens them in Memory.
 * - With none, and Harbor connected to at least one agent: what Harbor does
 *   with the next one. No button.
 * - Otherwise nothing.
 *
 * It needs no AI key: agents record what they learn themselves, and Harbor
 * reads Claude's notes from disk.
 */
export interface LearningLine {
  title: string;
  detail: string | null;
  /** The button's words and where it goes; null for the line with no button. */
  action: { label: string; to: string } | null;
}

/** Claude's corrections no other agent loads. */
export function correctionsOnlyClaudeHas(
  items: readonly Pick<KnowledgeItemView, "memoryType" | "loadedBy">[],
): number {
  return items.filter(
    (i) =>
      i.memoryType === "feedback" &&
      !i.loadedBy.some((agent) => agent !== "claude"),
  ).length;
}

export function learningLine(
  corrections: number,
  found: readonly AgentId[],
  connected: readonly AgentId[],
): LearningLine | null {
  if (corrections > 0) {
    const others = found
      .filter((id) => id !== "claude")
      .map((id) => AGENTS[id].name);
    const who =
      others.length === 0 ? "Your other agents" : namesInWords(others);
    return {
      title: `You corrected Claude ${plural(corrections, "time", "times")}. ${who} never saw ${corrections === 1 ? "it" : "these"}.`,
      detail:
        "Claude keeps each correction in its own memory, where your other agents cannot read them",
      action: {
        label: "Give them to every agent",
        to: "/memory?note=feedback",
      },
    };
  }
  if (connected.length === 0) return null;
  return {
    title:
      "When you correct an agent, Harbor keeps it and gives it to the others.",
    detail: null,
    action: null,
  };
}

/**
 * A line with no finding behind it: a fact about this Mac, with a link to
 * where it is shown. A thin Mac (no broken runs, few findings) still gets a
 * real report from these.
 */
export interface FactLine {
  key: "weight" | "inventory" | "empty";
  title: string;
  detail: string | null;
  action: { label: string; to: string } | null;
}

/** Sources that are not a rules file: notes, skills and Harbor's own rules. */
const NOT_RULES_FILES = new Set<string>([
  "claude-memory",
  "codex-memory",
  "skill",
  "harbor",
]);

export interface RulesInventory {
  rules: number;
  files: number;
  /** The agents that load any of them, in the usual order. */
  readers: AgentId[];
  /** Projects whose CLAUDE.md only points Claude at their AGENTS.md. */
  stubs: string[];
}

/**
 * The rules files on this Mac: how many rules, in how many files, read by
 * which agents. A project counts as a stub when Claude reads its AGENTS.md
 * (which it does only through an import in CLAUDE.md) and its CLAUDE.md has
 * no rule of its own.
 */
export function rulesInventory(
  items: readonly Pick<KnowledgeItemView, "source" | "loadedBy" | "repoId">[],
  repos: readonly { id: string; name: string }[],
): RulesInventory {
  const rules = items.filter((i) => !NOT_RULES_FILES.has(i.source.kind));
  const readers = new Set<AgentId>();
  const pointed = new Set<string>();
  const ownClaude = new Set<string>();
  for (const rule of rules) {
    for (const agent of rule.loadedBy) readers.add(agent);
    if (rule.repoId === null) continue;
    if (rule.source.kind === "claude-md") ownClaude.add(rule.repoId);
    if (rule.source.kind === "agents-md" && rule.loadedBy.includes("claude")) {
      pointed.add(rule.repoId);
    }
  }
  const nameOf = new Map(repos.map((r) => [r.id, r.name]));
  return {
    rules: rules.length,
    files: new Set(rules.map((r) => r.source.path)).size,
    readers: (Object.keys(AGENTS) as AgentId[]).filter((id) => readers.has(id)),
    stubs: [...pointed]
      .filter((id) => !ownClaude.has(id))
      .map((id) => nameOf.get(id) ?? id)
      .sort((a, b) => a.localeCompare(b)),
  };
}

/** "shop-api, docs and 3 more": at most three names. */
function someNames(names: readonly string[]): string {
  if (names.length <= 3) return namesInWords(names);
  return namesInWords([...names.slice(0, 2), `${names.length - 2} more`]);
}

/**
 * The facts that fill a thin report, after the findings:
 *
 * 1. the words read before every message, when no cost finding says it;
 * 2. the rules files: "N rules in M files, read by ...", naming stubs.
 *
 * With no rules file at all, one calm line and one next step instead.
 * `room` is how many lines the report still has space for.
 */
export function factLines(
  inventory: RulesInventory,
  lines: readonly ReportLine[],
  summary: KnowledgeSummary | null,
  room: number,
): FactLine[] {
  if (inventory.rules === 0) {
    return [
      {
        key: "empty",
        title: "Write one rule, and Harbor shows which agents read it",
        detail:
          "A rules file is where you tell your agents how you work, like CLAUDE.md or AGENTS.md",
        action: { label: "Write a rule", to: KM_PATHS.instructions },
      },
    ];
  }
  const facts: FactLine[] = [];
  const heaviest = (
    Object.entries(summary?.tokensPerPrompt ?? {}) as [AgentId, number][]
  ).reduce<[AgentId, number] | null>(
    (best, entry) => (best === null || entry[1] > best[1] ? entry : best),
    null,
  );
  if (!lines.some((l) => l.key === "cost") && heaviest && heaviest[1] > 0) {
    facts.push({
      key: "weight",
      title: `About ${wordsFor(heaviest[1])} words read before every ${AGENTS[heaviest[0]].name} message`,
      detail: "Rules, memories and skill lists, loaded before you type",
      action: { label: "See them", to: KM_PATHS.tools },
    });
  }
  const readers = inventory.readers.map((id) => AGENTS[id].name);
  facts.push({
    key: "inventory",
    title: `${plural(inventory.rules, "rule", "rules")} in ${plural(inventory.files, "file", "files")}${readers.length > 0 ? `, read by ${namesInWords(readers)}` : ""}`,
    detail:
      inventory.stubs.length > 0
        ? `In ${someNames(inventory.stubs)}, CLAUDE.md just points to AGENTS.md`
        : null,
    action: { label: "See them", to: KM_PATHS.instructions },
  });
  return facts.slice(0, Math.max(0, room));
}
