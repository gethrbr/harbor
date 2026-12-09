// Harbor Guard's leak catch.
//
// Every way round a read rule ends in the same place: a secret's value in a tool's output.
// The read rules judge a call before it runs, from how it names the file, so a name built at
// run time (`open('.e' + 'nv')`) or an unlisted tool is not seen. This looks at what came
// back, after the call, so it does not care how the file was named.
//
// Only for read rules set to Block or Hold; a Watch rule already counts each read. A call a
// read rule matched is not a leak, even if a person approved it. It stops nothing: it only
// lets a person hear in time to rotate the secret. Never throws.

import { readdirSync, readFileSync, statSync } from 'node:fs';

import { absolutePath, armedReadRules, fileMatches } from './_file-guardrail.mjs';
import { shellReadPaths, toolReadPaths } from './_action-command.mjs';
import { HOME } from './_shared.mjs';
import { homeNow, isAbsolutePath, matchForm, onWindows, pathApi } from './_os-path.mjs';

// `node:path` for the platform the hook answers for (`_os-path.mjs`).
const dirname = (path) => pathApi().dirname(path);
const join = (...parts) => pathApi().join(...parts);
const resolve = (...parts) => pathApi().resolve(...parts);

/** The home, read at call time on Windows (`USERPROFILE`), the import-time one elsewhere. */
const home = () => (onWindows() ? homeNow() || HOME : HOME);

/** One file however it is spelled: on Windows the separator and the case do not matter. */
const fileKey = (path) => matchForm(resolve(path));

/** A `.env` file's name at the end of a path, with either separator on Windows. */
const dotenvName = () => (onWindows() ? /(?:^|[\\/])\.env[^\\/]*$/ : /(?:^|\/)\.env[^/]*$/);

/** A guarded file larger than this is not read: a secrets file is small. */
const SECRET_FILE_MAX_BYTES = 64 * 1024;

/** The tool's output read for values, at most. A secret printed past this is not seen. */
const OUTPUT_MAX_CHARS = 1_000_000;

/** A value shorter than this never counts: `true`, `5432` and `us-east-1` are not secrets. */
const VALUE_MIN_LENGTH = 12;

/** Outside a `.env`, only the values of keys named like a secret count. */
const SECRET_KEY = /(?:secret|token|key|pass|auth|credential|data)/i;

/** The home files the built-in read rules name, relative to `~`. A rule decides each. */
const HOME_FILES = ['.aws/credentials', '.aws/config', '.kube/config', '.npmrc', '.netrc', '.pgpass'];

/** The repo root above `cwd`: the nearest folder holding `.git`, or `null`. */
function repoRoot(cwd) {
  let dir = cwd;
  for (let i = 0; i < 40; i += 1) {
    try {
      statSync(join(dir, '.git'));
      return dir;
    } catch {
      // not here; one folder up.
    }
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

/** Names in a folder, or none. */
function namesIn(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Every file a guarded secret could come from, before the rules decide. */
function candidateFiles(cwd) {
  const out = new Set();
  const root = repoRoot(cwd);
  for (const dir of new Set([cwd, root].filter((d) => isAbsolutePath(d)))) {
    for (const name of namesIn(dir)) {
      if (name.startsWith('.env') || name.endsWith('.pem')) out.add(join(dir, name));
    }
  }
  const homeDir = home();
  if (typeof homeDir === 'string' && homeDir !== '') {
    for (const rel of HOME_FILES) out.add(join(homeDir, rel));
    for (const name of namesIn(join(homeDir, '.ssh'))) {
      if (name.startsWith('id_') && !name.endsWith('.pub')) out.add(join(homeDir, '.ssh', name));
    }
  }
  return [...out];
}

/** A regular file's text under the cap, or `null`. */
function smallFileText(path) {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > SECRET_FILE_MAX_BYTES) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** Long enough, and two kinds of character among lower, upper, digit and symbol. */
function secretLike(token) {
  if (token.length < VALUE_MIN_LENGTH) return false;
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((kind) => kind.test(token)).length;
  return kinds >= 2;
}

/**
 * The values in a secrets file that would give it away if printed. Never a key's name, so
 * the read rules' own remedy (`grep -o '^NAME='`) prints nothing that counts.
 */
export function secretValues(text, isDotenv) {
  const out = new Set();
  const lines = String(text).split(/\r?\n/);
  const isKey = lines.some((line) => /^-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line.trim()));
  for (const raw of lines) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';') || line.startsWith('-----')) continue;
    const at = line.search(/[=:]/);
    let value;
    if (at === -1) {
      // A private key's body, or `.netrc`'s `machine h login u password p`.
      if (isKey) value = line;
      else {
        const words = line.split(/\s+/);
        const index = words.findIndex((word) => /^pass(?:word|wd)?$/i.test(word));
        value = index === -1 ? '' : (words[index + 1] ?? '');
      }
    } else {
      const name = line.slice(0, at);
      if (!isDotenv && !isKey && !SECRET_KEY.test(name)) continue;
      value = line.slice(at + 1);
    }
    for (const token of value.split(/[\s"'`,]+/)) if (secretLike(token)) out.add(token);
  }
  return [...out];
}

/** The tool's output as one string, whatever shape the host sent it in. */
function outputText(toolResponse) {
  if (typeof toolResponse === 'string') return toolResponse.slice(0, OUTPUT_MAX_CHARS);
  if (toolResponse === null || toolResponse === undefined) return '';
  try {
    return JSON.stringify(toolResponse).slice(0, OUTPUT_MAX_CHARS);
  } catch {
    return '';
  }
}

/**
 * The files a read rule matched in this call before it ran, so a person already had their
 * say about each. Only those are excused: `cat .env; python3 -c "...'.e'+'nv.prod'..."`
 * still counts for the second file.
 */
function filesRulesSaw(toolName, toolInput, cwd, rules) {
  const command = typeof toolInput?.command === 'string' ? toolInput.command : '';
  const paths =
    toolName === 'Bash' ? shellReadPaths(command, cwd) : toolReadPaths(toolName, toolInput, cwd);
  const seen = new Set();
  for (const path of paths) {
    const call = { tool: 'Read', path: absolutePath(path, cwd), cwd };
    if (rules.some((rule) => fileMatches(rule, call))) seen.add(fileKey(call.path));
  }
  return seen;
}

/**
 * The guarded secrets this tool call's output gave away, as `[{ rule, path }]`, one per file.
 *
 * `toolName` is in Claude's vocabulary (`Bash`, `Read`, `Grep`), as `adoptHookInput` leaves it.
 * Empty when no read rule is at Block or Hold, for a file a rule matched in the call itself,
 * or on any error.
 */
export function leakedSecrets({ toolName, toolInput, toolResponse, cwd, originUrl }) {
  try {
    if (toolName !== 'Bash' && toolName !== 'Read' && toolName !== 'Grep') return [];
    if (!isAbsolutePath(cwd)) return [];
    const rules = armedReadRules(originUrl);
    if (rules.length === 0) return [];
    const output = outputText(toolResponse);
    if (output.length < VALUE_MIN_LENGTH) return [];
    const excused = filesRulesSaw(toolName, toolInput, cwd, rules);

    const leaks = [];
    for (const path of candidateFiles(cwd)) {
      if (excused.has(fileKey(path))) continue;
      const rule = rules.find((r) => fileMatches(r, { tool: 'Read', path, cwd }));
      if (rule === undefined) continue;
      const text = smallFileText(path);
      if (text === null) continue;
      const isDotenv = dotenvName().test(path);
      if (secretValues(text, isDotenv).some((value) => output.includes(value))) leaks.push({ rule, path });
    }
    return leaks;
  } catch {
    return [];
  }
}
