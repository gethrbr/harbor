/**
 * Topics without a model: a rule's topic is its nearest markdown heading.
 * A rule with no heading, or only a file title for one ("Copilot
 * instructions", the repo's name), takes the topic of the closest rule that
 * has one; failing that it is "Other". Names are the headings' own words.
 * A Claude memory note with no heading takes its kind's topic.
 */
import type { KnowledgeItem, KnowledgeSnapshot, MemoryType } from './contract';
import { JUDGE_COSINE, type SimilarPair } from './similarity';

export const OTHER_TOPIC = 'Other';

/**
 * A Claude memory note has no heading to name its topic; its kind does. Its
 * text is its title, so a heading-less note would otherwise land in "Other".
 */
export const MEMORY_TOPIC: Record<MemoryType, string> = {
  feedback: 'Corrections',
  project: 'Project notes',
  reference: 'References',
  user: 'About you',
};

/** Words that make a heading a file title rather than a topic. */
const TITLE_WORDS = new Set([
  'agents',
  'agentsmd',
  'claude',
  'claudemd',
  'copilot',
  'cursor',
  'codex',
  'gemini',
  'opencode',
  'windsurf',
  'instructions',
  'rules',
  'rule',
  'guidelines',
  'global',
  'project',
  'repo',
  'repository',
  'readme',
  'memory',
  'notes',
  'md',
  'for',
  'the',
  'this',
  'and',
  'our',
  'my',
]);

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/** A heading that names the file or the repo, not what its rules are about. */
function isTitle(heading: string, repoNames: ReadonlySet<string>): boolean {
  const flat = heading.trim().toLowerCase();
  if (repoNames.has(flat)) return true;
  const w = words(heading);
  return (
    w.length === 0 ||
    w.every((word) => TITLE_WORDS.has(word) || repoNames.has(word))
  );
}

/** "testing" and "Tests" meet; "Code style" and "code-style" meet. */
function topicKey(heading: string): string {
  return words(heading)
    .map((w) => (w.length > 5 && w.endsWith('ing') ? w.slice(0, -3) : w))
    .map((w) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w))
    .join(' ');
}

function display(heading: string): string {
  const flat = heading
    .trim()
    .replace(/^#+\s*/, '')
    .replace(/\s+/g, ' ');
  return flat.charAt(0).toUpperCase() + flat.slice(1);
}

/** Item id to topic name, for every item in the snapshot. */
export function topicsFor(
  snapshot: KnowledgeSnapshot,
  pairs: readonly SimilarPair[]
): Map<string, string> {
  const repoNames = new Set(
    snapshot.repos.flatMap((r) => [r.name.toLowerCase(), r.id.toLowerCase()])
  );

  // One display name per key: the wording most rules use.
  const counts = new Map<string, Map<string, number>>();
  const keyOf = new Map<string, string>();
  for (const item of snapshot.items) {
    if (item.heading === null || isTitle(item.heading, repoNames)) continue;
    const key = topicKey(item.heading);
    if (key === '') continue;
    keyOf.set(item.id, key);
    const names = counts.get(key) ?? new Map<string, number>();
    const name = display(item.heading);
    names.set(name, (names.get(name) ?? 0) + 1);
    counts.set(key, names);
  }
  const nameOf = new Map<string, string>();
  for (const [key, names] of counts) {
    const best = [...names.entries()].sort(
      (x, y) => y[1] - x[1] || x[0].localeCompare(y[0])
    )[0];
    if (best) nameOf.set(key, best[0]);
  }

  const topics = new Map<string, string>();
  for (const [id, key] of keyOf) topics.set(id, nameOf.get(key) ?? OTHER_TOPIC);
  for (const item of snapshot.items) {
    if (item.memoryType !== undefined && !topics.has(item.id)) {
      topics.set(item.id, MEMORY_TOPIC[item.memoryType]);
    }
  }

  // The rest take the topic of their closest neighbour that has one.
  const best = new Map<string, { score: number; topic: string }>();
  const offer = (
    from: KnowledgeItem,
    to: KnowledgeItem,
    score: number
  ): void => {
    if (topics.has(from.id)) return;
    const topic = topics.get(to.id);
    if (!topic) return;
    const current = best.get(from.id);
    if (!current || score > current.score) best.set(from.id, { score, topic });
  };
  for (const pair of pairs) {
    const score = Math.max(pair.cosine ?? 0, pair.lexical ?? 0);
    if (score < JUDGE_COSINE + 0.1) continue;
    offer(pair.a, pair.b, score);
    offer(pair.b, pair.a, score);
  }
  for (const item of snapshot.items) {
    if (topics.has(item.id)) continue;
    topics.set(item.id, best.get(item.id)?.topic ?? OTHER_TOPIC);
  }
  return topics;
}
