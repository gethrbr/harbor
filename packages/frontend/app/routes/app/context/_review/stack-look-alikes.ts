/**
 * Look-alike stacks on `/review`: the pure half.
 *
 * A connector can suggest the same thing many times in different words. A
 * stack is one row with "N similar", decided in one gesture.
 *
 * Rows stack when they share a kind and at least half their title words
 * (Jaccard overlap on the lead sentence or memory name). Stacking is
 * transitive (union-find): a chain of rewordings is one suggestion.
 */
import { leadSentence } from "./row-meta";

/** Jaccard overlap at or above which two titles are the same suggestion. */
export const LOOK_ALIKE_THRESHOLD = 0.5;

/**
 * Words that carry no claim. Small on purpose: "not", "never" and "always"
 * stay, because "Always use pnpm" and "Never use pnpm" must not stack.
 */
const STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "about",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "been",
  "but",
  "by",
  "can",
  "do",
  "does",
  "for",
  "from",
  "has",
  "have",
  "i",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "of",
  "on",
  "or",
  "our",
  "should",
  "so",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "to",
  "was",
  "we",
  "were",
  "when",
  "which",
  "will",
  "with",
  "you",
  "your",
]);

/**
 * The words a title is compared on: lowercased, every run of digits as `#`
 * (so "Bump to 1.2" and "Bump to 1.3" read alike), punctuation stripped, and
 * the stopwords above removed.
 */
export function lookAlikeWords(text: string): ReadonlySet<string> {
  const words = text
    .toLowerCase()
    // An apostrophe joins its word ("don't" is one word, not "don" + "t").
    .replace(/['’]/g, "")
    .replace(/\d+/g, "#")
    .split(/[^\p{L}#]+/u)
    .filter((word) => word.length > 0 && !STOPWORDS.has(word));
  return new Set(words);
}

/**
 * Jaccard overlap: shared words over all words. Two titles with no words left
 * after the stopwords overlap 0, so an empty title never stacks.
 */
export function wordOverlap(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/** What two rows are compared on. */
export interface LookAlikeFacts {
  readonly kind: string;
  /** The text the row shows as its title. */
  readonly text: string;
}

/**
 * The parts of a suggestion its row title is drawn from.
 *
 * `body` is optional here although the API always sends one: the sidebar
 * count reads this on every route, so a payload without one has to count as a
 * row that stacks with nothing, never take the app shell down with it.
 */
export interface SuggestionTitleSource {
  readonly type?: string;
  readonly body?: string | null;
  readonly fact?: { readonly name: string } | null;
}

/**
 * A suggestion's kind and the title its `/review` row shows: a
 * memory's name, otherwise the claim, cut to its lead sentence as the row
 * cuts it.
 *
 * One function for the page and for the sidebar count
 * (`lib/api/context-inbox-count.ts`), so the two stack the same rows.
 */
export function suggestionLookAlike(
  rec: SuggestionTitleSource,
): LookAlikeFacts {
  const headline =
    rec.type === "FACT" ? (rec.fact?.name ?? rec.body) : rec.body;
  return { kind: rec.type ?? "", text: leadSentence(headline ?? "") };
}

/**
 * Cluster rows into look-alike stacks.
 *
 * Returns every row exactly once: a cluster per stack and a cluster of one per
 * row that stacks with nothing. Clusters come in the order of their first
 * person and keep the input's order inside, so a list sorted newest first
 * gives stacks that lead with their newest row.
 *
 * `factsOf` returns `null` for a row that must never stack: a draft (Approve
 * all writes suggestions only) or a conflict.
 */
export function stackLookAlikes<T>(
  rows: readonly T[],
  factsOf: (row: T) => LookAlikeFacts | null,
  threshold: number = LOOK_ALIKE_THRESHOLD,
): T[][] {
  const parent = rows.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root];
    // Path compression: every node on the walk points at the root.
    let node = index;
    while (parent[node] !== root) {
      const next = parent[node];
      parent[node] = root;
      node = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent[rootB] = rootA;
  };

  // Compared within a kind only, which is both the rule and the saving.
  const byKind = new Map<
    string,
    Array<{ index: number; words: ReadonlySet<string> }>
  >();
  rows.forEach((row, index) => {
    const facts = factsOf(row);
    if (!facts) return;
    const words = lookAlikeWords(facts.text);
    const bucket = byKind.get(facts.kind);
    if (bucket) bucket.push({ index, words });
    else byKind.set(facts.kind, [{ index, words }]);
  });

  for (const bucket of byKind.values()) {
    for (let i = 0; i < bucket.length; i += 1) {
      for (let j = i + 1; j < bucket.length; j += 1) {
        if (wordOverlap(bucket[i].words, bucket[j].words) >= threshold) {
          union(bucket[i].index, bucket[j].index);
        }
      }
    }
  }

  const clusters = new Map<number, T[]>();
  rows.forEach((row, index) => {
    const root = find(index);
    const cluster = clusters.get(root);
    if (cluster) cluster.push(row);
    else clusters.set(root, [row]);
  });
  // A Map iterates in insertion order, and each cluster is inserted at its
  // first person, so this is first-appearance order.
  return [...clusters.values()];
}

/** A suggestion, as far as its row on `/review` is concerned. */
export interface SuggestionRowSource extends SuggestionTitleSource {
  readonly sourceId: string | null;
  readonly createdAt: string;
}

/**
 * How many rows these suggestions draw on `/review`: one per learning that
 * fanned out to several Spaces (one `sourceId`, the page's `groupRows`), then
 * one per look-alike stack.
 *
 * The sidebar count reads this (`lib/api/context-inbox-count.ts`), so the
 * badge is the number of rows the page shows, not the number of suggestions
 * behind them. Drafts are the caller's to add: they never fan out or stack.
 */
export function suggestionRowCount(
  recs: readonly SuggestionRowSource[],
): number {
  const units: SuggestionRowSource[] = [];
  const fanOuts = new Map<string, SuggestionRowSource>();
  for (const rec of recs) {
    if (!rec.sourceId) {
      units.push(rec);
      continue;
    }
    // A fan-out's row shows its newest row, as `groupRows` picks it.
    const seen = fanOuts.get(rec.sourceId);
    if (!seen || Date.parse(rec.createdAt) > Date.parse(seen.createdAt)) {
      fanOuts.set(rec.sourceId, rec);
    }
  }
  units.push(...fanOuts.values());
  return stackLookAlikes(units, suggestionLookAlike).length;
}
