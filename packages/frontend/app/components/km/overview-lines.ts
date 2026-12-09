/**
 * Overview's answer to "Is my AI setup OK, and what do I do?" (decided
 * 2026-12-07, when the overview was hard to follow): one plain verdict, then one card per kind of
 * problem, most harmful first. Each card is that kind's first open finding
 * (the most-broken rule for `broken`), said in one sentence with its real
 * numbers, and its one button is that finding's suggested choice.
 *
 * Broken rules and plugins use First look's own words (`first-report.ts`), so
 * the two screens say the same thing; here each card acts on one finding.
 */
import type {
  Finding,
  FindingKind,
  FindingOption,
  KnowledgeItemView,
} from "@/lib/api/knowledge-contract";

import { brokenDetail, timesBroken } from "./first-report";
import { kindLabel, plainWords, suggestedIndex } from "./model";

/** How many cards show before "Show N more". */
export const OVERVIEW_CARDS = 5;

/**
 * Kinds by harm: rules agents break or never get first, tidying last. A kind
 * missing here ranks after all of these, in the server's order.
 */
const HARM: readonly FindingKind[] = [
  "broken",
  "conflict",
  "missed",
  "share",
  "memory-unlisted",
  "stale",
  "memory-stale",
  "dead-end",
  "double",
  "plugin-unused",
  "cost",
  "unused",
  "cut",
  "memory-old",
  "learned",
];

export interface OverviewCard {
  /** The kind it stands for. */
  kind: FindingKind;
  /** The group's plain name ("Rules your agents ignore"); one card per group. */
  group: string;
  /** The finding it shows and acts on. */
  finding: Finding;
  /** One plain sentence with its numbers. */
  sentence: string;
  /** The one button: the finding's suggested choice. */
  option: FindingOption;
  /**
   * True when the button can apply the choice at once. False for a choice
   * that needs the card (pick rules, or open a file): the button opens it.
   */
  direct: boolean;
  /** Other open findings of the same kind, which follow this one. */
  more: number;
}

/** The first sentence of a text: up to its first ". " or the end. */
function firstSentence(text: string): string {
  const at = text.search(/[.!?](\s|$)/);
  return at < 0 ? text.trim() : text.slice(0, at + 1).trim();
}

/**
 * Kinds whose short line says the harm better than their question does:
 * "Claude Code never reads the 14 rules in myhealth's AGENTS.md" over "Claude
 * Code reads the CLAUDE.md beside it, which does not bring in AGENTS.md."
 * First look says `missed` the same way.
 */
const SAID_SHORT: ReadonlySet<FindingKind> = new Set(["missed", "cut"]);

/** Ends a line with a full stop unless it has its own mark. */
function sentence(text: string): string {
  const line = text.trim();
  return /[.!?…"]$/.test(line) ? line : `${line}.`;
}

/**
 * A finding in one sentence: its question's first sentence, which states the
 * problem ("Claude Code ran git add -A 61 times in the last 30 days, though a
 * rule says not to."), or its short line for the kinds above or when the
 * question opens with the question itself.
 */
export function cardSentence(
  finding: Finding,
  items: readonly KnowledgeItemView[] = [],
): string {
  // First look's own words for these two, so both screens say the same.
  if (finding.kind === "broken") {
    return sentence(brokenDetail(finding, timesBroken(finding, items)));
  }
  if (finding.kind === "plugin-unused") {
    return sentence(plainWords(finding.question));
  }
  const first = plainWords(firstSentence(finding.question));
  if (!SAID_SHORT.has(finding.kind) && first !== "" && !first.endsWith("?")) {
    return first;
  }
  return sentence(plainWords(finding.short));
}

/**
 * The open findings by group, named as the page names them: a kind, except
 * that unused skills are their own group ("Skills you never use").
 */
function groupsOf(open: readonly Finding[]): Map<string, Finding[]> {
  const groups = new Map<string, Finding[]>();
  for (const finding of open) {
    const group = kindLabel(finding);
    const list = groups.get(group);
    if (list) list.push(finding);
    else groups.set(group, [finding]);
  }
  return groups;
}

/**
 * Where a kind stands in the harm order, an unknown kind after all of them.
 * The cards and the pane's "2 of 5" both sort by it, so the pane counts in
 * the order the cards show (it once said "5 of 5" on the first card).
 */
export function harmRank(kind: FindingKind | undefined): number {
  const at = kind ? HARM.indexOf(kind) : -1;
  return at < 0 ? HARM.length : at;
}

/** The open findings as cards, one per group, most harmful first. */
export function overviewCards(
  open: readonly Finding[],
  items: readonly KnowledgeItemView[] = [],
): OverviewCard[] {
  return [...groupsOf(open).entries()]
    .sort(([, a], [, b]) => harmRank(a[0]?.kind) - harmRank(b[0]?.kind))
    .flatMap(([group, list]): OverviewCard[] => {
      const kind = list[0]?.kind;
      if (!kind) return [];
      // The most-broken rule leads its card, as on First look; otherwise
      // the server's first.
      const finding =
        kind === "broken"
          ? list.reduce((a, b) =>
              timesBroken(b, items) > timesBroken(a, items) ? b : a,
            )
          : list[0];
      const option = finding?.options[suggestedIndex(finding)];
      if (!finding || !option) return [];
      return [
        {
          kind,
          group,
          finding,
          sentence: cardSentence(finding, items),
          option,
          direct: option.open === undefined && option.id !== "pick",
          more: list.length - 1,
        },
      ];
    });
}

/**
 * "4 of your 6 agents miss some of your rules. See where below.": said when
 * nothing is left to decide but the table below still has gaps.
 */
export function missesLine(missingAgents: number, agents: number): string {
  if (missingAgents === 1 && agents <= 1) {
    return "Your agent misses some of your rules. See where below.";
  }
  if (agents > 0 && missingAgents >= agents) {
    return agents === 1
      ? "Your agent misses some of your rules. See where below."
      : `All ${agents} of your agents miss some of your rules. See where below.`;
  }
  const who =
    agents > 0
      ? `${missingAgents} of your ${agents} agents`
      : missingAgents === 1
        ? "1 agent"
        : `${missingAgents} agents`;
  return `${who} ${missingAgents === 1 ? "misses" : "miss"} some of your rules. See where below.`;
}

/**
 * The page's first line: how many things there are, then the worst in plain
 * words. The count is the sidebar's, so the two agree; the worst is named as
 * the worst only, since the rest may be tidying (5-second test: a headline
 * of "skip your rules" read as a lie over "written twice").
 */
export function overviewVerdict(
  open: readonly Finding[],
  missingAgents = 0,
  agents = 0,
): string {
  const n = open.length;
  if (n === 0) {
    // Nothing left to decide is not "all good" while an agent still misses
    // rules the others get: the table under the line would say otherwise.
    if (missingAgents > 0) return missesLine(missingAgents, agents);
    return "All good. Your agents get your rules and follow them.";
  }
  const kinds = new Set(open.map((f) => f.kind));
  // One card per group, so the count names both: "22 things, in 8 groups".
  const groups = groupsOf(open).size;
  const things =
    n === 1
      ? "1 thing to fix"
      : groups === 1
        ? `${n} things to fix`
        : `${n} things to fix, in ${groups} groups`;
  if (kinds.has("broken")) {
    return `${things}. The worst: your agents skip some of your rules.`;
  }
  if (kinds.has("conflict")) {
    return `${things}. The worst: some of your rules disagree.`;
  }
  if (kinds.has("missed") || kinds.has("share")) {
    return `${things}. The worst: some agents miss rules you wrote.`;
  }
  return `${things}. Nothing urgent: your agents get your rules and follow them.`;
}

/** Agent names as a choice's label writes them, longest first. */
const LABEL_AGENTS: readonly string[] = [
  "Claude Code",
  "Gemini CLI",
  "OpenCode",
  "Copilot",
  "Cursor",
  "Codex",
  "Gemini",
  "Claude",
];

/**
 * A choice's label short enough for a row's button: "Send them to Claude
 * Code, Codex, Cursor, Copilot, Gemini CLI and OpenCode" is "Send to 6
 * agents". The full label stays the button's name and its hover line.
 */
export function shortActionLabel(label: string): string {
  const send =
    /^(Send|Give)\s+(?:them|it|these|this|the rules?)\s+to\s+(.+)$/i.exec(
      label.trim(),
    );
  if (send) {
    const [, verb = "Send", who = ""] = send;
    let rest = who;
    let count = 0;
    for (const name of LABEL_AGENTS) {
      if (rest.includes(name)) {
        count += 1;
        rest = rest.replace(name, "");
      }
    }
    if (count > 1) return `${verb} to ${count} agents`;
  }
  return label;
}
