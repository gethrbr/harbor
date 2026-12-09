/**
 * Runs every check on a snapshot: the findings list and each rule's topic.
 */
import { createHash } from 'node:crypto';

import {
  brokenFindings,
  type CheckContext,
  conflictFindings,
  copyReaders,
  costFindings,
  skillsFindings,
  doubleFindings,
  markOpposites,
  memoryOldFindings,
  memoryStaleFindings,
  memoryUnlistedFindings,
  oppositeFindings,
  pluginFindings,
  shareFindings,
  staleFindings,
  unusedFindings,
  type UsageCount,
} from './checks';
import type { Finding, FindingKind, KnowledgeSnapshot } from './contract';
import { cutFindings, missedFindings } from './reach';
import {
  conflictPairs,
  type Embed,
  type JudgePair,
  similarPairs,
} from './similarity';
import { snapshotFiles } from './text';
import { toolClashes } from './tool-choice';
import { topicsFor } from './topics';

export interface BuildDeps {
  embed: Embed;
  /** Null when no key is set: word and negation scoring only. */
  judge: JudgePair | null;
  /** By item id; an item missing here is not measured. */
  usage: Map<string, UsageCount>;
  /** Kinds to report; SHOWN_KINDS when left out. Tests pass every kind. */
  kinds?: readonly FindingKind[];
}

/**
 * The kinds shown on screen. A kind is shown only once a hand check on a
 * real Mac finds at least 8 of 10 of its cards right; the rest stay behind
 * this flag until fixed. See the knowledge manager plan, section on
 * precision, for the counts behind each one.
 */
export const SHOWN_KINDS: readonly FindingKind[] = [
  'broken',
  'double',
  'share',
  'cost',
  // 13 of 13 unlisted notes on a real Mac (2026-12-07) really had no link,
  // markdown or [[slug]], from MEMORY.md or a note it reaches.
  // `memory-old` stays hidden: about 6 of 12 sampled old project notes were
  // really out of date, the rest durable facts saved as project notes.
  'memory-unlisted',
  // Read straight off the files and the agents' own limits, not guessed:
  // see reach.ts for the source of each limit.
  'missed',
  'cut',
  // Measured, not guessed: a plugin's own skill rows, every turn in the
  // transcripts and every use, with context-tax's thresholds.
  'plugin-unused',
];

/**
 * Whether a card asks the person anything: one option at least changes
 * something, or opens a file to fix by hand. A card whose only choice is to
 * change nothing is not shown and not counted.
 */
export function asksSomething(finding: Finding): boolean {
  return finding.options.some(
    (o) => o.open !== undefined || o.changes.some((c) => c.type !== 'none')
  );
}

/** Vectors already computed, per embed function, by a hash of the text. */
const vectorCache = new WeakMap<Embed, Map<string, number[]>>();
/** Enough for a few Macs' worth of rules; past it the cache starts over. */
const VECTOR_CACHE_MAX = 50_000;

function hashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Vectors for the texts, each distinct text embedded once and kept for the
 * next build. Null when the embed function has no model.
 */
async function cachedVectors(
  embed: Embed,
  texts: readonly string[]
): Promise<number[][] | null> {
  const cache = vectorCache.get(embed) ?? new Map<string, number[]>();
  vectorCache.set(embed, cache);
  const hashes = texts.map(hashOf);
  const missing = [...new Set(hashes.filter((h) => !cache.has(h)))];
  if (missing.length > 0) {
    const textOf = new Map(hashes.map((h, i) => [h, texts[i]!]));
    const vectors = await embed(missing.map((h) => textOf.get(h)!));
    if (!vectors || vectors.length !== missing.length) return null;
    if (cache.size + missing.length > VECTOR_CACHE_MAX) cache.clear();
    missing.forEach((h, i) => cache.set(h, vectors[i]!));
  }
  const result: number[][] = [];
  for (const h of hashes) {
    const vector = cache.get(h);
    if (!vector) return null;
    result.push(vector);
  }
  return result;
}

export interface BuildResult {
  findings: Finding[];
  topics: Map<string, string>;
}

/** Most urgent first: what agents did wrong, then what they are told wrong, then waste. */
export async function buildFindings(
  snapshot: KnowledgeSnapshot,
  deps: BuildDeps
): Promise<BuildResult> {
  const items = snapshot.items;
  const vectors = await cachedVectors(
    deps.embed,
    items.map((i) => i.text)
  );
  const pairs = similarPairs(items, vectors);
  const { conflicts, judgeCalls, opposed } = await conflictPairs(
    items,
    pairs,
    deps.judge,
    toolClashes(items)
  );
  markOpposites(pairs, conflicts, opposed);
  const topics = topicsFor(snapshot, pairs);
  const ctx: CheckContext = {
    snapshot,
    byId: new Map(items.map((i) => [i.id, i])),
    files: snapshotFiles(snapshot),
    pairs,
    conflicts,
    judgeCalls,
    opposed,
    topics,
    usage: deps.usage,
  };
  const opposites = oppositeFindings(ctx);
  // Most harm first: a rule the agents broke, then a plugin paid for on
  // every message and hardly used (the costliest first), then the rest.
  const findings = [
    ...brokenFindings(ctx),
    ...pluginFindings(ctx),
    ...opposites,
    ...conflictFindings(ctx),
    ...staleFindings(ctx),
    ...memoryStaleFindings(ctx),
    ...memoryOldFindings(ctx),
    ...memoryUnlistedFindings(ctx),
    ...doubleFindings(ctx),
    ...shareFindings(ctx),
    ...costFindings(ctx),
    ...skillsFindings(ctx),
    ...unusedFindings(ctx),
    ...missedFindings({ ...ctx, copyReaders: copyReaders(ctx) }),
    ...cutFindings(ctx),
  ];
  // Ids are made from what a finding is about, so two can only meet if one
  // check reported the same thing twice; keep the first.
  const shown = new Set(deps.kinds ?? SHOWN_KINDS);
  // Conflicts stay hidden, except the close opposites ("tabs" against "two
  // spaces"), which passed their own hand check.
  const shownToo = new Set(opposites.map((f) => f.id));
  const unique = new Map<string, Finding>();
  for (const finding of findings) {
    if (!shown.has(finding.kind) && !shownToo.has(finding.id)) continue;
    if (!unique.has(finding.id)) unique.set(finding.id, finding);
  }
  return { findings: [...unique.values()], topics };
}
