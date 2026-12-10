// The Knowledge page's own sorting of rules, for the terminal: which list a row
// is on, where it applies, who reads it, what a search finds, and which rows
// are one rule written in several places.
//
// These are ports of `frontend/app/components/km/manager.ts`. The web app is
// built on its own (the server image copies only the frontend), so it cannot
// import this file; instead `frontend/app/components/km/cli-parity.test.ts`
// runs one fixture table through both and fails when they part.

import { AGENT_IDS, SOURCE_KINDS, type AgentId, type KnowledgeItemView } from './contract.js';

/** The page's list a row is on: rules files, Harbor's own, skills or notes. */
export type RuleKind = 'files' | 'harbor' | 'skills' | 'notes';

/** The place id of All projects. */
export const EVERYWHERE = 'everywhere';
const FOLDER_PLACE = 'folder:';

export function kindOf(source: KnowledgeItemView['source']['kind']): RuleKind {
  switch (source) {
    case 'harbor':
      return 'harbor';
    case 'skill':
      return 'skills';
    case 'claude-memory':
    case 'codex-memory':
      return 'notes';
    default:
      return 'files';
  }
}

/** The folder a Claude memory note belongs to when that folder is not a project; null for anything else. */
export function noteFolder(item: KnowledgeItemView): string | null {
  if (item.source.kind !== 'claude-memory' || item.repoId !== null) return null;
  const slug = /\/projects\/([^/]+)\/memory\//.exec(item.source.path)?.[1];
  if (!slug) return null;
  const home = /^\/(?:Users|home)\/[^/]+/.exec(item.source.path)?.[0];
  const homeSlug = home?.replace(/[/.]/g, '-');
  if (homeSlug && slug === homeSlug) return 'your home folder';
  if (homeSlug && slug.startsWith(`${homeSlug}-`)) return slug.slice(homeSlug.length + 1);
  return slug;
}

/** Where an item applies: its project's id, `folder:<name>` for a note of a folder that is not a project, else `everywhere`. */
export function placeOf(item: KnowledgeItemView): string {
  if (item.repoId !== null) return item.repoId;
  const folder = noteFolder(item);
  return folder === null ? EVERYWHERE : `${FOLDER_PLACE}${folder}`;
}

/** Whether an item applies in one place; a file another project's CLAUDE.md imports applies there too. */
export function inPlace(item: KnowledgeItemView, place: string): boolean {
  if (item.repoId === null) return placeOf(item) === place;
  return item.repoId === place || (item.importedBy ?? []).includes(place);
}

/** The agents that get it, in the app's order; every agent for a Harbor rule. */
export function readersOf(item: KnowledgeItemView, agents: readonly AgentId[]): AgentId[] {
  return agents.filter((id) => item.source.kind === 'harbor' || item.loadedBy.includes(id));
}

/** Every word must appear, in the rule, its subject, its file or its project, in any order and any case. */
export function matchesSearch(item: KnowledgeItemView, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = [item.text, item.topic, item.source.path, item.repoId ?? ''].join(' ').toLowerCase();
  return words.every((word) => hay.includes(word));
}

const sameWords = (text: string): string => text.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * The order of one rule's places: Harbor's copy first (it reaches everyone), then
 * by kind of file (CLAUDE.md before AGENTS.md before a Cursor rule...), then path
 * and line. Not the order the places arrive in: a scan lists AGENTS.md before
 * CLAUDE.md while the server lists a copy it just gave last, so the lead, and
 * with it the row's id, changed with every scan.
 */
function byLead(a: KnowledgeItemView, b: KnowledgeItemView): number {
  return (
    Number(b.source.kind === 'harbor') - Number(a.source.kind === 'harbor') ||
    SOURCE_KINDS.indexOf(a.source.kind) - SOURCE_KINDS.indexOf(b.source.kind) ||
    // Code-point order, not localeCompare: the page and the terminal must agree on any machine.
    (a.source.path < b.source.path ? -1 : a.source.path > b.source.path ? 1 : 0) ||
    (a.source.line ?? 0) - (b.source.line ?? 0)
  );
}

/** The rules of a list: the same words in several places of one project are one rule. */
export interface MergedRules {
  /** One per rule: its lead place, with every place's readers. */
  readonly rules: KnowledgeItemView[];
  /** A rule's id to every place it is written, the lead first. */
  readonly places: ReadonlyMap<string, readonly KnowledgeItemView[]>;
  /** Any place's id to its rule's id. */
  readonly ruleOf: ReadonlyMap<string, string>;
}

/**
 * One rule per words per project, as the page merges them. Harbor's copy leads
 * (it reaches everyone), then the places in `byLead` order. Notes and skills
 * always stand alone.
 */
export function mergeRules(items: readonly KnowledgeItemView[]): MergedRules {
  const groups = new Map<string, KnowledgeItemView[]>();
  for (const item of items) {
    const kind = kindOf(item.source.kind);
    const key = kind === 'files' || kind === 'harbor' ? `${item.repoId ?? ''}\u0000${sameWords(item.text)}` : `\u0001${item.id}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const rules: KnowledgeItemView[] = [];
  const places = new Map<string, KnowledgeItemView[]>();
  const ruleOf = new Map<string, string>();
  for (const group of groups.values()) {
    const ordered = [...group].sort(byLead);
    const [first] = ordered;
    const [oldest] = group;
    if (!first || !oldest) continue;
    const readers = AGENT_IDS.filter((id) => ordered.some((i) => i.loadedBy.includes(id)));
    const folderOnly = AGENT_IDS.filter(
      (id) => !readers.includes(id) && ordered.some((i) => (i.onlyInFolder ?? []).includes(id))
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
