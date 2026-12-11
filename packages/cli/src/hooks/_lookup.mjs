/**
 * Answer the agent's lookup from Harbor.
 *
 * When the agent searches the repo for a name (`rg MAX_RETRY_COUNT`, the Grep tool), the
 * name signals what it is working on. Only the term leaves the machine, never the command:
 * identifier-shaped tokens only, nothing shaped like a secret, at most three.
 *
 * Quiet by construction. A term grepped session after session (`harbor`, `TODO`) is a topic,
 * so a local stoplist silences it after `STOPLIST_SESSIONS` sessions. One lookup per term per
 * session, at most `MAX_LOOKUPS_PER_SESSION`, and `LOOKUP_MISS_BACKOFF` empty answers in a
 * row suspend the channel.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { resolve as resolveCommand } from './_resolve-command.mjs';
import { HARBOR_DIR } from './_shared.mjs';

/** Search programs whose first positional (or `-e` value) is the pattern; `git grep` is `git-grep`. */
const SEARCH_PROGRAMS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'ugrep', 'ug', 'git-grep']);

/**
 * Long flags that consume the next token when written without `=`, across
 * grep, rg, ag and ack. `--color` is not here: GNU grep takes its value only as
 * `--color=WHEN`, so `grep --color name src` searches for `name`; rg, which
 * also takes `--color WHEN`, has it in {@link RG_LONG_VALUE_FLAGS}.
 */
const LONG_VALUE_FLAGS = new Set([
  '--regexp', '--file', '--glob', '--iglob', '--type', '--type-not', '--type-add', '--type-clear',
  '--after-context', '--before-context', '--context', '--max-count', '--threads', '--encoding',
  '--sort', '--sortr', '--replace', '--pre', '--pre-glob', '--context-separator', '--max-depth',
  '--maxdepth', '--max-filesize', '--directories', '--devices', '--include', '--exclude',
  '--exclude-dir', '--exclude-from', '--ignore', '--ignore-dir', '--file-search-regex', '--pager',
  '--path-separator', '--field-match-separator', '--field-context-separator', '--label',
  '--binary-files', '--engine', '--dfa-size-limit', '--regex-size-limit', '--max-columns',
]);
const RG_LONG_VALUE_FLAGS = new Set(['--color', '--colour']);

/**
 * Short flags that consume the next token (or the rest of their cluster), per
 * program. The same letter means different things: grep's `-r` recurses, `-E`
 * picks extended regex and `-T` indents, none with a value, while rg's `-r`
 * replaces, `-E` names an encoding and `-T` excludes a type, each with one. One
 * table for both would swallow the pattern of `grep -r name src`.
 */
const GREP_VALUE_SHORT = new Set(['e', 'f', 'm', 'A', 'B', 'C', 'd', 'D']);
const VALUE_SHORT_BY_PROGRAM = {
  grep: GREP_VALUE_SHORT,
  egrep: GREP_VALUE_SHORT,
  fgrep: GREP_VALUE_SHORT,
  ugrep: GREP_VALUE_SHORT,
  ug: GREP_VALUE_SHORT,
  'git-grep': GREP_VALUE_SHORT,
  rg: new Set(['e', 'f', 'g', 't', 'T', 'A', 'B', 'C', 'm', 'M', 'j', 'E', 'r', 'd']),
  ag: new Set(['A', 'B', 'C', 'G', 'g', 'm', 'p']),
  ack: new Set(['A', 'B', 'C', 'm']),
};

/** A grep reads stdin unless told to recurse; every other search program walks files. */
const STDIN_UNLESS_RECURSIVE = new Set(['grep', 'egrep', 'fgrep', 'ugrep', 'ug']);

/** `-r`, `-R` and `--recursive` make a grep a file search; rg, ag and ack always are. */
const GREP_RECURSIVE = /^-[a-zA-Z]*[rR][a-zA-Z]*$|^--recursive$|^--dereference-recursive$/;

const STOPLIST_SESSIONS = 5;
const MAX_LOOKUPS_PER_SESSION = 12;
const LOOKUP_MISS_BACKOFF = 5;
const MAX_TERMS_PER_LOOKUP = 3;
const MIN_TERM = 4;
const MAX_TERM = 64;

/** Looks like a credential or a hash, not a name: never leaves the machine. */
const SECRET_SHAPE = /^(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|xox[a-z]|AKIA|AIza|ya29|eyJ)[A-Za-z0-9_-]|[A-Fa-f0-9]{24,}|^[A-Za-z0-9+/=_-]{32,}$/;

/**
 * Identifier-grade: an underscore or dot joining two parts, a camelCase hump,
 * or ALL_CAPS of two segments. A bare lowercase word (`harbor`, `recall`) is a
 * topic, and the first-prompt channel already covers topics.
 */
function identifierGrade(term) {
  if (term.length < MIN_TERM || term.length > MAX_TERM) return false;
  if (!/^[A-Za-z][A-Za-z0-9_.$-]*[A-Za-z0-9]$/.test(term)) return false;
  if (SECRET_SHAPE.test(term)) return false;
  if (/[_.]/.test(term) && /[A-Za-z]{2,}[_.][A-Za-z0-9]{2,}/.test(term)) return true;
  if (/[a-z][A-Z]/.test(term)) return true;
  if (/^[A-Z][A-Z0-9]+-[A-Z0-9]+$/.test(term)) return true; // KEY-LIKE constants, not task keys
  return false;
}

/**
 * The names a search pattern looks for. A regex alternation yields each arm;
 * anchors, classes, quantifiers and escapes are stripped; what is left must be
 * identifier-grade. Empty for a pattern that names no identifier.
 */
export function termsFromPattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 400) return [];
  const out = [];
  for (const arm of pattern.split('|')) {
    const cleaned = arm
      .replace(/\\b|\\B|\\w|\\W|\\d|\\D|\\s|\\S/g, ' ')
      .replace(/\\(.)/g, '$1')
      .replace(/\(\?[:=!<][^)]*\)|[()[\]{}^$*+?]/g, ' ');
    for (const token of cleaned.split(/[^A-Za-z0-9_.$-]+/)) {
      const term = token.replace(/^[.$-]+|[.$-]+$/g, '');
      if (identifierGrade(term) && !out.includes(term)) out.push(term);
      if (out.length >= MAX_TERMS_PER_LOOKUP) return out;
    }
  }
  return out;
}

/** The pattern a grep-family argv searches for, or null for a pipe filter / no pattern. */
export function patternFromSearchArgv(program, argv) {
  const patterns = [];
  const positionals = [];
  const valueShort = VALUE_SHORT_BY_PROGRAM[program] ?? GREP_VALUE_SHORT;
  let recursive = !STDIN_UNLESS_RECURSIVE.has(program);
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!tok.startsWith('-') || tok.length === 1) {
      positionals.push(tok);
      continue;
    }
    if (tok.startsWith('--')) {
      // `--recursive` makes a grep a file search as `-r` does, and only this branch sees it.
      if (GREP_RECURSIVE.test(tok)) recursive = true;
      const eq = tok.indexOf('=');
      const flag = eq > 0 ? tok.slice(0, eq) : tok;
      if (flag === '--regexp') {
        const value = eq > 0 ? tok.slice(eq + 1) : argv[++i];
        if (value !== undefined) patterns.push(value);
      } else if (eq < 0 && (LONG_VALUE_FLAGS.has(flag) || (program === 'rg' && RG_LONG_VALUE_FLAGS.has(flag)))) {
        i += 1;
      }
      continue;
    }
    // A short flag or a cluster of them (`-rn`, `-rne name`, `-A3`): the first
    // letter that takes a value takes the rest of the cluster, else the next token.
    if (GREP_RECURSIVE.test(tok)) recursive = true;
    for (let k = 1; k < tok.length; k++) {
      if (!valueShort.has(tok[k])) continue;
      const value = k + 1 < tok.length ? tok.slice(k + 1) : argv[++i];
      if (tok[k] === 'e' && value !== undefined) patterns.push(value);
      break;
    }
  }
  if (patterns.length === 0 && positionals.length > 0) patterns.push(positionals.shift());
  // A grep with no path and no recursive flag reads stdin: `… | grep x` is a
  // filter on output the agent already has, not a search for a name.
  if (!recursive && positionals.length === 0) return null;
  return patterns.length > 0 ? patterns.join('|') : null;
}

/**
 * The identifier-grade terms a shell command searches the repo for. Walks every
 * segment `resolve` finds (`a && b`, `$(…)`), so `git grep` and a search inside
 * a pipeline both count; a `grep` used as a pipe filter does not.
 */
export function lookupTermsFromCommand(command, cwd) {
  if (typeof command !== 'string' || command.length === 0) return [];
  const terms = [];
  // The resolver reads backslashes as shell escapes, so a regex class or a word
  // boundary (`\bkg_atoms\b`) would reach the parser as a letter glued to the
  // name. They only widen or narrow a match, never name anything: drop them here.
  const plain = command.replace(/\\[bBwWdDsS]/g, ' ');
  for (const call of resolveCommand(plain, cwd)) {
    let program = call.program;
    let argv = call.argv;
    if (program === 'git' && argv[0] === 'grep') {
      program = 'git-grep'; // grep's flags, and always a file search
      argv = argv.slice(1);
    }
    if (!SEARCH_PROGRAMS.has(program)) continue;
    const pattern = patternFromSearchArgv(program, argv);
    if (!pattern) continue;
    for (const term of termsFromPattern(pattern)) {
      if (!terms.includes(term)) terms.push(term);
      if (terms.length >= MAX_TERMS_PER_LOOKUP) return terms;
    }
  }
  return terms;
}

// ── Local state: the stoplist and the per-session counters ─────────────────

function stateDir() {
  // Read at call time, not import time: the hook is spawned per tool call, so
  // the two agree in production, and a test can point `HARBOR_HOME` at a
  // temporary home after importing the module.
  const home = process.env.HARBOR_HOME;
  const base = typeof home === 'string' && home.trim() !== '' ? home : HARBOR_DIR;
  const dir = join(base, 'lookups');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

function readJson(path, fallback) {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(path, value) {
  try {
    writeFileSync(path, JSON.stringify(value));
  } catch {
    // Fail open: a state write that cannot land costs one duplicate lookup, never a stall.
  }
}

const STOPLIST_FILE = 'terms.json';
const STOPLIST_MAX_TERMS = 2000;

/**
 * Note that `term` was looked up in `sessionId`, and say whether it is still a
 * lookup rather than a topic: fewer than `STOPLIST_SESSIONS` distinct sessions
 * have asked for it. The file holds `{ term: [sessionId, …] }`, capped.
 */
export function termStillRare(term, sessionId) {
  const path = join(stateDir(), STOPLIST_FILE);
  const seen = readJson(path, {});
  const sessions = Array.isArray(seen[term]) ? seen[term] : [];
  if (!sessions.includes(sessionId)) {
    sessions.push(sessionId);
    seen[term] = sessions.slice(-STOPLIST_SESSIONS);
    const keys = Object.keys(seen);
    if (keys.length > STOPLIST_MAX_TERMS) for (const k of keys.slice(0, keys.length - STOPLIST_MAX_TERMS)) delete seen[k];
    writeJson(path, seen);
  }
  return sessions.length < STOPLIST_SESSIONS;
}

/** `{ asked: [term…], misses }` for one session. */
function sessionState(sessionId) {
  const path = join(stateDir(), `${sessionId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
  return { path, state: readJson(path, { asked: [], misses: 0 }) };
}

/**
 * Claim `term` for this session: false when it was already asked, when the
 * session has used its lookups, or when a run of empty answers suspended the
 * channel. Claiming counts toward the session cap even if the answer is empty,
 * so a graph with nothing to say costs a bounded number of round trips.
 */
export function claimLookup(sessionId, term) {
  const { path, state } = sessionState(sessionId);
  if (state.misses >= LOOKUP_MISS_BACKOFF) return false;
  if (state.asked.length >= MAX_LOOKUPS_PER_SESSION) return false;
  if (state.asked.includes(term)) return false;
  state.asked.push(term);
  writeJson(path, state);
  return true;
}

/** Record whether the server answered; a hit resets the miss run. */
export function noteLookup(sessionId, served) {
  const { path, state } = sessionState(sessionId);
  state.misses = served ? 0 : state.misses + 1;
  writeJson(path, state);
}

export const LOOKUP_LIMITS = Object.freeze({
  STOPLIST_SESSIONS,
  MAX_LOOKUPS_PER_SESSION,
  LOOKUP_MISS_BACKOFF,
  MAX_TERMS_PER_LOOKUP,
});
