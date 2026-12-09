// What a repo's own files say, and the rules that no longer match it.
//
// Two checks, both read off the working tree: a rule that names a Node version
// the repo's `.nvmrc` (or `package.json` "engines") contradicts, and a rule that
// names a path the repo no longer has.
//
// Only the repo's own rules files are checked (CLAUDE.md, AGENTS.md, Cursor,
// Copilot, Gemini and Windsurf rules): a memory note or a skill often names
// another repo's paths or a plan doc, and records a fact about another Node
// version ("safeFetch fails on Node 26") rather than asking for it. A path counts only when it is in
// backticks, has a `/` between two names, and has a file extension or ends in
// `/`. It counts only when the folder it sits in exists in the repo: a rule that
// names `src/old.ts` where `src/` is there says something about this repo, while
// `agents/example.yaml` with no `agents/` is an example or another repo's path,
// and a branch name like `feat/new-login/` is never called missing.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';

import type { KnowledgeItem, KnowledgeRepo, RepoFacts, SourceKind } from './contract.js';
import { REPO_RULES_KINDS } from './loads.js';

/** The repo's own rules files: the only items the path check reads. */
const RULES_FILES: ReadonlySet<SourceKind> = new Set(REPO_RULES_KINDS);

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** `v24.1.0` and `24` are 24; `lts/*` and `node` name no version. */
function majorOf(text: string | null): number | null {
  const match = text === null ? null : /(\d{1,3})/.exec(text);
  return match?.[1] === undefined ? null : Number(match[1]);
}

/** Folders whose files are made by a build or an install, so a missing one proves nothing. */
const GENERATED = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.turbo', 'tmp', 'target', 'vendor']);

const CODE_SPAN = /`([^`\n]+)`/g;
const EXTENSION = /\.[A-Za-z][A-Za-z0-9]{0,5}$/;

/**
 * The relative paths a rule names, as written. `bases` are the folders a path may
 * be relative to: the repo root, and the folder of the file the rule is in.
 */
export function namedPaths(text: string, bases: readonly string[]): string[] {
  const out = new Set<string>();
  const consider = (raw: string): void => {
    const trimmed = raw.trim();
    const folder = trimmed.endsWith('/');
    const path = trimmed.replace(/^\.\//, '').replace(/\/$/, '');
    if (path === '' || /\s|[*?{}<>$]|:\/\//.test(path) || path.startsWith('/') || path.startsWith('~') || path.startsWith('..')) return;
    if (!path.includes('/')) return;
    const first = path.split('/')[0] ?? '';
    if (GENERATED.has(first) || first.startsWith('-') || first === '') return;
    const hasExtension = EXTENSION.test(path);
    if (!hasExtension && !folder) return;
    const parent = posix.dirname(path);
    if (!bases.some((base) => existsSync(join(base, parent)))) return;
    out.add(path);
  };
  for (const match of text.matchAll(CODE_SPAN)) consider(match[1] ?? '');
  return [...out];
}

const NODE_VERSION = /\bnode(?:\.?js)?\s*(?:v(?:ersion)?\s*)?(\d{1,2})(?:\.\d+)*\b/i;

/** The Node major version a rule names, if any: "Node 20", "node v18", "Node.js 22". */
export function namedNodeMajor(text: string): number | null {
  const match = NODE_VERSION.exec(text);
  return match?.[1] === undefined ? null : Number(match[1]);
}

/** What a repo's `.nvmrc` and `package.json` say. */
function versionFacts(root: string): { nodeVersion: string | null; engines: string | null } {
  const nvmrc = readText(join(root, '.nvmrc')) ?? readText(join(root, '.node-version'));
  const nodeVersion = nvmrc === null ? null : (nvmrc.trim().split('\n')[0]?.trim().replace(/^v/, '') ?? null);
  let engines: string | null = null;
  const pkg = readText(join(root, 'package.json'));
  if (pkg !== null) {
    try {
      const parsed: unknown = JSON.parse(pkg);
      const node = (parsed as { engines?: { node?: unknown } } | null)?.engines?.node;
      if (typeof node === 'string' && node.trim() !== '') engines = node.trim();
    } catch {
      engines = null;
    }
  }
  return { nodeVersion: nodeVersion === '' ? null : nodeVersion, engines };
}

/** Why a rule's Node version is wrong for the repo, or `null` when it is not. */
function nodeReason(named: number, facts: { nodeVersion: string | null; engines: string | null }): string | null {
  const pinned = majorOf(facts.nodeVersion);
  const floor = majorOf(facts.engines);
  const wrong = pinned !== null ? pinned !== named : floor !== null && named < floor;
  if (!wrong) return null;
  const said: string[] = [];
  if (facts.nodeVersion !== null && pinned !== null) said.push(`.nvmrc says ${facts.nodeVersion}`);
  if (facts.engines !== null && floor !== null) said.push(`package.json "engines" says ${facts.engines}`);
  return `${said.join(', and ')}.`;
}

export interface StaleResult {
  readonly repoFacts: RepoFacts[];
  readonly stale: { itemId: string; reason: string }[];
}

/** `RepoFacts` per repo, and every repo item they contradict. */
export function findStale(items: readonly KnowledgeItem[], repos: readonly KnowledgeRepo[]): StaleResult {
  const repoFacts: RepoFacts[] = [];
  const stale: { itemId: string; reason: string }[] = [];
  for (const repo of repos) {
    const versions = versionFacts(repo.path);
    const missing = new Set<string>();
    for (const item of items) {
      if (item.repoId !== repo.id || !RULES_FILES.has(item.source.kind)) continue;
      const reasons: string[] = [];
      const named = namedNodeMajor(item.text);
      const node = named === null ? null : nodeReason(named, versions);
      if (node !== null) reasons.push(node);
      const bases = [repo.path, dirname(item.source.path)];
      const gone = namedPaths(item.text, bases).filter((path) => !bases.some((base) => existsSync(join(base, path))));
      for (const path of gone) missing.add(path);
      if (gone.length > 0) reasons.push(`${gone.join(', ')} ${gone.length === 1 ? 'does' : 'do'} not exist in ${repo.name}.`);
      if (reasons.length > 0) stale.push({ itemId: item.id, reason: reasons.join(' ') });
    }
    repoFacts.push({ repoId: repo.id, ...versions, missingPaths: [...missing].sort() });
  }
  return { repoFacts, stale };
}
