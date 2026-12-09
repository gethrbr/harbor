// The repo's own agent-rules files (`CLAUDE.md`, `AGENTS.md`), read once by
// `harbor init` and sent to review as proposals, never live rules: nothing
// reaches an agent until a person approves it.
//
// Committed files only, as committed. `git ls-files` decides which, and the text
// sent is the file at `HEAD`, so an untracked file or an uncommitted edit never
// leaves the machine. A symlink or `@` import pointing at another rules file is
// resolved to that file before the cap, so one file is not sent under two names.
//
// The path rule copies the backend's `isAgentRulesPath`
// (`services/sources/distill/repo-doc.ts`), which checks every path again, so a
// drift here can only send less. This copy is case-sensitive on purpose.

import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';

import { AGENTS_MD_LINE } from './legacy-repo-files.js';
import { POINTER_LINE } from './retire-sync.js';

/**
 * The closed list of agent-rules filenames, as the backend spells it.
 *
 * Case-sensitive, where the backend's copy has the `i` flag: an agent reads
 * `AGENTS.md` and `CLAUDE.md` by exact name, and `docs/agents.md` is a page
 * about agents, not rules.
 */
const AGENT_RULES_PATH = new RegExp(
  [
    String.raw`(?:^|/)(?:CLAUDE\.md|AGENTS\.md|\.cursorrules)$`,
    String.raw`(?:^|/)\.cursor/rules/.+\.mdc$`,
    String.raw`(?:^|/)\.github/copilot-instructions\.md$`,
  ].join('|')
);

/** Vendored and generated trees, as the backend spells them. */
export const EXCLUDED_PATH =
  /(?:^|\/)(?:node_modules|dist|build|out|coverage|vendor|third_party|\.git|\.github\/(?:workflows|ISSUE_TEMPLATE|PULL_REQUEST_TEMPLATE)|\.gitlab\/(?:issue_templates|merge_request_templates))(?:\/|$)/i;

/** At most this many files a run; the server enforces the same number. */
export const MAX_RULES_FILES = 10;

/** The reason a file past {@link MAX_RULES_FILES} was left for the next run. */
export const OVER_CAP = `more than ${MAX_RULES_FILES} rules files`;

/** The reason a file this binding has already sent is not sent again. */
export const SENT_BEFORE = 'sent to review before';

/** A file past this is a document, not a rules file, and is not sent. */
export const MAX_RULES_FILE_BYTES = 64 * 1024;

/** The heading of the `AGENTS.md` Harbor creates when a repo had none. */
const HARBOR_NEW_FILE_HEADING = '# Agent instructions';

export interface RulesFile {
  /** Relative to the repo root, `/`-separated, as `git ls-files` prints it. */
  readonly path: string;
  readonly content: string;
}

export interface FoundRulesFiles {
  readonly files: readonly RulesFile[];
  /** Tracked rules files left behind, each with the reason. */
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
}

export interface FindRulesOptions {
  /**
   * Paths this repo's binding has already sent. They are left out with
   * {@link SENT_BEFORE} before the cap, so a repo with more than ten rules files
   * reaches the next ten on the next run, and they still count as sent for a
   * link or an `@` import that names them.
   */
  readonly sentBefore?: ReadonlySet<string>;
}

export function isRulesPath(path: string): boolean {
  return !EXCLUDED_PATH.test(path) && AGENT_RULES_PATH.test(path);
}

/** One of the lines Harbor itself writes into a repo's agent files (see below). */
export function isHarborLine(line: string): boolean {
  const text = line.trim().replace(/^[-*]\s+/, '');
  return text === POINTER_LINE || text === AGENTS_MD_LINE;
}

/**
 * The file with Harbor's own lines taken out.
 *
 * The retired `harbor sync` appended a documents pointer to a bound repo's agent
 * files (a checkout not yet cleaned up still has it), and
 * `harbor init --repo` appends the tool line to `AGENTS.md`. Both are ours, and
 * a proposal that says "read `.claude/docs/`" would be Harbor proposing its own
 * install as a rule. A file that held nothing else comes back empty.
 */
export function withoutHarborLines(content: string): string {
  const kept = content.split('\n').filter((line) => !isHarborLine(line));
  const text = kept.join('\n').trim();
  return text === HARBOR_NEW_FILE_HEADING ? '' : text;
}

const GIT_OPTIONS = {
  stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'],
  timeout: 5000,
  maxBuffer: 64 * 1024 * 1024,
};

function gitPaths(root: string, args: readonly string[]): string[] {
  try {
    const out = execFileSync('git', ['-C', root, ...args], { ...GIT_OPTIONS, encoding: 'utf8' });
    return out.split('\0').filter((p) => p !== '');
  } catch {
    return [];
  }
}

/** Tracked paths, relative to `root`: what the repo keeps, staged or committed. */
function trackedFiles(root: string): string[] {
  return gitPaths(root, ['ls-files', '-z']);
}

/**
 * Paths in `HEAD`, relative to `root` as `ls-files` prints them. Empty in a repo
 * with no commit yet.
 */
export function committedFiles(root: string): Set<string> {
  return new Set(gitPaths(root, ['ls-tree', '-r', '--name-only', '-z', 'HEAD']));
}

/** The file's bytes at `HEAD`. `./` makes the path relative to `root`, as listed. */
export function committedBytes(root: string, path: string): Buffer {
  return execFileSync('git', ['-C', root, 'cat-file', 'blob', `HEAD:./${path}`], GIT_OPTIONS);
}

/** `git ls-files -s` mode of a symlink. */
const LINK_MODE = '120000';

/** Links followed before a chain is called a loop. */
const MAX_LINK_HOPS = 8;

/** A Claude Code import line: `@AGENTS.md`, `@docs/rules.md`. */
const IMPORT_LINE = /^@(\S+)$/;

/** A markdown heading line, which an import-only file may also hold. */
const HEADING_LINE = /^#{1,6}(?:\s|$)/;

interface CommittedEntry {
  readonly mode: string;
  readonly oid: string;
}

/**
 * `HEAD`'s files with their mode and blob id.
 *
 * Never `ls-tree -l`: the size column reads every blob, and in a partial
 * clone (`--filter=blob:none`) that fetches the whole repo one blob at a time.
 */
function committedEntries(root: string): Map<string, CommittedEntry> {
  const entries = new Map<string, CommittedEntry>();
  for (const line of gitPaths(root, ['ls-tree', '-r', '-z', 'HEAD'])) {
    const tab = line.indexOf('\t');
    const [mode, , oid] = line.slice(0, tab).split(' ');
    if (mode !== undefined && oid !== undefined) entries.set(line.slice(tab + 1), { mode, oid });
  }
  return entries;
}

/**
 * Blobs by id from one `git cat-file`: `--batch-check` gives `[oid, size]` and
 * no content, `--batch` the content too. A blob git cannot read is absent.
 */
function catFile(root: string, oids: readonly string[], check: boolean): Map<string, Buffer | number> {
  const found = new Map<string, Buffer | number>();
  if (oids.length === 0) return found;
  let raw: Buffer;
  try {
    raw = execFileSync('git', ['-C', root, 'cat-file', check ? '--batch-check' : '--batch'], {
      ...GIT_OPTIONS,
      stdio: ['pipe', 'pipe', 'ignore'],
      input: `${[...new Set(oids)].join('\n')}\n`,
    });
  } catch {
    return found;
  }
  let at = 0;
  while (at < raw.length) {
    const eol = raw.indexOf(0x0a, at);
    if (eol === -1) break;
    const [oid, type, sizeText] = raw.subarray(at, eol).toString('utf8').split(' ');
    at = eol + 1;
    if (oid === undefined || type === 'missing' || sizeText === undefined) continue;
    const size = Number(sizeText);
    if (check) {
      found.set(oid, size);
      continue;
    }
    found.set(oid, raw.subarray(at, at + size));
    at += size + 1;
  }
  return found;
}

function readBlobs(root: string, oids: readonly string[]): Map<string, Buffer> {
  return catFile(root, oids, false) as Map<string, Buffer>;
}

function blobSizes(root: string, oids: readonly string[]): Map<string, number> {
  return catFile(root, oids, true) as Map<string, number>;
}

/**
 * The committed file `path` reads: itself, or the file its symlink names,
 * followed inside the repo. A link out of the repo, to a path `HEAD` does not
 * hold as a file, or in a loop, is a reason instead.
 */
function resolveLink(
  root: string,
  path: string,
  entries: ReadonlyMap<string, CommittedEntry>,
  linkTexts: ReadonlyMap<string, Buffer>
): { readonly source: string } | { readonly reason: string } {
  let at = path;
  for (let hop = 0; hop <= MAX_LINK_HOPS; hop += 1) {
    const entry = entries.get(at);
    if (entry === undefined) return { reason: `links to ${at}, which is not a committed file` };
    if (entry.mode !== LINK_MODE) return { source: at };
    const text = (linkTexts.get(entry.oid) ?? readBlobs(root, [entry.oid]).get(entry.oid))
      ?.toString('utf8')
      .trim();
    if (text === undefined) return { reason: 'unreadable' };
    const next = posix.normalize(posix.join(posix.dirname(at), text));
    if (posix.isAbsolute(text) || next === '..' || next.startsWith('../')) {
      return { reason: 'links outside the repo' };
    }
    at = next;
  }
  return { reason: 'links in a loop' };
}

/**
 * A `CLAUDE.md` or `AGENTS.md` beside a `SKILL.md` is part of a skill, guidance
 * an agent loads when the skill applies, not the repo's rules. Vendored skills
 * carry one (`.opencode/skill/vercel-react-best-practices/AGENTS.md`, 59 KB,
 * took two of a repo's ten slots as two copies).
 */
function isSkillFile(path: string, tracked: ReadonlySet<string>): boolean {
  const name = posix.basename(path);
  if (name !== 'CLAUDE.md' && name !== 'AGENTS.md') return false;
  const dir = posix.dirname(path);
  return tracked.has(dir === '.' ? 'SKILL.md' : `${dir}/SKILL.md`);
}

/** The lines that are not blank or a heading, when each is an `@path` import. */
function importLines(content: string): string[] | null {
  const lines = content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !HEADING_LINE.test(line));
  return lines.length > 0 && lines.every((line) => IMPORT_LINE.test(line)) ? lines : null;
}

/**
 * The paths a file imports, when importing is all it does: every line that is
 * not blank or a heading is a Claude Code `@path` import, read from the file's
 * own directory. `null` for any other file, and for an import this cannot
 * place in the repo (`@~/...`, `@/...`).
 */
function importsOnly(path: string, content: string): string[] | null {
  const lines = importLines(content);
  if (lines === null) return null;
  const targets: string[] = [];
  for (const line of lines) {
    const target = IMPORT_LINE.exec(line)?.[1];
    if (target === undefined || target.startsWith('~') || posix.isAbsolute(target)) return null;
    const resolved = posix.normalize(posix.join(posix.dirname(path), target));
    if (resolved === '..' || resolved.startsWith('../')) return null;
    targets.push(resolved);
  }
  return targets;
}

function byDepthThenPath(a: string, b: string): number {
  return a.split('/').length - b.split('/').length || a.localeCompare(b);
}

/**
 * The repo's committed agent-rules files, as committed, root first, then by
 * path, each file the agent reads sent once. Never throws: a file that is
 * staged but not committed, or that git cannot read, is skipped with its
 * reason, and a directory git cannot read yields nothing.
 *
 * In order, before the cap: a link is read as the file it names; a skill's
 * file is left out; the same bytes at two paths go once, under the real file's
 * path rather than a link's; a file that only imports files already going is
 * left out. Then what this binding already sent, then {@link MAX_RULES_FILES}.
 */
export function findRulesFiles(root: string, options: FindRulesOptions = {}): FoundRulesFiles {
  const tracked = trackedFiles(root);
  const paths = tracked.filter(isRulesPath).sort(byDepthThenPath);
  if (paths.length === 0) return { files: [], skipped: [] };
  const trackedSet = new Set(tracked);
  const entries = committedEntries(root);
  const skipped: { path: string; reason: string }[] = [];

  const linkOids = paths.flatMap((path) => {
    const entry = entries.get(path);
    return entry?.mode === LINK_MODE ? [entry.oid] : [];
  });
  const linkTexts = readBlobs(root, linkOids);
  const sources: { path: string; source: string; oid: string }[] = [];
  for (const path of paths) {
    if (!entries.has(path)) {
      skipped.push({ path, reason: 'not committed yet' });
      continue;
    }
    if (isSkillFile(path, trackedSet)) {
      skipped.push({ path, reason: 'part of a skill, not the repo rules' });
      continue;
    }
    const resolved = resolveLink(root, path, entries, linkTexts);
    if ('reason' in resolved) {
      skipped.push({ path, reason: resolved.reason });
      continue;
    }
    sources.push({ path, source: resolved.source, oid: entries.get(resolved.source)!.oid });
  }

  const sizes = blobSizes(root, sources.map((s) => s.oid));
  const blobs = readBlobs(
    root,
    sources.map((s) => s.oid).filter((oid) => (sizes.get(oid) ?? 0) <= MAX_RULES_FILE_BYTES)
  );
  // One path per blob: the first real file that holds it, else the first link.
  // Not for a file of `@` imports: `@AGENTS.md` in two folders names two files.
  const sameAs = (oid: string, path: string): string => {
    const bytes = blobs.get(oid);
    return bytes !== undefined && importLines(bytes.toString('utf8')) !== null ? `${oid}:${path}` : oid;
  };
  const keeperOf = new Map<string, string>();
  for (const { path, source, oid } of sources) {
    const key = sameAs(oid, path);
    if (path === source && !keeperOf.has(key)) keeperOf.set(key, path);
  }
  for (const { path, oid } of sources) {
    const key = sameAs(oid, path);
    if (!keeperOf.has(key)) keeperOf.set(key, path);
  }

  const candidates: RulesFile[] = [];
  /** Every path that reads a candidate's bytes, to the candidate's path. */
  const readsAs = new Map<string, string>();
  for (const { path, source, oid } of sources) {
    const keeper = keeperOf.get(sameAs(oid, path))!;
    readsAs.set(path, keeper);
    readsAs.set(source, keeper);
    if (keeper !== path) {
      skipped.push({ path, reason: `same file as ${keeper}` });
      continue;
    }
    const size = sizes.get(oid);
    const bytes = blobs.get(oid);
    if (size !== undefined && size > MAX_RULES_FILE_BYTES) {
      skipped.push({ path, reason: `larger than ${MAX_RULES_FILE_BYTES / 1024} KB` });
      continue;
    }
    if (bytes === undefined) {
      skipped.push({ path, reason: 'unreadable' });
      continue;
    }
    const content = withoutHarborLines(bytes.toString('utf8'));
    if (content === '') {
      skipped.push({ path, reason: 'nothing but Harbor lines' });
      continue;
    }
    candidates.push({ path, content });
  }

  // A file that only imports others is left out when each one it names goes.
  const imports = new Map(candidates.map((c) => [c.path, importsOnly(c.path, c.content)]));
  const substantive = new Set(candidates.filter((c) => imports.get(c.path) === null).map((c) => c.path));
  const sentBefore = options.sentBefore ?? new Set<string>();
  const files: RulesFile[] = [];
  for (const file of candidates) {
    const targets = imports.get(file.path) ?? null;
    if (targets !== null && targets.every((t) => substantive.has(readsAs.get(t) ?? ''))) {
      skipped.push({ path: file.path, reason: `points to ${targets.join(', ')}` });
      continue;
    }
    if (sentBefore.has(file.path)) {
      skipped.push({ path: file.path, reason: SENT_BEFORE });
      continue;
    }
    if (files.length >= MAX_RULES_FILES) {
      skipped.push({ path: file.path, reason: OVER_CAP });
      continue;
    }
    files.push(file);
  }
  const order = new Map(paths.map((path, at) => [path, at]));
  skipped.sort((a, b) => order.get(a.path)! - order.get(b.path)!);
  return { files, skipped };
}
