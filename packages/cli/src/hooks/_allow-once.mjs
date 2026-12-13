// The code on a refusal, and the two things a person can do with it.
//
// A refusal carries a short code. `harbor allow-once <code>` lifts the rule for that one
// command, and `harbor dispute` names the same code to say the rule is wrong.
//
// The code is derived: `refusalCode(ruleId, fingerprint)` hashes the rule and exactly what it
// refused, so an allow-once matches a retry of the same command and nothing else. Both files
// stay on this machine.
//
// This is coordination, not a security boundary: an agent with a shell can write either file.
// What the hook does refuse is the agent typing `harbor allow-once` itself (`personOnlyVerb`).

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { HARBOR_DIR, lockWithin } from './_shared.mjs';
import { basename } from './_resolve-command.mjs';

/** What this machine refused recently, by code. Read by `allow-once` and `dispute`. */
export const REFUSALS_PATH = join(HARBOR_DIR, 'refusals.json');

/** The one-shot exceptions a person granted, consumed by the hook on the next match. */
export const ALLOW_ONCE_PATH = join(HARBOR_DIR, 'allow-once.json');

/** How long a granted exception waits for its call: ten minutes. */
export const ALLOW_ONCE_TTL_MS = 10 * 60_000;

/** How long a refusal can still be lifted or disputed by its code. */
export const REFUSAL_TTL_MS = 24 * 60 * 60_000;

/** A bound on `refusals.json`, so a session refused in a loop cannot grow it forever. */
const REFUSALS_MAX = 50;

/**
 * Crockford's base32: no I, L, O or U, so a code read aloud or retyped from a screenshot
 * cannot be mistaken for another. `normalizeCode` maps the look-alikes back.
 */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export const CODE_LENGTH = 6;

/** The six-character code for one rule refusing one call. */
export function refusalCode(ruleId, fingerprint) {
  const digest = createHash('sha256').update(`${ruleId}\0${fingerprint}`).digest();
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[digest[i] & 31];
  return code;
}

/** A code as a person typed it: any case, with stray spaces or dashes, `O` for `0`. */
export function normalizeCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

function readList(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(parsed?.entries) ? parsed.entries.filter((e) => e && typeof e.code === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Written whole through a rename, so a hook reading while another writes sees the old
 * list or the new one, never half of either.
 */
function writeList(path, entries) {
  mkdirSync(HARBOR_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ entries }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * How long a writer waits for another one on the same list. Every section is a read and
 * a rename, so a live holder is gone in milliseconds; parallel PreToolUse hooks are the
 * common case this covers, and the bound keeps a wedged lock from stalling a tool call.
 */
const LIST_LOCK_WAIT_MS = 250;

/**
 * Every read-modify-write of either list runs under the hooks' lock. The rename
 * alone kept readers from seeing a torn file, but two writers could still each read the
 * same list: two parallel tool calls both spent one grant (a one-shot that let two
 * calls through), and two refusals written at once kept only one of them.
 */
function underLock(path, waitMs, section) {
  const release = lockWithin(path, waitMs);
  if (release === null) return { held: false };
  try {
    return { held: true, value: section() };
  } finally {
    release();
  }
}

function expired(entry, ttlMs, now) {
  const at = Date.parse(entry.at ?? '');
  return !Number.isFinite(at) || now - at > ttlMs;
}

/**
 * Remember a refusal so its code can be lifted or disputed. Best-effort: a hook that
 * cannot write this file still refuses, and the code in its message still names the rule.
 */
export function noteRefusal(entry, now = Date.now()) {
  try {
    underLock(REFUSALS_PATH, LIST_LOCK_WAIT_MS, () => {
      const kept = readList(REFUSALS_PATH).filter((e) => e.code !== entry.code && !expired(e, REFUSAL_TTL_MS, now));
      kept.push({ ...entry, at: new Date(now).toISOString() });
      writeList(REFUSALS_PATH, kept.slice(-REFUSALS_MAX));
    });
  } catch {
    // best-effort.
  }
}

/** The refusal behind a code, while it can still be acted on, or `null`. */
export function findRefusal(code, now = Date.now()) {
  const wanted = normalizeCode(code);
  if (wanted === '') return null;
  const found = readList(REFUSALS_PATH).find((e) => e.code === wanted);
  return found !== undefined && !expired(found, REFUSAL_TTL_MS, now) ? found : null;
}

/**
 * Grant one call through the rule that refused `refusal`. A second grant for the same code
 * replaces the first, so typing it twice does not let two calls through.
 */
export function grantAllowOnce(refusal, reason, now = Date.now()) {
  const grant = {
    code: refusal.code,
    ruleId: refusal.ruleId,
    reason,
    at: new Date(now).toISOString(),
    expiresAt: new Date(now + ALLOW_ONCE_TTL_MS).toISOString(),
  };
  // A person typed this, so it can wait longer than a hook, and it says so when it
  // cannot write rather than reporting a grant that a racing hook wrote over.
  const done = underLock(ALLOW_ONCE_PATH, 3_000, () => {
    const kept = readList(ALLOW_ONCE_PATH).filter((e) => e.code !== refusal.code && !expired(e, ALLOW_ONCE_TTL_MS, now));
    kept.push(grant);
    writeList(ALLOW_ONCE_PATH, kept);
  });
  if (!done.held) {
    throw new Error('Another Harbor process is writing the allow-once list. Run the same command again in a moment.');
  }
  return grant;
}

/**
 * The grants still waiting for their call, by code. Read only when a rule is about to
 * refuse, so a machine with no grants pays one failed read on that path and nothing on
 * any other.
 */
export function liveGrants(now = Date.now()) {
  const live = new Map();
  for (const e of readList(ALLOW_ONCE_PATH)) {
    if (!expired(e, ALLOW_ONCE_TTL_MS, now)) live.set(e.code, e);
  }
  return live;
}

/**
 * Remove these grants, because the call they were for is about to run. `false` when the
 * file could not be rewritten.
 *
 * A failed removal refuses, since a grant that survived its call would let the next
 * identical call through. The list is read again under the lock and every code must still
 * be there, so a parallel tool call that spent a grant first wins and this one is refused.
 */
export function takeGrants(codes, now = Date.now()) {
  try {
    const used = new Set(codes);
    const done = underLock(ALLOW_ONCE_PATH, LIST_LOCK_WAIT_MS, () => {
      const current = readList(ALLOW_ONCE_PATH).filter((e) => !expired(e, ALLOW_ONCE_TTL_MS, now));
      const present = new Set(current.map((e) => e.code));
      if (![...used].every((c) => present.has(c))) return false;
      writeList(
        ALLOW_ONCE_PATH,
        current.filter((e) => !used.has(e.code))
      );
      return true;
    });
    return done.held && done.value === true;
  } catch {
    return false;
  }
}

/**
 * The CLI verbs whose words must be a person's, never the agent's.
 *
 * These verbs switch Harbor off or change what it enforces, so an agent running them could
 * undo its own guardrails. Every form is refused, the lists too:
 *   - `off`, `on`, `uninstall`, `logout`: no fire is recorded and the workspace never sees it.
 *   - `bind`, `login`: `bind` can move a repo to another Space or turn Harbor on in a repo
 *     left off, and the agent cannot tell which before it runs.
 *   - `local`: sends the install secret to whatever answers on `HARBOR_LOCAL_PORT`.
 *   - `review`, `rules`, `spaces`, `howtos`, `guardrails`, `handoffs`, `home`, `settings`:
 *     they approve, edit or delete what agents learned and what governs them.
 *   - `needs`, `history`, `instructions`, `memory`, `skills`, `plugins`, `restore`: they
 *     write the agents' own rules files, notes, skills and settings, or undo such writes.
 */
const PERSON_ONLY_VERBS = new Set(['allow-once', 'bind', 'dispute', 'guardrails', 'handoffs', 'history', 'home', 'howtos', 'instructions', 'local', 'login', 'logout', 'memory', 'needs', 'off', 'on', 'plugins', 'projects', 'restore', 'review', 'rules', 'settings', 'skills', 'spaces', 'telemetry', 'uninstall']);

/**
 * The CLI's second names for a verb (`VERB_ALIASES` in `src/index.ts`; `parity.test.ts`
 * pins them). The CLI runs the original for each, so the guard reads them as the
 * original too: `harbor fix` is `harbor needs`, and an agent typing the page's name
 * must meet the same refusal as one typing the command's.
 */
export const CLI_VERB_ALIASES = Object.freeze({
  fix: 'needs',
  blocked: 'guardrails',
  changes: 'history',
});

/** The verb the CLI runs for what was typed: an alias read as its original. */
function canonicalVerb(verb) {
  return verb !== null && Object.hasOwn(CLI_VERB_ALIASES, verb) ? CLI_VERB_ALIASES[verb] : verb;
}

/**
 * The CLI's flags that take a value. Keep in sync with `VALUE_FLAGS` in
 * `src/index.ts`; `parity.test.ts` pins them, because the verb below is only found the
 * way the CLI finds it if both skip the same values.
 */
export const CLI_VALUE_FLAGS = new Set([
  'workspace', 'project', 'cwd', 'days', 'because', 'server', 'server-package', 'space', 'image',
]);

/**
 * Every npm name the CLI is published under, the same in both editions: either
 * one switches this machine's guardrails off, and both are on the public
 * registry, so an agent can `npx` the one this machine never installed.
 */
const CLI_PACKAGES = ['harborloop', 'harborloop-teams'];

/** `harbor`, an npm name the CLI is published under, and either through a version pin the resolver left on. */
function isHarbor(program) {
  const name = basename(String(program ?? '')).replace(/@.*$/, '').replace(/\.exe$/i, '');
  return name === 'harbor' || CLI_PACKAGES.includes(name);
}

/**
 * The CLI started by a file, not by its name. Each of these runs every verb above:
 *   - `harbor.sh`, the plugin's script, which runs `npx harborloop@<v> "$@"`;
 *   - the package's own entry under Node or Bun: `harbor.mjs` and `<package>/dist/index.js`;
 *   - the compiled binary as `.harbor-runtime`, the copy a cross-device install parks in
 *     `~/.harbor/bin`.
 * A bare `dist/index.js` is half the packages on npm, so that one is matched by its path.
 */
const CLI_FILES = new Set(['harbor.sh', 'harbor.mjs', '.harbor-runtime']);
const CLI_ENTRY_PATHS = CLI_PACKAGES.map((name) => `/${name}/dist/index.js`);

/** What runs a file it is handed: the shells, `source` and `.`, and Node or Bun. */
const FILE_RUNNERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'source', '.', 'node', 'nodejs', 'bun']);

/** A runner's flags whose value is the next word, which is then not the file. */
const RUNNER_VALUE_FLAGS = new Set(['-o', '+o', '-O', '+O', '-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions']);

/** A runner's flags that run code given on the line, so no file runs at all. */
const INLINE_CODE_FLAGS = new Set(['-e', '--eval', '-p', '--print']);

function isCliFile(path) {
  const raw = String(path ?? '');
  return CLI_FILES.has(basename(raw).replace(/\.exe$/i, '')) || CLI_ENTRY_PATHS.some((entry) => `/${raw}`.endsWith(entry));
}

/**
 * The words `harbor` itself is given by this call, or `null` when the call does not run
 * the CLI: by its name, by its file, or by a runner handed its file. An ordinary
 * `node script.js off` or `sh build.sh logout` is `null`.
 */
function cliArgv(call) {
  const argv = Array.isArray(call.argv) ? call.argv : [];
  if (isHarbor(call.program) || isCliFile(call.rawProgram ?? call.program)) return argv;
  if (!FILE_RUNNERS.has(basename(String(call.program ?? '')))) return null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (INLINE_CODE_FLAGS.has(arg)) return null;
    if (RUNNER_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('-') || arg.startsWith('+')) continue;
    return isCliFile(arg) ? argv.slice(i + 1) : null;
  }
  return null;
}

/**
 * `{ verb, flags }` for `harbor <argv>`, read exactly as `parseArgs` in `src/index.ts`
 * reads it: the verb is the first word that is neither a flag nor a value flag's value,
 * and a bare `--` ends the words only after `check`.
 *
 * Why not "any word that is a verb". It was, while the verbs were `allow-once`
 * and `dispute`, which nothing else says. `on`, `off` and `uninstall` are words other
 * commands carry (`harbor check npm uninstall x`), and the first verb-shaped word is
 * not the verb either: `harbor --project check off` runs `off`.
 */
export function cliCall(argv) {
  const words = Array.isArray(argv) ? argv.map((a) => String(a)) : [];
  let verb = null;
  // Name to value, the last one winning, as `parseArgs` keeps them: `true` for a bare
  // flag, the text after `=` otherwise.
  const values = new Map();
  for (let i = 0; i < words.length; i += 1) {
    const arg = words[i];
    if (arg === '--') {
      if (verb === 'check') break;
      continue;
    }
    if (arg.startsWith('--')) {
      const [name, ...rest] = arg.slice(2).split('=');
      const next = words[i + 1];
      if (rest.length > 0) values.set(name, rest.join('='));
      else if (CLI_VALUE_FLAGS.has(name) && next !== undefined && !next.startsWith('-')) {
        values.set(name, next);
        i += 1;
      } else values.set(name, true);
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      values.set(arg.slice(1), true);
      continue;
    }
    if (verb === null) verb = arg;
  }
  // Help is only help when the CLI will read it as help: a bare `--help` or `-h`
  // that no later `--help=1` overrode. Otherwise the CLI RUNS the verb, and an
  // exemption here would let an agent through with it.
  const flags = new Set(
    [...values].filter(([name, value]) => !(name === 'help' || name === 'h') || value === true).map(([name]) => name)
  );
  return { verb, flags };
}

/**
 * The person-only verb a resolved call runs, as the refusal names it (`off`), or `null`.
 *
 * The agent reads the code in its own refusal. Told "a person can run `harbor
 * allow-once K7Q2XM`", a model with a shell runs it, and the exception goes on the record
 * with a reason the person never typed. So the hook refuses the agent's own call to
 * these verbs; a person's terminal, or Claude Code's `!` prefix, never passes through
 * this hook.
 *
 * `--help` on any of them only prints, as it does in the CLI, so it is let through.
 */
export function personOnlyVerb(calls) {
  for (const call of Array.isArray(calls) ? calls : []) {
    const argv = call ? cliArgv(call) : null;
    if (argv === null) continue;
    const { verb: typed, flags } = cliCall(argv);
    if (flags.has('help') || flags.has('h')) continue;
    const verb = canonicalVerb(typed);
    if (verb !== null && PERSON_ONLY_VERBS.has(verb)) return verb;
    // `init --local` / `--server` sends the install secret to the server it names, and
    // `login` is already the person's. An agent pointing it at a port it listens on
    // would catch the secret, so the local sign-in through `init` is the person's too.
    if (verb === 'init' && (flags.has('local') || flags.has('server'))) return 'init --local';
  }
  return null;
}
