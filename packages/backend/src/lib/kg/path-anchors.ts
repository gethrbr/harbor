/**
 * Path anchors: a rule reaches the agent when it touches the file the rule is
 * about.
 *
 * This is the delivery mechanism the shipping coding agents use for their own
 * rules: Cursor rules with `globs`, Copilot instructions with `applyTo`,
 * Claude Code rules with `paths`, Windsurf `glob` triggers. A rule about
 * `nav-main.tsx` is far more useful in a session that touches that file than
 * through the first-prompt channel.
 *
 * Anchors are derived from the rule's own text, deterministically and without a
 * model call, by the hourly sweep (`kg-path-anchor-sweep.job.ts`). A path the
 * text names is the clearest statement of where the rule applies. The
 * derivation is strict on purpose: a broad pattern (`*.md`, a lone globstar)
 * would fire on most edits and turn the channel back into the prompt channel.
 * A rule whose text names no file gets no anchor and keeps its normal ranking.
 *
 * Matching happens on the server (`buildContextForRun`) against the
 * repo-relative path the pull hook sends as `toolPath`. A relative pattern
 * matches at any directory depth (`(?:^|/)`), so a monorepo checked out under
 * another folder still matches; `~/` patterns match only the `~/` form.
 */
import type { AtomAnchors } from '@/lib/types/knowledge-graph';

import { STORED_FACT_ATOM_TYPE } from './stored-values';

/** Bump when the derivation changes, so the sweep re-derives older anchors. */
export const PATH_ANCHOR_VERSION = 2;

/** Anchors one sweep derives at most per workspace. Pure CPU; the cap bounds
 * the manifest writes, not a model bill. */
export const PATH_ANCHOR_SWEEP_LIMIT = 500;

/** Atoms one manifest write anchors; a sweep makes as many writes as it needs.
 * A larger write can run past the interactive-transaction timeout. */
export const PATH_ANCHOR_BATCH = 50;

/** At most this many anchors per atom; the rest of a long list is noise. */
const MAX_ANCHORS_PER_ATOM = 6;

/** Wildcards past these counts backtrack for longer than any match is worth.
 * A pattern is matched on the request thread of every pull, against a path
 * the client chose. With more globstars or stars per segment, a long
 * non-matching path takes seconds to reject; two of either answer in under a
 * millisecond. */
const MAX_GLOBSTARS = 2;
const MAX_STARS_PER_SEGMENT = 2;
/** No file system allows a longer name, so a longer segment is not a path. */
const MAX_PATH_SEGMENT_CHARS = 255;

/**
 * Extensions a path WITH a directory may end in. Broad: a directory makes the
 * path specific enough on its own.
 */
const PATHED_EXT =
  '(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|swift|scala|sql|prisma|graphql|proto|sh|zsh|bash|ya?ml|toml|ini|env|jsonc?|mdx?|mdc|css|scss|less|html|vue|svelte|tf|hcl|txt|csv|xml|lock)';

/**
 * Extensions a BARE basename (no directory) may end in. Narrow: `README.md`
 * or `package.json` name half the files on earth, `nav-main.tsx` names one.
 */
const BARE_EXT =
  '(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|swift|scala|prisma|graphql|proto|mdc|vue|svelte|tf)';

/** Bare basenames too generic to anchor on, by their stem. */
const GENERIC_STEMS = new Set([
  'index',
  'main',
  'app',
  'types',
  'type',
  'utils',
  'util',
  'helpers',
  'helper',
  'constants',
  'config',
  'test',
  'tests',
  'spec',
  'setup',
  'mod',
  'lib',
  'server',
  'client',
  'page',
  'layout',
  'route',
  'routes',
  'prompt',
  'prompts',
  'button',
  'variables',
  'parameters',
  'schema',
  'error',
  'errors',
  'logger',
  'auth',
  'store',
  'hooks',
  'middleware',
  'handler',
  'handlers',
  'service',
  'controller',
  'model',
  'models',
  'common',
  'shared',
  'base',
  'core',
  'db',
  'api',
  'env',
  'settings',
  'options',
  'provider',
  'providers',
  'context',
  'actions',
  'styles',
  'theme',
  'globals',
  'component',
  'components',
]);

/** Directories that say nothing about which file a path names: `src/index.ts`
 * is every package's entry point, `packages/mcp-server/src/index.ts` is one. */
const GENERIC_DIRS = new Set([
  'src',
  'lib',
  'app',
  'apps',
  'test',
  'tests',
  'dist',
  'build',
  'packages',
  'pkg',
  'internal',
  'cmd',
]);

/** `Next.js`, `Node.js`, `Vue.js`: a framework's name, not a file. */
const FRAMEWORK_NAMES = new Set([
  'next',
  'node',
  'vue',
  'react',
  'three',
  'd3',
  'express',
  'nuxt',
  'ember',
  'backbone',
  'angular',
  'chart',
  'moment',
  'discord',
  'socket',
  'rx',
  'alpine',
  'pixi',
  'babylon',
  'p5',
  'knockout',
  'underscore',
  'tailwind',
  'deno',
  'bun',
]);

const URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi;
/** Bold markdown (a name wrapped in double asterisks) is not a glob. A real
 * glob's `**` is followed by `/` or whitespace, which the lookarounds refuse. */
const BOLD_RE = /\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*/g;
const HOME_RE = /^\/(?:Users|home)\/[^/]+\//;
/** `~/.claude.json`, `~/.harbor/synced-origins.json` */
const HOME_PATH_RE = /(?<![\w@])~\/[\w.-]+(?:\/[\w.*-]+)*/g;
/** `packages/cli/src/hooks/_shared.mjs`, `./scripts/media.mjs`,
 * `docs/**\/*PLAN*.md`, `packages/backend/.env`, `app/lib/api/`. The last
 * piece is a file with an extension, a directory with its trailing slash, or a
 * glob; a bare `a/b` is a URL fragment or a ratio and is not admitted. */
const PATHED_RE = new RegExp(
  `(?<![\\w@~/.-])(?:\\.{1,2}\\/)?(?:\\/(?:Users|home)\\/[^/\\s]+\\/)?[\\w.*-]+(?:\\/[\\w.*-]+)*\\/(?:[\\w.*-]*\\.${PATHED_EXT}|[\\w.*-]+\\/|[\\w.*-]*\\*)(?![\\w/])`,
  'g'
);
/** `nav-main.tsx`, `schema.prisma`, `notion-poll.job.ts` */
const BARE_RE = new RegExp(
  `(?<![\\w@~/.-])[\\w-][\\w.-]*\\.${BARE_EXT}(?![\\w/])`,
  'g'
);

function isGlob(s: string): boolean {
  return s.includes('*');
}

/** `x.ts`, `.claude.json`: a dot after at least one character. `.env` and
 * `.harbor` are a dotfile and a dotdir, not a stem with an extension. */
function hasExtension(base: string): boolean {
  return /^.+\.[^.]+$/.test(base);
}

/** Repeated globstar segments name what one names; the repeats only cost.
 * Stored anchors may still carry them, so the matcher collapses too. */
function collapseGlobstars(pattern: string): string {
  return pattern
    .replace(/(?:\*\*\/)+(?=\*\*)/g, '')
    .replace(/(?:\*\*\/){2,}/g, '**/');
}

/** A pattern whose wildcards could backtrack past the budget above. */
function tooManyWildcards(pattern: string): boolean {
  if ((pattern.match(/\*\*/g)?.length ?? 0) > MAX_GLOBSTARS) return true;
  return pattern
    .split('/')
    .some(
      (segment) =>
        (segment.replace(/\*\*/g, '').match(/\*/g)?.length ?? 0) >
        MAX_STARS_PER_SEGMENT
    );
}

/** Clean one raw match into a pattern, or `null` when it is too broad. */
function normalise(raw: string): string | null {
  let p = raw.trim().replace(/[.,;:)]+$/, '');
  if (p.startsWith('./')) p = p.slice(2);
  if (HOME_RE.test(p)) p = p.replace(HOME_RE, '~/');
  if (p.startsWith('~/')) {
    // `~/harbor/packages/cli/x.ts` names a checkout. The hook sends a path
    // relative to the repo, so the checkout's own name can never match: keep
    // what is under it. `~/.claude/settings.json` is sent in its `~/` form.
    const first = p.slice(2).split('/')[0];
    if (!first.startsWith('.')) p = p.slice(2 + first.length + 1);
  }
  // A pattern must name something literal: a directory segment without a
  // wildcard, or a basename with three literal characters besides its extension.
  const segments = p.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  const literalDir = segments.slice(0, -1).some((s) => s !== '~' && !isGlob(s));
  const base = segments[segments.length - 1];
  const stem = base.replace(/\.[^.]+$/, '').replace(/\*/g, '');
  const literalBase = !isGlob(base) || stem.length >= 3;
  if (!literalDir && !literalBase) return null;
  const relative = !p.startsWith('~/');
  // `landing` (what is left of `~/harbor/landing`) names no file.
  if (relative && segments.length === 1 && !hasExtension(base) && !isGlob(base))
    return null;
  // `.sechead/.cap`: CSS classes read as a path of dotdirs.
  if (
    relative &&
    !hasExtension(base) &&
    segments.every((s) => s.startsWith('.'))
  )
    return null;
  // `src/index.ts`: a generic file under generic directories is every package's.
  if (
    relative &&
    hasExtension(base) &&
    GENERIC_STEMS.has(stem.toLowerCase()) &&
    segments.slice(0, -1).every((s) => GENERIC_DIRS.has(s.toLowerCase()))
  )
    return null;
  // `~/.harbor` alone is a tool's whole config area, not a place a rule is about.
  if (
    !relative &&
    segments.length === 2 &&
    !hasExtension(base) &&
    !isGlob(base)
  )
    return null;
  if (p.endsWith('/')) p = `${p}**`;
  if (tooManyWildcards(p)) return null;
  if (p.length > 200) return null;
  return p;
}

/**
 * The file paths and globs a rule's text names, as anchor patterns. Order of
 * appearance, de-duplicated, at most `MAX_ANCHORS_PER_ATOM`. Empty when the text
 * names none.
 */
export function derivePathAnchors(body: string): string[] {
  const text = body.replace(URL_RE, ' ').replace(BOLD_RE, ' $1 ');
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (pattern: string | null): void => {
    if (!pattern || seen.has(pattern) || out.length >= MAX_ANCHORS_PER_ATOM)
      return;
    seen.add(pattern);
    out.push(pattern);
  };
  for (const m of text.matchAll(HOME_PATH_RE)) push(normalise(m[0]));
  for (const m of text.matchAll(PATHED_RE)) {
    const raw = m[0];
    // An absolute path outside a home directory is one machine's layout, not a rule.
    if (raw.startsWith('/') && !HOME_RE.test(raw)) continue;
    if (raw.endsWith('/')) {
      // `problem/offer/"reply in"` and `.sechead/.cap/.rise` are prose: a quote
      // nothing opened, or a dot, continues the phrase. `'app/lib/api/'` is a
      // directory in quotes.
      const start = m.index ?? 0;
      const before = start > 0 ? text[start - 1] : '';
      const after = text[start + raw.length] ?? '';
      if (after === '.') continue;
      if ((after === '"' || after === "'") && before !== after) continue;
    }
    push(normalise(raw));
  }
  for (const m of text.matchAll(BARE_RE)) {
    const base = m[0];
    const stem = base.replace(/\.[^.]+$/, '');
    const ext = base.slice(stem.length + 1).toLowerCase();
    if (stem.length < 4 || GENERIC_STEMS.has(stem.toLowerCase())) continue;
    if (ext === 'js' && FRAMEWORK_NAMES.has(stem.toLowerCase())) continue;
    push(`**/${base}`);
  }
  return out;
}

const compiled = new Map<string, RegExp | null>();

/** Glob → regex. `**` crosses directories, `*` and `?` stay in one segment. */
function compile(pattern: string): RegExp | null {
  const cached = compiled.get(pattern);
  if (cached !== undefined) return cached;
  const glob = collapseGlobstars(pattern);
  if (tooManyWildcards(glob)) {
    compiled.set(pattern, null);
    return null;
  }
  let rx = '';
  let i = 0;
  while (i < glob.length) {
    if (glob.startsWith('**/', i)) {
      rx += '(?:.*/)?';
      i += 3;
    } else if (glob.startsWith('**', i)) {
      rx += '.*';
      i += 2;
    } else if (glob[i] === '*') {
      rx += '[^/]*';
      i += 1;
    } else if (glob[i] === '?') {
      rx += '[^/]';
      i += 1;
    } else {
      rx += glob[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  const anchored = glob.startsWith('~/') || glob.startsWith('/');
  // `~/.claude/projects` names a directory: it is what the hook sends for
  // everything under it. A last segment with an extension or a wildcard is
  // matched as written.
  const last = glob.split('/').filter(Boolean).pop() ?? '';
  const dirLike = !isGlob(last) && !hasExtension(last);
  let re: RegExp | null;
  try {
    re = new RegExp(
      `${anchored ? '^' : '(?:^|/)'}${rx}${dirLike ? '(?:/.*)?' : ''}$`,
      'i'
    );
  } catch {
    re = null;
  }
  compiled.set(pattern, re);
  return re;
}

/** Whether `path` (repo-relative, or `~/…`) is what `pattern` names. */
export function anchorMatches(pattern: string, path: string): boolean {
  // A segment no file system would allow is not a path; it is what makes a
  // wildcard backtrack.
  if (path.split('/').some((s) => s.length > MAX_PATH_SEGMENT_CHARS))
    return false;
  const re = compile(pattern);
  return re !== null && re.test(path);
}

/** The atoms whose anchors name `path`. Order preserved. */
export function anchoredAtoms<T extends { anchors?: AtomAnchors }>(
  atoms: readonly T[],
  path: string
): T[] {
  if (!path) return [];
  return atoms.filter((atom) =>
    (atom.anchors?.paths ?? []).some((p) => anchorMatches(p, path))
  );
}

/** A live rule or fact with text whose anchors are missing or outdated. */
export function atomNeedsPathAnchors(atom: {
  type: string;
  body: string;
  reverted: boolean;
  anchors?: AtomAnchors;
}): boolean {
  return (
    !atom.reverted &&
    (atom.type === 'convention' || atom.type === STORED_FACT_ATOM_TYPE) &&
    atom.body.trim().length > 0 &&
    (atom.anchors === undefined || atom.anchors.v < PATH_ANCHOR_VERSION)
  );
}

/**
 * The anchors a re-upserted atom keeps: they belong to the text they were read
 * from, so the same body keeps them and an edit drops them for the sweep to
 * re-derive. Mirrors `keptHelpKind`.
 */
export function keptAnchors(
  prev: { body: string; anchors?: AtomAnchors } | undefined,
  body: string
): { anchors?: AtomAnchors } {
  return prev?.anchors && prev.body === body ? { anchors: prev.anchors } : {};
}

/** The anchors to store for `body`: derived paths at the current version. */
export function anchorsFor(body: string): AtomAnchors {
  return { paths: derivePathAnchors(body), v: PATH_ANCHOR_VERSION };
}

/**
 * The anchors an upsert writes: the previous atom's while its body stands,
 * otherwise derived now. A rule is bound to its file the moment it lands, not
 * an hour later when the sweep passes; the sweep is for version bumps and the
 * corpus that predates anchors. Pure CPU, no model call.
 */
export function anchorsOnUpsert(
  prev: { body: string; anchors?: AtomAnchors } | undefined,
  body: string
): { anchors: AtomAnchors } {
  return { anchors: keptAnchors(prev, body).anchors ?? anchorsFor(body) };
}

/**
 * Names one file pull is matched on, at most. The hook sends a path and 800
 * characters. Each name is a regex pass over every fact, so this bounds a
 * pull's cost. Real reads carry few names, so the cap rarely binds.
 */
const MAX_FILE_NAMES = 16;
/** Looks like a credential or a hash, not a name (`_lookup.mjs`'s `SECRET_SHAPE`). */
const SECRET_SHAPE =
  /^(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|xox[a-z]|AKIA|AIza|ya29|eyJ)[A-Za-z0-9_-]|[A-Fa-f0-9]{24,}|^[A-Za-z0-9+/=_-]{32,}$/;

/**
 * The term as a whole identifier, case-insensitive, so `PLAN_COST`
 * does not answer a search for `PLAN_COST_CEILING` and `Ceiling` does not
 * answer `ceiling_v2`. Word characters and `$` bound it.
 */
export function lookupTermRegExp(term: string): RegExp {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`, 'i');
}

/**
 * The names a pulled file holds, for the facts that name them: its basename
 * (`migration.sql`) and the identifiers in the text the hook sent with it
 * (`resolveWidgetToken`, `GEMINI_API_KEY`). The second way a fact is tied to a
 * file, after a path anchor: the ranker keeps a fact that names the file
 * itself ({@link fileOwnName}) or two of these, counting only names few facts
 * carry.
 *
 * Identifier-grade as the lookup arm reads a grep (`_lookup.mjs`): two parts
 * joined by `_` or `.`, a camelCase hump, or a hyphenated constant. A bare word
 * (`cookie`, `storage`) is a topic, and a file pull does not answer topics.
 * A name may open with `_` or a digit (`_shared.mjs`, `__init__.py`,
 * `0001_init.sql`); the two-letter part keeps a number (`0.6.10`) and
 * `__dirname` out.
 */
export function fileNames(text: string): string[] {
  // Keyed by the lowercased name: the matcher is case-insensitive, so
  // `WidgetToken` and `widgetToken` are one name a fact names once.
  const out = new Map<string, string>();
  for (const token of text.split(/[^A-Za-z0-9_.$-]+/)) {
    const name = token.replace(/^[.$-]+|[.$-]+$/g, '');
    if (name.length < 4 || name.length > 64) continue;
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.$-]*[A-Za-z0-9]$/.test(name)) continue;
    if (SECRET_SHAPE.test(name)) continue;
    if (
      (/[_.]/.test(name) && /[A-Za-z]{2,}[_.]+[A-Za-z0-9]{2,}/.test(name)) ||
      /[a-z][A-Z]/.test(name) ||
      /^[A-Z][A-Z0-9]+-[A-Z0-9]+$/.test(name)
    ) {
      if (!out.has(name.toLowerCase())) out.set(name.toLowerCase(), name);
      if (out.size >= MAX_FILE_NAMES) break;
    }
  }
  return [...out.values()];
}

/**
 * The basename a fact may name alone to be about `path`, or `null` when it is
 * too generic to say which file (`index.ts`, `types.ts`): the stems a bare
 * anchor refuses ({@link derivePathAnchors}). One shared identifier is not
 * enough, as one shared stem is not in recall; the file's own name is.
 *
 * Any extension that opens with a letter, one letter included (`ringbuf.h`):
 * the matcher reads the name whole, so `ringbuf.h` never matches `ringbuf.hpp`.
 * `v1.2` is a version, not a file's name.
 */
export function fileOwnName(path: string): string | null {
  const base = path.split('/').filter(Boolean).pop() ?? '';
  if (!hasExtension(base)) return extensionlessOwnName(base);
  if (!/\.[A-Za-z][^.]*$/.test(base)) return null;
  // First-week review: `index.test.ts` and `index.d.ts` are as generic as
  // `index.ts`, so a test or type qualifier is dropped before the stem is
  // asked. `auth.controller.ts` keeps its name.
  const stem = base
    .replace(/\.[^.]+$/, '')
    .replace(/\.(?:test|spec|d|e2e|stories)$/i, '');
  return GENERIC_STEMS.has(stem.toLowerCase()) ? null : base;
}

/**
 * The capitalised build and run files a repo keeps one or a few of. A list,
 * not `*file`: the matcher is case-insensitive, and `Profile` is a word.
 */
const NAMED_BUILD_FILES = new Set([
  'Dockerfile',
  'Containerfile',
  'Makefile',
  'GNUmakefile',
  'Justfile',
  'Procfile',
  'Gemfile',
  'Rakefile',
  'Jenkinsfile',
  'Vagrantfile',
  'Brewfile',
  'Tiltfile',
  'Caddyfile',
  'Earthfile',
  'Pipfile',
  'CODEOWNERS',
]);

/**
 * A file with no extension has a name of its own when its shape says which
 * file it is (first-week review: a Read of `Dockerfile` found nothing, as no
 * anchor and few identifiers come from one): a dotfile (`.gitignore`, `.npmrc`)
 * whose stem is not generic (`.env` is in every package), or a build file
 * ({@link NAMED_BUILD_FILES}: `Dockerfile`, `Makefile`, `CODEOWNERS`). Not a
 * lowercase script (`bin/harbor`), nor `LICENSE` or `VERSION`: the matcher is
 * case-insensitive, and those are words.
 */
function extensionlessOwnName(base: string): string | null {
  const dotfile = /^\.([A-Za-z][A-Za-z0-9_-]{2,})$/.exec(base);
  if (dotfile) return GENERIC_STEMS.has(dotfile[1].toLowerCase()) ? null : base;
  return NAMED_BUILD_FILES.has(base) ? base : null;
}

/**
 * A fact whose own anchors name other paths is about those files, not about
 * every file that shares their basename (first-week review: a Read of
 * `apps/api/package.json` served "bump the version in
 * `packages/cli/package.json`").
 */
function anchoredElsewhere(
  anchors: AtomAnchors | undefined,
  path: string | undefined
): boolean {
  const paths = anchors?.paths ?? [];
  if (paths.length === 0) return false;
  return !path || !paths.some((p) => anchorMatches(p, path));
}

/**
 * Facts one file pull keeps for naming the file's own basename and nothing
 * else of it. Its name is exempt from the `maxDf` cap (three rules about
 * `README.md` are about `README.md`), so this bounds it instead: a basename
 * most facts mention (`package.json`) must not flood the pull.
 */
const MAX_OWN_NAME_FACTS = 8;

/**
 * The facts a file pull serves when no rule is anchored to the file, each with
 * its score: those naming `minNames` of the file's names, and the best ranked
 * {@link MAX_OWN_NAME_FACTS} of those naming only its basename. The basename
 * ({@link fileOwnName}) always counts as a name; another name
 * ({@link fileNames}) counts only when at most `maxDf` facts carry it, since a
 * name the corpus is about (`workspaceId`, `LinkedIn`) names no file.
 *
 * Cost: one regex pass over the facts per name, at most
 * {@link MAX_FILE_NAMES} of them plus the basename; a name's carriers are found
 * once and serve both its count and the facts' tallies. Lowercasing every body
 * and calling `includes` before the regex is slower, because V8 already scans
 * for the literal.
 */
export function factsNamingFile<
  T extends { readonly body: string; readonly anchors?: AtomAnchors },
>(
  facts: readonly T[],
  args: {
    /** The path the pull hook sent, when it sent one. */
    readonly path?: string;
    /** What the hook sent with it: the path line and the file's excerpt. */
    readonly text: string;
    readonly maxDf: number;
    readonly minNames: number;
    /** Counted toward a name's spread, never served: what the session holds. */
    readonly held: (fact: T) => boolean;
    /** The ranker's score, asked once per fact served. */
    readonly score: (fact: T) => number;
  }
): {
  readonly ownName: string | null;
  readonly names: string[];
  readonly picked: Array<{ readonly fact: T; readonly score: number }>;
} {
  const ownName = args.path ? fileOwnName(args.path) : null;
  const carriers = (name: string): number[] => {
    const re = lookupTermRegExp(name);
    const out: number[] = [];
    facts.forEach((fact, i) => {
      if (re.test(fact.body)) out.push(i);
    });
    return out;
  };

  const named = new Map<number, string[]>();
  const note =
    (name: string) =>
    (i: number): void => {
      named.set(i, [...(named.get(i) ?? []), name]);
    };
  const byOwnName = new Set(ownName ? carriers(ownName) : []);
  if (ownName) byOwnName.forEach(note(ownName));
  const names: string[] = [];
  for (const name of fileNames(args.text)) {
    if (name.toLowerCase() === ownName?.toLowerCase()) continue;
    const found = carriers(name);
    if (found.length === 0 || found.length > args.maxDf) continue;
    names.push(name);
    found.forEach(note(name));
  }
  // A name read inside a longer one the fact also names is that name again,
  // not a second (first-week review): `config.apiBase` holds `apiBase`.
  const all = ownName ? [ownName, ...names] : names;
  const holders = new Map(
    all.map((name) => {
      const re = lookupTermRegExp(name);
      return [
        name,
        all.filter((other) => other.length > name.length && re.test(other)),
      ];
    })
  );
  const matchedNames = (i: number): number => {
    const hits = named.get(i) ?? [];
    return hits.filter(
      (name) => !holders.get(name)?.some((other) => hits.includes(other))
    ).length;
  };

  const byNames: Array<{ fact: T; score: number }> = [];
  const ownOnly: Array<{ fact: T; score: number }> = [];
  facts.forEach((fact, i) => {
    if (args.held(fact)) return;
    if (matchedNames(i) >= args.minNames) {
      byNames.push({ fact, score: args.score(fact) });
    } else if (
      byOwnName.has(i) &&
      !anchoredElsewhere(fact.anchors, args.path)
    ) {
      ownOnly.push({ fact, score: args.score(fact) });
    }
  });
  ownOnly.sort((a, b) => b.score - a.score);
  return {
    ownName,
    names,
    picked: [...byNames, ...ownOnly.slice(0, MAX_OWN_NAME_FACTS)],
  };
}
