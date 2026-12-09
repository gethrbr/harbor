// What a repo's own committed files say about the guardrails it would want: a
// deny entry in its committed Claude settings, a package script that runs a
// command Harbor has a guardrail for, or a tool whose dangerous commands are in
// the catalog. This reads those and sends them to the server.
//
// Committed files only, read at `HEAD`, as in `rules-import.ts`. What leaves the
// machine is tool names, the scripts that reach a built-in and the deny entries,
// with any `NAME=value` masked; no file contents, environment or personal data.
// Sent only when it changed: the hash of the last accepted facts per repo is in
// `~/.harbor/repo-facts-sent.json`.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';

// @ts-expect-error - plain `.mjs` hook modules with no types, typed by `ResolveModule` and `GuardrailModule` below.
// `../hooks/`: the package-root build output, from both `src/` and `dist/`, as
// `guardrail-drain.ts` imports `_fire-drain.mjs`. One line, so the directive stays on it.
// prettier-ignore
import * as untypedResolve from '../hooks/_resolve-command.mjs';
// @ts-expect-error - see above.
// prettier-ignore
import * as untypedGuardrail from '../hooks/_guardrail.mjs';

import { ApiError, apiRequest } from './api.js';
import { harborDir } from './paths.js';
import { committedBytes, committedFiles } from './rules-import.js';

/** The tools the server's catalog knows. Mirrors `CATALOG_TOOLS` in the backend's `lib/guardrails/catalog.ts`. */
export type RepoTool =
  | 'prisma'
  | 'prisma-migrations'
  | 'compose'
  | 'docker'
  | 'kubernetes'
  | 'terraform'
  | 'aws'
  | 'postgres'
  | 'npm-package'
  | 'git-hooks'
  | 'github'
  | 'github-workflows'
  | 'dotenv';

export interface DeniedMatcher {
  readonly program: string;
  readonly argv?: readonly string[];
  readonly flags?: readonly string[];
}

/** The wire shape `repoFactsSchema` accepts. */
export interface RepoFacts {
  readonly tools: readonly RepoTool[];
  readonly scripts: readonly {
    readonly file: string;
    readonly name: string;
    readonly command: string;
    readonly catalogId: string;
  }[];
  readonly denies: readonly {
    readonly agent: 'claude';
    readonly entry: string;
    readonly command: string;
    readonly catalogId?: string;
    readonly matcher?: DeniedMatcher;
  }[];
}

interface ResolvedCall {
  readonly program: string;
  readonly argv: readonly string[];
  /** The hop trail that produced the call: `direct`, `npm run seed`, `bash -c`. */
  readonly via: string;
}

interface CatalogCandidate {
  readonly id: string;
  readonly [field: string]: unknown;
}

interface ResolveModule {
  resolve(cmd: string, cwd: string): ResolvedCall[];
}

interface GuardrailModule {
  readonly CANDIDATES: readonly CatalogCandidate[];
  candidatesFor(
    call: ResolvedCall,
    candidates: readonly CatalogCandidate[],
    command: string
  ): CatalogCandidate[];
}

const { resolve } = untypedResolve as ResolveModule;
const { CANDIDATES, candidatesFor } = untypedGuardrail as GuardrailModule;

/** Committed paths that say a repo uses a tool. */
const TOOL_PATHS: readonly (readonly [RepoTool, RegExp])[] = [
  ['prisma', /(?:^|\/)[^/]+\.prisma$/],
  ['prisma-migrations', /(?:^|\/)migrations\/[^/]+\/migration\.sql$/],
  ['compose', /(?:^|\/)(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/],
  ['docker', /(?:^|\/)(?:Dockerfile(?:\.[\w-]+)?|[\w-]+\.Dockerfile|\.dockerignore|(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml)$/],
  ['kubernetes', /(?:^|\/)(?:kustomization\.ya?ml|Chart\.yaml|skaffold\.ya?ml)$|(?:^|\/)(?:k8s|kubernetes|helm)\//],
  ['terraform', /\.tf$|(?:^|\/)\.terraform\.lock\.hcl$/],
  ['aws', /(?:^|\/)(?:cdk\.json|samconfig\.toml|serverless\.ya?ml|buildspec\.ya?ml|appspec\.ya?ml)$/],
  ['git-hooks', /(?:^|\/)(?:\.husky|\.githooks)\/|(?:^|\/)(?:\.pre-commit-config\.ya?ml|\.?lefthook\.ya?ml)$/],
  ['github', /^\.github\//],
  ['github-workflows', /^\.github\/workflows\/[^/]+\.ya?ml$/],
  ['dotenv', /(?:^|\/)\.env(?:\.[\w.-]+)?$/],
];

/** Dependencies that say the same, read from the committed `package.json` files. */
const TOOL_DEPS: readonly (readonly [RepoTool, RegExp])[] = [
  ['prisma', /^(?:prisma|@prisma\/client)$/],
  ['postgres', /^(?:pg|postgres|pg-promise|slonik|@neondatabase\/serverless|@vercel\/postgres)$/],
  ['aws', /^(?:aws-sdk|@aws-sdk\/.+|aws-cdk-lib|aws-cdk)$/],
  ['dotenv', /^(?:dotenv|dotenv-cli|@dotenvx\/dotenvx)$/],
  ['git-hooks', /^(?:husky|simple-git-hooks|lefthook)$/],
];

/** Vendored and generated trees: a `package.json` in one is not the repo's own. */
const VENDORED = /(?:^|\/)(?:node_modules|dist|build|out|coverage|vendor|third_party)\//;

/** Bounds, each the same as or under the server's (`repoFactsSchema`). */
const MAX_PACKAGE_FILES = 200;
const MAX_SCRIPTS = 50;
const MAX_DENIES = 50;
const MAX_COMMAND = 300;

const CLAUDE_SETTINGS = '.claude/settings.json';

/**
 * A command as it may leave the machine: `NAME=value` assignments masked, clipped.
 * A committed script can carry a token (`API_KEY=… vercel --prod`), and the card
 * needs the command, never the value.
 */
export function maskCommand(command: string): string {
  const masked = command.replace(
    /(^|[\s;&|(])([A-Za-z_][A-Za-z0-9_]*)=(?:"[^"]*"|'[^']*'|[^\s;&|)]*)/g,
    '$1$2=…'
  );
  return masked.length <= MAX_COMMAND ? masked : `${masked.slice(0, MAX_COMMAND - 1)}…`;
}

function readCommittedJson(root: string, path: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(committedBytes(root, path).toString('utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function stringRecord(value: unknown): Record<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  );
}

/** The built-in a resolved command reaches, if any, through the CLI's own matcher. */
function catalogIdFor(command: string, cwd: string, candidates: readonly CatalogCandidate[]): string | null {
  for (const call of resolve(command, cwd)) {
    const [hit] = candidatesFor(call, candidates, command);
    if (hit) return hit.id;
  }
  return null;
}

/**
 * The built-ins with the two predicates that read a command's OPERANDS removed.
 * A deny entry is a prefix (`Bash(rm -rf:*)`) with no operands, so `targetClass`
 * and `minPositional` would refuse every one of them.
 */
function prefixCandidates(): CatalogCandidate[] {
  return CANDIDATES.map((candidate) => {
    const loose: Record<string, unknown> = { ...candidate };
    delete loose.targetClass;
    delete loose.minPositional;
    return loose as CatalogCandidate;
  });
}

/**
 * A matcher for a deny entry no built-in covers, in the shape the hook compares:
 * the program, its leading words, and its flags.
 */
export function matcherFor(call: Pick<ResolvedCall, 'program' | 'argv'>): DeniedMatcher | null {
  if (!/^[\w.@+-]{1,80}$/.test(call.program)) return null;
  const argv: string[] = [];
  const flags: string[] = [];
  for (const token of call.argv) {
    if (token.includes('*')) break;
    if (token.startsWith('-')) {
      const flag = token.split('=')[0];
      if (flags.length < 6 && flag.length > 1) flags.push(flag);
    } else if (argv.length < 4 && /^[\w][\w:.@/-]{0,79}$/.test(token)) {
      argv.push(token);
    } else {
      break;
    }
  }
  return {
    program: call.program,
    ...(argv.length > 0 ? { argv } : {}),
    ...(flags.length > 0 ? { flags } : {}),
  };
}

/** `Bash(git push --force:*)` → `git push --force`. `null` for anything that is not a Bash entry. */
export function deniedCommand(entry: string): string | null {
  const match = /^Bash\((.*)\)$/s.exec(entry.trim());
  if (!match) return null;
  const command = match[1]
    .trim()
    .replace(/:\*$/, '')
    .replace(/\s*\*$/, '')
    .trim();
  return command === '' ? null : command;
}

function scanDenies(root: string, files: ReadonlySet<string>): RepoFacts['denies'] {
  if (!files.has(CLAUDE_SETTINGS)) return [];
  const settings = readCommittedJson(root, CLAUDE_SETTINGS);
  const permissions = settings?.permissions;
  const deny =
    permissions !== null && typeof permissions === 'object' && !Array.isArray(permissions)
      ? (permissions as Record<string, unknown>).deny
      : undefined;
  if (!Array.isArray(deny)) return [];

  const loose = prefixCandidates();
  const out: RepoFacts['denies'][number][] = [];
  for (const entry of deny) {
    if (out.length >= MAX_DENIES) break;
    if (typeof entry !== 'string' || entry.length > MAX_COMMAND) continue;
    const command = deniedCommand(entry);
    if (command === null) continue;
    const base = { agent: 'claude' as const, entry, command: maskCommand(command) };
    const catalogId = catalogIdFor(command, root, loose);
    if (catalogId !== null) {
      out.push({ ...base, catalogId });
      continue;
    }
    // What a script runs, not the call naming it : the resolver now
    // reports the call as typed first, and a matcher on `npm run seed` misses
    // `yarn seed`, and every hook before 0.6.10, which reports only the body.
    const calls = resolve(command, root);
    const call = calls.find((c) => / run /.test(c.via)) ?? calls[0];
    const matcher = call ? matcherFor(call) : null;
    if (matcher !== null) out.push({ ...base, matcher });
  }
  return out;
}

/**
 * Everything this repo's committed files say, in the shape the server takes.
 * Never throws: a repo git cannot read yields empty facts.
 */
export function scanRepoFacts(root: string): RepoFacts {
  const paths = [...committedFiles(root)];
  const files = new Set(paths);
  const tools = new Set<RepoTool>();
  for (const path of paths) {
    for (const [tool, pattern] of TOOL_PATHS) {
      if (pattern.test(path)) tools.add(tool);
    }
  }

  const scripts: RepoFacts['scripts'][number][] = [];
  const packages = paths
    .filter((p) => posix.basename(p) === 'package.json' && !VENDORED.test(p))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
    .slice(0, MAX_PACKAGE_FILES);
  for (const file of packages) {
    const pkg = readCommittedJson(root, file);
    if (pkg === null) continue;
    const deps = {
      ...stringRecord(pkg.dependencies),
      ...stringRecord(pkg.devDependencies),
    };
    for (const name of Object.keys(deps)) {
      for (const [tool, pattern] of TOOL_DEPS) {
        if (pattern.test(name)) tools.add(tool);
      }
    }
    if (typeof pkg.name === 'string' && typeof pkg.version === 'string' && pkg.private !== true) {
      tools.add('npm-package');
    }
    const cwd = join(root, dirname(file));
    for (const [name, command] of Object.entries(stringRecord(pkg.scripts))) {
      if (scripts.length >= MAX_SCRIPTS) break;
      if (name.length > 120) continue;
      // A `//` key is npm's comment convention: its value is prose, and prose that names a
      // command ("never `npm publish` from here") is not a script that runs it.
      if (name.startsWith('//')) continue;
      const catalogId = catalogIdFor(command, cwd, CANDIDATES);
      if (catalogId !== null) scripts.push({ file, name, command: maskCommand(command), catalogId });
    }
  }

  return {
    tools: [...tools].sort(),
    scripts,
    denies: scanDenies(root, files),
  };
}

export type RepoFactsOutcome =
  | { readonly kind: 'sent'; readonly facts: RepoFacts }
  | { readonly kind: 'unchanged' }
  /** The server predates the endpoint, or the repo is not bound. Retried next time. */
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'error'; readonly message: string };

export interface SendRepoFactsOptions {
  readonly apiBase: string;
  readonly workspaceId: string;
  readonly bearerToken: string;
  /** The git top level. */
  readonly repoPath: string;
  readonly originUrl: string;
  readonly fetchImpl?: typeof fetch;
  /** Test seam so nothing ever writes into the developer's real `~`. */
  readonly dir?: string;
  /** Test seam for the scan. */
  readonly scan?: (root: string) => RepoFacts;
}

export function repoFactsUrl(apiBase: string, workspaceId: string): string {
  const base = apiBase.endsWith('/') ? apiBase.slice(0, -1) : apiBase;
  return `${base}/workspaces/${encodeURIComponent(workspaceId)}/context/guardrails/repo-facts`;
}

function sentPath(dir: string): string {
  return join(dir, 'repo-facts-sent.json');
}

function readSent(dir: string): Record<string, string> {
  try {
    return stringRecord(JSON.parse(readFileSync(sentPath(dir), 'utf8')));
  } catch {
    return {};
  }
}

/**
 * Scan the repo and send the facts when they differ from the last ones the
 * server accepted for it. Never throws.
 */
export async function sendRepoFacts(opts: SendRepoFactsOptions): Promise<RepoFactsOutcome> {
  const dir = opts.dir ?? harborDir();
  try {
    const facts = (opts.scan ?? scanRepoFacts)(opts.repoPath);
    const hash = createHash('sha256')
      .update(JSON.stringify({ originUrl: opts.originUrl, facts }))
      .digest('hex');
    const sent = readSent(dir);
    if (sent[opts.originUrl] === hash) return { kind: 'unchanged' };

    await apiRequest(repoFactsUrl(opts.apiBase, opts.workspaceId), {
      method: 'PUT',
      bearer: opts.bearerToken,
      body: { originUrl: opts.originUrl, facts },
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });

    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(sentPath(dir), `${JSON.stringify({ ...sent, [opts.originUrl]: hash }, null, 2)}\n`, 'utf8');
    } catch {
      // best effort: an unwritten hash only means the same facts are sent once more
    }
    return { kind: 'sent', facts };
  } catch (err) {
    if (err instanceof ApiError && err.kind === 'not_found') return { kind: 'unsupported' };
    return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
  }
}
