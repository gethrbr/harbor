/**
 * Plans what adding, removing and moving rules changes: the Harbor rules to
 * make or retire, and one file change per file for the desktop app, each
 * built from the file text the last scan sent, so a write never lands on a
 * file that changed since.
 */
import { createHash } from 'node:crypto';
import { posix } from 'node:path';

import { AppError } from '@/middleware/error-handler';

import type {
  Change,
  ItemTarget,
  KnowledgeItem,
  KnowledgeSnapshot,
  SourceKind,
} from './contract';
import { conventionIdOfPath } from './harbor-port';
import { isMemory, SOURCE_LABEL } from './labels';
import { editLines, fileName, locateRule, normalizeRule, quote } from './text';

/** One thing a person asked for. */
export type ItemOp =
  | { kind: 'create'; text: string; to: ItemTarget }
  | { kind: 'delete'; item: KnowledgeItem }
  | { kind: 'move'; item: KnowledgeItem; to: ItemTarget };

/** A rule added to a file, so the stored snapshot can show it once written. */
export interface FileAdd {
  path: string;
  text: string;
  heading: string | null;
  /** An item of the same file, for its kind, project and readers. */
  like: KnowledgeItem;
}

export interface WritePlan {
  creates: { text: string; repoId: string | null }[];
  retires: { conventionId: string; text: string }[];
  /** File side for the desktop app: one `file-edit` or `file-delete` per path. */
  changes: Change[];
  adds: FileAdd[];
}

/** Rules files Harbor adds to and removes lines from. Not notes, skills or Harbor. */
function isRulesFile(item: KnowledgeItem): boolean {
  return (
    item.source.kind !== 'harbor' &&
    item.source.kind !== 'skill' &&
    !isMemory(item.source.kind)
  );
}

/** A Claude memory note (one fact per file), not a line of its MEMORY.md. */
function isNote(item: KnowledgeItem): boolean {
  return (
    item.source.kind === 'claude-memory' &&
    fileName(item.source.path) !== 'MEMORY.md'
  );
}

/** "Harbor", "CLAUDE.md": where a rule lives, for a History line. */
export function placeName(item: KnowledgeItem): string {
  if (item.source.kind === 'harbor') return 'Harbor';
  if (isNote(item)) return 'Claude memory';
  return fileName(item.source.path);
}

/** Whether the rule already is where `to` points. */
export function isAt(item: KnowledgeItem, to: ItemTarget): boolean {
  return to.kind === 'harbor'
    ? item.source.kind === 'harbor' && item.repoId === to.repoId
    : item.source.path === to.path;
}

export function targetName(to: ItemTarget): string {
  return to.kind === 'harbor' ? 'Harbor' : fileName(to.path);
}

/**
 * The contract's id for a rule in a file: sha1 of the path and the text,
 * and for the 2nd, 3rd... time the same text is in the file, of the
 * occurrence number too.
 */
export function fileItemId(path: string, text: string, occurrence = 1): string {
  const key = `${path}\n${normalizeRule(text)}`;
  return createHash('sha1')
    .update(occurrence > 1 ? `${key}\n${occurrence}` : key)
    .digest('hex');
}

/** An item id that changed: what the state keeps under `from` moves to `to`. */
export interface IdMove {
  from: string;
  to: string;
}

/**
 * Gives each rule in `paths` the id the scanner would give it now: the same
 * text counted by occurrence, top of the file first. The ids that changed.
 */
export function renumber(
  snapshot: KnowledgeSnapshot,
  paths: ReadonlySet<string>
): IdMove[] {
  const moves: IdMove[] = [];
  const inFile = snapshot.items
    .filter(
      (i) =>
        paths.has(i.source.path) &&
        i.source.kind !== 'harbor' &&
        i.source.line !== null
    )
    .sort((a, b) => (a.source.line ?? 0) - (b.source.line ?? 0));
  const seen = new Map<string, number>();
  for (const item of inFile) {
    const key = `${item.source.path}\n${normalizeRule(item.text)}`;
    const occurrence = (seen.get(key) ?? 0) + 1;
    seen.set(key, occurrence);
    const id = fileItemId(item.source.path, item.text, occurrence);
    if (id === item.id) continue;
    moves.push({ from: item.id, to: id });
    item.id = id;
  }
  return moves;
}

/**
 * Gives the stored rule in `path` that reads `from` the text `to`: the one
 * on `line`, or nearest it when copies share the text. Its id follows when
 * the file is renumbered. False when no stored rule reads `from`.
 */
export function retextItem(
  snapshot: KnowledgeSnapshot,
  at: { path: string; line?: number | null },
  from: string,
  to: string
): boolean {
  const wanted = normalizeRule(from);
  const near = at.line ?? 0;
  const item = snapshot.items
    .filter(
      (i) => i.source.path === at.path && normalizeRule(i.text) === wanted
    )
    .sort(
      (a, b) =>
        Math.abs((a.source.line ?? 0) - near) -
        Math.abs((b.source.line ?? 0) - near)
    )[0];
  if (!item) return false;
  item.text = to;
  return true;
}

/** A fence that opens or closes a code block: three or more backticks or tildes. */
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** A heading: one to six hashes, its text, and any closing hashes. */
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;

/**
 * Each line's heading level and text, or null for a line that is not a
 * heading. A line inside a code block is never a heading: the block ends
 * only at a fence of the same character, at least as long, with nothing
 * after it.
 */
function headingsOf(
  lines: readonly string[]
): ({ level: number; text: string } | null)[] {
  let open: string | null = null;
  return lines.map((line) => {
    const fence = FENCE.exec(line);
    if (open !== null) {
      if (
        fence &&
        fence[1]![0] === open[0] &&
        fence[1]!.length >= open.length &&
        fence[2]!.trim() === ''
      )
        open = null;
      return null;
    }
    if (fence) {
      open = fence[1]!;
      return null;
    }
    const heading = HEADING.exec(line);
    if (!heading) return null;
    return { level: heading[1]!.length, text: (heading[2] ?? '').trim() };
  });
}

/**
 * `text` with `line` added under `section` (after its last non-blank line),
 * or at the end. The section is the first heading of that name, at any
 * level and outside code blocks; a missing one is added as `## section`.
 * The file keeps its own line ending.
 */
export function appendUnder(
  text: string,
  section: string | undefined,
  line: string
): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.replace(/(?:\r?\n)+$/, '').split(/\r?\n/);
  const trailing = /\r?\n$/.test(text) || text.length === 0 ? eol : '';
  const empty = lines.length === 1 && lines[0] === '';
  if (section !== undefined) {
    const wanted = section.trim().toLowerCase();
    const headings = headingsOf(lines);
    const start = headings.findIndex((h) => h?.text.toLowerCase() === wanted);
    if (start < 0) {
      const head = empty ? [] : [...lines, ''];
      return [...head, `## ${section.trim()}`, line].join(eol) + eol;
    }
    const level = headings[start]!.level;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i += 1) {
      const heading = headings[i];
      if (heading && heading.level <= level) {
        end = i;
        break;
      }
    }
    let last = end - 1;
    while (last > start && lines[last]!.trim() === '') last -= 1;
    lines.splice(last + 1, 0, line);
    return lines.join(eol) + trailing;
  }
  if (empty) return `${line}${eol}`;
  return [...lines, line].join(eol) + (trailing || eol);
}

/** Markdown links: `[text](target)` or `[text](<target> "title")`. */
const LINK = /\[[^\]]*\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+["'(][^)]*)?\)/g;

/** The note a link in `folder` points to, as a full path; null for a link off this Mac. */
function linkTarget(folder: string, target: string): string | null {
  let raw = target.replace(/^<|>$/g, '').replace(/[#?].*$/, '');
  if (raw === '' || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // A stray "%" is part of the name.
  }
  return posix.normalize(raw.startsWith('/') ? raw : `${folder}/${raw}`);
}

/**
 * The MEMORY.md next to a note, and its lines with a link to the note
 * ("a.md", "./a.md", "a%20b.md"). A line that only names the file in its
 * text is not a link to it, and stays.
 */
function indexLinesFor(
  note: KnowledgeItem,
  files: ReadonlyMap<string, string>
): { path: string; lines: number[] } | null {
  const folder = note.source.path.slice(0, note.source.path.lastIndexOf('/'));
  const path = `${folder}/MEMORY.md`;
  const text = files.get(path);
  if (text === undefined) return null;
  const notePath = posix.normalize(note.source.path);
  const lines = text
    .split('\n')
    .flatMap((l, i) =>
      [...l.matchAll(LINK)].some((m) => linkTarget(folder, m[1]!) === notePath)
        ? [i + 1]
        : []
    );
  return lines.length > 0 ? { path, lines } : null;
}

const STALE =
  'changed since the last scan, so Harbor will not write over it. Scan again, then try again.';

/** The kind a scan gives a file Give makes, by its name and whether it is a project's. */
function givenKind(path: string, repoId: string | null): SourceKind {
  const name = fileName(path);
  if (name === 'CLAUDE.md') {
    return repoId === null ? 'global-claude-md' : 'claude-md';
  }
  if (name === 'AGENTS.md') {
    return repoId === null ? 'global-agents-md' : 'agents-md';
  }
  return 'gemini-md';
}

/**
 * A file an agent reads that holds no rule yet (`giveFiles`), as the item a
 * rule added to it would be like: its kind, project and every agent that
 * reads it. Null for any other path.
 */
export function givenFileItem(
  snapshot: Pick<KnowledgeSnapshot, 'giveFiles'>,
  path: string
): KnowledgeItem | null {
  const entries = (snapshot.giveFiles ?? []).filter((g) => g.path === path);
  const [first] = entries;
  if (!first) return null;
  return {
    id: fileItemId(path, ''),
    text: '',
    source: { kind: givenKind(path, first.repoId), path, line: 1 },
    repoId: first.repoId,
    loadedBy: [...new Set(entries.map((g) => g.agent))],
    heading: null,
    writtenAt: null,
  };
}

/**
 * The plan for `ops`, all or nothing: any rule Harbor cannot change refuses
 * the whole request, with what to do about it.
 */
export function planWrites(
  snapshot: KnowledgeSnapshot,
  files: ReadonlyMap<string, string>,
  ops: readonly ItemOp[]
): WritePlan {
  const plan: WritePlan = { creates: [], retires: [], changes: [], adds: [] };
  const removals = new Map<string, KnowledgeItem[]>();
  const appends = new Map<string, { section?: string; text: string }[]>();
  const deletes = new Set<string>();
  /** Files an agent reads that are not there yet, made with their rules. */
  const made = new Set<string>();
  const skipped = new Set((snapshot.skipped ?? []).map((s) => s.path));
  const repoIds = new Set(snapshot.repos.map((r) => r.id));

  const remove = (item: KnowledgeItem): void => {
    if (item.source.kind === 'skill') {
      throw new AppError(
        `"${quote(item.text, 40)}" is a skill. Harbor turns skills off from the skills card, not here.`,
        400
      );
    }
    if (item.source.kind === 'harbor') {
      const conventionId = conventionIdOfPath(item.source.path);
      if (!conventionId) {
        throw new AppError(
          `Harbor cannot tell which rule ${quote(item.text, 40)} is. Reload the list.`,
          409
        );
      }
      plan.retires.push({ conventionId, text: item.text });
      return;
    }
    if (isNote(item)) {
      if (!files.has(item.source.path)) {
        throw new AppError(
          `Harbor does not have the text of the note ${quote(item.text, 40)}, so it could not bring it back on undo. Scan again, then try again.`,
          409
        );
      }
      deletes.add(item.source.path);
      const index = indexLinesFor(item, files);
      if (index) {
        const lines = index.lines.map(
          (line): KnowledgeItem => ({
            ...item,
            id: `index:${line}`,
            text: (files.get(index.path) ?? '').split('\n')[line - 1] ?? '',
            source: { kind: 'claude-memory', path: index.path, line },
          })
        );
        removals.set(index.path, [
          ...(removals.get(index.path) ?? []),
          ...lines,
        ]);
      }
      return;
    }
    if (item.source.line === null) {
      throw new AppError(
        `Harbor cannot find the line ${quote(item.text, 40)} is on in ${SOURCE_LABEL[item.source.kind]}. Open the file and change it there.`,
        400
      );
    }
    const list = removals.get(item.source.path) ?? [];
    if (!list.some((i) => i.id === item.id)) list.push(item);
    removals.set(item.source.path, list);
  };

  const add = (text: string, to: ItemTarget): void => {
    if (to.kind === 'harbor') {
      if (to.repoId !== null && !repoIds.has(to.repoId)) {
        throw new AppError(
          `The last scan has no project "${to.repoId}". Scan it first, then try again.`,
          400
        );
      }
      plan.creates.push({ text, repoId: to.repoId });
      return;
    }
    const read = snapshot.items.find(
      (i) => i.source.path === to.path && isRulesFile(i)
    );
    const like = read ?? givenFileItem(snapshot, to.path);
    const there = files.has(to.path);
    // A file an agent reads that is not there yet: Harbor makes it. One the
    // scan read rules from is there, even when its text did not come with
    // the scan: it is edited (and refused below for want of its text), never
    // made again on top of itself.
    const make =
      !there && read === undefined && like !== null && !skipped.has(to.path);
    if (!like || (!there && !make && read === undefined)) {
      throw new AppError(
        `Harbor can add a rule only to a rules file the last scan read. ${fileName(to.path)} is not one; pick another file, or give the rule to Harbor.`,
        400
      );
    }
    if (make) made.add(to.path);
    const list = appends.get(to.path) ?? [];
    list.push({ text, ...(to.section ? { section: to.section } : {}) });
    appends.set(to.path, list);
    plan.adds.push({
      path: to.path,
      text,
      heading: to.section ?? null,
      like,
    });
  };

  for (const op of ops) {
    if (op.kind === 'create') {
      add(op.text, op.to);
      continue;
    }
    if (op.kind === 'delete') {
      remove(op.item);
      continue;
    }
    const { item, to } = op;
    if (isAt(item, to)) {
      throw new AppError(
        `${quote(item.text, 40)} is already in ${targetName(to)}.`,
        400
      );
    }
    remove(item);
    add(item.text, to);
  }

  const paths = new Set([...removals.keys(), ...appends.keys()]);
  for (const path of paths) {
    if (deletes.has(path)) continue;
    if (made.has(path)) {
      let text = '';
      for (const { section, text: rule } of appends.get(path) ?? []) {
        text = appendUnder(text, section, `- ${rule}`);
      }
      plan.changes.push({ type: 'file-create', path, text });
      continue;
    }
    const before = files.get(path);
    if (before === undefined) {
      throw new AppError(
        `Harbor does not have the text of ${fileName(path)}. Scan again, then try again.`,
        409
      );
    }
    let after: string | null = before;
    const out = removals.get(path) ?? [];
    if (out.length > 0)
      after = editLines(
        before,
        out.map((item) => ({ item, replace: null }))
      );
    if (after === null) {
      throw new AppError(`${fileName(path)} ${STALE}`, 409);
    }
    for (const { section, text } of appends.get(path) ?? []) {
      after = appendUnder(after, section, `- ${text}`);
    }
    if (after !== before) {
      plan.changes.push({ type: 'file-edit', path, before, after });
    }
  }
  for (const path of deletes) plan.changes.push({ type: 'file-delete', path });
  return plan;
}

/**
 * The stored snapshot after the app wrote `changes`: each file takes its new
 * text, a deleted note and its items go, each rule left in a changed file is
 * found on its new line (or dropped when it is gone), and each added rule
 * becomes an item. Rules in a changed file get the ids a scan would give
 * them now; the ids that changed are returned, for what the state keeps
 * by id.
 */
export function afterWrite(
  snapshot: KnowledgeSnapshot,
  changes: readonly Change[],
  adds: readonly FileAdd[]
): IdMove[] {
  const files = new Map((snapshot.files ?? []).map((f) => [f.path, f]));
  const gone = new Set<string>();
  for (const change of changes) {
    if (change.type === 'file-delete') {
      gone.add(change.path);
      files.delete(change.path);
      continue;
    }
    if (change.type === 'file-create') {
      files.set(change.path, { path: change.path, text: change.text });
      continue;
    }
    if (change.type !== 'file-edit') continue;
    const file = files.get(change.path);
    if (file) file.text = change.after;
    else files.set(change.path, { path: change.path, text: change.after });
  }
  snapshot.files = [...files.values()];
  const edited = new Map(
    changes.flatMap((c) =>
      c.type === 'file-edit'
        ? [[c.path, c.after.split('\n')] as const]
        : c.type === 'file-create'
          ? [[c.path, c.text.split('\n')] as const]
          : []
    )
  );
  const lineOf = (
    lines: readonly string[],
    text: string,
    near: number,
    used: ReadonlySet<number>
  ): number | null => locateRule(lines, text, near, used)?.first ?? null;
  const kept: KnowledgeItem[] = [];
  // Each line stands for one rule: a copy whose line was removed is gone,
  // not moved onto the copy that stays.
  const taken = new Map<string, Set<number>>();
  const order = [...snapshot.items].sort(
    (a, b) => (a.source.line ?? 0) - (b.source.line ?? 0)
  );
  for (const item of order) {
    if (gone.has(item.source.path)) continue;
    const lines = edited.get(item.source.path);
    if (!lines || item.source.line === null) {
      kept.push(item);
      continue;
    }
    const used = taken.get(item.source.path) ?? new Set<number>();
    taken.set(item.source.path, used);
    const at = locateRule(lines, item.text, item.source.line, used);
    if (at === null) continue;
    used.add(at.first);
    const { endLine: _old, ...source } = item.source;
    kept.push({
      ...item,
      source: {
        ...source,
        line: at.first,
        ...(at.last > at.first ? { endLine: at.last } : {}),
      },
    });
  }
  for (const add of adds) {
    const lines = edited.get(add.path);
    const used = taken.get(add.path) ?? new Set<number>();
    taken.set(add.path, used);
    const line = lines ? lineOf(lines, add.text, lines.length, used) : null;
    if (line === null) continue;
    used.add(line);
    kept.push({
      ...add.like,
      // Set by the renumbering below.
      id: fileItemId(add.path, add.text),
      text: add.text,
      source: { ...add.like.source, line },
      heading: add.heading,
      writtenAt: new Date().toISOString(),
    });
  }
  // Back in the scan's order, so the lists keep theirs.
  const rank = new Map(snapshot.items.map((item, index) => [item.id, index]));
  snapshot.items = kept.sort(
    (a, b) =>
      (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
      (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER)
  );
  return renumber(snapshot, new Set(edited.keys()));
}
