/**
 * Every page's name, and the noun for one thing on it, in one place. The
 * sidebar, the header trail, buttons, toasts and empty states all read
 * these, so renaming a page (a tree test may rename "Changes" or the
 * Knowledge tabs) is a one-line change here. Plain data, so `lib/` can
 * use it too; `components/km/paths.ts` re-exports it.
 */
export const KM_NAMES = {
  overview: "To fix",
  firstOpen: "First look",
  needs: "To fix",
  /** The page of things to fix (plan: KNOWLEDGE_UX_REDESIGN_PLAN.md, section 3). */
  toFix: "To fix",
  knowledge: "Knowledge",
  /**
   * What Harbor keeps from your sessions: the rules it learned and you
   * approved, given to every agent, in no file (decided 2026-12-08: Rules mixed
   * these with the files, so the pages split by where a thing comes from).
   */
  learnings: "Learnings",
  /** The rules written in files agents read: CLAUDE.md, AGENTS.md, GEMINI.md and the like. */
  instructions: "Rules files",
  /** What an agent saved on its own: Claude Code's memory, `harbor memory`. */
  memory: "Agent memory",
  skills: "Skills",
  tools: "Tools",
  /** Every rules file and skill against every agent: who gets it, who misses it. */
  coverage: "Who gets what",
  cost: "Before every message",
  graph: "Graph",
  map: "Memory graph",
  history: "Changes",
  /** Every agent chat on this computer, with what Harbor sent, stopped and learned in it. */
  threads: "Threads",
  blocked: "Blocked commands",
  /** Which repos share which learnings: `harbor spaces`, `harbor bind`. */
  spaces: "Spaces",
  handoffs: "Handoffs",
} as const;

/**
 * One thing on a page, lower case, for sentences: "New rule", "Remove 3
 * rules", "A blocked command on git push stops this".
 */
export const KM_ONE = {
  learnings: "learning",
  instructions: "rule",
  memory: "memory",
  blocked: "blocked command",
} as const;

/**
 * More than one, lower case: "rules", "memories". Its own list, because a
 * page's name is not always its plural ("Memory" is not "memories").
 */
export const KM_MANY = {
  learnings: "learnings",
  instructions: "rules",
  memory: "memories",
  blocked: "blocked commands",
} as const satisfies Record<keyof typeof KM_ONE, string>;

/** A plural noun in a sentence: "rules", "memories". */
export function kmMany(page: keyof typeof KM_ONE): string {
  return KM_MANY[page];
}

/** "3 rules", "1 memory": a count in a page's own noun. */
export function kmCount(n: number, page: keyof typeof KM_ONE): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? KM_ONE[page] : kmMany(page)}`;
}

/** The first letter in upper case: "Rule", for a badge or a label. */
export function upperFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
