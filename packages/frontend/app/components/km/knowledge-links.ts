/**
 * The lines on the Knowledge map, and the rule Sheet's "Linked" list.
 *
 * A line is drawn only where the data says two rows belong together, and each
 * line has one kind a person can read:
 *
 * - `conflict`, `double`: an open finding names both (they disagree, or say
 *   the same thing twice).
 * - `same-words`: the same words, written as two rows (two projects, or two
 *   copies of a note or skill). Inside one project the list already merges
 *   them into one row, "Written in N places".
 * - `similar`: most of their words are the same. A weighted Jaccard over the
 *   words that carry meaning (3+ letters, not a stop word), each weighted by
 *   how rare it is across the rows (IDF), at least {@link SIMILAR_AT}, and
 *   only for rows with {@link SIMILAR_MIN_WORDS} such words or more, so two
 *   short lines that share a common word or two are not called alike.
 * - `points-to`: the row's text links to a file (a markdown link or a
 *   `[[name]]`), as a memory index line does to its note.
 * - `skill`: the row names a skill the way a person calls one: in backticks
 *   (`name` or `/name`), or a hyphenated name in a text that says "skill".
 *   A bare `/name` is left out: on a real Mac it was mostly a web route.
 * - `topic`: the two share a topic (a markdown heading) and the rule panel's
 *   test holds: same project, or the other is global. "Other" is no topic.
 *   Sparse: each rule links to its {@link TOPIC_NEIGHBOURS} closest members
 *   in words, or, like none of them, to the topic's most typical member.
 *   Drawn on the map only: the rule panel's "Linked" list leaves it out.
 *
 * A pair gets one line, of the strongest kind in {@link LINK_KINDS} order.
 * Linear in the rows, plus the pairs inside each topic and word bucket.
 */
import type { Finding, KnowledgeItemView } from "@/lib/api/knowledge-contract";

/** Strongest first: the order a pair's kind is picked in, and the panel's order. */
export const LINK_KINDS = [
  "conflict",
  "double",
  "same-words",
  "similar",
  "points-to",
  "skill",
  "topic",
] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

/** What a line is called, from either end. */
export const LINK_LABELS: Record<LinkKind, { from: string; to: string }> = {
  conflict: { from: "Disagrees with", to: "Disagrees with" },
  double: { from: "Says the same as", to: "Says the same as" },
  "same-words": { from: "Same words as", to: "Same words as" },
  similar: { from: "Nearly the same as", to: "Nearly the same as" },
  "points-to": { from: "Points to", to: "Pointed to by" },
  skill: { from: "Names the skill", to: "Named by" },
  topic: { from: "Same topic", to: "Same topic" },
};

/** The topic the server gives a rule with no heading near it. */
export const NO_TOPIC = "Other";
/**
 * The weighted Jaccard a pair needs. Tuned on a real Mac (1,940 items): at 0.4
 * all 20 pairs it linked were the same rule in other words; at 0.3 about one
 * in eight was only on a nearby subject.
 */
export const SIMILAR_AT = 0.4;
export const SIMILAR_MIN_WORDS = 4;
/** How many of its topic's members a rule is linked to: its closest in words. */
export const TOPIC_NEIGHBOURS = 2;
/** A word in more rows than this says nothing about two of them. */
const COMMON_WORD_ROWS = 200;

export interface KnowledgeLink {
  /** For `points-to` and `skill`, the row that names the other. */
  source: string;
  target: string;
  kind: LinkKind;
}

/** One end's view of a line: the other row, and what the line is called here. */
export interface LinkEnd {
  id: string;
  kind: LinkKind;
  label: string;
}

export interface KnowledgeLinks {
  links: KnowledgeLink[];
  /**
   * Each row's lines for the rule panel's "Linked" list, strongest kind first.
   * A `topic` line is left out: a shared heading is too loose to list.
   */
  byRule: ReadonlyMap<string, readonly LinkEnd[]>;
}

export interface KnowledgeLinksInput {
  /** Every row (merged rule), whatever the filters show. */
  rules: readonly KnowledgeItemView[];
  /** Every place (unmerged item), for findings and file links. */
  items: readonly KnowledgeItemView[];
  /** A place's id to its row's id; a place missing here is its own row. */
  ruleOf: ReadonlyMap<string, string>;
  findings: readonly Finding[];
}

const STOP_WORDS = new Set(
  (
    "the and for with are this that from not never always use when then than " +
    "its your you our via per into only all any each can should must will " +
    "was were has have had but also just more most new same one two etc dont"
  ).split(" "),
);

/** The words that carry meaning, once each. */
export function meaningfulWords(text: string): Set<string> {
  const words = new Set<string>();
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (word.length >= 3 && !STOP_WORDS.has(word)) words.add(word);
  }
  return words;
}

/** The text with case, punctuation and spacing gone: "same words" compares this. */
function bareWords(text: string): string {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).join(" ");
}

const placeKey = (path: string, line: number | null): string =>
  `${path}\u0000${line ?? ""}`;

function dirOf(path: string): string {
  const at = path.lastIndexOf("/");
  return at < 0 ? "" : path.slice(0, at);
}

/** `a/./b/../c` to `a/c`, for a link written relative to its file. */
function normalisePath(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "." || (part === "" && out.length > 0)) continue;
    if (part === ".." && out.length > 1) out.pop();
    else out.push(part);
  }
  return out.join("/");
}

/** The files a text links to: `[x](note.md)` and `[[note]]`, relative to its own file. */
function linkedPaths(text: string, from: string): string[] {
  const paths: string[] = [];
  const pattern = /\]\(([^)\s#]+\.md)(?:#[^)]*)?\)|\[\[([^\]|#]+)/g;
  for (const match of text.matchAll(pattern)) {
    const target = match[1] ?? `${(match[2] ?? "").trim()}.md`;
    if (/^[a-z]+:/i.test(target)) continue;
    paths.push(
      target.startsWith("/")
        ? normalisePath(target)
        : normalisePath(`${dirOf(from)}/${target}`),
    );
  }
  return paths;
}

/** A skill row's name: the part of "name: what it does" before the colon. */
export function skillName(rule: KnowledgeItemView): string | null {
  if (rule.source.kind !== "skill") return null;
  const named = /^([a-z0-9][a-z0-9_-]*):/i.exec(rule.text.trim());
  return named ? named[1].toLowerCase() : null;
}

/** The skill names a text calls by name; see the file's head for the forms. */
function namedSkills(text: string): Set<string> {
  const names = new Set<string>();
  for (const match of text.matchAll(/`\/?([a-z0-9][a-z0-9_-]*)`/gi)) {
    names.add(match[1].toLowerCase());
  }
  if (/\bskills?\b/i.test(text)) {
    for (const match of text.matchAll(/\b([a-z0-9]+(?:[-_][a-z0-9]+)+)\b/gi)) {
      names.add(match[1].toLowerCase());
    }
  }
  return names;
}

/** Every line between the rows, with each row's ends; see the file's head. */
export function knowledgeLinks(input: KnowledgeLinksInput): KnowledgeLinks {
  const { rules, items, ruleOf, findings } = input;
  const rowIds = new Set(rules.map((rule) => rule.id));
  const rowOf = (id: string): string | null => {
    const row = ruleOf.get(id) ?? id;
    return rowIds.has(row) ? row : null;
  };
  const rank = new Map(LINK_KINDS.map((kind, index) => [kind, index]));
  const pairs = new Map<string, KnowledgeLink>();
  const link = (source: string, target: string, kind: LinkKind): void => {
    if (source === target) return;
    const key = source < target ? `${source}|${target}` : `${target}|${source}`;
    const had = pairs.get(key);
    if (had && (rank.get(had.kind) ?? 0) <= (rank.get(kind) ?? 0)) return;
    pairs.set(key, { source, target, kind });
  };
  const allPairs = (ids: readonly string[], kind: LinkKind): void => {
    for (let i = 0; i < ids.length; i += 1) {
      for (let j = i + 1; j < ids.length; j += 1) link(ids[i], ids[j], kind);
    }
  };

  // Findings: the places their evidence quotes, as rows.
  const placesAt = new Map<string, string[]>();
  const placesIn = new Map<string, string[]>();
  for (const item of items) {
    const at = placeKey(item.source.path, item.source.line);
    placesAt.set(at, [...(placesAt.get(at) ?? []), item.id]);
    placesIn.set(item.source.path, [
      ...(placesIn.get(item.source.path) ?? []),
      item.id,
    ]);
  }
  for (const finding of findings) {
    if (finding.status !== "open") continue;
    if (finding.kind !== "conflict" && finding.kind !== "double") continue;
    const cited = new Set<string>();
    for (const evidence of finding.evidence) {
      if (evidence.path === null) continue;
      for (const id of placesAt.get(placeKey(evidence.path, evidence.line)) ??
        []) {
        const row = rowOf(id);
        if (row) cited.add(row);
      }
    }
    allPairs([...cited], finding.kind);
  }

  // Same words, then nearly the same. Each word weighs more the fewer rows
  // use it (its IDF), so two rules alike in their rare words are alike, and
  // two that share "run" and "pnpm" are not. Rows are numbered so the overlap
  // is summed in one typed array per row, not in a map of pair keys.
  const byWords = new Map<string, string[]>();
  const wordSets: Set<string>[] = [];
  const rowsWith = new Map<string, number[]>();
  rules.forEach((rule, at) => {
    const bare = bareWords(rule.text);
    if (bare) byWords.set(bare, [...(byWords.get(bare) ?? []), rule.id]);
    const own = meaningfulWords(rule.text);
    wordSets.push(own);
    for (const word of own) {
      const list = rowsWith.get(word);
      if (list) list.push(at);
      else rowsWith.set(word, [at]);
    }
  });
  for (const ids of byWords.values()) allPairs(ids, "same-words");
  const weightOf = new Map<string, number>();
  for (const [word, rows] of rowsWith) {
    weightOf.set(word, Math.log((rules.length + 1) / rows.length));
  }
  const rowWeight = wordSets.map((own) => {
    let sum = 0;
    for (const word of own) sum += weightOf.get(word) ?? 0;
    return sum;
  });
  const postings: number[][] = [];
  const postingWeight: number[] = [];
  for (const [word, rows] of rowsWith) {
    const long = rows.filter((at) => wordSets[at].size >= SIMILAR_MIN_WORDS);
    if (long.length < 2 || rows.length > COMMON_WORD_ROWS) continue;
    postings.push(long);
    postingWeight.push(weightOf.get(word) ?? 0);
  }
  const wordsOf: number[][] = rules.map(() => []);
  postings.forEach((rows, word) => {
    for (const row of rows) wordsOf[row].push(word);
  });
  const shared = new Float64Array(rules.length);
  const touched: number[] = [];
  rules.forEach((rule, a) => {
    for (const word of wordsOf[a]) {
      for (const b of postings[word]) {
        if (b <= a) continue;
        if (shared[b] === 0) touched.push(b);
        shared[b] += postingWeight[word];
      }
    }
    for (const b of touched) {
      const both = shared[b];
      shared[b] = 0;
      const union = rowWeight[a] + rowWeight[b] - both;
      if (union > 0 && both / union >= SIMILAR_AT) {
        link(rule.id, rules[b].id, "similar");
      }
    }
    touched.length = 0;
  });

  // Links written in the text, to the rows of the file they name.
  for (const item of items) {
    const from = rowOf(item.id);
    if (!from || (!item.text.includes("](") && !item.text.includes("[["))) {
      continue;
    }
    for (const path of linkedPaths(item.text, item.source.path)) {
      for (const id of placesIn.get(path) ?? []) {
        const to = rowOf(id);
        if (to) link(from, to, "points-to");
      }
    }
  }

  // Skills named in a row: the same project's copy, else the global one, else any.
  const skillsNamed = new Map<string, KnowledgeItemView[]>();
  for (const rule of rules) {
    const name = skillName(rule);
    if (name) skillsNamed.set(name, [...(skillsNamed.get(name) ?? []), rule]);
  }
  for (const rule of rules) {
    if (rule.source.kind === "skill") continue;
    for (const name of namedSkills(rule.text)) {
      const skills = skillsNamed.get(name);
      if (!skills) continue;
      const own = skills.filter((s) => s.repoId === rule.repoId);
      const global = skills.filter((s) => s.repoId === null);
      const chosen = own.length > 0 ? own : global.length > 0 ? global : skills;
      for (const skill of chosen) link(rule.id, skill.id, "skill");
    }
  }

  // Same topic, sparsely. Linking every member to every other turns a big
  // heading into a clique the layout crushes into a ball, so each rule links
  // to the TOPIC_NEIGHBOURS members whose words are most like its own (the
  // weighting above), and a rule like none of them links to the topic's most
  // typical member. Only pairs the rule panel would relate: same project, or
  // one of them global.
  const indexOf = new Map(rules.map((rule, at) => [rule.id, at]));
  const alike = (a: number, b: number): number => {
    const [small, big] =
      wordSets[a].size <= wordSets[b].size
        ? [wordSets[a], wordSets[b]]
        : [wordSets[b], wordSets[a]];
    let both = 0;
    for (const word of small) {
      if (big.has(word)) both += weightOf.get(word) ?? 0;
    }
    const union = rowWeight[a] + rowWeight[b] - both;
    return union > 0 ? both / union : 0;
  };
  const relates = (a: KnowledgeItemView, b: KnowledgeItemView): boolean =>
    a.text !== b.text &&
    (a.repoId === b.repoId || a.repoId === null || b.repoId === null);
  const byTopic = new Map<string, KnowledgeItemView[]>();
  for (const rule of rules) {
    if (rule.topic === NO_TOPIC) continue;
    byTopic.set(rule.topic, [...(byTopic.get(rule.topic) ?? []), rule]);
  }
  for (const group of byTopic.values()) {
    if (group.length < 2) continue;
    const at = group.map((rule) => indexOf.get(rule.id) ?? 0);
    const score = group.map(() => new Array<number>(group.length).fill(0));
    const total = new Array<number>(group.length).fill(0);
    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        const value = alike(at[i], at[j]);
        score[i][j] = value;
        score[j][i] = value;
        total[i] += value;
        total[j] += value;
      }
    }
    // Most typical first (most words shared, then relates to the most
    // members): the fallback for a rule like none of the others.
    const reach = group.map((rule) =>
      group.reduce((n, other) => n + (relates(rule, other) ? 1 : 0), 0),
    );
    const byTypical = group
      .map((_, j) => j)
      .sort((x, y) => total[y] - total[x] || reach[y] - reach[x] || x - y);
    group.forEach((rule, i) => {
      const nearest = group
        .map((other, j) => ({ other, value: score[i][j], j }))
        .filter(
          ({ other, value, j }) => j !== i && value > 0 && relates(rule, other),
        )
        .sort((x, y) => y.value - x.value || x.j - y.j)
        .slice(0, TOPIC_NEIGHBOURS);
      for (const { other } of nearest) link(rule.id, other.id, "topic");
      if (nearest.length > 0) return;
      const hub = byTypical.find((j) => j !== i && relates(rule, group[j]));
      if (hub !== undefined) link(rule.id, group[hub].id, "topic");
    });
  }

  const links = [...pairs.values()];
  const byRule = new Map<string, LinkEnd[]>();
  const add = (at: string, end: LinkEnd): void => {
    const list = byRule.get(at);
    if (list) list.push(end);
    else byRule.set(at, [end]);
  };
  for (const { source, target, kind } of links) {
    if (kind === "topic") continue;
    add(source, { id: target, kind, label: LINK_LABELS[kind].from });
    add(target, { id: source, kind, label: LINK_LABELS[kind].to });
  }
  for (const list of byRule.values()) {
    list.sort((x, y) => (rank.get(x.kind) ?? 0) - (rank.get(y.kind) ?? 0));
  }
  return { links, byRule };
}
