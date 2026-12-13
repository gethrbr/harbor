/**
 * The checks: each turns the snapshot into findings of one kind.
 *
 * Every finding offers a choice that changes nothing, and options that
 * rewrite a file only when the snapshot carries that file's text and the
 * line still holds the rule. Words are plain and short; no em dashes.
 */
import {
  AGENT_IDS,
  type AgentId,
  type Change,
  type CommandEvidence,
  type ContextPart,
  type Finding,
  type FindingEvidence,
  type FindingOption,
  type KnowledgeItem,
  type KnowledgeSnapshot,
  type SkillUse,
} from './contract';
import { cutRulesFile } from './cut';
import {
  AGENT_LABEL,
  agentsLabel,
  inSentence,
  isLineEditable,
  isMemory,
  pagesFor,
  partLabel,
  SOURCE_LABEL,
} from './labels';
import { type ShareGive, shareGive } from './share-give';
import {
  type ConflictPair,
  isDuplicate,
  pairKey,
  pairRepo,
  sameScope,
  type SimilarPair,
} from './similarity';
import { settingsFileOf } from './skills';
import {
  editLines,
  fileName,
  findingId,
  inPart,
  type LineEdit,
  listWords,
  normalizeRule,
  quote,
  withoutTrailing,
} from './text';
import { choices, statedNodeVersions } from './tool-choice';

/** How often a rule was used, from Harbor's citation logs. Absent: not measured. */
export interface UsageCount {
  last30: number;
  last60: number;
}

export interface CheckContext {
  snapshot: KnowledgeSnapshot;
  byId: Map<string, KnowledgeItem>;
  /** Full file text by path, when the scanner sent it. */
  files: Map<string, string>;
  pairs: SimilarPair[];
  conflicts: ConflictPair[];
  judgeCalls: number;
  /** Candidate pairs whose wording says the opposite, by `pairKey`, memory notes included. */
  opposed: Set<string>;
  topics: Map<string, string>;
  usage: Map<string, UsageCount>;
}

/** A context file this big, read on every prompt, is worth a look. */
export const COST_TOKENS = 2000;
/** A measured rule with no use in this many days is a retire candidate. */
export const UNUSED_DAYS = 60;

const NONE: Change[] = [{ type: 'none' }];

/**
 * What a person calls the file, inside a sentence: "CLAUDE.md", or "your
 * main CLAUDE.md" and "notes Claude wrote itself" for the ones outside a
 * project.
 */
function fileOf(item: KnowledgeItem): string {
  // Harbor's own rules have no file; the name keeps its capital.
  if (item.source.kind === 'harbor') return SOURCE_LABEL.harbor;
  return item.source.kind.startsWith('global-') || isMemory(item.source.kind)
    ? inSentence(SOURCE_LABEL[item.source.kind])
    : fileName(item.source.path);
}

/**
 * Where one rule is written, inside a sentence: its file, or "the note
 * Claude wrote itself" for a memory note.
 */
function placeOf(item: KnowledgeItem): string {
  if (!isMemory(item.source.kind)) return fileOf(item);
  return `the note ${item.source.kind === 'codex-memory' ? 'Codex' : 'Claude'} wrote itself`;
}

/** The first letter up, for a sentence that starts with a file's name. */
function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "Codex and Copilot", or "your agents" when none is named. */
function agentsOrAll(agents: readonly AgentId[]): string {
  return agents.length > 0 ? agentsLabel(agents) : 'your agents';
}

/** "a", "a and b", "a, b and c", "a, b, c and 4 more". */
function namesSaid(names: readonly string[]): string {
  const shown = names.length > 4 ? names.slice(0, 3) : [...names];
  const rest = names.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} and ${rest} more` : listWords(shown);
}

function evidenceOf(
  item: KnowledgeItem,
  extra: Partial<FindingEvidence> = {}
): FindingEvidence {
  return {
    text: item.text,
    path: item.source.path,
    line: item.source.line,
    loadedBy: item.loadedBy,
    ...extra,
  };
}

function option(
  id: string,
  label: string,
  detail: string,
  changes: Change[],
  suggested = false
): FindingOption {
  return { id, label, detail, suggested, changes };
}

/** One `file-edit` per file, or null when any file's text is unknown or no longer matches. */
function fileEdits(
  ctx: CheckContext,
  edits: readonly LineEdit[]
): Change[] | null {
  const byPath = new Map<string, LineEdit[]>();
  for (const edit of edits) {
    if (!isLineEditable(edit.item.source.kind)) return null;
    const list = byPath.get(edit.item.source.path) ?? [];
    list.push(edit);
    byPath.set(edit.item.source.path, list);
  }
  const changes: Change[] = [];
  for (const [path, list] of byPath) {
    const before = ctx.files.get(path);
    if (before === undefined) return null;
    const after = editLines(before, list);
    if (after === null || after === before) return null;
    changes.push({ type: 'file-edit', path, before, after });
  }
  return changes.length > 0 ? changes : null;
}

/**
 * Removes a memory note: the whole file when the note is its only rule, else
 * its line. Null when Harbor cannot do it safely.
 */
function forgetNote(ctx: CheckContext, item: KnowledgeItem): Change[] | null {
  const others = ctx.snapshot.items.filter(
    (i) => i.source.path === item.source.path && i.id !== item.id
  );
  if (others.length === 0 && isMemory(item.source.kind)) {
    return [{ type: 'file-delete', path: item.source.path }];
  }
  return fileEdits(ctx, [{ item, replace: null }]);
}

function harborRule(item: KnowledgeItem, repoId: string | null): Change {
  return { type: 'harbor-rule', text: item.text, repoId };
}

// ===== broken =====

/** A word that can be a program or a subcommand: lower case, not a path, flag or quote. */
const COMMAND_WORD = /^[a-z][\w.+-]*$/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whether the rule shows `key` as a command, not as a plain word: the
 * program and its subcommand together ("never run npm install"), or the
 * program in backticks or followed by a flag ("`pkill`", "pkill -f"). So
 * "head" in "checked against HEAD" is not a command the rule forbids.
 */
function ruleShows(rule: string, key: string): boolean {
  const word = escapeRegExp(key);
  if (key.includes(' ')) return new RegExp(`\\b${word}\\b`, 'i').test(rule);
  return (
    new RegExp(`\`[^\`]*\\b${word}\\b[^\`]*\``).test(rule) ||
    new RegExp(`\\b${word}\\s+--?\\w`).test(rule)
  );
}

/**
 * The command a rule's runs share, as the program and its subcommand: "npm
 * install" from "npm install lodash --save". Each run is split into its parts
 * ("cd app && npm install" is two). When the rule's text is given, only a part
 * the rule shows as a command counts, so the "cd" in front of a run is never
 * what gets blocked. Empty when no part fits.
 */
export function commandPattern(
  commands: readonly string[],
  rule?: string
): string {
  const counts = new Map<string, number>();
  for (const command of commands) {
    const keys = new Set<string>();
    for (const part of command.split(/&&|\|\||;|\||\n/)) {
      const words = part.trim().split(/\s+/);
      // Leading "FOO=bar" settings are not the program.
      while (words.length > 0 && /^\w+=/.test(words[0]!)) words.shift();
      const [program, second] = words;
      if (!program || !COMMAND_WORD.test(program)) continue;
      const pair =
        second && COMMAND_WORD.test(second) ? `${program} ${second}` : null;
      const key = !rule
        ? (pair ?? program)
        : pair && ruleShows(rule, pair)
          ? pair
          : ruleShows(rule, program)
            ? program
            : null;
      if (key) keys.add(key);
    }
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return (
    [...counts.entries()].sort(
      (x, y) => y[1] - x[1] || x[0].localeCompare(y[0])
    )[0]?.[0] ?? ''
  );
}

function runNote(run: CommandEvidence): string {
  const when = run.at ? run.at.slice(0, 10) : 'date unknown';
  const branch = run.branch ? `, on ${run.branch}` : '';
  return `${AGENT_LABEL[run.agent]}, ${when}${branch}`;
}

export function brokenFindings(ctx: CheckContext): Finding[] {
  const byItem = new Map<string, CommandEvidence[]>();
  for (const run of ctx.snapshot.broken) {
    const list = byItem.get(run.itemId) ?? [];
    list.push(run);
    byItem.set(run.itemId, list);
  }
  const findings: Finding[] = [];
  for (const [itemId, runs] of byItem) {
    const item = ctx.byId.get(itemId);
    if (!item) continue;
    // The sentence that forbids it, when the scanner sent one: a memory
    // note's text is its title, which may only state a fact.
    const forbid = runs.find((r) => r.forbid)?.forbid ?? item.text;
    // Only what comes after the ban: "run `npm run typecheck`, never `npx
    // tsc`" forbids npx tsc, not npm run.
    const ban = BANS.exec(forbid);
    // The exact command the scanner matched, flags and all; an older scanner
    // sent only the runs, so fall back to what they share.
    const pattern =
      runs.find((r) => r.banned)?.banned ??
      commandPattern(
        runs.map((r) => r.command),
        ban ? forbid.slice(ban.index) : forbid
      );
    if (pattern === '') continue;
    const sessions = new Set(runs.map((r) => r.sessionId)).size;
    const agents = [...new Set(runs.map((r) => r.agent))];
    const times = runs.length === 1 ? 'once' : `${runs.length} times`;
    const guardrail = (mode: 'block' | 'ask'): Change[] => [
      {
        type: 'guardrail',
        pattern,
        message: `This project's rules say: ${forbid}`,
        repoId: item.repoId,
        mode,
      },
    ];
    findings.push({
      id: findingId('broken', [itemId]),
      kind: 'broken',
      repoId: item.repoId,
      short: `${quote(forbid, 40)} was ignored ${times}`,
      question: `${agentsLabel(agents)} ran ${pattern} ${times} in the last ${ctx.snapshot.sessions.days} days, though a rule says not to. Block it?`,
      why: 'A written rule only asks. Blocking stops the command before it runs.',
      evidence: [
        { ...evidenceOf(item), text: forbid },
        ...runs.slice(0, 5).map((run) => ({
          text: run.command,
          path: null,
          line: null,
          note: runNote(run),
          bad: true,
        })),
      ],
      proof: `${times === 'once' ? 'Once' : capital(times)} in ${sessions} past ${sessions === 1 ? 'chat' : 'chats'}.`,
      thinker: null,
      options: [
        option(
          'block',
          `Block ${pattern}`,
          'Every agent connected to Harbor is stopped before it runs it.',
          guardrail('block'),
          true
        ),
        option(
          'ask',
          `Ask me first`,
          `Your agent stops and asks you before it runs ${pattern}.`,
          guardrail('ask')
        ),
        option('rule-only', 'Keep it as a rule', 'Change nothing.', NONE),
      ],
      status: 'open',
    });
  }
  return findings;
}

// ===== stale and memory-stale =====

const NODE_VERSION = /\bnode(?:\.js)?\s*v?(\d{1,2})\b/i;

/** Why a rule fails the repo's own files, or null when it does not. */
export function staleReason(
  item: KnowledgeItem,
  ctx: CheckContext
): string | null {
  const listed = ctx.snapshot.stale.find((s) => s.itemId === item.id);
  if (listed) return listed.reason;
  if (item.repoId === null) return null;
  const facts = ctx.snapshot.repoFacts.find((f) => f.repoId === item.repoId);
  if (!facts) return null;
  // Only a version the rule states as the project's own, not one named in passing.
  const major = facts.nodeVersion?.replace(/^v/, '').split('.')[0];
  const stated = statedNodeVersions(item.text).find(
    (s) => major && s.version !== major
  );
  if (stated) {
    return `It says Node ${stated.version}, but the project's .nvmrc says ${facts.nodeVersion}.`;
  }
  for (const path of facts.missingPaths) {
    const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (
      new RegExp(`(^|[\\s\`'"(/])${escaped}(/|[\\s\`'".,)]|$)`).test(item.text)
    ) {
      return `It names ${path}, which is not in the project any more.`;
    }
  }
  return null;
}

/** The rule with the repo's Node version in place of the stale one, or null. */
function withRepoNode(item: KnowledgeItem, ctx: CheckContext): string | null {
  const facts = ctx.snapshot.repoFacts.find((f) => f.repoId === item.repoId);
  const major = facts?.nodeVersion?.replace(/^v/, '').split('.')[0];
  const node = NODE_VERSION.exec(item.text);
  if (!major || !node || node[1] === major) return null;
  return item.text.replace(NODE_VERSION, (whole) =>
    whole.replace(node[1]!, major)
  );
}

export function staleFindings(ctx: CheckContext): Finding[] {
  const findings: Finding[] = [];
  for (const stale of ctx.snapshot.stale) {
    const item = ctx.byId.get(stale.itemId);
    if (!item || isMemory(item.source.kind)) continue;
    const file = fileOf(item);
    const options: FindingOption[] = [];
    const updated = withRepoNode(item, ctx);
    const update = updated
      ? fileEdits(ctx, [{ item, replace: updated }])
      : null;
    if (updated && update) {
      options.push(
        option(
          'update',
          `Change it to ${quote(updated, 40)}`,
          `Rewrites that line in ${file}.`,
          update,
          true
        )
      );
    }
    const remove = fileEdits(ctx, [{ item, replace: null }]);
    if (remove) {
      options.push(
        option(
          'remove',
          'Remove the line',
          `Takes it out of ${file}.`,
          remove,
          options.length === 0
        )
      );
    }
    options.push(
      option('right', 'Keep it', 'It is right. Change nothing.', NONE)
    );
    findings.push({
      id: findingId('stale', [item.id]),
      kind: 'stale',
      repoId: item.repoId,
      short: `${capital(file)} may be out of date`,
      question: `${capital(agentsOrAll(item.loadedBy))} ${item.loadedBy.length === 1 ? 'is' : 'are'} told ${quote(item.text)}. ${stale.reason} Update it?`,
      why: `${capital(file)} is read before every message, so an old fact there comes back in every chat.`,
      evidence: [evidenceOf(item, { bad: true })],
      proof: stale.reason,
      thinker: null,
      options,
      status: 'open',
    });
  }
  return findings;
}

export function memoryStaleFindings(ctx: CheckContext): Finding[] {
  const groups = new Map<string, { item: KnowledgeItem; reason: string }[]>();
  for (const item of ctx.snapshot.items) {
    if (!isMemory(item.source.kind)) continue;
    const reason = staleReason(item, ctx);
    if (!reason) continue;
    const key = `${item.repoId ?? ''}|${item.source.kind}`;
    const list = groups.get(key) ?? [];
    list.push({ item, reason });
    groups.set(key, list);
  }
  const findings: Finding[] = [];
  for (const notes of groups.values()) {
    const first = notes[0]!.item;
    const who = inSentence(SOURCE_LABEL[first.source.kind]);
    const agent = first.source.kind === 'codex-memory' ? 'Codex' : 'Claude';
    const total = ctx.snapshot.items.filter(
      (i) => i.source.kind === first.source.kind && i.repoId === first.repoId
    ).length;
    const forget = notes.map((n) => forgetNote(ctx, n.item));
    const options: FindingOption[] = [];
    if (forget.every((c): c is Change[] => c !== null)) {
      options.push(
        option(
          'delete-stale',
          notes.length === 1
            ? 'Delete the old note'
            : `Delete the ${notes.length} old notes`,
          'The other notes stay.',
          forget.flat(),
          true
        )
      );
    }
    options.push(option('keep', 'Keep them', 'Change nothing.', NONE));
    findings.push({
      id: findingId(
        'memory-stale',
        notes.map((n) => n.item.id)
      ),
      kind: 'memory-stale',
      repoId: first.repoId,
      short: `${notes.length} of the ${who} ${notes.length === 1 ? 'is' : 'are'} out of date`,
      question: `${notes.length} of ${total} ${who} no longer ${notes.length === 1 ? 'matches' : 'match'} the project. Delete ${notes.length === 1 ? 'it' : 'them'}?`,
      why: `${agent} trusts its own notes, so an old note is followed as if it were true.`,
      evidence: notes.map((n) =>
        evidenceOf(n.item, { note: n.reason, bad: true })
      ),
      proof: notes.map((n) => n.reason).join(' '),
      thinker: null,
      options,
      status: 'open',
    });
  }
  return findings;
}

// ===== memory-old and memory-unlisted: a Claude memory folder's cleanup =====

/** Claude Code loads at most this many characters of MEMORY.md's first 200 lines. */
const MEMORY_INDEX_CHARS = 25_000;

/** A project note older than this may be out of date: project notes are status, which moves in weeks. */
export const PROJECT_NOTE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days from when the note was written to the scan, or null without a date. */
function ageInDays(item: KnowledgeItem, takenAt: string): number | null {
  if (item.writtenAt === null) return null;
  const age = Date.parse(takenAt) - Date.parse(item.writtenAt);
  return Number.isFinite(age) ? Math.floor(age / DAY_MS) : null;
}

/** Claude memory notes, by the folder they live in, in file order. */
function notesByFolder(
  ctx: CheckContext,
  keep: (item: KnowledgeItem) => boolean
): KnowledgeItem[][] {
  const groups = new Map<string, KnowledgeItem[]>();
  for (const item of ctx.snapshot.items) {
    if (item.source.kind !== 'claude-memory' || item.indexed === undefined)
      continue;
    if (!keep(item)) continue;
    const list = groups.get(noteFolder(item)) ?? [];
    list.push(item);
    groups.set(noteFolder(item), list);
  }
  return [...groups.values()].map((list) =>
    list.sort((a, b) => a.source.path.localeCompare(b.source.path))
  );
}

/** A project note written more than `PROJECT_NOTE_DAYS` before the scan. */
function isOldProjectNote(item: KnowledgeItem, takenAt: string): boolean {
  if (item.memoryType !== 'project') return false;
  const age = ageInDays(item, takenAt);
  return age !== null && age > PROJECT_NOTE_DAYS;
}

/** The notes a line of a memory file links to, `[title](note.md)`, by file name. */
export function linkedNoteFiles(line: string): string[] {
  // A scan for each `](` and its closing `)`, then an anchored test of what is
  // between: one regex over the whole line was quadratic on many `](` with no
  // `.md` (CodeQL js/polynomial-redos).
  const names: string[] = [];
  let at = line.indexOf('](');
  while (at !== -1) {
    const close = line.indexOf(')', at + 2);
    if (close === -1) break;
    const target = line.slice(at + 2, close).trim();
    const name = /^(?:\.\/)?([^\s/#]+\.md)(?:#\S*)?$/.exec(target)?.[1];
    if (name !== undefined) names.push(name);
    at = line.indexOf('](', close + 1);
  }
  return names;
}

/**
 * MEMORY.md without the rows that only point to notes being deleted, so no
 * row is left pointing to a note that is gone. Null when nothing changes or
 * the index text is unknown.
 */
function withoutIndexRows(
  ctx: CheckContext,
  folder: string,
  gone: ReadonlySet<string>
): Change | null {
  const path = `${folder}/MEMORY.md`;
  const before = ctx.files.get(path);
  if (before === undefined) return null;
  const after = before
    .split('\n')
    .filter((line) => {
      const links = linkedNoteFiles(line);
      return links.length === 0 || !links.every((name) => gone.has(name));
    })
    .join('\n');
  return after === before ? null : { type: 'file-edit', path, before, after };
}

/**
 * Deletes every note of one memory folder, and drops the MEMORY.md rows that
 * point only to them. Null when Harbor cannot delete one of them safely.
 */
function forgetNotes(
  ctx: CheckContext,
  notes: readonly KnowledgeItem[]
): Change[] | null {
  const forget = notes.map((n) => forgetNote(ctx, n));
  if (!forget.every((c): c is Change[] => c !== null)) return null;
  const rows = withoutIndexRows(
    ctx,
    noteFolder(notes[0]!),
    new Set(notes.map(noteFile))
  );
  return [...forget.flat(), ...(rows ? [rows] : [])];
}

/** "1 note" or "12 notes". */
function notesWord(count: number, kind = 'note'): string {
  return `${count} ${kind}${count === 1 ? '' : 's'}`;
}

/**
 * Project notes Claude wrote over a month ago, one card per memory folder.
 * They hold status ("the deploy is paused", "PR #12 is open"), which goes
 * stale in weeks, and Claude follows them as if they were still true.
 * Feedback, reference and user notes are not dated by their age.
 */
export function memoryOldFindings(ctx: CheckContext): Finding[] {
  const takenAt = ctx.snapshot.takenAt;
  const findings: Finding[] = [];
  for (const notes of notesByFolder(ctx, (i) => isOldProjectNote(i, takenAt))) {
    const first = notes[0]!;
    const total = ctx.snapshot.items.filter(
      (i) =>
        i.source.kind === 'claude-memory' &&
        i.memoryType === 'project' &&
        noteFolder(i) === noteFolder(first)
    ).length;
    const options: FindingOption[] = [];
    const forget = forgetNotes(ctx, notes);
    if (forget) {
      options.push(
        option(
          'delete-old',
          notes.length === 1
            ? 'Delete the old note'
            : `Delete the ${notes.length} old notes`,
          'Your corrections and other notes stay. You can undo this in History.',
          forget
        )
      );
    }
    options.push(
      option('keep', 'Keep them', 'They are still right. Change nothing.', NONE)
    );
    const one = notes.length === 1;
    findings.push({
      id: findingId(
        'memory-old',
        notes.map((n) => n.id)
      ),
      kind: 'memory-old',
      repoId: first.repoId,
      short: `${notesWord(notes.length, 'project note')} may be out of date`,
      question: `${notes.length} of ${total} project notes Claude wrote ${one ? 'is' : 'are'} over ${PROJECT_NOTE_DAYS} days old. ${one ? 'Is it' : 'Are they'} still true?`,
      why: 'A project note holds status, which changes in weeks. Claude trusts its own notes, so an old one is followed as if it were still true.',
      evidence: notes.map((n) =>
        evidenceOf(n, {
          note: `Written ${ageInDays(n, takenAt) ?? PROJECT_NOTE_DAYS} days ago`,
          bad: true,
        })
      ),
      proof: `Written over ${PROJECT_NOTE_DAYS} days before this scan.`,
      thinker: null,
      options,
      status: 'open',
    });
  }
  return findings;
}

/** The note's file name, as MEMORY.md links to it. */
function noteFile(item: KnowledgeItem): string {
  return fileName(item.source.path);
}

/**
 * MEMORY.md with a row for each note added at its end, or null when its text
 * is unknown or the new rows would fall past what Claude Code loads (200
 * lines, 25,000 characters).
 */
function withIndexRows(
  ctx: CheckContext,
  folder: string,
  notes: readonly KnowledgeItem[]
): Change[] | null {
  const path = `${folder}/MEMORY.md`;
  const before = ctx.files.get(path);
  if (before === undefined) return null;
  const rows = notes.map(
    (n) => `- [${n.text.replace(/[[\]]/g, '')}](${noteFile(n)})`
  );
  // The rows end the way the file's lines do: a CRLF index stays CRLF.
  const eol = before.includes('\r\n') ? '\r\n' : '\n';
  const body =
    before.endsWith('\n') || before === '' ? before : `${before}${eol}`;
  const after = `${body}${rows.join(eol)}${eol}`;
  // Claude Code loads the first 200 lines, at most 25,000 characters of them.
  const loaded = after
    .trim()
    .split('\n')
    .slice(0, MEMORY_INDEX_LINES)
    .join('\n');
  if (after.trim().split('\n').length > MEMORY_INDEX_LINES) return null;
  if (loaded.length > MEMORY_INDEX_CHARS) return null;
  return [{ type: 'file-edit', path, before, after }];
}

/**
 * Notes no row of MEMORY.md reaches (not linked from its first 200 lines,
 * nor from a note those link to), one card per memory folder. Claude Code
 * loads only the index each session and opens a note when a row points to
 * it, so an unlisted note is one Claude never sees. An old project note is
 * left to its own card: listing it would bring an old fact back.
 */
export function memoryUnlistedFindings(ctx: CheckContext): Finding[] {
  const takenAt = ctx.snapshot.takenAt;
  const findings: Finding[] = [];
  for (const notes of notesByFolder(
    ctx,
    (i) => i.indexed === false && !isOldProjectNote(i, takenAt)
  )) {
    const folder = noteFolder(notes[0]!);
    const one = notes.length === 1;
    const options: FindingOption[] = [];
    const list = withIndexRows(ctx, folder, notes);
    if (list) {
      options.push(
        option(
          'add-to-index',
          one ? 'Add it to MEMORY.md' : `Add the ${notes.length} to MEMORY.md`,
          'Adds a row for each at the end of MEMORY.md, so Claude sees it listed.',
          list,
          true
        )
      );
    }
    const forget = forgetNotes(ctx, notes);
    if (forget) {
      options.push(
        option(
          'delete-unlisted',
          one ? 'Delete the note' : `Delete the ${notes.length} notes`,
          `${one ? 'Deletes the note file' : `Deletes the ${notes.length} note files`}. You can undo this in History.`,
          forget,
          options.length === 0
        )
      );
    }
    options.push(option('keep', 'Keep them', 'Change nothing.', NONE));
    findings.push({
      id: findingId(
        'memory-unlisted',
        notes.map((n) => n.id)
      ),
      kind: 'memory-unlisted',
      repoId: notes[0]!.repoId,
      short: `${notesWord(notes.length)} Claude can't find`,
      // A list row has no note beside it, so one note is named, not "this note".
      question: `MEMORY.md does not list ${one ? fileName(notes[0]!.source.path) : `these ${notes.length} notes`}, so Claude never finds ${one ? 'it' : 'them'}. List ${one ? 'it' : 'them'} in MEMORY.md, or delete ${one ? 'it' : 'them'}?`,
      why: `Claude reads only MEMORY.md (its first ${MEMORY_INDEX_LINES} lines) at the start of a chat, and opens a note when a row there points to it.`,
      evidence: notes.map((n) =>
        evidenceOf(n, { note: 'Not linked from MEMORY.md', bad: true })
      ),
      proof: `No link in the first ${MEMORY_INDEX_LINES} lines of MEMORY.md, or in a note they link to, reaches ${one ? 'it' : 'them'}.`,
      thinker: null,
      options,
      status: 'open',
    });
  }
  return findings;
}

// ===== double =====

/** The folder a memory note lives in: one Claude project's memory. */
function noteFolder(item: KnowledgeItem): string {
  return item.source.path.slice(0, item.source.path.lastIndexOf('/'));
}

/** A line of a memory folder's MEMORY.md, which lists and sums up its notes. */
function isIndexLine(item: KnowledgeItem): boolean {
  return (
    isMemory(item.source.kind) && fileName(item.source.path) === 'MEMORY.md'
  );
}

/**
 * Whether `copy` is a Harbor rule copied in from the file `file` comes from:
 * the same words, read once from the file and once from Harbor, are one rule
 * the person never wrote twice (decided 2026-12-09).
 */
function copiedFromFileOf(copy: KnowledgeItem, file: KnowledgeItem): boolean {
  if (copy.source.kind !== 'harbor' || !copy.copiedFrom) return false;
  if (file.source.kind === 'harbor') return false;
  if (
    copy.repoId !== null &&
    file.repoId !== null &&
    copy.repoId !== file.repoId
  )
    return false;
  const path = file.source.path.replace(/\\/g, '/');
  const from = copy.copiedFrom.replace(/\\/g, '/').replace(/^\.\//, '');
  return path === from || path.endsWith(`/${from}`);
}

/**
 * Whether one agent reads both rules in the same chat. Skills describe
 * themselves and are never doubles. Two memory folders never load together,
 * and a MEMORY.md line sums up a note in its own folder on purpose. A
 * Harbor rule for one project never reaches a chat in another.
 */
function readTogether(a: KnowledgeItem, b: KnowledgeItem): boolean {
  if (a.source.kind === 'skill' || b.source.kind === 'skill') return false;
  if (copiedFromFileOf(a, b) || copiedFromFileOf(b, a)) return false;
  if (!a.loadedBy.some((agent) => b.loadedBy.includes(agent))) return false;
  if (
    (a.source.kind === 'harbor' || b.source.kind === 'harbor') &&
    a.repoId !== null &&
    b.repoId !== null &&
    a.repoId !== b.repoId
  )
    return false;
  if (isMemory(a.source.kind) && isMemory(b.source.kind)) {
    if (noteFolder(a) !== noteFolder(b)) return false;
    if (isIndexLine(a) !== isIndexLine(b)) return false;
  }
  return true;
}

/** Words that turn the rest of a clause into a ban. */
const BANS =
  /\b(?:never|don't|do not|dont|avoid|no longer|must not|not|no|forbidden|instead of|rather than)\b/i;
/** Words too common to say two rules are about the same thing. */
const COMMON = new Set([
  'the',
  'and',
  'for',
  'with',
  'use',
  'run',
  'this',
  'that',
  'your',
  'you',
  'own',
  'all',
  'any',
  'are',
  'not',
  'from',
  'into',
  'its',
  'when',
  'then',
  'also',
  'every',
  'always',
  'never',
  'avoid',
  'don',
  'dont',
  'must',
  'repo',
  'file',
  'instead',
  'rather',
  'than',
  'using',
  'uses',
]);

/** Verbs too plain to name what a ban is about: "never write long functions" bans long functions, not writing. */
const PLAIN_VERBS = new Set([
  'write',
  'add',
  'make',
  'put',
  'call',
  'ever',
  'more',
  'just',
  'only',
  'try',
  'let',
  'get',
  'set',
  'have',
]);

/** One word for one thing: "indentation" and "indent", "tabs" and "tab". */
function stem(word: string): string {
  for (const end of ['ations', 'ation', 'ings', 'ing', 'ed', 's']) {
    if (word.endsWith(end) && word.length - end.length >= 3)
      return word.slice(0, -end.length);
  }
  return word;
}

function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9_-]{3,}/g) ?? [])
    .filter((w) => !COMMON.has(w))
    .map(stem)
    .filter((w) => !COMMON.has(w));
}

interface Polarity {
  /** Every word after a ban word. */
  bans: Set<string>;
  /** Each ban: its first telling word (what it is about) and all its words. */
  banned: { head: string; words: Set<string> }[];
  /** The words said without a ban. */
  says: Set<string>;
  /** The commands in backticks after a ban: "never `prisma db push`". */
  bannedCode: Set<string>;
  /** The commands in backticks said without a ban: "use `prisma db push`". */
  saysCode: Set<string>;
}

/** The commands in backticks in a piece of text, spaces collapsed. */
function codeSpans(text: string): string[] {
  return [...text.matchAll(/`([^`\n]+)`/g)].map((m) =>
    (m[1] ?? '').trim().replace(/\s+/g, ' ')
  );
}

/** What a rule bans, and what it says without a ban. */
function banned(text: string): Polarity {
  const bans = new Set<string>();
  const each: Polarity['banned'] = [];
  const says = new Set<string>();
  const bannedCode = new Set<string>();
  const saysCode = new Set<string>();
  // A comma starts a new thought: "Indent with two spaces, never tabs".
  for (const clause of text.split(/[.;!?\n,()]+/)) {
    const ban = BANS.exec(clause);
    const said = ban ? clause.slice(0, ban.index) : clause;
    for (const w of words(said)) says.add(w);
    for (const code of codeSpans(said)) saysCode.add(code);
    if (!ban) continue;
    for (const code of codeSpans(clause.slice(ban.index))) bannedCode.add(code);
    const after = words(clause.slice(ban.index));
    for (const w of after) bans.add(w);
    const head = after.find((w) => !PLAIN_VERBS.has(w));
    if (head) each.push({ head, words: new Set(after) });
  }
  return { bans, banned: each, says, bannedCode, saysCode };
}

/**
 * Whether two rules mean opposite things, though their words are close:
 * one bans the very thing the other says to do ("Never use tabs for
 * indentation" against "Indent with tabs"), or they choose different tools
 * or styles for one job ("Use tabs", "Indent with two spaces"). Two rules
 * that both ban it agree, and a ban on something else is no disagreement
 * ("Never run npm install" next to "Use pnpm for installs").
 */
export function saysOpposite(a: KnowledgeItem, b: KnowledgeItem): boolean {
  const x = banned(a.text);
  const y = banned(b.text);
  // The ban's head is what the other says, and the ban covers at least
  // half of what the other says: "never use prisma db push for schema
  // changes" is not against "create a migration with npx prisma migrate".
  const against = (ban: Polarity, say: Polarity): boolean =>
    ban.banned.some(
      ({ head, words: banWords }) =>
        say.says.has(head) &&
        !say.bans.has(head) &&
        [...say.says].filter((w) => banWords.has(w)).length * 2 >= say.says.size
    );
  // One bans the very command, in backticks, that the other says to use:
  // "Never use `prisma db push`" against "use `prisma db push` as a
  // workaround", however much else the other says.
  const banCode = (ban: Polarity, say: Polarity): boolean =>
    [...ban.bannedCode].some(
      (code) => say.saysCode.has(code) && !say.bannedCode.has(code)
    );
  return (
    against(x, y) ||
    against(y, x) ||
    banCode(x, y) ||
    banCode(y, x) ||
    chooseDifferently(a.text, b.text)
  );
}

/** Whether the two texts choose different tools or styles for one job. */
function chooseDifferently(a: string, b: string): boolean {
  const x = choices(a);
  const y = choices(b);
  return [...x].some(([job, tool]) => {
    const other = y.get(job);
    return other !== undefined && other !== tool;
  });
}

/** Whether a kind of item is a rule a person wrote, not a note or a skill. */
function isWrittenRule(item: KnowledgeItem): boolean {
  return item.source.kind !== 'skill' && !isMemory(item.source.kind);
}

/**
 * Marks the close pairs that mean opposite things as conflicts: "Your
 * agents disagree on indentation: tabs or two spaces?". They are never
 * doubles. The pairs are those close enough to be copies, in one scope,
 * written by a person. Changes `conflicts` and `opposed` in place.
 */
export function markOpposites(
  pairs: readonly SimilarPair[],
  conflicts: ConflictPair[],
  opposed: Set<string>
): void {
  const byKey = new Map(conflicts.map((c) => [pairKey(c.a.id, c.b.id), c]));
  for (const pair of pairs) {
    const { a, b } = pair;
    if (!isDuplicate(pair) || !sameScope(a, b)) continue;
    if (!isWrittenRule(a) || !isWrittenRule(b)) continue;
    if (
      (a.source.kind === 'harbor' || b.source.kind === 'harbor') &&
      a.repoId !== b.repoId
    )
      continue;
    if (!saysOpposite(a, b)) continue;
    const key = pairKey(a.id, b.id);
    opposed.add(key);
    const known = byKey.get(key);
    if (known) {
      known.opposite = true;
      continue;
    }
    const added: ConflictPair = { a, b, by: 'local', opposite: true };
    conflicts.push(added);
    byKey.set(key, added);
  }
}

const clusterCache = new WeakMap<CheckContext, KnowledgeItem[][]>();
const copyCache = new WeakMap<CheckContext, KnowledgeItem[][]>();

/**
 * Whether two copies of one rule may join a group of copies at all: skills
 * describe themselves, and a Harbor rule for one project never reaches
 * another.
 */
function mayBeCopies(a: KnowledgeItem, b: KnowledgeItem): boolean {
  if (a.source.kind === 'skill' || b.source.kind === 'skill') return false;
  return !(
    (a.source.kind === 'harbor' || b.source.kind === 'harbor') &&
    a.repoId !== null &&
    b.repoId !== null &&
    a.repoId !== b.repoId
  );
}

/**
 * Groups of rules that say the same thing, from the duplicate pairs `joins`
 * lets through. Every rule in a group agrees with every other: a pair whose
 * wording says the opposite, or that is a conflict, is never joined, and a
 * group that two copies joined anyway ("tabs" and "no tabs" both close to
 * "tabs or spaces") is split again.
 */
function clustersOf(
  ctx: CheckContext,
  joins: (a: KnowledgeItem, b: KnowledgeItem) => boolean
): KnowledgeItem[][] {
  const conflicted = new Set(ctx.conflicts.map((c) => pairKey(c.a.id, c.b.id)));
  const apart = (a: KnowledgeItem, b: KnowledgeItem): boolean => {
    const key = pairKey(a.id, b.id);
    return conflicted.has(key) || ctx.opposed.has(key) || saysOpposite(a, b);
  };
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== undefined && parent.get(root) !== root)
      root = parent.get(root)!;
    parent.set(id, root);
    return root;
  };
  for (const pair of ctx.pairs) {
    if (!isDuplicate(pair)) continue;
    if (!joins(pair.a, pair.b)) continue;
    if (apart(pair.a, pair.b)) continue;
    parent.set(find(pair.a.id), find(pair.b.id));
  }
  const joined = new Map<string, KnowledgeItem[]>();
  for (const item of ctx.snapshot.items) {
    if (!parent.has(item.id)) continue;
    const root = find(item.id);
    const list = joined.get(root) ?? [];
    list.push(item);
    joined.set(root, list);
  }
  const result: KnowledgeItem[][] = [];
  for (const group of joined.values()) {
    // Each rule joins the first part it agrees with in full.
    const parts: KnowledgeItem[][] = [];
    for (const item of group) {
      const part = parts.find((p) => p.every((other) => !apart(item, other)));
      if (part) part.push(item);
      else parts.push([item]);
    }
    result.push(...parts.filter((p) => p.length > 1));
  }
  return result;
}

/** Groups of rules that say the same thing, from the duplicate pairs one agent reads together. */
export function duplicateClusters(ctx: CheckContext): KnowledgeItem[][] {
  const cached = clusterCache.get(ctx);
  if (cached) return cached;
  const result = clustersOf(ctx, readTogether);
  clusterCache.set(ctx, result);
  return result;
}

/**
 * Every copy of each rule, whoever reads it: the same rule in CLAUDE.md and
 * in GEMINI.md is one rule two agents know, though no agent reads both.
 */
function copyClusters(ctx: CheckContext): KnowledgeItem[][] {
  const cached = copyCache.get(ctx);
  if (cached) return cached;
  const result = clustersOf(ctx, mayBeCopies);
  copyCache.set(ctx, result);
  return result;
}

/**
 * The agents that read each rule in some copy, by item id, for the rules
 * with a copy. A copy counts only where it reaches: a copy in another
 * project does not tell this project's agents anything.
 */
export function copyReaders(ctx: CheckContext): Map<string, Set<AgentId>> {
  const readers = new Map<string, Set<AgentId>>();
  for (const cluster of copyClusters(ctx)) {
    for (const item of cluster) {
      readers.set(
        item.id,
        new Set(
          cluster
            .filter((other) => sameScope(item, other))
            .flatMap((other) => other.loadedBy)
        )
      );
    }
  }
  return readers;
}

/** "twice", "three times", "5 times". */
function timesWord(count: number): string {
  return count === 2 ? 'twice' : count === 3 ? 'three times' : `${count} times`;
}

/**
 * What to call each copy so a person can tell them apart: "CLAUDE.md", or
 * ".claude/CLAUDE.md" when two copies share a file name, "your main
 * CLAUDE.md" for the one outside a project, and the project's name when the
 * copies sit in different projects.
 */
function copyNames(
  ctx: CheckContext,
  cluster: readonly KnowledgeItem[]
): Map<string, string> {
  const repoOf = new Map(ctx.snapshot.repos.map((r) => [r.id, r]));
  const projects = new Set(
    cluster.map((i) => i.repoId).filter((r): r is string => r !== null)
  );
  const inFolder = (i: KnowledgeItem): boolean =>
    i.repoId !== null &&
    !i.source.kind.startsWith('global-') &&
    !isMemory(i.source.kind) &&
    i.source.kind !== 'harbor';
  const sameName = (i: KnowledgeItem): boolean =>
    cluster.some(
      (o) =>
        inFolder(o) &&
        o.source.path !== i.source.path &&
        fileName(o.source.path) === fileName(i.source.path)
    );
  const names = new Map<string, string>();
  for (const item of cluster) {
    if (!inFolder(item)) {
      names.set(item.id, fileOf(item));
      continue;
    }
    const repo = repoOf.get(item.repoId!);
    const root = repo ? `${withoutTrailing(repo.path, '/')}/` : null;
    const name =
      sameName(item) && root && item.source.path.startsWith(root)
        ? item.source.path.slice(root.length)
        : fileName(item.source.path);
    names.set(
      item.id,
      projects.size > 1 ? `${name} in ${repo?.name ?? item.repoId}` : name
    );
  }
  return names;
}

/**
 * The copy to keep: the one whose readers cover the most other copies.
 * Ties go to your main file (it already reaches every project), then to
 * the copy more agents read, then to the first copy in a file.
 */
function copyToKeep(cluster: readonly KnowledgeItem[]): {
  keep: KnowledgeItem;
  covered: KnowledgeItem[];
} {
  // A Harbor rule never makes a file's copy the one to remove: it reaches
  // agents only while Harbor runs, and Send gives it to the agents that keep
  // no file (Cursor and Copilot) beside the files it writes for the rest.
  const coveredBy = (keep: KnowledgeItem): KnowledgeItem[] =>
    cluster.filter(
      (i) =>
        i.id !== keep.id &&
        !(keep.source.kind === 'harbor' && i.source.kind !== 'harbor') &&
        i.loadedBy.every((a) => keep.loadedBy.includes(a))
    );
  const isMain = (i: KnowledgeItem): number =>
    i.source.kind.startsWith('global-') ? 1 : 0;
  const ranked = [...cluster].sort(
    (x, y) =>
      coveredBy(y).length - coveredBy(x).length ||
      isMain(y) - isMain(x) ||
      y.loadedBy.length - x.loadedBy.length ||
      (x.source.path === y.source.path
        ? (x.source.line ?? 0) - (y.source.line ?? 0)
        : 0)
  );
  const keep = ranked[0]!;
  return { keep, covered: coveredBy(keep) };
}

/** The rules in a close opposite: asked about as a conflict first. */
function contestedIds(ctx: CheckContext): Set<string> {
  return new Set(
    ctx.conflicts.filter((c) => c.opposite).flatMap((c) => [c.a.id, c.b.id])
  );
}

export function doubleFindings(ctx: CheckContext): Finding[] {
  const contested = contestedIds(ctx);
  const findings: Finding[] = [];
  for (const cluster of duplicateClusters(ctx)) {
    if (cluster.some((i) => contested.has(i.id))) continue;
    const loads = new Map<AgentId, number>();
    for (const item of cluster) {
      for (const agent of item.loadedBy)
        loads.set(agent, (loads.get(agent) ?? 0) + 1);
    }
    const doubled = ctx.snapshot.agents.filter((a) => (loads.get(a) ?? 0) > 1);
    if (doubled.length === 0) continue;
    const most = Math.max(...doubled.map((a) => loads.get(a) ?? 0));
    const { keep, covered } = copyToKeep(cluster);
    const names = copyNames(ctx, cluster);
    const nameOf = (i: KnowledgeItem): string => names.get(i.id) ?? fileOf(i);
    const removal =
      covered.length > 0
        ? fileEdits(
            ctx,
            covered.map((item) => ({ item, replace: null }))
          )
        : null;
    const sameFile = covered.some((i) => i.source.path === keep.source.path);
    const removed =
      sameFile && covered.length === 1
        ? 'the later copy'
        : covered.length === 1
          ? 'the copy'
          : `${covered.length} copies`;
    const options: FindingOption[] = [];
    if (removal) {
      options.push(
        option(
          'keep-one',
          `Keep the ${sameFile ? 'first ' : ''}copy in ${nameOf(keep)}`,
          `Removes ${removed} from ${listWords([...new Set(covered.map(nameOf))])}. Every agent still reads it once.`,
          removal,
          true
        )
      );
    }
    options.push(
      option(
        'leave',
        'Leave them as they are',
        'Change nothing.',
        NONE,
        !removal
      )
    );
    const repos = new Set(cluster.map((i) => i.repoId));
    const repoId = cluster.map((i) => i.repoId).find((r) => r !== null) ?? null;
    const project =
      repos.size === 1 && repoId !== null
        ? ` in ${ctx.snapshot.repos.find((r) => r.id === repoId)?.name ?? repoId}`
        : '';
    const places = [...new Set(cluster.map(nameOf))];
    const where =
      places.length === 1
        ? `${project}, ${cluster.length === 2 ? 'both times' : 'each time'} in ${places[0]}`
        : `${project}: ${listWords(places.map((p) => `in ${p}`))}`;
    findings.push({
      id: findingId(
        'double',
        cluster.map((i) => i.id)
      ),
      kind: 'double',
      repoId,
      short: `${agentsLabel(doubled)} ${doubled.length === 1 ? 'reads' : 'read'} ${quote(keep.text, 40)} ${most} times`,
      question: `The same rule is written ${timesWord(cluster.length)}${where}. Keep one copy?`,
      why: 'Every copy is read again before every message, and copies drift apart when only one is changed.',
      evidence: cluster.map((item) => evidenceOf(item)),
      proof: null,
      thinker: null,
      options,
      status: 'open',
    });
  }
  return findings;
}

// ===== conflict =====

/**
 * The rule to suggest keeping: the one more agents read, else the one in a
 * repo file over a memory note or a machine-wide file. Null when neither.
 */
function favouredSide(a: KnowledgeItem, b: KnowledgeItem): 'a' | 'b' | null {
  if (a.loadedBy.length !== b.loadedBy.length)
    return a.loadedBy.length > b.loadedBy.length ? 'a' : 'b';
  const inRepoFile = (i: KnowledgeItem): boolean =>
    !isMemory(i.source.kind) && !i.source.kind.startsWith('global-');
  if (inRepoFile(a) !== inRepoFile(b)) return inRepoFile(a) ? 'a' : 'b';
  return null;
}

/** "vitest" for one job, "jest and npm" for two. */
function toolsOf(
  jobs: NonNullable<ConflictPair['jobs']>,
  side: 'a' | 'b'
): string {
  return listWords(jobs.map((j) => j[side]));
}

/** Each job of the tool table as the screen asks about it. */
const JOB_QUESTION: Record<string, string> = {
  'running tests': 'how to run tests',
  'installing packages': 'how to install packages',
  'checking code': 'how to check code',
  'formatting code': 'how to format code',
  'talking to the database': 'how to talk to the database',
  'browser tests': 'how to run browser tests',
  'app state': 'how to keep app state',
  'checking input': 'how to check input',
  'the Node version': 'which Node version to use',
};

/** The conflicts the other checks found: one card per pair. The close opposites are {@link oppositeFindings}. */
export function conflictFindings(ctx: CheckContext): Finding[] {
  return ctx.conflicts
    .filter((c) => !c.opposite)
    .map(({ a, b, by, jobs }) => {
      const topic = ctx.topics.get(a.id) ?? ctx.topics.get(b.id);
      // By who reads each rule; by where it is written when the same agents read both.
      const sameReaders =
        agentsLabel(a.loadedBy) === agentsLabel(b.loadedBy) ||
        a.loadedBy.length === 0 ||
        b.loadedBy.length === 0;
      const told = (item: KnowledgeItem): string =>
        sameReaders
          ? `${capital(placeOf(item))} says ${quote(item.text)}`
          : `${agentsLabel(item.loadedBy)} ${item.loadedBy.length === 1 ? 'is' : 'are'} told ${quote(item.text)}`;
      const options: FindingOption[] = [];
      const useA = fileEdits(ctx, [{ item: b, replace: a.text }]);
      const useB = fileEdits(ctx, [{ item: a, replace: b.text }]);
      const favoured = favouredSide(a, b);
      const keepLabel = (item: KnowledgeItem, side: 'a' | 'b'): string =>
        jobs ? `Use ${toolsOf(jobs, side)}` : `Keep ${quote(item.text, 40)}`;
      if (useA)
        options.push(
          option(
            'keep-first',
            keepLabel(a, 'a'),
            `Changes ${placeOf(b)} to say ${quote(a.text, 60)}.`,
            useA,
            favoured === 'a'
          )
        );
      if (useB)
        options.push(
          option(
            'keep-second',
            keepLabel(b, 'b'),
            `Changes ${placeOf(a)} to say ${quote(b.text, 60)}.`,
            useB,
            favoured === 'b'
          )
        );
      options.push(
        option(
          'both',
          'Keep both',
          // The question is the short job line; the rules themselves are quoted here.
          `${told(a)}. ${told(b)}. Both are right, in different places: change nothing.`,
          NONE,
          !options.some((o) => o.suggested)
        )
      );
      const short = jobs
        ? clashLine(a, b, jobs)
        : topic && topic !== 'Other'
          ? `Two rules disagree about ${topic.toLowerCase()}`
          : 'Two rules disagree';
      return {
        id: findingId('conflict', [a.id, b.id]),
        kind: 'conflict' as const,
        repoId: pairRepo(a, b),
        short,
        question: `${sameReaders ? 'Your rules disagree' : 'Your agents disagree'} ${jobs ? `on ${listWords(jobs.map((j) => JOB_QUESTION[j.label] ?? j.label))}` : topic && topic !== 'Other' ? `about ${topic.toLowerCase()}` : 'here'}. Which is right?`,
        why: 'Told two different things, an agent picks one, and not always the same one.',
        evidence: [evidenceOf(a), evidenceOf(b)],
        proof: jobs
          ? `The rules disagree on ${listWords(jobs.map((j) => j.label))}: ${toolsOf(jobs, 'a')} in ${placeOf(a)}, ${toolsOf(jobs, 'b')} in ${placeOf(b)}.`
          : null,
        // Only a model's verdict names a thinker; local checks ran nothing.
        thinker: by === 'api-key' ? { by, calls: 1 } : null,
        options,
        status: 'open' as const,
      };
    });
}

/** Every agent that reads any of the rules, in the usual order. */
function readersOf(items: readonly KnowledgeItem[]): AgentId[] {
  const all = new Set(items.flatMap((i) => i.loadedBy));
  return AGENT_IDS.filter((agent) => all.has(agent));
}

/** "CLAUDE.md and AGENTS.md": each place once. */
function placesOf(items: readonly KnowledgeItem[]): string {
  return listWords([...new Set(items.map(placeOf))]);
}

/**
 * The close opposites, as cards: "Your agents disagree on indentation:
 * tabs or two spaces?". Opposites that link up (two copies of "tabs" each
 * against two copies of "two spaces") make one card with two sides, and
 * each option keeps one side and changes every rule on the other to match.
 * When the links do not split into two sides, each pair is its own card.
 */
export function oppositeFindings(ctx: CheckContext): Finding[] {
  const opposite = ctx.conflicts.filter((c) => c.opposite);
  const links = new Map<string, ConflictPair[]>();
  for (const c of opposite) {
    for (const id of [c.a.id, c.b.id]) {
      const list = links.get(id) ?? [];
      list.push(c);
      links.set(id, list);
    }
  }
  const findings: Finding[] = [];
  const done = new Set<string>();
  for (const start of opposite) {
    if (done.has(start.a.id)) continue;
    // Two-colour the linked rules: each side agrees within itself.
    const side = new Map<string, 0 | 1>([[start.a.id, 0]]);
    const queue = [start.a];
    const group: ConflictPair[] = [];
    const items = new Map<string, KnowledgeItem>([[start.a.id, start.a]]);
    let twoSides = true;
    while (queue.length > 0) {
      const item = queue.shift()!;
      done.add(item.id);
      for (const c of links.get(item.id) ?? []) {
        if (!group.includes(c)) group.push(c);
        const other = c.a.id === item.id ? c.b : c.a;
        const want = side.get(item.id) === 0 ? 1 : 0;
        const has = side.get(other.id);
        if (has === undefined) {
          side.set(other.id, want);
          items.set(other.id, other);
          queue.push(other);
        } else if (has !== want) twoSides = false;
      }
    }
    if (!twoSides) {
      for (const c of group) findings.push(sidedFinding(ctx, [c.a], [c.b], c));
      continue;
    }
    const all = [...items.values()];
    const first = all.filter((i) => side.get(i.id) === 0);
    const second = all.filter((i) => side.get(i.id) === 1);
    // The jobs, from a pair that names them, turned to match the sides.
    const named = group.find((c) => c.jobs);
    const jobs = named?.jobs
      ? side.get(named.a.id) === 0
        ? named.jobs
        : named.jobs.map((j) => ({ label: j.label, a: j.b, b: j.a }))
      : undefined;
    findings.push(
      sidedFinding(ctx, first, second, {
        jobs,
        by: group.some((c) => c.by === 'api-key') ? 'api-key' : 'local',
      })
    );
  }
  return findings;
}

/** One card for two sides that disagree. */
function sidedFinding(
  ctx: CheckContext,
  first: KnowledgeItem[],
  second: KnowledgeItem[],
  { jobs, by }: Pick<ConflictPair, 'jobs' | 'by'>
): Finding {
  // The rule that speaks for each side: the one the most agents read.
  const lead = (side: KnowledgeItem[]): KnowledgeItem =>
    [...side].sort((x, y) => y.loadedBy.length - x.loadedBy.length)[0]!;
  const a = lead(first);
  const b = lead(second);
  const readA = readersOf(first);
  const readB = readersOf(second);
  const sameReaders =
    agentsLabel(readA) === agentsLabel(readB) ||
    readA.length === 0 ||
    readB.length === 0;
  const all = [...first, ...second];
  const topic = all
    .map((i) => ctx.topics.get(i.id))
    .find((t) => t && t !== 'Other');
  const said = (side: 'a' | 'b'): string =>
    jobs ? toolsOf(jobs, side) : quote((side === 'a' ? a : b).text, 50);
  const keep = (
    id: string,
    side: 'a' | 'b',
    rule: KnowledgeItem,
    others: KnowledgeItem[],
    suggested: boolean
  ): FindingOption | null => {
    const changes = fileEdits(
      ctx,
      others.map((item) => ({ item, replace: rule.text }))
    );
    if (!changes) return null;
    return option(
      id,
      jobs ? `Use ${toolsOf(jobs, side)}` : `Keep ${quote(rule.text, 40)}`,
      `Changes ${placesOf(others)} to say ${quote(rule.text, 60)}`,
      changes,
      suggested
    );
  };
  // Suggest the side more agents read; else the one written more often.
  const favoured =
    readA.length !== readB.length
      ? readA.length > readB.length
        ? 'a'
        : 'b'
      : first.length !== second.length
        ? first.length > second.length
          ? 'a'
          : 'b'
        : favouredSide(a, b);
  const options = [
    keep('keep-first', 'a', a, second, favoured === 'a'),
    keep('keep-second', 'b', b, first, favoured === 'b'),
  ].filter((o): o is FindingOption => o !== null);
  options.push(
    option(
      'both',
      'Keep both',
      'Both are right, in different places: change nothing.',
      NONE,
      !options.some((o) => o.suggested)
    )
  );
  const subject = jobs
    ? ` on ${listWords(jobs.map((j) => j.label))}`
    : topic
      ? ` about ${topic.toLowerCase()}`
      : '';
  const sideLine = (side: KnowledgeItem[], readers: AgentId[]): string =>
    sameReaders ? placesOf(side) : agentsLabel(readers);
  return {
    id: findingId(
      'conflict',
      all.map((i) => i.id)
    ),
    kind: 'conflict',
    repoId: all.map((i) => i.repoId).find((r) => r !== null) ?? null,
    short: jobs
      ? `${capital(sideLine(first, readA))}: ${toolsOf(jobs, 'a')}. ${capital(sideLine(second, readB))}: ${toolsOf(jobs, 'b')}`
      : all.length > 2
        ? `${all.length} rules disagree${subject}`
        : `Two rules disagree${subject}`,
    question: `${sameReaders ? 'Your rules disagree' : 'Your agents disagree'}${subject}: ${said('a')} or ${said('b')}?`,
    why: 'Told two different things, an agent picks one, and not always the same one.',
    evidence: all.map((item) => evidenceOf(item)),
    proof: jobs
      ? `${capital(toolsOf(jobs, 'a'))} in ${placesOf(first)}; ${toolsOf(jobs, 'b')} in ${placesOf(second)}.`
      : null,
    // Only a model's verdict names a thinker; local checks ran nothing.
    thinker: by === 'api-key' ? { by, calls: 1 } : null,
    options,
    status: 'open',
  };
}

/**
 * "Copilot is told jest, Claude Code and Cursor vitest": fewer readers
 * first. When the same agents read both, the files tell them apart:
 * "Claude memory says jest, CLAUDE.md vitest".
 */
function clashLine(
  a: KnowledgeItem,
  b: KnowledgeItem,
  jobs: NonNullable<ConflictPair['jobs']>
): string {
  const [first, firstSide, second, secondSide] =
    b.loadedBy.length <= a.loadedBy.length
      ? ([b, 'b', a, 'a'] as const)
      : ([a, 'a', b, 'b'] as const);
  const byAgent =
    first.loadedBy.length > 0 &&
    second.loadedBy.length > 0 &&
    agentsLabel(first.loadedBy) !== agentsLabel(second.loadedBy);
  if (!byAgent) {
    return `${capital(placeOf(first))} says ${toolsOf(jobs, firstSide)}, ${placeOf(second)} ${toolsOf(jobs, secondSide)}`;
  }
  const verb = first.loadedBy.length === 1 ? 'is told' : 'are told';
  return `${agentsLabel(first.loadedBy)} ${verb} ${toolsOf(jobs, firstSide)}, ${agentsLabel(second.loadedBy)} ${toolsOf(jobs, secondSide)}`;
}

// ===== share =====

/**
 * One finding per repo ("N rules some of your agents never see"), and one
 * for the machine-wide rules. The evidence is grouped by which agents miss
 * each rule, and each line's note names them.
 */
export function shareFindings(ctx: CheckContext): Finding[] {
  const agents = ctx.snapshot.agents;
  if (agents.length < 2) return [];
  // An agent reads a rule if it reads any copy of it, in any file.
  const readers = copyReaders(ctx);
  // A rule another one contradicts is settled first, then shared.
  const contested = contestedIds(ctx);
  const byRepo = new Map<
    string,
    {
      repoId: string | null;
      rules: { item: KnowledgeItem; missing: AgentId[] }[];
    }
  >();
  for (const item of ctx.snapshot.items) {
    // Rules files only: a memory note is something one agent wrote down
    // for itself, and a skill describes itself.
    if (
      item.source.kind === 'harbor' ||
      item.source.kind === 'skill' ||
      isMemory(item.source.kind)
    )
      continue;
    if (item.loadedBy.length === 0 || contested.has(item.id)) continue;
    const reads = readers.get(item.id) ?? new Set(item.loadedBy);
    // An agent that reads the file only in its folder still sees the rule
    // there: it is not one that "never sees it".
    const missing = agents.filter(
      (a) => !reads.has(a) && !(item.onlyInFolder ?? []).includes(a)
    );
    if (missing.length === 0) continue;
    const key = item.repoId ?? '';
    const group = byRepo.get(key) ?? { repoId: item.repoId, rules: [] };
    group.rules.push({ item, missing });
    byRepo.set(key, group);
  }

  return [...byRepo.values()]
    .sort((a, b) => b.rules.length - a.rules.length)
    .map(({ repoId, rules }) => {
      const n = rules.length;
      // Rules missed by the same agents sit together, the biggest group first.
      const sets = new Map<string, number>();
      for (const r of rules) {
        const k = r.missing.join(',');
        sets.set(k, (sets.get(k) ?? 0) + 1);
      }
      const ordered = [...rules].sort((x, y) => {
        const kx = x.missing.join(',');
        const ky = y.missing.join(',');
        return (
          (sets.get(ky) ?? 0) - (sets.get(kx) ?? 0) || kx.localeCompare(ky)
        );
      });
      const missed = agents.filter((a) =>
        rules.some((r) => r.missing.includes(a))
      );
      const items = ordered.map((r) => r.item);
      const missingOf = new Map(ordered.map((r) => [r.item.id, r.missing]));
      // Real files first (decided 2026-12-09): each rule goes into the file
      // each agent that misses it reads. Harbor only when Harbor cannot
      // write the files.
      const given = shareGive(
        ctx.snapshot,
        ctx.files,
        items,
        (i) => missingOf.get(i.id) ?? []
      );
      // The same words in two files (the global CLAUDE.md and Codex's
      // AGENTS.md) become one Harbor rule, not two.
      const harborOnly: Change[] = [];
      const sent = new Set<string>();
      for (const i of items) {
        const key = `${i.repoId ?? ''}\n${normalizeRule(i.text)}`;
        if (sent.has(key)) continue;
        sent.add(key);
        harborOnly.push(harborRule(i, i.repoId));
      }
      const sends = given?.changes ?? harborOnly;
      const them = n === 1 ? 'it' : 'them';
      return {
        id: findingId(
          'share',
          items.map((i) => i.id)
        ),
        kind: 'share' as const,
        repoId,
        short: `${n} ${n === 1 ? 'rule' : 'rules'} only some of your agents know`,
        // Name the rules and who has them: a heading that opened with
        // "They" left the reader guessing (first-time audit, 2026-12-07).
        question: shareQuestion(
          n,
          repoId,
          agents.filter((a) => !missed.includes(a)),
          missed
        ),
        why: "A rule in one agent's file or notes does not reach the others. Harbor can give a rule to every agent you use.",
        evidence: ordered.map((r) =>
          evidenceOf(r.item, {
            note: `${agentsLabel(r.missing)} never ${r.missing.length === 1 ? 'sees' : 'see'} it`,
          })
        ),
        proof: null,
        thinker: null,
        options: [
          option(
            'send',
            `Send ${them} to ${agentsLabel(missed)}`,
            given
              ? shareDetail(given, missed, them)
              : harborDetail(missed, them),
            sends,
            true
          ),
          // The same changes, narrowed by the decision's `itemIds` to the rules chosen.
          option(
            'pick',
            'Let me pick',
            'Choose which ones to send. Nothing changes until you do.',
            sends
          ),
          option('keep', 'Keep them where they are', 'Change nothing.', NONE),
        ],
        status: 'open' as const,
      };
    });
}

/** Harbor serves a rule on the prompts it fits, not on every one. */
function harborDetail(missed: readonly AgentId[], them: string): string {
  return `${agentsLabel(missed)} get ${them} from Harbor whenever a message needs ${them}. Your files stay as they are.`;
}

/**
 * "Adds them to AGENTS.md and GEMINI.md, which Codex and Gemini CLI read.
 * Cursor gets them from Harbor." Undo takes the lines out again.
 */
function shareDetail(
  given: ShareGive,
  missed: readonly AgentId[],
  them: string
): string {
  if (given.files.length === 0) return harborDetail(missed, them);
  const byFile = missed.filter((a) => !given.fromHarbor.includes(a));
  const files = andWords(given.files);
  const readers =
    byFile.length > 0
      ? `, which ${agentsLabel(byFile)} ${byFile.length === 1 ? 'reads' : 'read'}`
      : '';
  const harbor =
    given.fromHarbor.length > 0
      ? ` ${agentsLabel(given.fromHarbor)} ${given.fromHarbor.length === 1 ? 'keeps' : 'keep'} no such file, so ${given.fromHarbor.length === 1 ? 'it gets' : 'they get'} ${them} from Harbor.`
      : '';
  const moved =
    given.movedFrom.length > 0
      ? ` ${capital(them === 'it' ? 'it moves' : 'they move')} out of ${andWords(given.movedFrom)}, so no agent reads ${them} twice.`
      : '';
  return `Adds ${them} to ${files}${readers}.${moved}${harbor} Undo puts everything back.`;
}

/** "a", "a and b", "a, b and c". */
function andWords(words: readonly string[]): string {
  return words.length <= 1
    ? (words[0] ?? '')
    : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/**
 * "36 harbor rules reach only Claude Code and Cursor. Send them to Codex and
 * Copilot?", or "44 rules for all projects ..." for the files every project
 * reads.
 */
export function shareQuestion(
  n: number,
  repoId: string | null,
  readers: readonly AgentId[],
  missed: readonly AgentId[]
): string {
  const rules = `${n} ${repoId ? `${repoId} ` : ''}${n === 1 ? 'rule' : 'rules'}${repoId ? '' : ' for all projects'}`;
  const reach =
    readers.length > 0
      ? `${n === 1 ? 'reaches' : 'reach'} only ${agentsLabel(readers)}`
      : `${n === 1 ? "doesn't" : "don't"} reach every agent`;
  return `${rules} ${reach}. Send ${n === 1 ? 'it' : 'them'} to ${agentsLabel(missed)}?`;
}

// ===== cost =====

export function costFindings(ctx: CheckContext): Finding[] {
  // One card per file or folder: a global file read in every project (the
  // main CLAUDE.md, the skills folder) is one thing to fix, not one per
  // project. Its size is what every project loads: the smallest.
  const byPath = new Map<
    string,
    { part: ContextPart; repoIds: Set<string | null>; readers: Set<AgentId> }
  >();
  for (const cost of ctx.snapshot.context) {
    for (const part of cost.parts) {
      if (part.path === null || part.tokens === null) continue;
      const entry = byPath.get(part.path) ?? {
        part,
        repoIds: new Set<string | null>(),
        readers: new Set<AgentId>(),
      };
      if (part.tokens < (entry.part.tokens ?? Infinity)) entry.part = part;
      entry.repoIds.add(cost.repoId);
      entry.readers.add(cost.agent);
      byPath.set(part.path, entry);
    }
  }
  const findings: Finding[] = [];
  for (const [partPath, entry] of byPath) {
    const part = entry.part;
    if (part.tokens === null || part.tokens < COST_TOKENS) continue;
    const key = partPath;
    const repoId = entry.repoIds.size === 1 ? [...entry.repoIds][0]! : null;
    const readers = AGENT_IDS.filter((a) => entry.readers.has(a));
    // Claude's skill list has its own card when its use was measured.
    if (
      part.label === 'Skills list' &&
      readers.every((a) => a === 'claude') &&
      skillsCardShown(ctx)
    )
      continue;
    const inThisPart = ctx.snapshot.items.filter((i) => inPart(i, partPath));
    // Claude Code loads a memory folder's MEMORY.md, its first 200 lines,
    // before every message; the notes it lists are read only when needed.
    const index = `${partPath}/MEMORY.md`;
    const isMemoryPart =
      inThisPart.length > 0 && inThisPart.every((i) => isMemory(i.source.kind));
    const items = isMemoryPart
      ? inThisPart.filter(
          (i) =>
            i.source.path === index &&
            (i.source.line ?? 0) <= MEMORY_INDEX_LINES
        )
      : inThisPart;
    const measured = items.filter((i) => ctx.usage.has(i.id));
    const unused = measured.filter(
      (i) => (ctx.usage.get(i.id)?.last30 ?? 0) === 0
    );
    const options: FindingOption[] = [];
    const cut = isMemoryPart
      ? null
      : cutOption(ctx, partPath, part.tokens, repoId);
    if (cut) options.push(cut);
    options.push(
      option('keep', 'Leave it as it is', 'Change nothing.', NONE, !cut)
    );
    if (unused.length > 0) {
      const edits = fileEdits(
        ctx,
        unused.map((item) => ({ item, replace: null }))
      );
      if (edits) {
        options.push(
          option(
            'move-unused',
            `Move ${unused.length} unused ${unused.length === 1 ? 'rule' : 'rules'} to Harbor`,
            'Harbor gives each one only when a message needs it.',
            [...edits, ...unused.map((i) => harborRule(i, i.repoId))]
          )
        );
      }
    }
    const lines = isMemoryPart
      ? indexLines(ctx, index)
      : lineCount(ctx, partPath);
    // Nothing Harbor can show in it: no card. A memory part's size is
    // already its MEMORY.md alone, so it stands without the index text.
    if (lines === 0) continue;
    if (lines === null && items.length === 0 && !isMemoryPart) continue;
    const unit =
      items[0]?.source.kind === 'skill'
        ? 'skills'
        : isMemoryPart
          ? 'notes listed'
          : 'rules';
    // A memory index's links are not scanned as rules, so without its text
    // there is no honest count: say only how long it is.
    const size =
      lines !== null
        ? `${lines} lines, `
        : isMemoryPart
          ? ''
          : `${items.length} ${unit}, `;
    findings.push({
      id: findingId('cost', [key]),
      kind: 'cost',
      repoId,
      short: /^Notes /.test(partLabel(part.label))
        ? `The ${inSentence(partLabel(part.label))} are ${pagesFor(part.tokens)} long`
        : `${partLabel(part.label)} ${/^Skills /.test(partLabel(part.label)) ? 'are' : 'is'} ${pagesFor(part.tokens)} long`,
      question: `${agentsLabel(readers)} ${readers.length === 1 ? 'reads' : 'read'} all of it before every message you send. Does it all need to be there?`,
      why: 'The longer it is, the more likely the rules that matter get skipped.',
      evidence: [
        {
          // No past-chats count: the snapshot counts chats per agent for
          // the whole Mac, not per project.
          text: capital(`${size}${pagesFor(part.tokens)}`),
          path: isMemoryPart ? index : partPath,
          line: null,
          loadedBy: readers,
        },
      ],
      // Use is claimed only for rules Harbor measured; rules in files are not.
      proof:
        measured.length > 0
          ? `${measured.length - unused.length} of the ${measured.length} rules Harbor can count were used in the last 30 days.`
          : null,
      thinker: null,
      options,
      status: 'open',
    });
  }
  return findings;
}

/** A rules file past this many tokens (2 pages) is offered the cut. */
const CUT_FROM_TOKENS = 2000;
/** What the cut aims at: under a page. */
const CUT_TO_TOKENS = 1000;

/**
 * "Cut it to under 1 page": one edit to the rules file that keeps what every
 * message needs and moves the rest to Harbor, one rule per bullet or
 * paragraph. Null when the file is not a rules file Harbor has the text of,
 * is not past 2 pages, or has nothing to move.
 */
function cutOption(
  ctx: CheckContext,
  path: string,
  tokens: number,
  repoId: string | null
): FindingOption | null {
  if (tokens <= CUT_FROM_TOKENS) return null;
  const before = ctx.files.get(path);
  if (before === undefined || before.length === 0) return null;
  const { after, moved } = cutRulesFile(before);
  if (moved.length === 0 || after === before) return null;
  // Scaled from the scanner's own count, by how much text is left.
  const left = Math.round((tokens * after.length) / before.length);
  const name = fileName(path);
  const rules = `${moved.length} ${moved.length === 1 ? 'rule moves' : 'rules move'}`;
  return option(
    'cut',
    left < CUT_TO_TOKENS
      ? 'Cut it to under 1 page'
      : `Cut it to ${pagesFor(left)}`,
    `About ${(left / 1000).toFixed(1)} pages left in ${name}, ${rules} to Harbor. Harbor hands each one over only when a task needs it.`,
    [
      { type: 'file-edit', path, before, after },
      ...moved.map((text): Change => ({ type: 'harbor-rule', text, repoId })),
    ],
    true
  );
}

/** How much of MEMORY.md Claude Code loads before every message. */
const MEMORY_INDEX_LINES = 200;

/** Lines of a MEMORY.md that are loaded, at most 200; null when no text was sent. */
function indexLines(ctx: CheckContext, index: string): number | null {
  const text = ctx.files.get(index);
  if (text === undefined) return null;
  return Math.min(
    MEMORY_INDEX_LINES,
    text.replace(/\n$/, '').split('\n').length
  );
}

/** Lines in the file, or in every file under the folder; null when no text was sent. */
function lineCount(ctx: CheckContext, path: string): number | null {
  let total = 0;
  let found = false;
  for (const [filePath, text] of ctx.files) {
    if (filePath !== path && !filePath.startsWith(`${path}/`)) continue;
    found = true;
    total += text.replace(/\n$/, '').split('\n').length;
  }
  return found ? total : null;
}

// ===== skills =====

/** The smallest saving worth saying in pages: under it, `pagesFor` says nothing true. */
const SKILL_SAVING_TOKENS = 500;

/**
 * The fewest tokens turning `out` off is sure to save in one project's skill
 * list. The rows' `tokens` are as Claude Code fitted them into `budget`
 * (a row that lost its description holds its name only), so their sum is
 * the list today. Once the list is under the budget, the room freed may go
 * back to descriptions Claude Code had dropped, so only what falls below the
 * budget counts as saved.
 */
function listSaving(
  rows: readonly SkillUse[],
  out: ReadonlySet<SkillUse>,
  budget: number
): number {
  const before = rows.reduce((sum, r) => sum + r.tokens, 0);
  const after = rows
    .filter((r) => !out.has(r))
    .reduce((sum, r) => sum + r.tokens, 0);
  if (before <= budget) return before - after;
  return Math.max(0, before - Math.max(after, budget));
}

/**
 * The saving the card may claim: the smallest over the projects whose list
 * holds a skill it turns off (each project lists the built-in and your own
 * skills, plus its own), so it is true in every one of them.
 */
function skillsSaving(
  ctx: CheckContext,
  listed: readonly SkillUse[],
  out: ReadonlySet<SkillUse>,
  budget: number
): number {
  const savings = ctx.snapshot.repos
    .map((repo) =>
      listed.filter((s) => s.repoId === null || s.repoId === repo.id)
    )
    .filter((rows) => rows.some((r) => out.has(r)))
    .map((rows) => listSaving(rows, out, budget));
  return savings.length > 0 ? Math.min(...savings) : 0;
}

/**
 * Claude Code skills nobody used in 30 days, one card for the Mac. Only
 * user and project skills: Claude Code ignores a person's `skillOverrides`
 * for a plugin skill (checked in a scratch home with every key form), so
 * Harbor never offers what it cannot do. A skill whose use was not measured
 * is never called unused.
 */
export function skillsFindings(ctx: CheckContext): Finding[] {
  const listed = (ctx.snapshot.skills ?? []).filter(
    (s) => s.agent === 'claude' && s.override !== 'off'
  );
  const own = listed.filter(
    (s) =>
      (s.source === 'user' || s.source === 'project') &&
      s.uses30 !== null &&
      settingsFileOf(s) !== null
  );
  const unused = own.filter(
    (s) => s.uses30 === 0 && (s.override ?? 'on') === 'on'
  );
  if (unused.length === 0) return [];
  const n = unused.length;
  const them = n === 1 ? 'it' : 'them';
  const set = (value: 'off' | 'name-only'): Change[] =>
    unused.map((s) => ({
      type: 'skill-setting',
      path: settingsFileOf(s)!,
      skill: s.name,
      value,
      before: s.override ?? null,
    }));
  const budget = ctx.snapshot.skillListBudget;
  const out = new Set(unused);
  const saving =
    budget === undefined ? 0 : skillsSaving(ctx, listed, out, budget);
  const repoName = new Map(ctx.snapshot.repos.map((r) => [r.id, r.name]));
  return [
    {
      id: findingId('cost', ['skills', ...unused.map((s) => s.path)]),
      kind: 'cost',
      repoId: null,
      short: `${n} ${n === 1 ? 'skill' : 'skills'} not used in 30 days`,
      // Lead with the finding, the unused ones by name: "You used 27 of
      // your 28" read as praise above a "Turn it off" button (2026-12-12).
      question: `${n} of your ${own.length} skills went unused in 30 days: ${namesSaid(unused.map((s) => s.name))}. Turn ${them} off?`,
      why:
        saving >= SKILL_SAVING_TOKENS
          ? `Claude Code lists every skill before every message. Turning ${n === 1 ? 'this one' : `these ${n}`} off saves ${pagesFor(saving)} there.`
          : 'Claude Code has room to describe only some of your skills, so it drops the ones you use least.',
      evidence: unused.map((s) => ({
        text: s.name,
        path: s.path,
        line: null,
        loadedBy: ['claude'],
        // Where the skill applies: its project, or every project for your own.
        note:
          s.source === 'project' && s.repoId !== null
            ? (repoName.get(s.repoId) ?? s.repoId)
            : 'All projects',
      })),
      proof: 'None of them was used in the last 30 days.',
      thinker: null,
      options: [
        option(
          'off',
          n === 1 ? `Turn off ${unused[0]!.name}` : `Turn off ${n} skills`,
          `Claude Code stops listing ${them}, and /name no longer runs ${them}. Undo turns ${them} back on.`,
          set('off'),
          true
        ),
        option(
          'name-only',
          n === 1 ? 'Keep only its name' : 'Keep only their names',
          `Claude Code lists ${n === 1 ? 'its name' : 'their names'} without the description, so it can still pick ${them} when a message needs ${them}.`,
          set('name-only')
        ),
        option('keep', 'Leave them on', 'Change nothing.', NONE),
      ],
      status: 'open',
    },
  ];
}

/** Whether the skills card stands in for the cost card on Claude's skills folder. */
function skillsCardShown(ctx: CheckContext): boolean {
  return skillsFindings(ctx).length > 0;
}

// ===== plugins =====

/**
 * Uses per session below which a plugin is sent far more often than it is
 * used: context-tax's `RARELY_CALLED` (src/ledger/index.ts there). One in
 * ten is the line between "handy now and then" and "paid for on every turn
 * of every session to be used in one".
 */
export const PLUGIN_RARELY_USED = 0.1;
/**
 * Under this many tokens a turn, a plugin is not offered: losing something
 * you do use now and then is a real cost, and a few hundred tokens do not
 * pay for it. context-tax's `RARE_FLOOR`.
 */
export const PLUGIN_FLOOR_TOKENS = 500;
/** Too few sessions to judge how often a plugin is used. */
export const PLUGIN_MIN_SESSIONS = 10;

/**
 * The Claude Code settings file that turns a plugin on everywhere, from
 * where its skills are installed (`<home>/.claude/plugins/...`); null when
 * the path does not say.
 */
function userSettingsOf(rows: readonly SkillUse[]): string | null {
  for (const row of rows) {
    const at = row.path.indexOf('/.claude/plugins/');
    if (at > 0) return `${row.path.slice(0, at)}/.claude/settings.json`;
  }
  return null;
}

/**
 * A part of a whole in plain words: "about 1 in 7", "about half", "under 1%".
 * Never a big number (decided 2026-12-07, after a card that said millions of tokens).
 */
export function shareSaid(part: number, whole: number): string {
  if (whole <= 0 || part <= 0) return 'none';
  const share = part / whole;
  if (share >= 0.9) return 'almost all';
  if (share >= 0.4) return 'about half';
  if (share < 0.01) return 'under 1%';
  const oneIn = Math.round(1 / share);
  return oneIn <= 20
    ? `about 1 in ${oneIn}`
    : `about ${Math.round(share * 100)}%`;
}

/** "once", "twice", "5 times". */
function timesSaid(count: number): string {
  if (count === 1) return 'once';
  if (count === 2) return 'twice';
  return `${count.toLocaleString('en-US')} times`;
}

/**
 * The plugin's name as a person knows it: "posthog", with its marketplace
 * only when two plugins on this Mac share the name.
 */
function pluginShown(plugin: string, all: readonly string[]): string {
  const name = plugin.split('@')[0] || plugin;
  const twins = new Set(all.filter((p) => (p.split('@')[0] || p) === name));
  return twins.size > 1 ? plugin : name;
}

/**
 * Plugins whose skills Claude Code lists before every message and that were
 * hardly used, the context-tax way: what the plugin's skill list costs on
 * every turn, times the turns taken, against its uses. One card per plugin,
 * the costliest first, offering to turn it off in Claude Code's own
 * `enabledPlugins` setting. A plugin whose use was not measured is never
 * offered.
 */
export function pluginFindings(ctx: CheckContext): Finding[] {
  const { snapshot } = ctx;
  const sources = (snapshot.skillSources ?? []).filter(
    (s): s is typeof s & { plugin: string } =>
      s.source === 'plugin' && s.plugin !== null
  );
  const names = sources.map((s) => s.plugin);
  const repos = new Map(snapshot.repos.map((r) => [r.id, r]));
  const findings: { finding: Finding; harm: number }[] = [];
  for (const source of sources) {
    const uses = source.uses30;
    if (uses === null || source.tokensPerTurn < PLUGIN_FLOOR_TOKENS) continue;
    // Chats where a person worked (Harbor's own runs in temp folders left out);
    // an older CLI sends none, so the session counts stand in.
    const sessions =
      source.chats30 ??
      (source.repoId === null
        ? (snapshot.sessions.byAgent.claude ?? 0)
        : (snapshot.sessions.byRepo?.[source.repoId]?.claude ?? 0));
    if (sessions < PLUGIN_MIN_SESSIONS) continue;
    if (uses / sessions >= PLUGIN_RARELY_USED) continue;
    const rows = (snapshot.skills ?? []).filter(
      (s) =>
        s.agent === 'claude' &&
        s.plugin === source.plugin &&
        s.repoId === source.repoId
    );
    const repo = source.repoId === null ? undefined : repos.get(source.repoId);
    const path =
      source.repoId === null
        ? userSettingsOf(rows)
        : repo
          ? `${repo.path}/.claude/settings.local.json`
          : null;
    if (path === null) continue;
    const name = pluginShown(source.plugin, names);
    const n = source.skills;
    const skillsWord = `${n.toLocaleString('en-US')} ${n === 1 ? 'skill' : 'skills'}`;
    const where = repo ? ` in ${repo.name}` : '';
    const usedLine =
      uses === 0
        ? `You did not use ${n === 1 ? 'it' : 'any of its skills'} in 30 days.`
        : uses === 1 && n > 1
          ? 'You used one of its skills once in 30 days.'
          : `You used ${n === 1 ? 'it' : 'its skills'} ${timesSaid(uses)} in 30 days.`;
    const usedIn = (sessions: number): string =>
      `${uses === 0 ? 'not used' : `used ${timesSaid(uses)}`} in ${sessions.toLocaleString('en-US')}`;
    const size = pagesFor(source.tokensPerTurn);
    // Its share of what Claude Code reads before every message: the Tools page's total.
    const share =
      source.readTokens !== undefined && source.readTokens > 0
        ? `, ${shareSaid(source.tokensPerTurn, source.readTokens)} of what Claude reads before you type`
        : '';
    findings.push({
      // Ordered by what it is paid for over the window; shown only per message.
      harm: source.tokensPerTurn * source.turns30,
      finding: {
        id: findingId('plugin-unused', [source.plugin, source.repoId ?? '']),
        kind: 'plugin-unused',
        repoId: source.repoId,
        short:
          uses === 0
            ? `The ${name} plugin's ${skillsWord} were not used in 30 days`
            : `The ${name} plugin's ${skillsWord} were used ${timesSaid(uses)} in 30 days`,
        question: `The ${name} plugin adds ${size} to every message${where}${share}. ${usedLine}`,
        why:
          `Claude Code lists the plugin's ${skillsWord} before every message, whether or not you use them. ` +
          'Turning the plugin off also turns off what else it adds, such as its commands and tools.',
        evidence: [
          {
            text: source.plugin,
            path,
            line: null,
            loadedBy: ['claude'],
            note: `${skillsWord}, ${usedIn(sessions)} chats`,
          },
        ],
        proof: `${capital(usedIn(sessions))} Claude Code chats in the last 30 days.`,
        thinker: null,
        options: [
          option(
            'off',
            `Turn off ${name}`,
            `Claude Code stops loading the ${name} plugin${where}. Undo turns it back on.`,
            [
              {
                type: 'plugin-setting',
                path,
                plugin: source.plugin,
                value: false,
                // Turned on everywhere in this very file; a project's plugin is
                // turned on in its shared settings.json, so its local file has none.
                before: source.repoId === null ? true : null,
              },
            ],
            true
          ),
          option('keep', 'Keep it', 'Change nothing.', NONE),
        ],
        status: 'open',
      },
    });
  }
  return findings.sort((a, b) => b.harm - a.harm).map(({ finding }) => finding);
}

// ===== unused =====

export function unusedFindings(ctx: CheckContext): Finding[] {
  const cutoff = Date.parse(ctx.snapshot.takenAt) - UNUSED_DAYS * 86_400_000;
  const findings: Finding[] = [];
  for (const item of ctx.snapshot.items) {
    const usage = ctx.usage.get(item.id);
    if (!usage || usage.last60 > 0) continue;
    if (item.writtenAt !== null && Date.parse(item.writtenAt) > cutoff)
      continue;
    // A Harbor rule is retired in Harbor; the contract has no change for that yet.
    const retire = fileEdits(ctx, [{ item, replace: null }]);
    if (!retire) continue;
    findings.push({
      id: findingId('unused', [item.id]),
      kind: 'unused',
      repoId: item.repoId,
      short: `${quote(item.text, 40)} not used in ${UNUSED_DAYS} days`,
      question: `None of your agents used this rule in ${UNUSED_DAYS} days. Remove it?`,
      why: 'A rule nobody uses is still read before every message.',
      evidence: [evidenceOf(item)],
      proof: `Used 0 times in the last ${UNUSED_DAYS} days.`,
      thinker: null,
      options: [
        option(
          'retire',
          'Remove it',
          `Takes it out of ${fileOf(item)}.`,
          retire,
          true
        ),
        option('keep', 'Keep it', 'Change nothing.', NONE),
      ],
      status: 'open',
    });
  }
  return findings;
}
