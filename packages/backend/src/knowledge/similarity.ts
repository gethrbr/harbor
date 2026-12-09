/**
 * Which rules say the same thing, and which say the opposite.
 *
 * Duplicates use the local embedding model (all-MiniLM-L6-v2, on this
 * machine, no key) and fall back to character similarity when it is not
 * installed. Conflicts come from the tool-choice check ("Tests run on vitest"
 * against "Run the tests with jest", see tool-choice.ts) and the
 * contradiction service's word and negation scoring, both local; with a key
 * for the conflict model, its classifier also judges the closest pairs.
 *
 * Every pair is inside one repo: two items of the same repo, or a repo item
 * and a machine-wide one (`repoId: null`), which every repo loads.
 */
import {
  lexicalCandidate,
  normalize,
  similarityAtLeast,
} from '@/lib/utils/string-similarity';
import {
  CONTRADICTION_THRESHOLDS,
  ContradictionService,
  type SensorPoolRow,
} from '@/services/contradiction.service';

import type { KnowledgeItem } from './contract';
import type { ToolClash } from './tool-choice';

/** Unit vectors index-aligned with `texts`, or null when no model is available. */
export type Embed = (texts: string[]) => Promise<number[][] | null>;

/**
 * Whether two rules contradict, from a model; null when it could not say.
 * Absent when there is no key: then only word and negation scoring runs.
 */
export type JudgePair = (a: string, b: string) => Promise<boolean | null>;

/**
 * At or above this cosine (MiniLM's scale), two rules are one rule restated.
 * Measured on the fixtures: the same pnpm rule in three wordings scores 0.62
 * to 0.71, and two different rules ("type check before a commit", "lint
 * before a commit") score 0.69, so the bar sits above both. Noise on the
 * first screen costs more than a missed duplicate.
 */
export const DUPLICATE_COSINE = 0.8;
/** The same bar in character similarity, when there are no vectors. */
export const DUPLICATE_LEXICAL = 0.85;
/** Pairs this close in meaning go to the conflict classifier, when there is one. */
export const JUDGE_COSINE = 0.45;
/** At most this many classifier calls per scan, closest pairs first. */
export const MAX_JUDGE_CALLS = 40;

export interface SimilarPair {
  a: KnowledgeItem;
  b: KnowledgeItem;
  /** Null when there are no vectors. */
  cosine: number | null;
  /** Character similarity, null when it is provably below 0.5. */
  lexical: number | null;
}

/** Whether `a` and `b` meet in some repo. */
export function sameScope(a: KnowledgeItem, b: KnowledgeItem): boolean {
  return a.repoId === null || b.repoId === null || a.repoId === b.repoId;
}

/** The repo a pair is about: the repo item's, or null for two machine-wide items. */
export function pairRepo(a: KnowledgeItem, b: KnowledgeItem): string | null {
  return a.repoId ?? b.repoId;
}

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
  return sum;
}

/**
 * Every in-scope pair that is a duplicate candidate or a judge candidate:
 * cosine at least JUDGE_COSINE, or character similarity at least 0.5.
 */
export function similarPairs(
  items: readonly KnowledgeItem[],
  vectors: number[][] | null
): SimilarPair[] {
  // A JSON body can carry an object where text belongs; a loop must never run to its `length`.
  if (!Array.isArray(items)) return [];
  const vecs =
    vectors && vectors.length === items.length
      ? vectors.map((v) => Float32Array.from(v))
      : null;
  const lex = items.map((i) => lexicalCandidate(normalize(i.text)));
  // With no vectors, wording is compared only for pairs that share a word.
  const sharing = vecs ? null : wordPartners(items);

  const pairs: SimilarPair[] = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (sharing && !sharing[i]!.has(j)) continue;
      const a = items[i]!;
      const b = items[j]!;
      if (!sameScope(a, b)) continue;
      const cosine = vecs ? dot(vecs[i]!, vecs[j]!) : null;
      // With vectors, wording is compared only for pairs already close in
      // meaning: near-identical wording always scores high, and comparing
      // wording on every pair was most of the build's time.
      if (cosine !== null && cosine < JUDGE_COSINE) continue;
      const lexical = similarityAtLeast(lex[i]!, lex[j]!, 0.5);
      if ((cosine ?? 0) < JUDGE_COSINE && lexical === null) continue;
      pairs.push({ a, b, cosine, lexical });
    }
  }
  return pairs;
}

/**
 * For each item, the later items it shares uncommon words with (four letters
 * or more, in at most one item in twenty): two such words, or one when
 * either rule has fewer than four. Two rules worded alike share them; a pair
 * that does not is not worth comparing, and skipping it keeps the build fast
 * on a few thousand rules with no model.
 */
function wordPartners(items: readonly KnowledgeItem[]): Set<number>[] {
  const postings = new Map<string, number[]>();
  const wordCount = items.map((item, index) => {
    const seen = new Set(item.text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);
    for (const word of seen) {
      const list = postings.get(word) ?? [];
      list.push(index);
      postings.set(word, list);
    }
    return seen.size;
  });
  const limit = Math.max(50, Math.floor(items.length / 20));
  const shared = items.map(() => new Map<number, number>());
  for (const list of postings.values()) {
    if (list.length < 2 || list.length > limit) continue;
    for (let x = 0; x < list.length; x++) {
      const counts = shared[list[x]!]!;
      for (let y = x + 1; y < list.length; y++) {
        counts.set(list[y]!, (counts.get(list[y]!) ?? 0) + 1);
      }
    }
  }
  return shared.map((counts, i) => {
    const partners = new Set<number>();
    for (const [j, count] of counts) {
      const needed = Math.min(wordCount[i]!, wordCount[j]!) < 4 ? 1 : 2;
      if (count >= needed) partners.add(j);
    }
    return partners;
  });
}

/** The numbers a rule says ("Node 18", "200 lines", "v2.1"), sorted, as one key. */
function numbersIn(text: string): string {
  return (text.match(/\d+(?:\.\d+)*/g) ?? []).sort().join(' ');
}

/**
 * Whether two rules are one rule restated. Rules that say different numbers
 * never are, however close the wording: "Use Node 18" and "Use Node 20", or
 * notes "staging box 1" to "staging box 520", are different rules, and
 * keeping one copy would delete the others.
 */
export function isDuplicate(pair: SimilarPair): boolean {
  if (numbersIn(pair.a.text) !== numbersIn(pair.b.text)) return false;
  if (pair.cosine !== null && pair.cosine >= DUPLICATE_COSINE) return true;
  return pair.lexical !== null && pair.lexical >= DUPLICATE_LEXICAL;
}

/**
 * The contradiction service's word and negation scoring, opened up for rules
 * that are not in the database: `scoreLexicalPool` reads only the five
 * fields of `SensorPoolRow`, so a scanned item fits it.
 */
class ScannedRuleScorer extends ContradictionService {
  negated(body: string, pool: readonly SensorPoolRow[]): string[] {
    return this.scoreLexicalPool(pool, body)
      .filter(
        (c) => c.kind === 'NEGATION' && c.score >= CONTRADICTION_THRESHOLDS.WARN
      )
      .map((c) => c.id);
  }
}

function asPoolRow(item: KnowledgeItem): SensorPoolRow {
  return {
    id: item.id,
    body: item.text,
    category: 'OTHER',
    scopeLevel: 'WORKSPACE',
    spaceId: null,
  };
}

export interface ConflictPair {
  a: KnowledgeItem;
  b: KnowledgeItem;
  by: 'local' | 'api-key';
  /** Set when the tool-choice check found it: the jobs and the tool each rule chose. */
  jobs?: ToolClash['jobs'];
  /** Close enough to be copies, but one says the opposite of the other: shown, as one card per group. */
  opposite?: boolean;
}

/**
 * Pairs where one rule says the opposite of the other. The tool clashes come
 * first, then word and negation scoring; the judge, when given, looks at the
 * closest of the remaining pairs. Duplicates are never conflicts.
 */
/** A memory note or index line: what an agent wrote down, not a rule it was given. */
function isNote(item: KnowledgeItem): boolean {
  return (
    item.source.kind === 'claude-memory' || item.source.kind === 'codex-memory'
  );
}

export interface ConflictResult {
  conflicts: ConflictPair[];
  judgeCalls: number;
  /**
   * Every candidate pair whose wording says the opposite, memory notes
   * included, by `pairKey`. Such a pair is never a duplicate.
   */
  opposed: Set<string>;
}

export function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Pairs where one rule says the opposite of the other. The tool clashes come
 * first, then word and negation scoring on the candidate pairs (pairs with
 * no shared meaning or wording cannot negate each other); the judge, when
 * given, looks at the closest of the rest. Memory notes are things an agent
 * wrote down, not rules it was given, so they make no conflict finding.
 * Duplicates are never conflicts.
 */
export async function conflictPairs(
  items: readonly KnowledgeItem[],
  pairs: readonly SimilarPair[],
  judge: JudgePair | null,
  clashes: readonly ToolClash[] = []
): Promise<ConflictResult> {
  const scorer = new ScannedRuleScorer();
  const conflicts: ConflictPair[] = [];
  const seen = new Set<string>();
  const opposed = new Set<string>();
  // A rule that disagrees on a tool with one rule may disagree with many;
  // the clash list keeps one pair for it, so the rest are not new findings.
  for (const clash of clashes) {
    seen.add(pairKey(clash.a.id, clash.b.id));
    conflicts.push({ a: clash.a, b: clash.b, by: 'local', jobs: clash.jobs });
  }

  // One scoring call per rule, against its candidate partners only.
  const partners = new Map<string, KnowledgeItem[]>();
  for (const p of pairs) {
    const list = partners.get(p.a.id) ?? [];
    list.push(p.b);
    partners.set(p.a.id, list);
  }
  const byId = new Map(items.map((i) => [i.id, i]));
  for (const [id, others] of partners) {
    const item = byId.get(id);
    if (!item) continue;
    const otherById = new Map(others.map((o) => [o.id, o]));
    for (const otherId of scorer.negated(item.text, others.map(asPoolRow))) {
      const other = otherById.get(otherId);
      if (!other) continue;
      const k = pairKey(item.id, otherId);
      opposed.add(k);
      if (seen.has(k) || isNote(item) || isNote(other)) continue;
      seen.add(k);
      conflicts.push({ a: item, b: other, by: 'local' });
    }
  }

  let judgeCalls = 0;
  if (!judge) return { conflicts, judgeCalls, opposed };

  const candidates = pairs
    .filter(
      (p) =>
        !isDuplicate(p) &&
        !seen.has(pairKey(p.a.id, p.b.id)) &&
        !isNote(p.a) &&
        !isNote(p.b)
    )
    .filter((p) => (p.cosine ?? 0) >= JUDGE_COSINE || (p.lexical ?? 0) >= 0.6)
    .sort(
      (x, y) =>
        Math.max(y.cosine ?? 0, y.lexical ?? 0) -
        Math.max(x.cosine ?? 0, x.lexical ?? 0)
    )
    .slice(0, MAX_JUDGE_CALLS);
  for (const pair of candidates) {
    judgeCalls++;
    if (await judge(pair.a.text, pair.b.text)) {
      conflicts.push({ a: pair.a, b: pair.b, by: 'api-key' });
    }
  }
  return { conflicts, judgeCalls, opposed };
}
