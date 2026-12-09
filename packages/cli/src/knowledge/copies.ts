// The Graph page's two fixes for a rule written in more than one place, for
// the terminal (`harbor instructions shared`): one CLAUDE.md reads the other
// through an `@path` import, or a rule in three projects or more goes to every
// project. A port of `frontend/app/components/km/copies.ts`, pinned to it by
// `frontend/app/components/km/cli-parity.test.ts`.

import type { AgentId, KnowledgeItemView } from './contract.js';

/** The place id of All projects; a project's is its repo id. */
export const EVERYWHERE_PLACE = 'everywhere';

/** A rule in this many projects or more may go to every project instead. */
export const EVERY_PROJECT_AT = 3;

const isNote = (row: KnowledgeItemView): boolean => row.source.kind === 'claude-memory';
const isSkill = (row: KnowledgeItemView): boolean => row.source.kind === 'skill';

/** The place a row belongs to; null for a note, or for a row with no project that no agent loads. */
export function copyPlaceOf(row: KnowledgeItemView): string | null {
  if (isNote(row)) return null;
  if (row.repoId !== null) return row.repoId;
  return row.loadedBy.length > 0 ? EVERYWHERE_PLACE : null;
}

/** The text with case and punctuation gone, as "same words" compares it. */
export function bare(text: string): string {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).join(' ');
}

/** A file every project reads, by its path from the home folder: "~/.codex/AGENTS.md". */
export function homePath(path: string): string {
  const home = /^\/(?:Users|home)\/[^/]+\//.exec(path);
  return home ? `~/${path.slice(home[0].length)}` : path;
}

/** Two places, All projects first, then projects by name: the page's band ends. */
export interface PlacePair {
  readonly from: string;
  readonly to: string;
}

export interface ImportFix {
  /** The CLAUDE.md that keeps its lines. */
  keeper: string;
  keeperPlace: string;
  /** The CLAUDE.md that drops the shared lines and imports the keeper. */
  importer: string;
  importerPlace: string;
  /** The importer's lines that go: the same words as one of the keeper's. */
  shared: KnowledgeItemView[];
  /** Keeper lines the importer does not have yet, which it starts to read. */
  gained: number;
  /** The line the importer gets: a Claude Code import of the keeper. */
  line: string;
  /** Agents that read the importer but do not follow its imports. */
  losers: AgentId[];
}

/** Claude Code follows a CLAUDE.md `@path` import; the other agents do not. */
const FOLLOWS_IMPORTS: ReadonlySet<AgentId> = new Set<AgentId>(['claude']);

/**
 * When two places each have a CLAUDE.md and those files share lines word for
 * word: the file that would gain the fewest new lines drops the shared ones and
 * imports the other with `@path`. Ties keep the first place's file. Null when no
 * two CLAUDE.md files share a line.
 */
export function importFix(band: PlacePair, items: readonly KnowledgeItemView[]): ImportFix | null {
  const filesIn = (placeId: string): Map<string, KnowledgeItemView[]> => {
    const files = new Map<string, KnowledgeItemView[]>();
    for (const item of items) {
      if (item.source.kind !== 'claude-md' || copyPlaceOf(item) !== placeId) continue;
      files.set(item.source.path, [...(files.get(item.source.path) ?? []), item]);
    }
    return files;
  };
  let best: ImportFix | null = null;
  for (const [fromPath, fromLines] of filesIn(band.from)) {
    for (const [toPath, toLines] of filesIn(band.to)) {
      const fromWords = new Set(fromLines.map((i) => bare(i.text)));
      const toWords = new Set(toLines.map((i) => bare(i.text)));
      const both = [...fromWords].filter((w) => w && toWords.has(w));
      if (both.length === 0) continue;
      const gainTo = fromWords.size - both.length;
      const gainFrom = toWords.size - both.length;
      const toImports = gainTo <= gainFrom;
      const [keeper, keeperPlace, importer, importerPlace, importerLines] = toImports
        ? [fromPath, band.from, toPath, band.to, toLines]
        : [toPath, band.to, fromPath, band.from, fromLines];
      const sharedWords = new Set(both);
      const shared = importerLines.filter((i) => sharedWords.has(bare(i.text)));
      const readers = new Set(importerLines.flatMap((i) => i.loadedBy));
      const fix: ImportFix = {
        keeper,
        keeperPlace,
        importer,
        importerPlace,
        shared,
        gained: toImports ? gainTo : gainFrom,
        line: `@${homePath(keeper)}`,
        losers: [...readers].filter((a) => !FOLLOWS_IMPORTS.has(a)).sort(),
      };
      if (!best || fix.shared.length > best.shared.length) best = fix;
    }
  }
  return best;
}

/** A rule whose same words are written in {@link EVERY_PROJECT_AT} projects or more. */
export interface WideCopy {
  text: string;
  rows: KnowledgeItemView[];
  projects: string[];
}

/** Rules written word for word in three projects or more, most projects first. */
export function wideCopies(rows: readonly KnowledgeItemView[]): WideCopy[] {
  const groups = new Map<string, KnowledgeItemView[]>();
  for (const row of rows) {
    if (isSkill(row) || isNote(row) || row.repoId === null) continue;
    const words = bare(row.text);
    if (!words) continue;
    groups.set(words, [...(groups.get(words) ?? []), row]);
  }
  const out: WideCopy[] = [];
  for (const list of groups.values()) {
    const projects = [...new Set(list.flatMap((r) => r.repoId ?? []))];
    if (projects.length < EVERY_PROJECT_AT) continue;
    out.push({ text: list[0]?.text ?? '', rows: list, projects: projects.sort() });
  }
  return out.sort((a, b) => b.projects.length - a.projects.length || a.text.localeCompare(b.text));
}

/**
 * Every two places whose CLAUDE.md files share a line, with the import that
 * fixes them, most shared lines first. The page finds the same pairs as bands
 * of copies; here they are found from the files themselves, the one input
 * `importFix` reads.
 */
export function importFixes(items: readonly KnowledgeItemView[], names: ReadonlyMap<string, string>): ImportFix[] {
  const rank = (id: string): string => (id === EVERYWHERE_PLACE ? '' : `~${names.get(id) ?? id}`);
  const places = [
    ...new Set(items.flatMap((i) => (i.source.kind === 'claude-md' ? (copyPlaceOf(i) ?? []) : []))),
  ].sort((a, b) => rank(a).localeCompare(rank(b)));
  const fixes: ImportFix[] = [];
  for (const [n, from] of places.entries()) {
    for (const to of places.slice(n + 1)) {
      const fix = importFix({ from, to }, items);
      if (fix !== null) fixes.push(fix);
    }
  }
  return fixes.sort((a, b) => b.shared.length - a.shared.length || a.importer.localeCompare(b.importer));
}
