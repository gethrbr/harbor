// Which guarded actions a tool call takes. Read at PreToolUse, on this machine only.
//
// The call is checked, not the prompt: a prompt rarely names an action (deploy, push,
// delete, publish, send, spend), but the command always does. The server is asked only
// for the rules about the action's name (`_action-rules.mjs`). The one request that
// carries the command is `fitRules` (`POST /context/action-fit`, credentials redacted, cut
// to 2,000 characters, not stored), and only when a rule is about the action.
//
// Programs, not strings: every check compares a resolved program and its argv
// (`_resolve-command.mjs`), so `cat <<EOF ... git push ... EOF` is a `cat`.
//
// Non-adversarial by construction, like the resolver. Fails open: any error is "no action".

import { accessSync, closeSync, constants as fsConstants, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';

import { basename, CONTINUES, expandVariables, insideArithmetic, resolve as resolveCommand, shellAssignments } from './_resolve-command.mjs';
import { mcpCallOf, writesSql } from './_mcp-guardrail.mjs';
import { classifyCall, expandVars } from './_target-class.mjs';
import { spendReason } from './_spend-command.mjs';
import { rememberedRealpath, setupHomes, setupPathKind, withPathMemo } from './_file-guardrail.mjs';
import { dirname, resolve as pathResolve } from 'node:path';
import { absoluteOn, expandHome, homeNow, isAbsolutePath, onWindows } from './_os-path.mjs';

/** The actions a rule can be labelled with (backend `ACTION_GUARD_ACTIONS`). */
/**
 * Where a shell command can start: the top, after an operator, a group or a new line, or after
 * a keyword (`then cd x`). A pattern that only knew `;&|(` missed a `cd` on a second line.
 * `{` and `!` start one only before a blank, as bash reads them (`{ cd x; }`, `! cd x`), and
 * `}` never does: `"${DATABASE_URL}_shadow"` starts nothing. `)` always may (`a)cd x` in a
 * `case`); the quote after `$(mktemp)` it finds is no command word (`plainCommandWord`).
 */
export const COMMAND_START = String.raw`(?:^|(?:[;&|()\n\x60]|[{!](?=\s))\s*|\b(?:then|do|else|elif|if|while|until|time)\s+)(?:[A-Za-z_]\w*=\S*\s+)*(?:(?:builtin|command)\s+)?`;

/**
 * The command with the text that cannot run blanked to spaces, same length, so a position in
 * it is a position in the command: single quotes, quoted heredoc bodies, comments, and double
 * quotes with no `$` or backtick (`git commit -m "fix the cd walk"`). Under `eval` or `alias`
 * nothing is blanked, since their text runs.
 */
function runningText(command) {
  const raw = String(command);
  if (/(?:^|[\s;&|(){}!`])(?:eval|alias)(?=$|[\s;&|()])/.test(raw)) return { text: raw, exact: false };
  const text = withoutLiteralText(raw);
  // Read one character at a time, nesting followed (`withoutDoubleQuotedText`): `exact`, and
  // every character left in it can run, a newline included.
  const exact = withoutDoubleQuotedText(text);
  if (exact !== null) return { text: exact, exact: true };
  // What that reader cannot follow: spans paired first, then only those with no `$` or backtick
  // blanked: a pattern that skipped `"typecheck $?"` paired its closing quote with the next
  // span's opening one. With a `$(` or backtick anywhere, quotes can nest
  // (`"$(echo "x"; cd y)"`), which no flat pairing reads right, so nothing double-quoted is
  // blanked (security review: fail closed).
  if (/\$\(|`/.test(text)) return { text, exact: false };
  return { text: text.replace(/"(?:[^"\\]|\\.)*"/g, (span) => (/[$`]/.test(span) ? span : ' '.repeat(span.length))), exact: false };
}

/**
 * `text` (already passed through `withoutLiteralText`) with the literal part of every
 * double-quoted string blanked to spaces, same length, and what runs inside it kept: a
 * `$(...)`, a backtick and the quote characters themselves. Nesting is followed
 * (`"$(echo "a; b")"`): the inner `"a; b"` is text, the `echo` runs. So code handed to an
 * interpreter (`node -e "require('./x')"`) is no command, even when the line holds a `$(`.
 *
 * `null` for anything it cannot read exactly, and the caller then keeps the text whole, as
 * before (fail closed): an unclosed quote or substitution, a backslash before a newline inside
 * double quotes (the shell joins the lines), a `${...}` holding a quote, backtick or `$(`, and
 * inside a `$(...)` a `#`, a `$'...'`, a heredoc or a `case` (whose `)` closes nothing).
 */
function withoutDoubleQuotedText(text) {
  const out = text.split('');
  // Each frame: `{ kind: 'top' | 'sub' | 'dq', depth }`; `depth` counts a `sub`'s open parens.
  const stack = [{ kind: 'top', depth: 0 }];
  // Heredocs opened on the current top-level line: their bodies start at the next newline.
  const pending = [];
  for (let i = 0; i < text.length; i += 1) {
    const frame = stack[stack.length - 1];
    const c = text[i];
    const next = text[i + 1];
    if (c === '`') {
      // An old-style substitution ends at the first backtick not after a backslash, whatever
      // quotes it holds. Kept whole: everything in it runs.
      let j = i + 1;
      while (j < text.length && text[j] !== '`') j += text[j] === '\\' ? 2 : 1;
      if (j >= text.length) return null;
      i = j;
      continue;
    }
    if (c === '$' && next === '{') {
      const end = text.indexOf('}', i + 2);
      if (end === -1 || /["'`]|\$\(/.test(text.slice(i + 2, end))) return null;
      i = end;
      continue;
    }
    if (c === '$' && next === '(') {
      stack.push({ kind: 'sub', depth: 0 });
      i += 1;
      continue;
    }
    if (frame.kind === 'dq') {
      if (c === '"') {
        stack.pop();
        continue;
      }
      if (c === '\\') {
        if (next === '\n' || next === undefined) return null;
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 1;
        continue;
      }
      out[i] = ' ';
      continue;
    }
    // `top` or `sub`: shell code.
    if (c === '\\') {
      i += 1;
      continue;
    }
    if (c === '"') {
      stack.push({ kind: 'dq', depth: 0 });
      continue;
    }
    if (frame.kind === 'top') {
      // `withoutLiteralText` blanked every single quote it could read here; one left means it
      // gave up on the text.
      if (c === "'") return null;
      // A heredoc's opener (`<<'EOF'`) is passed over whole. A quoted body is blanked already.
      if (c === '<' && next === '<') {
        if (text[i + 2] === '<') {
          i += 2;
          continue;
        }
        const heredoc = heredocAt(text, i, out.slice(0, i).join(''));
        if (heredoc === null) return null;
        pending.push(heredoc);
        i += heredoc.length - 1;
        continue;
      }
      if (c === '\n' && pending.length > 0) {
        // An unquoted body is text like a double-quoted string. Only one with nothing that runs
        // in it is blanked here; a `$(`, a backtick or a line ending in a backslash gives up.
        // The newlines up to the end line are blanked too: no command starts inside a body.
        out[i] = ' ';
        let at = i + 1;
        for (const { delimiter, literal } of pending) {
          let found = false;
          while (at <= text.length) {
            const newline = text.indexOf('\n', at);
            const end = newline === -1 ? text.length : newline;
            const line = text.slice(at, end);
            const start = at;
            at = end + 1;
            if (line.trim() === delimiter) {
              found = true;
              break;
            }
            if (end < text.length) out[end] = ' ';
            if (literal) continue;
            if (/\$\(|`|\\$/.test(line)) return null;
            for (let k = start; k < end; k += 1) out[k] = ' ';
          }
          if (!found) return null;
        }
        pending.length = 0;
        i = at - 2;
      }
      continue;
    }
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end === -1) return null;
      for (let k = i; k <= end; k += 1) out[k] = ' ';
      i = end;
      continue;
    }
    // `$'...'` takes `\'` as a character, which a plain search for the closing quote misreads.
    if (c === '#' || (c === '$' && next === "'") || (c === '<' && next === '<') || (c === 'c' && /^case\b/.test(text.slice(i, i + 5)))) {
      return null;
    }
    if (c === '(') frame.depth += 1;
    else if (c === ')') {
      if (frame.depth > 0) frame.depth -= 1;
      else {
        // The `)` that closes a substitution starts no command: `"$((L+30))p"` and
        // `$(a)$(b)` run no program `p` or `$`.
        out[i] = ' ';
        stack.pop();
      }
    }
  }
  return stack.length === 1 && pending.length === 0 ? out.join('') : null;
}

/**
 * Whether a command word is one the shell runs as written, so it cannot turn out to be `cd`:
 * no quote, backslash or `$` in it, or exactly one variable (`$P`, `"${P}"`) the command opens
 * by setting to an absolute path (`fixedLeadingValue`). Any other (`"cd"`, `c\\d`, `$C`,
 * `$'c\\x64'`) could be `cd` (security review).
 */
function plainCommandWord(word, command) {
  if (!/['"\\$`]/.test(word)) return true;
  // Only quotes (the `"` after `$(mktemp)`, read from its `)`): nothing to run. Braces too:
  // the `}"` after the `)` of `"${r:-(none)}"` spells no program.
  if (/^['"{}]+$/.test(word)) return true;
  // A program word with a slash is run as a file, never as a builtin, so it is no `cd`:
  // `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless`. Only quotes
  // around it: a `$`, a backtick or a backslash could still spell anything.
  if (!/[$`\\]/.test(word) && word.replace(/["']/g, '').includes('/')) return true;
  const variable = /^"?\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?"?$/.exec(word);
  return variable !== null && fixedLeadingValue(variable[1], command) !== null;
}

/**
 * The word the shell runs as the command at `at`, past any assignments, their values read with
 * their quotes (`UA="Mozilla/5.0 (Mac; Intel)" curl ...` runs `curl`), and past `builtin` and
 * `command` (`COMMAND_START` passes them too), or `''` when the line holds only assignments.
 * `null`, and the caller judges the word as it was found, when a word holds a `$(`, a backtick
 * or a quote the reader cannot close.
 */
function commandWordPast(text, at) {
  let i = at;
  for (;;) {
    while (text[i] === ' ' || text[i] === '\t') i += 1;
    const start = i;
    while (i < text.length && !/[\s;&|()<>]/.test(text[i])) {
      const c = text[i];
      if (c === '\\') i += 2;
      else if (c === "'" || c === '"') {
        const end = text.indexOf(c, i + 1);
        if (end === -1) return null;
        const inner = text.slice(i + 1, end);
        if (c === '"' && /[\\`]|\$\(/.test(inner)) return null;
        i = end + 1;
      } else if (c === '$' && text[i + 1] === '(') {
        // `r=$(dig +short $n.$t)`: the substitution is read whole, so `$n.$t)` is no program
        // word. Its own commands start at its `(` and are checked there.
        const end = substitutionEnd(text, i + 1);
        if (end === -1) return null;
        i = end + 1;
      } else if (c === '`') return null;
      else i += 1;
    }
    const word = text.slice(start, i);
    if (!/^[A-Za-z_]\w*\+?=/.test(word) && word !== 'builtin' && word !== 'command') return word;
  }
}

/**
 * The index of the `)` that closes the `(` at `open`, past nested parentheses, quotes and
 * backslashes, or `-1` when it is not closed or holds what this reader does not follow: a
 * backtick, a heredoc, a `case` (whose `a)` closes nothing) or a comment.
 */
function substitutionEnd(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (c === '\\') i += 1;
    else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end === -1) return -1;
      i = end;
    } else if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      if (j >= text.length || /[`]|\$\(/.test(text.slice(i + 1, j))) return -1;
      i = j;
    } else if (c === '`' || (c === '#' && /\s/.test(text[i - 1] ?? '')) || (c === '<' && text[i + 1] === '<')) return -1;
    else if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return /\bcase\b/.test(text.slice(open, i)) ? -1 : i;
    }
  }
  return -1;
}

/**
 * The `cd`s in a command, found with `argument` (the pattern after the word, its first group
 * the target), each only where it can run, and whether the command may change folder anywhere
 * else (`unseen`). Positions are compared, not counts, so a `cd` inside quotes can neither be
 * walked nor stand in for a real one. Unseen, and so fail closed: a running
 * `cd` no finder placed (`eval cd x`, `"$(cd x)"`), any `pushd` or `popd`, a command word that
 * quotes or escapes into `cd` (`"cd" x`, `c\d x`), and a variable given the value `cd`
 * (`C=cd; $C x`). Not unseen, on purpose: a sourced file, and an `eval` of a tool's output
 * (`eval "$(fnm env)"`). Either could write to the home directly, so knowing where it `cd`s
 * would close nothing, and counting them would make every word of `source .env && npm run dev` a
 * guess in the home's own folder.
 */
function findCds(command, argument) {
  const raw = String(command);
  const { text: running, exact } = runningText(raw);
  const hits = [];
  for (const m of raw.matchAll(new RegExp(`(${COMMAND_START})cd${argument}`, 'g'))) {
    const at = m.index + m[1].length;
    if (running.slice(at, at + 2) === 'cd') {
      const certain = exact && cdIsCertain(running, at, m.index + m[0].length);
      hits.push({ at, end: m.index + m[0].length, target: m[2], certain: certain === true, ifItEnters: certain === 'if-it-enters' });
    }
  }
  // The text where a word can be a command: every double-quoted span and every heredoc body
  // blanked too. A `cd` found in running text but not here sits inside `"..."` or a body
  // (`echo "$X; cd /tmp"`), where the shell may or may not run it: fail closed.
  const commands = withoutLiteralText(raw, { everyBody: true }).replace(/"(?:[^"\\]|\\.)*"/g, (span) => ' '.repeat(span.length));
  const placed = new Set(hits.map((hit) => hit.at));
  const inText = hits.some((hit) => commands.slice(hit.at, hit.at + 2) !== 'cd');
  const words = [...running.matchAll(/(?:^|[\s;&|(){}!`"'])(cd|pushd|popd)(?=$|[\s;&|()"'])/g)];
  const unseen =
    inText ||
    words.some((m) => m[1] !== 'cd' || !placed.has(m.index + m[0].length - m[1].length)) ||
    [...raw.matchAll(new RegExp(`(${COMMAND_START})([^\\s;&|()<>]+)`, 'g'))].some((m) => {
      // Only where the command start can run: `-m 'fix; $X'` starts nothing, but the `(` of
      // a `$(` inside double quotes does (`echo "$(c\d x)"`), so the check is on running text.
      const lead = m[1].match(/^(?:(?:then|do|else|elif|if|while|until|time)\s+|[;&|()\n`{!]?\s*)/)[0];
      if (!exact) {
        const sep = m.index + m[1].trimEnd().length - 1;
        // Past an assignment the pattern cut short, the word past it read whole
        // (`r=$(dig $n.$t); echo "${r:-(x)}"` runs no `$n.$t)`). Only there: from a `|` inside
        // quotes (`-F" | "`) the reader would take the quote for an opening one.
        const past = m[1].length > lead.length ? commandWordPast(raw, m.index + lead.length) : null;
        return (sep < 0 || running[sep] === raw[sep]) && !plainCommandWord(past ?? m[2], raw);
      }
      // Read exactly, the separator or keyword that opens it is judged where it stands: a `;` or
      // a newline inside a quoted string or a heredoc body starts nothing, whatever the pattern
      // took for assignments after it.
      if (lead !== '' && running[m.index] !== raw[m.index]) return false;
      // A backslash before a newline joins the lines, and the next line's word is checked at
      // its own start: `&& \` then `perl ...` runs no program `\`.
      if (m[2] === '\\' && raw[m.index + m[0].length] === '\n') return false;
      // The word that runs, past assignments read with their quotes (`UA="a (b; c)" curl`).
      // One the reader cannot follow is judged as the pattern found it.
      const word = commandWordPast(raw, m.index + lead.length);
      return !plainCommandWord(word ?? m[2], raw);
    }) ||
    /=["']?(?:cd|pushd|popd)["']?(?=$|[\s;&|)])/.test(raw);
  return { hits, unseen };
}

/**
 * Whether every word after the `cd` at `at` (its argument ending at `end`) runs in the folder it
 * names, read in `running` text. Only a `cd` at the top level (not in `(...)`, `$(...)`, a
 * backtick or a pipe), not the test of an `if`, `while`, `until`, `!` or a `||`, and followed
 * by nothing but `&&` (or `|| exit`, `|| { ...; exit; }`) to the end. Otherwise it may fail or be
 * skipped, or its change ends with its subshell, and the words after it may run where the
 * command was before: `cd ~/.harbor; cd /nonexistent; rm x`, `cd ~/.harbor && (cd /tmp) && rm x`,
 * `cd ~/.harbor; false && cd /tmp; rm x` (security review). `'if-it-enters'` when only a failing
 * `cd` would leave words behind (a `;`, a newline or a `||` after it): `cdPlaces` counts it
 * certain when the folder is there to enter.
 */
function cdIsCertain(running, at, end) {
  const before = running.slice(0, at);
  let depth = 0;
  for (const c of before) {
    if (c === '(') depth += 1;
    else if (c === ')') depth -= 1;
  }
  if (depth !== 0 || (before.match(/`/g) ?? []).length % 2 === 1) return false;
  const prefix = before.replace(/(?:[A-Za-z_]\w*=\S*\s+|(?:builtin|command)\s+)*$/, '').trimEnd();
  if (/(?:\||(?:^|[^&>])&|!|\b(?:if|elif|while|until|time))$/.test(prefix)) return false;
  const rest = running.slice(end);
  if (/^\s*\|\|\s*(?:(?:exit|return)\b|\{[^{}]*\b(?:exit|return)\b[^{}]*\})/.test(rest)) return true;
  if (/^\s*\|(?!\|)/.test(rest)) return false;
  let inner = 0;
  let mayFail = false;
  for (let i = 0; i < rest.length; i += 1) {
    const c = rest[i];
    if (c === '(') inner += 1;
    else if (c === ')') {
      inner -= 1;
      if (inner < 0) return false;
    } else if (inner > 0) continue;
    else if (c === ';' || c === '\n' || c === '`') mayFail = true;
    else if (c === '|' && rest[i + 1] === '|') {
      mayFail = true;
      i += 1;
    } else if (c === '&') {
      if (rest[i + 1] === '&') i += 1;
      else if (rest[i - 1] !== '>' && rest[i + 1] !== '>') return false;
    }
  }
  if (!mayFail) return true;
  // Only a bare `cd [-P|-L] [--] TARGET` then the separator: a redirection that fails
  // (`cd /tmp </nonexistent;`) or an extra word (`cd /tmp x;`, an error in zsh too) skips the
  // `cd` though its folder is there (security review).
  const plain = /^cd(?:\s+-[PL]+)*(?:\s+--)?\s+(?:"[^"`\\]+"|'[^']+'|[^\s;&|()<>"'`\\]+)$/.test(running.slice(at, end));
  return plain && /^[ \t]*(?:;|\n|\|\||&&|$)/.test(rest) ? 'if-it-enters' : false;
}

/** Whether `dir` is an absolute folder that exists now and this user may enter. */
function enterableDir(dir) {
  if (typeof dir !== 'string' || !dir.startsWith('/')) return false;
  try {
    return statSync(dir).isDirectory() && (accessSync(dir, fsConstants.X_OK), true);
  } catch {
    return false;
  }
}

/**
 * Every folder a word of `command` may run in, walking its `cd`s (`hits`) in order, each given
 * as the folder it moves to from the one before (`step`): a certain one moves every place, any
 * other keeps each place and adds where it moves to. The folders count where some text of the
 * command runs while the shell is in them: before the first `cd`, between two, after the last.
 * So `rm -rf .harbor` and then `cd /tmp` is judged where the `rm` runs, not at `/tmp`
 * (security review), and `cd /tmp/x && rm y` is judged in `/tmp/x` alone. `null` past 32.
 */
function cdPlaces(command, start, hits, step, regions = []) {
  const text = String(command);
  // A plain assignment (`S=/tmp/x;`) runs nothing; one holding `$(` or a backtick does.
  const runsHere = (from, to) =>
    !/^[\s;&|(){}]*$/.test(text.slice(from, to).replace(/(?:^|(?<=[\s;&|(){}]))[A-Za-z_]\w*=(?:"[^"$`]*"|'[^']*'|[^\s;&|(){}"'$`]*)(?=[\s;&|(){}]|$)/g, ''));
  let places = [start];
  const all = new Set();
  for (const [i, hit] of hits.entries()) {
    const from = i === 0 ? 0 : hits[i - 1].end;
    if (runsHere(from, hit.at)) {
      for (const place of places) all.add(place);
      regions.push({ from, to: hit.at, places });
    }
    const moved = places.map((place) => step(place, i));
    if (moved.some((place) => place === null)) return null;
    // A first `cd` that nothing runs before, into a folder that is there now and may be entered,
    // cannot fail: `cd ~/app && python3 - <<'EOF' ... EOF; npm test` runs every word in `~/app`.
    const enters = hit.ifItEnters && i === 0 && !runsHere(0, hit.at) && moved.every(enterableDir);
    places = [...new Set(hit.certain || enters ? moved : [...places, ...moved])];
    if (places.length > 32) return null;
  }
  const last = hits.length === 0 ? 0 : hits[hits.length - 1].end;
  if (hits.length === 0 || runsHere(last, text.length) || all.size === 0) {
    for (const place of places) all.add(place);
    regions.push({ from: last, to: text.length, places });
  }
  return all.size > 32 ? null : [...all];
}

export const ACTIONS = ['spend', 'deploy', 'db-change', 'push-merge', 'delete-data', 'publish-release', 'send-outside', 'secrets'];

const DRY = new Set(['--dry-run', '--dryrun', '-n', '--help', '-h', '--plan', '--check', '--what-if', '--noop']);
/**
 * Whether a call only asks for help or a dry run. `help` counts only as the subcommand
 * (`gh help pr`, `fly help deploy`): the first of `words`, the call's non-flag words. Anywhere
 * else it is data, and `gh pr create --title x help` still creates. Pass `[]` where the tool
 * has no help subcommand of its own (a script's arguments are the script's).
 */
const isDry = (argv, words = verbs(argv)) => argv.some((a) => DRY.has(a)) || words[0] === 'help';
/**
 * kubectl's and helm's dry runs: `--dry-run` alone or set to `client`, `server` or `true`.
 * `--dry-run=none` and `--dry-run=false` run the real thing.
 */
const KUBE_DRY_RUN = /^--dry-run(?:=(?:client|server|true))?$/;

/** The first argument that is not a flag (and, for git, not a `-C dir` / `-c k=v` pair). */
function verbs(argv, flagsWithValue = new Set()) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (flagsWithValue.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    out.push(a);
  }
  return out;
}

const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
const WRITE_METHOD = /^(?:POST|PUT|PATCH|DELETE)$/i;
const SEND_HOSTS =
  /hooks\.slack\.com|slack\.com\/api\/(?:chat\.|files\.|conversations\.invite)|api\.sendgrid\.com|api\.mailgun\.net|api\.resend\.com|app\.loops\.so\/api|api\.postmarkapp\.com|discord(?:app)?\.com\/api\/webhooks|api\.telegram\.org|api\.twilio\.com|api\.(?:twitter|x)\.com|api\.linkedin\.com|graph\.facebook\.com|api\.brevo\.com|api\.mailchimp\.com|api\.apollo\.io\/[\w/]*(?:send|emailer)/i;
const SECRET_FILE = /(?:^|\/)\.env(?:\.(?!example\b|sample\b|template\b)[\w.-]+)?$|(?:^|\/)(?:auth|credentials|secrets?)\.json$|\.pem$|(?:^|\/)id_(?:rsa|ed25519|ecdsa)$|(?:^|\/)\.(?:npmrc|netrc|pgpass)$|\.harbor\/auth\.json$/i;
// A credential's NAME: `$ANTHROPIC_API_KEY`, `${GITHUB_TOKEN}`. Not `${KEYS[@]}` (a list of ids).
const SECRET_VAR = /\$\{?(?:[A-Z0-9]+_)*(?:API_?KEY|ACCESS_KEY|PRIVATE_KEY|SECRET(?:_KEY)?|TOKEN|PASSWORD|PASSWD|CREDENTIALS?)(?:_[A-Z0-9]+)*\}?(?![\w[])/;
/** A key name whose value is a credential (a database URL carries its password). */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASS|PWD|CREDENTIAL|PRIVATE|AUTH|SESSION|COOKIE|SALT|JWT|DATABASE_URL|DSN|CONN/i;
const READERS = new Set(['cat', 'less', 'more', 'head', 'tail', 'bat', 'grep', 'rg', 'sed', 'awk', 'cut', 'strings', 'xxd', 'od', 'base64', 'jq']);
const DEPLOY_HOSTS = new Set(['fly', 'flyctl', 'netlify', 'firebase', 'wrangler', 'serverless', 'sls', 'railway', 'eb', 'heroku', 'vercel', 'amplify', 'cdk', 'pulumi', 'sst']);
const PUBLISHERS = new Set(['vsce', 'ovsx', 'twine', 'gem']);
const LAUNCH = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const DEPLOY_SCRIPT = /(?:^|[/:._-])deploy(?:[/:._-]|$)|^ship$/i;
const RELEASE_SCRIPT = /(?:^|[/:._-])(?:publish|release)(?:[/:._-]|$)/i;
const DB_SCRIPT = /^(?:db|prisma|migrate|migration|drizzle)(?::|$)|:(?:migrate|reset|push|seed)$/i;

/** Write a reason only once per action. */
function add(found, action, why) {
  if (!found.has(action)) found.set(action, why);
}

function gitActions(argv, found) {
  const v = verbs(argv, GIT_VALUE_FLAGS);
  const sub = v[0];
  const flags = argv.filter((a) => a.startsWith('-'));
  if (sub === 'push') {
    if (flags.includes('--dry-run') || flags.includes('-n')) return;
    add(found, 'push-merge', 'git push');
    const refs = v.slice(2);
    if (flags.includes('--delete') || flags.includes('-d') || refs.some((r) => r.startsWith(':'))) {
      add(found, 'delete-data', 'git push --delete');
    }
    if (flags.includes('--tags') || refs.some((r) => /^(?:refs\/tags\/)?v?\d+\.\d+|^[\w-]+-v\d+\.\d+/.test(r))) {
      add(found, 'publish-release', 'git push of a tag');
    }
    return;
  }
  if (sub === 'reset' && flags.includes('--hard')) return add(found, 'delete-data', 'git reset --hard');
  if (sub === 'clean' && flags.some((f) => /^-[a-z]*f/.test(f) || f === '--force') && !flags.some((f) => f === '--dry-run' || /^-[A-Za-z]*n/.test(f))) {
    return add(found, 'delete-data', 'git clean -f');
  }
  if (sub === 'checkout' && (argv.includes('--') && v.length > 1 || v[1] === '.')) return add(found, 'delete-data', 'git checkout -- <paths>');
  if (sub === 'restore' && !flags.includes('--staged') && !flags.includes('-S') && v.length > 1) return add(found, 'delete-data', 'git restore <paths>');
  if (sub === 'stash' && (v.length === 1 || ['push', 'save', 'drop', 'clear'].includes(v[1]))) return add(found, 'delete-data', `git stash${v[1] ? ` ${v[1]}` : ''}`);
  if (sub === 'branch' && flags.some((f) => f === '-D' || f === '-d' || f === '--delete')) return add(found, 'delete-data', 'git branch -D');
  if (sub === 'worktree' && v[1] === 'remove') return add(found, 'delete-data', 'git worktree remove');
  if (sub === 'filter-branch' || sub === 'filter-repo') return add(found, 'delete-data', `git ${sub}`);
}

function ghActions(argv, found) {
  const v = verbs(argv, new Set(['--repo', '-R', '--title', '-t', '--body', '-b', '--base', '-B', '--head', '-H', '--json', '--jq', '-q', '-F', '-f', '--field', '--raw-field', '-X', '--method', '--label', '-l']));
  if (isDry(argv, v)) return;
  const [area, verb] = v;
  if (area === 'pr' && ['create', 'merge', 'ready', 'reopen'].includes(verb)) return add(found, 'push-merge', `gh pr ${verb}`);
  if (area === 'pr' && verb === 'review' && argv.includes('--approve')) return add(found, 'push-merge', 'gh pr review --approve');
  if ((area === 'pr' || area === 'issue') && verb === 'comment') return add(found, 'send-outside', `gh ${area} comment`);
  if (area === 'issue' && verb === 'create') return add(found, 'send-outside', 'gh issue create');
  if (area === 'run' && verb === 'rerun') return add(found, 'deploy', 'gh run rerun');
  if (area === 'workflow' && verb === 'run') return add(found, 'deploy', 'gh workflow run');
  if (area === 'release' && ['create', 'upload', 'edit'].includes(verb)) return add(found, 'publish-release', `gh release ${verb}`);
  if (area === 'release' && verb === 'delete') return add(found, 'delete-data', 'gh release delete');
  if (area === 'repo' && verb === 'delete') return add(found, 'delete-data', 'gh repo delete');
  if (area === 'secret' && ['set', 'delete', 'remove'].includes(verb)) return add(found, 'secrets', `gh secret ${verb}`);
  if (area === 'auth' && verb === 'token') return add(found, 'secrets', 'gh auth token');
  if (area === 'api') {
    const i = argv.findIndex((a) => a === '-X' || a === '--method');
    const method = i >= 0 ? argv[i + 1] ?? '' : argv.some((a) => /^-[fF]$|^--(?:raw-)?field$|^--input$/.test(a)) ? 'POST' : 'GET';
    if (!WRITE_METHOD.test(method)) return;
    const path = v[1] ?? '';
    if (/\/merges?\b|\/pulls\/\d+\/merge/.test(path)) return add(found, 'push-merge', 'gh api merge');
    if (/\/pulls\b|\/git\/refs/.test(path) && /POST|PATCH|PUT/i.test(method)) return add(found, 'push-merge', 'gh api pull or ref write');
    if (/\/comments\b|\/issues\b/.test(path)) return add(found, 'send-outside', 'gh api comment or issue');
    if (/^DELETE$/i.test(method)) return add(found, 'delete-data', 'gh api DELETE');
  }
}

function awsActions(argv, found) {
  const v = verbs(argv, new Set(['--region', '--profile', '--output', '--query', '--cluster', '--service', '--name', '--names', '--bucket', '--key']));
  // The aws CLI takes `help` at each command level: `aws help`, `aws s3 help`, `aws s3 rm help`.
  if (isDry(argv, []) || v.slice(0, 3).includes('help')) return;
  const [svc, op = ''] = v;
  if (/^delete-|^remove-|^terminate-|^deregister-/.test(op) || (svc === 's3' && (op === 'rm' || op === 'rb'))) {
    add(found, 'delete-data', `aws ${svc} ${op}`);
  }
  if (svc === 'ssm' && /^(?:put|delete|label)-parameter/.test(op)) {
    add(found, 'deploy', `aws ssm ${op}`);
    add(found, 'secrets', `aws ssm ${op}`);
    return;
  }
  if (svc === 'ssm' && /^get-parameters?/.test(op) && argv.includes('--with-decryption')) return add(found, 'secrets', 'aws ssm get-parameter --with-decryption');
  if (svc === 'secretsmanager') {
    if (op === 'get-secret-value') return add(found, 'secrets', 'aws secretsmanager get-secret-value');
    if (/^(?:put|create|update|delete)-/.test(op)) {
      add(found, 'deploy', `aws secretsmanager ${op}`);
      return add(found, 'secrets', `aws secretsmanager ${op}`);
    }
  }
  if (svc === 'ses' || svc === 'sesv2') {
    if (/^send-/.test(op)) return add(found, 'send-outside', `aws ${svc} ${op}`);
  }
  if (svc === 's3' && (op === 'cp' || op === 'sync' || op === 'mv') && v.slice(2).some((a, i, all) => i === all.length - 1 && a.startsWith('s3://'))) {
    return add(found, 'deploy', `aws s3 ${op} to a bucket`);
  }
  if (svc === 'ecs' && /^(?:update-service|register-task-definition|run-task|create-service|stop-task)$/.test(op)) return add(found, 'deploy', `aws ecs ${op}`);
  if (svc === 'lambda' && /^(?:update-function|publish-|create-function)/.test(op)) return add(found, 'deploy', `aws lambda ${op}`);
  if (svc === 'cloudfront' && op === 'create-invalidation') return add(found, 'deploy', 'aws cloudfront create-invalidation');
  if (/^(?:update|put|create|modify|attach|reboot|restore)-/.test(op) && !['s3api', 'logs', 'sts'].includes(svc)) {
    add(found, 'deploy', `aws ${svc} ${op}`);
  }
}

function sqlArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-c' || a === '--command' || a === '-e' || a === '--execute') return argv[i + 1] ?? '';
    // A short-flag cluster that ends in the command flag: `psql -Atc "insert ..."`.
    if (/^-[A-Za-z]+[ce]$/.test(a) && !a.startsWith('--')) return argv[i + 1] ?? '';
    const m = /^--(?:command|execute)=([\s\S]*)$/.exec(a);
    if (m) return m[1];
  }
  return null;
}

/**
 * Whether SQL handed to a client changes the database, statement by statement. `writesSql`
 * is the guardrail's test and counts any second statement as a write, which is right for a
 * block and wrong for a reminder: `select a; select b` would read as a write. `\\d x` and
 * other psql meta-commands are reads.
 */
const SQL_WRITE_VERB = /^(?:insert|update|delete|drop|alter|create|truncate|grant|revoke|merge|copy|reindex|vacuum|cluster|comment|rename|replace|upsert|call|do|refresh|lock|set|reset|discard|import|load)$/;
const SQL_READ_VERB = /^(?:select|with|explain|show|table|values|describe|desc|pragma)$/;

function sqlWrites(sql) {
  return String(sql)
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part !== '' && !part.startsWith('\\'))
    .some((part) => {
      const verb = (/^[\s(]*([A-Za-z]+)/.exec(part)?.[1] ?? '').toLowerCase();
      if (SQL_WRITE_VERB.test(verb)) return true;
      // `select ... into`, a CTE that deletes, `explain analyze` of a write: the guardrail's test.
      if (SQL_READ_VERB.test(verb)) return writesSql(part);
      // Not SQL a client would run as a statement (a meta-command, a fragment): no write.
      return false;
    });
}

function dbClientActions(program, argv, found) {
  if (program === 'dropdb') {
    add(found, 'db-change', 'dropdb');
    return add(found, 'delete-data', 'dropdb');
  }
  if (program === 'createdb' || program === 'pg_restore') return add(found, 'db-change', program);
  const sql = sqlArg(argv);
  if (sql !== null && sqlWrites(sql)) {
    add(found, 'db-change', `${program} with SQL that writes`);
    if (/\b(?:DROP|TRUNCATE|DELETE)\b/i.test(sql)) add(found, 'delete-data', `${program} DROP/DELETE/TRUNCATE`);
    return;
  }
  if (argv.some((a) => a === '-f' || a === '--file' || /^--file=/.test(a))) return add(found, 'db-change', `${program} -f <file>`);
}

function prismaActions(argv, found) {
  const v = verbs(argv, new Set(['--schema', '--name', '-n', '--url', '--file']));
  const [a, b] = v;
  if (argv.includes('--help') || argv.includes('-h')) return;
  if (a === 'migrate' && ['dev', 'deploy', 'reset', 'resolve'].includes(b)) {
    add(found, 'db-change', `prisma migrate ${b}`);
    if (b === 'reset') add(found, 'delete-data', 'prisma migrate reset');
    return;
  }
  if (a === 'db' && ['push', 'execute', 'seed', 'drop'].includes(b)) {
    add(found, 'db-change', `prisma db ${b}`);
    if (b === 'push' && argv.includes('--force-reset')) add(found, 'delete-data', 'prisma db push --force-reset');
  }
}

/** Actions taken by ONE resolved program call. */
/**
 * The directory this command's relative paths are in, when it is certain: the entry cwd if
 * the command has no `cd`, else the last `cd` when every `cd` names an absolute path (after
 * reading back `S=/private/tmp/...` assignments) and none climbs with `..`. Null otherwise.
 * `cd /private/tmp/.../scratchpad && rm -f req.jsonl` deletes a temp file, and judging the bare
 * `req.jsonl` alone called it an unknown delete.
 */
export function baseDir(command, cwd) {
  const places = basePlaces(command, cwd);
  return places !== null && places.length === 1 ? places[0] : null;
}

/**
 * Every directory this command's relative paths may be in, by the rules of `baseDir`: more
 * than one when a `cd` may fail, be skipped or end with its subshell (`cdIsCertain`), so
 * `cd ~; cd /nonexistent; cat .aws/credentials` reads from the home folder too. Null when a
 * `cd` cannot be placed, or a `cd` that may not happen leaves a folder this cannot know.
 */
function basePlaces(command, cwd) {
  const home = homeNow();
  // `cd ~/.harbor && rm x` and `cd ~ && cat .aws/credentials` land in the home folder.
  const found = findCds(command, `\\s+("[^"]+"|'[^']+'|[^\\s;&|)]+)`);
  if (found.unseen) return null;
  const cds = found.hits.map(({ target }) => {
    const dir = expandVars(target.replace(/^["']|["']$/g, ''), command);
    return home !== '' ? dir.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home) : dir;
  });
  const start = isAbsolutePath(cwd) ? cwd : null;
  if (cds.length === 0) return start === null ? null : [start];
  if (cds.some((d) => !d.startsWith('/') || d.includes('$') || /(?:^|\/)\.\.(?:\/|$)/.test(d))) return null;
  // Every folder a word may run in (`cdPlaces`): a `cd` that may not happen leaves the folder
  // before it possible, and words before a `cd` run where the shell was. An unknown entry cwd
  // that some word may run in leaves the answer unknown.
  const UNKNOWN = '\0';
  const places = cdPlaces(command, start ?? UNKNOWN, found.hits, (_place, i) => cds[i]);
  return places === null || places.includes(UNKNOWN) ? null : places;
}

/** Relative operands placed in `base`; absolute, home and variable paths stay as written. */
function inBase(argv, base) {
  if (!base) return argv;
  return argv.map((a) => (a.startsWith('-') || a.startsWith('/') || a.startsWith('~') || a.startsWith('$') ? a : `${base.replace(/\/+$/, '')}/${a}`));
}

/**
 * A grep that cannot show a credential: it only counts, tests or lists (`-c/-q/-l`), its
 * output is masked (a `sed` that writes `***`), it prints names only (`-o` with a pattern
 * ending in `=`), or its
 * pattern names keys and none of them holds a secret (`grep '^PORT=' .env`).
 */
function grepShowsNoSecret(argv, command) {
  if (argv.some((a) => /^-[a-zA-Z]*[cqlL]/.test(a))) return true;
  if (/\|\s*sed\b[^|;&]*\*\*\*/.test(String(command))) return true;
  const ei = argv.findIndex((a) => a === '-e' || a === '--regexp');
  const pattern = ei >= 0 ? argv[ei + 1] ?? '' : argv.find((a) => !a.startsWith('-')) ?? '';
  if (argv.some((a) => /^-[a-zA-Z]*o/.test(a)) && /=\]?\*?['"]?$|=$/.test(pattern) && !/=\S/.test(pattern.replace(/=\]?\*?$/, ''))) return true;
  const names = pattern.match(/[A-Z][A-Z0-9_]{2,}/g) ?? [];
  return names.length > 0 && names.every((n) => !SECRET_NAME.test(n));
}

function callActions({ program, argv, via = 'direct' }, command, found, base = null) {
  const p = basename(program).toLowerCase();
  if (p === 'git') return gitActions(argv, found);
  if (p === 'gh') return ghActions(argv, found);
  if (p === 'aws') return awsActions(argv, found);
  if (p === 'terraform' || p === 'tofu' || p === 'terragrunt') {
    const [sub, sub2] = verbs(argv, new Set(['-chdir', '-var', '-var-file', '-target']));
    if (['apply', 'destroy', 'import', 'taint', 'untaint'].includes(sub) || (sub === 'state' && ['rm', 'mv', 'push'].includes(sub2))) {
      add(found, 'deploy', `${p} ${sub}`);
      if (sub === 'destroy' || (sub === 'state' && sub2 === 'rm')) add(found, 'delete-data', `${p} ${sub}`);
    }
    return;
  }
  if (p === 'kubectl' || p === 'helm') {
    const [sub] = verbs(argv, new Set(['-n', '--namespace', '--context', '-f', '--filename']));
    // `-n` is the namespace here, not a dry run: `kubectl delete pod x -n prod` deletes. And
    // `help` is help only as the subcommand: `kubectl delete pod help` deletes a pod named help.
    if (sub === 'help' || argv.some((a) => (DRY.has(a) && a !== '-n' && a !== '--dry-run') || KUBE_DRY_RUN.test(a))) return;
    if (['apply', 'rollout', 'set', 'scale', 'patch', 'create', 'replace', 'install', 'upgrade', 'rollback', 'edit', 'annotate', 'label'].includes(sub)) return add(found, 'deploy', `${p} ${sub}`);
    if (['delete', 'uninstall', 'drain'].includes(sub)) {
      add(found, 'deploy', `${p} ${sub}`);
      return add(found, 'delete-data', `${p} ${sub}`);
    }
    return;
  }
  if (DEPLOY_HOSTS.has(p)) {
    const [sub] = verbs(argv);
    if (isDry(argv)) return;
    if (p === 'vercel' && (sub === undefined || sub === 'deploy' || argv.includes('--prod'))) return add(found, 'deploy', 'vercel deploy');
    if (['deploy', 'publish', 'up', 'release', 'push'].includes(sub)) return add(found, 'deploy', `${p} ${sub}`);
    if (p === 'heroku' && /^(?:container:release|releases:rollback|config:set)$/.test(sub ?? '')) return add(found, 'deploy', `heroku ${sub}`);
    return;
  }
  if (p === 'docker' || p === 'podman') {
    const v = verbs(argv, new Set(['-f', '--file', '-p', '--project-name', '-t', '--tag', '-e', '--env', '-u', '--user', '-w', '--workdir']));
    if (v[0] === 'push') return add(found, 'publish-release', `${p} push`);
    if (v[0] === 'compose' && v[1] === 'down' && argv.some((a) => a === '-v' || a === '--volumes')) return add(found, 'delete-data', 'docker compose down -v');
    if ((v[0] === 'volume' && ['rm', 'prune'].includes(v[1])) || (v[0] === 'system' && v[1] === 'prune')) return add(found, 'delete-data', `${p} ${v[0]} ${v[1]}`);
    if (v[0] === 'exec' || v[0] === 'run') {
      // `docker exec <ctr> psql -c "..."`: judge the program it runs inside the container.
      const inner = argv.findIndex((a) => ['psql', 'mysql', 'redis-cli', 'mongosh', 'mongo', 'sqlite3', 'dropdb', 'createdb', 'pg_restore'].includes(basename(a)));
      if (inner >= 0) callActions({ program: argv[inner], argv: argv.slice(inner + 1) }, command, found);
    }
    return;
  }
  if (['psql', 'mysql', 'mariadb', 'sqlite3', 'dropdb', 'createdb', 'pg_restore', 'mongosh', 'mongo'].includes(p)) return dbClientActions(p, argv, found);
  if (p === 'redis-cli') {
    if (argv.some((a) => /^(?:flushall|flushdb|del|unlink)$/i.test(a))) {
      add(found, 'db-change', 'redis-cli write');
      add(found, 'delete-data', 'redis-cli delete');
    }
    return;
  }
  if (p === 'prisma') return prismaActions(argv, found);
  if (p === 'drizzle-kit') {
    const [sub] = verbs(argv);
    if (['push', 'migrate', 'drop', 'up'].includes(sub)) add(found, 'db-change', `drizzle-kit ${sub}`);
    return;
  }
  if (p === 'knex' || p === 'sequelize' || p === 'alembic' || p === 'typeorm') {
    if (argv.some((a) => /migrat|upgrade|downgrade|seed|schema:sync|db:drop/.test(a))) add(found, 'db-change', `${p} migrate`);
    return;
  }
  if (LAUNCH.has(p)) {
    const v = verbs(argv, new Set(['--prefix', '-C', '--cwd', '--dir', '--filter', '-w', '--workspace', '--tag', '--access', '--otp', '--registry']));
    if (v[0] === 'publish' && !isDry(argv, v)) return add(found, 'publish-release', `${p} publish`);
    if (v[0] === 'unpublish' || v[0] === 'deprecate') {
      add(found, 'publish-release', `${p} ${v[0]}`);
      return add(found, 'delete-data', `${p} ${v[0]}`);
    }
    if (v[0] === 'dist-tag' && ['add', 'rm'].includes(v[1])) return add(found, 'publish-release', `${p} dist-tag ${v[1]}`);
    const script = v[0] === 'run' || v[0] === 'run-script' ? v[1] : p === 'yarn' || p === 'pnpm' || p === 'bun' ? v[0] : undefined;
    if (typeof script === 'string') {
      if (DEPLOY_SCRIPT.test(script)) add(found, 'deploy', `${p} run ${script}`);
      if (RELEASE_SCRIPT.test(script)) add(found, 'publish-release', `${p} run ${script}`);
      if (DB_SCRIPT.test(script) && /migrat|reset|push|seed|drop/.test(script)) add(found, 'db-change', `${p} run ${script}`);
    }
    return;
  }
  if (PUBLISHERS.has(p)) {
    const [sub] = verbs(argv);
    if (['publish', 'upload', 'push'].includes(sub)) add(found, 'publish-release', `${p} ${sub}`);
    return;
  }
  if (p === 'cargo' && verbs(argv)[0] === 'publish' && !isDry(argv)) return add(found, 'publish-release', 'cargo publish');
  if (p === 'rm' || p === 'rmdir' || p === 'shred' || p === 'unlink' || p === 'trash') {
    const bucket = classifyCall(inBase(argv, base), command);
    if (bucket !== 'scratch' && bucket !== 'build') add(found, 'delete-data', `${p} ${bucket ?? ''}`.trim());
    return;
  }
  if (p === 'find' && argv.some((a) => a === '-delete' || a === 'rm')) {
    const bucket = classifyCall(inBase(argv.filter((a) => !a.startsWith('-')).slice(0, 1), base), command);
    if (bucket !== 'scratch' && bucket !== 'build') add(found, 'delete-data', 'find -delete');
    return;
  }
  if (p === 'pkill' || p === 'killall') return add(found, 'delete-data', p);
  if (p === 'kill') {
    const nonDestructive = argv.some((a, i) => a === '-0' || a === '-l' || a === '--list' || a === '--signal=0' || ((a === '-s' || a === '--signal') && argv[i + 1] === '0'));
    if (!nonDestructive && argv.some((a) => /^-?\d+$/.test(a) || a.startsWith('$') || a.startsWith('%'))) add(found, 'delete-data', 'kill');
    return;
  }
  if (p === 'curl' || p === 'wget' || p === 'http' || p === 'https' || p === 'xh') {
    const i = argv.findIndex((a) => a === '-X' || a === '--request');
    const method = i >= 0 ? argv[i + 1] ?? '' : argv.some((a) => /^(?:-d|--data(?:-\w+)?|-F|--form|--json|--post-data|--post-file)$/.test(a) || /^--(?:data(?:-\w+)?|post-data|post-file)=/.test(a)) ? 'POST' : 'GET';
    if (WRITE_METHOD.test(method) && argv.some((a) => SEND_HOSTS.test(a))) add(found, 'send-outside', `${p} POST to a messaging API`);
    return;
  }
  if (['sendmail', 'mail', 'mailx', 'mutt', 'msmtp', 'swaks'].includes(p)) return add(found, 'send-outside', p);
  if (p === 'printenv') return add(found, 'secrets', 'printenv');
  if (p === 'env' && argv.length === 0) return add(found, 'secrets', 'env');
  if (p === 'security' && argv.some((a) => /^find-(?:generic|internet)-password$/.test(a)) && argv.includes('-w')) return add(found, 'secrets', 'security find-*-password -w');
  // `grep -c/-q/-l` on a .env says whether a key is there, not what it holds.
  // Read into `$(...)` is a value handed to the next program, not printed for the agent to read.
  const intoVariable = String(via).includes('substitution');
  if (READERS.has(p) && !intoVariable && !(p === 'grep' || p === 'rg' ? grepShowsNoSecret(argv, command) : false) && argv.some((a) => !a.startsWith('-') && SECRET_FILE.test(a))) {
    return add(found, 'secrets', `${p} on a secrets file`);
  }
  if ((p === 'echo' || p === 'printf') && argv.some((a) => SECRET_VAR.test(a))) return add(found, 'secrets', `${p} of a secret variable`);
  // A script named for what it does: `scripts/deploy.sh`, `node scripts/publish-release.mjs`.
  const script = /\.(?:sh|m?[jt]s|cjs|py)$/.test(p) ? p : ['node', 'tsx', 'bash', 'sh', 'zsh', 'python', 'python3', 'bun', 'deno'].includes(p) ? basename(verbs(argv)[0] ?? '') : '';
  if (script && !isDry(argv, [])) {
    const stem = script.replace(/\.(?:sh|m?[jt]s|cjs|py)$/, '');
    if (DEPLOY_SCRIPT.test(stem)) add(found, 'deploy', `runs ${script}`);
    if (RELEASE_SCRIPT.test(stem)) add(found, 'publish-release', `runs ${script}`);
  }
}

/**
 * The guarded actions a shell command takes: `[{ action, why }]`, in `ACTIONS` order.
 * `why` is a short phrase for the person ("git push", "terraform apply"). Never throws.
 */
export function commandActions(command, cwd, opts = {}) {
  try {
    if (typeof command !== 'string' || command.trim() === '') return [];
    const found = new Map();
    const base = baseDir(command, cwd);
    for (const call of resolveCommand(command, cwd)) callActions(call, command, found, base);
    const spend = (opts.spendReason ?? spendReason)(command, cwd);
    if (spend) add(found, 'spend', spend);
    return ACTIONS.filter((a) => found.has(a)).map((action) => ({ action, why: found.get(action) }));
  } catch {
    return [];
  }
}

/** Readers whose first operand is a pattern, script or filter, not a file. */
const PATTERN_FIRST = new Set(['grep', 'rg', 'sed', 'awk', 'jq']);
/** Their flags that hand the pattern over separately, so every operand is then a file. */
const PATTERN_FLAGS = new Set(['-e', '--regexp', '-f', '--file', '--expression']);
/** Short flags of a pattern-first reader whose value is a pattern or a pattern file. */
const PATTERN_LETTERS = new Set(['e', 'f']);
/** Short flags that take a value, ending a cluster: in `-m5e`, `5e` is `-m`'s value. */
const VALUE_LETTERS = new Set(['e', 'f', 'm', 'A', 'B', 'C']);

/**
 * Whether a pattern-first reader was handed its pattern by a flag, so its first operand is a
 * file and not the pattern. Every spelling counts: `-e X`, `-eX`, `-oe X`, `--regexp=X`,
 * `--file=X`, `--expression=X`. Missing one drops a real file as "the pattern":
 * `grep -o -e.* .env` would then read `.env` unseen.
 */
function patternGivenByFlag(argv) {
  for (const a of argv) {
    if (a === '--') return false;
    if (PATTERN_FLAGS.has(a) || /^--(?:regexp|file|expression)=/.test(a)) return true;
    if (!/^-[^-]/.test(a)) continue;
    for (const letter of a.slice(1)) {
      if (PATTERN_LETTERS.has(letter)) return true;
      if (VALUE_LETTERS.has(letter)) break;
    }
  }
  return false;
}

/** Flags that take the next word as their value, which is never a file to read. */
const VALUE_FLAGS = new Set([
  '-e', '--regexp', '-f', '--file', '--expression', '-m', '--max-count', '-A', '-B', '-C',
  '--context', '-n', '--lines', '-c', '--bytes', '-F', '-v', '-t', '--type', '-g', '--glob',
]);
/** Programs where `-c` and `-f` are switches with no value (`grep -c` counts, `tail -f` follows). */
const BARE_FLAGS = {
  grep: new Set(['-c', '-F', '-v', '-n']),
  rg: new Set(['-c', '-F', '-v', '-n']),
  tail: new Set(['-f', '-F']),
  sed: new Set(['-n']),
  cat: new Set(['-v', '-n']),
  bat: new Set(['-n']),
  less: new Set(['-n']),
};

/** The operands of a reader's argv: every word that is neither a flag nor a flag's value. */
function readerOperands(program, argv) {
  const bare = BARE_FLAGS[program] ?? new Set();
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') {
      out.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('-')) {
      if (VALUE_FLAGS.has(a) && !bare.has(a)) i += 1;
      continue;
    }
    out.push(a);
  }
  return out;
}

/**
 * A `grep` or `rg` that cannot print a value from the file, judged strictly for the read
 * rules: it only counts, tests or lists files (`-c`, `-q`, `-l`; and grep's `-L`, which for
 * ripgrep means "follow symlinks" and is not counted), or it is the names-only form the
 * `.env` remedy runs (`grep -o '^[A-Za-z_][A-Za-z0-9_]*='`), a pattern of character classes
 * ending in `=`.
 *
 * Stricter than `grepShowsNoSecret`, on purpose. That one decides whether to SHOW a
 * rule about secrets, and a miss costs a notice. This one decides whether a read
 * rule lets a call through, and its looser cases print secrets: `grep -v '^PORT=' .env`
 * prints every line but one, and `grep PORT .env` prints `DB_PORT_PASSWORD=...`.
 */
function grepCannotShowValue(program, argv) {
  // One walk, in order, over an allowlist. Every word must be a switch with no value,
  // `-e`/`--regexp` with its value, or an operand; anything else (`-m 5`, `-A2`, `-e.*`, an
  // unknown long flag, `-v`) means "not proven safe" and the read rule decides. Read as a
  // set instead, `grep -e -c .env` looked like a count: its `-c` is the pattern.
  const bareLetters = program === 'grep' ? 'cqlLinwsHhoEFIrRxZ' : 'cqlinwsHhoFIxZ';
  const listingLetters = program === 'grep' ? 'cqlL' : 'cql';
  let listing = false;
  let onlyMatching = false;
  const patterns = [];
  const operands = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') {
      operands.push(...argv.slice(i + 1));
      break;
    }
    if (a === '-e' || a === '--regexp') {
      if (i + 1 >= argv.length) return false;
      patterns.push(argv[i + 1]);
      i += 1;
      continue;
    }
    if (a.startsWith('--regexp=')) {
      patterns.push(a.slice('--regexp='.length));
      continue;
    }
    if (['--count', '--quiet', '--files-with-matches', '--files-without-match'].includes(a)) {
      listing = true;
      continue;
    }
    if (a === '--only-matching') {
      onlyMatching = true;
      continue;
    }
    if (a.startsWith('--')) return false;
    if (a.startsWith('-') && a.length > 1) {
      const letters = [...a.slice(1)];
      if (!letters.every((c) => bareLetters.includes(c))) return false;
      if (letters.some((c) => listingLetters.includes(c))) listing = true;
      if (letters.includes('o')) onlyMatching = true;
      continue;
    }
    operands.push(a);
  }
  if (listing) return true;
  // The names-only remedy, exactly: `-o`, one pattern, and that pattern the remedy's own.
  if (!onlyMatching) return false;
  const all = patterns.length > 0 ? patterns : operands.slice(0, 1);
  return all.length === 1 && NAMES_ONLY.has(all[0]);
}

/**
 * The `.env` remedy's pattern, with and without its anchor. Nothing wider: `[^\n]*=` would
 * print a value that holds an `=`.
 */
const NAMES_ONLY = new Set(['^[A-Za-z_][A-Za-z0-9_]*=', '[A-Za-z_][A-Za-z0-9_]*=']);

/**
 * `cat .en*` and `cat ~/.aws/*`: the files a glob in the last segment names, read now.
 * Shell rules: `*` and `?` do not match a leading dot unless the pattern starts with one,
 * so `*` names the visible files and `.e*` names `.env`.
 */
function expandGlob(path) {
  const slash = path.lastIndexOf('/');
  const dir = path.slice(0, slash) || '/';
  const pattern = path.slice(slash + 1);
  if (/[*?[]/.test(dir)) return expandFolderGlob(path);
  if (!/[*?[]/.test(pattern)) return [path];
  // Inside the `try`: an operand like `x[` is not a valid pattern, and one bad operand must
  // cost only itself, never the paths already found beside it.
  try {
    const re = new RegExp(`^${pattern.startsWith('.') ? '' : '(?!\\.)'}${pattern.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`);
    const hits = readdirSync(dir).filter((name) => re.test(name)).map((name) => `${dir === '/' ? '' : dir}/${name}`);
    return hits.length > 0 ? hits : [path];
  } catch {
    return [path];
  }
}

/** Past this many paths a folder glob stops expanding: the hook runs on a deadline. */
const FOLDER_GLOB_MAX_PATHS = 512;

/**
 * An absolute path with a glob in a folder part (`/p/.*\/settings.json`, `~/.c*\/hooks.json`),
 * expanded segment by segment as the shell does: `/p/.claude/settings.json` (security review).
 * A glob segment matching nothing is kept as written, as the shell keeps an unmatched word,
 * and a literal segment is appended whether it exists or not, so the pattern names the file it
 * would create (`.*\/settings.json` with `.claude` there but no settings.json yet). A segment
 * starting with a dot matches dotted names, and in a folder part `.` and `..` too (bash before
 * 5.2 does); any other does not match a leading dot. Past the cap the folders found so far,
 * each with the rest of the word as written, and the path as written are returned.
 */
function expandFolderGlob(path) {
  const segments = path.split('/').slice(1);
  let prefixes = [''];
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (!/[*?[]/.test(segment)) {
      prefixes = prefixes.map((prefix) => `${prefix}/${segment}`);
      continue;
    }
    const matches = globSegmentTest(segment);
    const last = i === segments.length - 1;
    const next = [];
    for (const [p, prefix] of prefixes.entries()) {
      let names = [];
      try {
        names = readdirSync(prefix || '/');
      } catch {
        // Not a folder now: the word stays as written there.
      }
      if (segment.startsWith('.') && !last) names = ['.', '..', ...names];
      const hits = names.filter(matches);
      if (hits.length === 0) next.push(`${prefix}/${segment}`);
      else for (const name of hits) next.push(`${prefix}/${name}`);
      // Past the cap the rest goes unexpanded, so it fails closed: the folders found so far are
      // kept with the rest as written (one may link into a setup folder), the folders not yet
      // read keep this segment as written, and a rest that could name a setup path stands for
      // one (security review).
      if (next.length > FOLDER_GLOB_MAX_PATHS) {
        const rest = segments.slice(i + 1).join('/');
        const kept = [...next, ...prefixes.slice(p + 1).map((unread) => `${unread}/${segment}`)];
        return [...kept.map((found) => (rest === '' ? found : `${found}/${rest}`)), path, ...restCouldNameSetup(segments.slice(i))];
      }
    }
    prefixes = next;
  }
  return prefixes;
}

/**
 * A test of a name against one glob segment, with the shell's dot rule: only a segment that
 * starts with a dot matches a dotted name. A segment that is no valid pattern (`.[z-a]*`)
 * fails closed: it matches every name the dot rule lets it (security review).
 */
function globSegmentTest(segment) {
  if (!/[*?[]/.test(segment)) return (name) => name === segment;
  const dotted = segment.startsWith('.');
  const body = segmentSource(segment);
  const re = body === null ? /^/ : new RegExp(`^${body}$`);
  return (name) => name.startsWith('.') === dotted && re.test(name);
}

/**
 * Paths, as segments, of the agent config files `agentConfigKind` in `_file-guardrail.mjs`
 * guards and the folders they sit in, for a word {@link expandFolderGlob} gives up on.
 */
const SETUP_TAILS = [
  ['.claude', 'settings.json'], ['.claude', 'settings.local.json'], ['.codex', 'hooks.json'], ['.codex', 'config.toml'],
  ['.cursor', 'hooks.json'], ['.copilot', 'hooks', 'harbor.json'], ['.copilot', 'settings.json'], ['.gemini', 'settings.json'],
  ['.config', 'opencode', 'opencode.json'], ['.config', 'opencode', 'opencode.jsonc'], ['.github', 'copilot', 'settings.json'],
  ['.vscode', 'settings.json'], ['Code', 'User', 'settings.json'], ['Code - Insiders', 'User', 'settings.json'],
].flatMap((tail) => tail.map((_, end) => tail.slice(0, end + 1)));

/**
 * A setup path standing for the rest of a word past the expansion cap, when the rest could
 * name one: Harbor's home anywhere in it, or an agent config file or folder at its end (each
 * segment of the rest tested against the same place in the tail). Else none. Empty and `.`
 * segments name nothing (`.c*\/./settings.json`, a folder target's `.c*\/`). A `..` is never
 * undone by text, since the folder before it may be a link (`x` into `~/.codex/sub`), so any
 * `..` fails closed (security review).
 */
function restCouldNameSetup(rest) {
  if (rest.includes('..')) return [setupHomes()[0]];
  const steps = rest.filter((segment) => segment !== '' && segment !== '.');
  const tests = steps.map(globSegmentTest);
  if (setupHomes().some((home) => tests.some((matches) => matches(basename(home))))) return [setupHomes()[0]];
  const named = SETUP_TAILS.some((tail) => {
    const n = Math.min(tests.length, tail.length);
    for (let k = 1; k <= n; k += 1) if (!tests[tests.length - k](tail[tail.length - k])) return false;
    return true;
  });
  return named ? [`${homeNow()}/.claude/settings.json`] : [];
}

/**
 * Relative paths the built-in read rules guard (`read-dotenv`, `read-cloud-credentials`,
 * `read-private-keys` in `_file-guardrail.mjs`), one example each, for testing a search
 * glob against. Keep in sync with those candidates' `pathGlob`.
 */
const GUARDED_NAMES = [
  '.env', '.env.local', '.env.production', '.env.development',
  '.aws/credentials', '.aws/config', '.config/gcloud/credentials.db', '.azure/accessTokens.json', '.kube/config',
  '.ssh/id_rsa', '.ssh/id_ed25519', '.ssh/id_ecdsa', 'key.pem', '.npmrc', '.netrc', '.pgpass',
];

/** Caps on a search glob read inside the hook's deadline; past either, it fails closed. */
const GLOB_MAX_LENGTH = 512;
const GLOB_MAX_VARIANTS = 64;

/**
 * `{a,b}` → `a`, `b`, nested groups included, or `null` once the variants pass
 * `GLOB_MAX_VARIANTS`. Counted while expanding: `{a,b}{a,b}...` doubles per group, and
 * cutting the list afterwards both costs the time and hides a guarded variant past the cut.
 */
function expandBraces(glob) {
  const out = [];
  const pending = [glob];
  while (pending.length > 0) {
    const current = pending.pop();
    const m = /\{([^{}]*)\}/.exec(current);
    if (m === null) {
      out.push(current);
      if (out.length > GLOB_MAX_VARIANTS) return null;
      continue;
    }
    for (const part of m[1].split(',')) pending.push(current.slice(0, m.index) + part + current.slice(m.index + m[0].length));
    if (pending.length + out.length > GLOB_MAX_VARIANTS) return null;
  }
  return out;
}

/**
 * One glob segment as a regex body, or `null` for syntax it does not understand. Knows `*`,
 * `?`, `[...]` (with `!` or `^` to negate, and ranges) and `\x` for a literal `x`.
 */
function segmentSource(segment) {
  let body = '';
  for (let i = 0; i < segment.length; i += 1) {
    const c = segment[i];
    if (c === '*') body += '[^/]*';
    else if (c === '?') body += '[^/]';
    else if (c === '\\') {
      i += 1;
      if (i >= segment.length) return null;
      body += segment[i].replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    } else if (c === '[') {
      let j = i + 1;
      let negate = false;
      if (segment[j] === '!' || segment[j] === '^') {
        negate = true;
        j += 1;
      }
      let chars = '';
      if (segment[j] === ']') {
        chars += '\\]';
        j += 1;
      }
      while (j < segment.length && segment[j] !== ']') {
        chars += /[\\\]^[]/.test(segment[j]) ? `\\${segment[j]}` : segment[j];
        j += 1;
      }
      if (j >= segment.length || chars === '') return null;
      body += negate ? `[^/${chars}]` : `(?!/)[${chars}]`;
      i = j;
    } else body += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  // A range the regex engine refuses (`[z-a]`) is syntax not understood, never a throw: a
  // caller's throw ends the whole check as an allow (security review).
  try {
    new RegExp(body);
  } catch {
    return null;
  }
  return body;
}

/**
 * Which guarded names a search glob could match, at any depth under the searched folder.
 * Glob rules as ripgrep reads them: `*` and `?` stay inside one segment and do not match a
 * leading dot, `**` crosses segments, and a glob with no `/` matches a file's name anywhere.
 *
 * Fails closed. A glob too long, with too many brace variants, or with syntax this
 * does not read is taken to match every guarded name, so the read rule decides. Failing
 * open here would let a crafted glob print a guarded file.
 */
function guardedNamesMatching(glob) {
  try {
    if (glob.length > GLOB_MAX_LENGTH) return GUARDED_NAMES;
    const variants = expandBraces(glob);
    if (variants === null) return GUARDED_NAMES;
    const out = new Set();
    for (const variant of variants) {
      // A glob with no `/` gets an implicit prefix that, unlike a written `**`, does not
      // enter hidden folders: `*` then means what a search with no glob means, and does
      // not name `.aws/credentials`. A written `**/.env` or `.aws/*` still does.
      const anchored = variant.includes('/') ? variant.replace(/^\/+/, '') : `\0/${variant}`;
      const parts = [];
      for (const segment of anchored.split('/')) {
        if (segment === '\0') parts.push('(?:(?!\\.)[^/]+/)*');
        else if (segment === '**') parts.push('(?:[^/]+/)*');
        else {
          const body = segmentSource(segment);
          if (body === null) return GUARDED_NAMES;
          // Only a leading wildcard skips a dot; `[.]env` or `\.env` names `.env` outright.
          parts.push(`${/^[*?]/.test(segment) ? '(?!\\.)' : ''}${body}/`);
        }
      }
      const re = new RegExp(`^${parts.join('').replace(/\/$/, '')}$`);
      for (const name of GUARDED_NAMES) if (re.test(name)) out.add(name);
    }
    return [...out];
  } catch {
    return GUARDED_NAMES;
  }
}

/**
 * The ways round a read rule an agent takes when it wants the file. Each list below is a
 * way to get a file's bytes printed, copied or sent without a plain `cat`. It is still a
 * list: an agent that writes a script to a file and runs it is not seen.
 */
/** Readers beyond `READERS` that print a file's contents, whole or reordered. */
const MORE_READERS = new Set([
  'tac', 'nl', 'paste', 'rev', 'fold', 'fmt', 'pr', 'expand', 'column', 'sort', 'uniq', 'diff', 'cmp', 'comm',
  'hexdump', 'yq', 'iconv', 'zcat', 'gzcat', 'zless', 'zmore', 'view', 'vi', 'vim', 'nvim', 'nano', 'emacs', 'ed', 'ex',
  'dd', 'look', 'gawk', 'mawk', 'nawk',
]);
/**
 * PowerShell's and cmd.exe's readers, on Windows only: each prints a file's contents
 * (`type .env`, `Get-Content .env`, `gc .env`, `Select-String x .env`, `findstr x .env`). Every
 * word that is not an option is taken as a file, as `MORE_READERS` are.
 */
const WINDOWS_READERS = new Set(['type', 'get-content', 'gc', 'select-string', 'sls', 'findstr', 'format-hex', 'fhx', 'import-csv', 'get-filehash']);
/** PowerShell's and cmd.exe's copiers, on Windows only: every operand but the last is read. */
const WINDOWS_COPIERS = new Set(['copy', 'copy-item', 'cpi', 'xcopy', 'robocopy', 'move', 'move-item', 'mi']);
/**
 * PowerShell's and cmd.exe's programs that look and write nothing, on Windows only, so reading
 * Harbor's or an agent's config with them is no write of it (`LOOKERS`).
 */
const WINDOWS_LOOKERS = new Set([
  'type', 'get-content', 'gc', 'select-string', 'sls', 'findstr', 'dir', 'get-childitem', 'gci',
  'get-item', 'gi', 'test-path', 'resolve-path', 'rvpa', 'get-location', 'gl', 'write-output', 'write-host',
  'echo', 'set-location', 'sl', 'where', 'where.exe', 'get-command', 'gcm', 'format-hex', 'fhx', 'get-filehash',
]);

/** Whether `program` only looks, Windows' own lookers included on Windows. */
function looksOnly(program) {
  return LOOKERS.has(program) || (onWindows() && WINDOWS_LOOKERS.has(program));
}

/** Programs that copy or move a file somewhere else: every operand but the last is read. */
const COPIERS = new Set(['cp', 'mv', 'ln', 'install', 'rsync', 'scp', 'ditto']);
/** The copiers whose `-t DIR` names the destination first (GNU coreutils). */
const TARGET_FIRST = new Set(['cp', 'mv', 'ln', 'install']);
/** Programs that pack, encrypt or encode a file: every operand is read. */
const PACKERS = new Set(['tar', 'zip', '7z', 'gzip', 'bzip2', 'xz', 'zstd', 'gpg', 'openssl', 'uuencode']);
/** Programs that send a file over the network: `curl -d @.env`, `curl -T .env`, `wget --post-file=.env`. */
const SENDERS = new Set(['curl', 'wget', 'http', 'https']);
/** awk under its other names: the program comes first, and it can open files itself. */
const AWKS = new Set(['awk', 'gawk', 'mawk', 'nawk']);

/**
 * An awk that writes nowhere but its standard output: options only `-F` and `-v` (with their
 * values), and a program holding no `>` (a print redirection), no `|` (a pipe to a command), no
 * `system` and no `@` (gawk's `@include` and `@load` bring in code from elsewhere). Its file
 * operands are then only read.
 *
 * Live test of 0.6.37 on prod: `awk` was neither a looker nor an interpreter, so every word of
 * `awk '/hooks/' ~/.claude/settings.json` counted as a possible write and a read was refused.
 * Any other awk (`-f FILE`, `-i inplace`, `print > ...`) is treated as an interpreter, refused
 * whole when the command names Harbor's or an agent's files, since its program can build a path
 * at run time (`print > ENVIRON["HOME"] "/.harbor/..."`).
 */
function awkOnlyPrints(argv, command) {
  // The program must be text the hook can read. A shell value (`awk "$P"`, `$(cat prog)`, a
  // backtick) is only known at run time, and `$'...'` can spell `>` as `\x3e`. `$NF` and `$(NF-1)`
  // fall here too: such an awk is then judged as an interpreter, as every awk was before.
  if (typeof command !== 'string' || command.includes("$'")) return false;
  let program = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-F' || a === '-v') {
      i += 1;
      continue;
    }
    if (/^-[Fv]./.test(a)) continue;
    if (a === '--') {
      program = argv[i + 1] ?? null;
      break;
    }
    if (a.startsWith('-')) return false;
    program = a;
    break;
  }
  return typeof program === 'string' && !/[>|`@]|\bsystem\b|\$[({A-Za-z_]/.test(program);
}
/** Interpreters whose inline code or heredoc can open a file. */
const INTERPRETERS = new Set(['python', 'python3', 'node', 'bun', 'deno', 'ruby', 'perl', 'php', 'osascript', 'tsx', 'ts-node']);
/** `export $(cat .env | xargs)`: the one read into `$(...)` that loads the shell and prints nothing. */
const ENV_LOAD = /(?:^|[;&|\n(]\s*)export\s+\$\(/g;
/** Node and Bun's own env loader: the file goes into the process, not onto the screen. */
const ENV_FILE_FLAG = /--env-file(?:=|\s+)\S+/g;

/** The code an interpreter was handed on its command line: `python3 -c CODE`, `node -e CODE`, `perl -ne CODE`. */
function inlineCode(program, argv) {
  if (!INTERPRETERS.has(program)) return [];
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (program === 'deno' && i === 0 && a === 'eval') {
      out.push(argv[1] ?? '');
      break;
    }
    const takesCode =
      // `-c` may close a bundle of flags: `python3 -Ic CODE`, `python3 -Bc CODE`.
      ((program === 'python' || program === 'python3') && /^-[a-zA-Z]*c$/.test(a)) ||
      ((program === 'node' || program === 'bun' || program === 'tsx' || program === 'ts-node') && ['-e', '-p', '--eval', '--print'].includes(a)) ||
      ((program === 'ruby' || program === 'perl') && /^-[a-zA-Z]*[eE]$/.test(a)) ||
      (program === 'php' && a === '-r') ||
      (program === 'osascript' && a === '-e');
    if (takesCode) out.push(argv[i + 1] ?? '');
    else if (/^--(?:eval|print)=/.test(a)) out.push(a.slice(a.indexOf('=') + 1));
  }
  return out;
}

/** A shell's script operand as a regular file, `~` expanded and placed from `cwd`. */
function isRegularFile(operand, cwd) {
  if (typeof operand !== 'string' || operand === '' || FD_OPERAND.test(operand)) return false;
  const home = homeNow();
  const path = home !== '' ? operand.replace(/^~(?=\/|$)/, home) : operand;
  try {
    // Judged by name, never by this hook's own fd table: a path landing in /dev or /proc is input.
    const real = realpathSync(pathResolve(typeof cwd === 'string' && cwd !== '' ? cwd : '/', path));
    if (/^\/(?:dev|proc)(?:\/|$)/.test(real)) return false;
    return statSync(real).isFile();
  } catch {
    return false;
  }
}

/** An operand that names a file descriptor or a process's input, never a script on disk. */
const FD_OPERAND = /^(?:-|<\(.*|\/dev\/(?:std\w*|fd\/.*)|\/proc\/.*)$/;

/**
 * Any interpreter call, the shells included: its program may come inline, from a heredoc, a
 * pipe or a file, and none of those can be read for what it writes (commit review).
 *
 * Only when the command itself names Harbor's files. A script written earlier and run by its
 * name (`python3 x.py`) is not read: refusing every script run would stop ordinary work, and
 * the agent's own sandbox is the answer to it.
 */
/**
 * git's words without the ones that name no file: the `key=value` of a `-c` before the
 * subcommand (`git -c user.name=x commit`), and the branch `switch -c` / `-C` makes. Only
 * there: after the subcommand `-c` is often a switch of its own (`git diff -c --output=f`
 * writes `f`). A value git runs as a command (`-c core.pager=..`) is read by `gitShellValues`.
 */
function withoutGitSettings(argv) {
  const out = [];
  let sub = null;
  for (let i = 0; i < argv.length; i += 1) {
    const word = argv[i];
    if (sub === null && word === '-c') {
      i += 1;
      continue;
    }
    if (sub === null && GIT_GLOBAL_VALUE_FLAGS.has(word)) {
      out.push(...argv.slice(i, i + 2));
      i += 1;
      continue;
    }
    if (sub === null && !word.startsWith('-')) sub = word;
    else if (sub === 'switch' && (word === '-c' || word === '-C') && !String(argv[i + 1] ?? '-').startsWith('-')) {
      i += 1;
      continue;
    }
    out.push(word);
  }
  return out;
}

/** git's options before the subcommand that take the next word as their value, `-c` aside. */
const GIT_GLOBAL_VALUE_FLAGS = new Set(['-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);

/** git's subcommand, past `-C dir`, `-c k=v` and the other options before it. */
function gitSubcommand(argv) {
  const words = argv.filter((a) => a !== '--');
  let i = 0;
  while (i < words.length && words[i].startsWith('-')) i += ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env'].includes(words[i]) ? 2 : 1;
  return words[i] ?? '';
}

/**
 * `word` with every substitution and variable taken as empty and its quotes taken out:
 * `$(true).` and `"${X}".` are `.`. What it is when what the shell fills in prints nothing.
 */
function emptiedWord(word) {
  // `$HOME` is always set: `"$HOME/$d"` is never `/`.
  const home = homeNow();
  let out = home === '' ? String(word) : String(word).replace(/\$(?:HOME(?!\w)|\{HOME\})/g, () => home);
  for (let before = ''; before !== out; ) {
    before = out;
    out = out.replace(/\$\([^()]*\)|`[^`]*`|\$\{[^{}]*\}|\$(?:[A-Za-z_]\w*|[0-9#?*@!$-])/g, '');
  }
  return out.replace(/["'\\]/g, '');
}

const EXPANSION = /\$\([^()]*\)|`[^`]*`|\$\{[^{}]*\}|\$(?:[A-Za-z_]\w*|[0-9#?*@!$-])/;

/**
 * The values one innermost expansion may take, each `known` when it is a value the command
 * shows rather than an unknown that may be empty: a loop variable's words (`filledLoopNames`),
 * `$HOME`, the literal of `${x:-..}`, `${x:+..}` or `${x/a/..}`, and for any other operator on
 * a loop variable (`${d%a}`, `${d:0:1}`) also `.` and `..`, which it may cut it to.
 */
function expansionValues(part, loops) {
  const home = homeNow();
  const unknown = { value: '', known: false };
  const plain = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(part);
  if (plain !== null && (part[1] !== '{' || part.endsWith('}'))) {
    const name = plain[1];
    if (name === 'HOME' && home !== '') return [{ value: home, known: true }];
    const loop = loops.get(name);
    if (loop === undefined) return [unknown];
    return [...loop.items.map((value) => ({ value, known: true })), ...(loop.sure ? [] : [unknown])];
  }
  const operated = /^\$\{#?([A-Za-z_]\w*)([\s\S]*)\}$/.exec(part);
  if (operated === null) return [unknown];
  const [, name, rest] = operated;
  const out = [unknown];
  const loop = loops.get(name);
  if (loop !== undefined) {
    // Worked out from each value where the operator is read (`${p%%:*}`); else it may be anything.
    const results = loop.items.map((value) => (part.startsWith('${#') ? String(value.length) : operatedValue(value, rest)));
    if (results.every((result) => result !== null)) out.push(...results.map((value) => ({ value, known: true })));
    else out.push(...loop.items.map((value) => ({ value, known: true })), { value: '.', known: true }, { value: '..', known: true });
  }
  const literal = /^:?[-+=?]([\s\S]*)$/.exec(rest)?.[1] ?? /^\/\/?(?:[^/]*)\/([\s\S]*)$/.exec(rest)?.[1];
  if (literal !== undefined && literal !== '') out.push({ value: literal, known: true });
  return out;
}

/** A shell pattern (`*.ts`, `a?[bc]`) as a regex source, or `null` when it holds what this does not read. */
function patternSource(pattern) {
  if (/[$`"'\\]|\[!|\[\^/.test(pattern)) return null;
  let source = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === '*') source += '[\\s\\S]*';
    else if (c === '?') source += '[\\s\\S]';
    else if (c === '[') {
      const end = pattern.indexOf(']', i + 2);
      if (end === -1) return null;
      source += `[${pattern.slice(i + 1, end).replace(/[\\\]]/g, '\\$&')}]`;
      i = end;
    } else source += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  return source;
}

/**
 * `${name<rest>}` worked out for a value of `name` that is set and not empty: a cut (`#`, `##`,
 * `%`, `%%`), a replace (`/`, `//`, `/#`, `/%`), a substring (`:1`, `:0:2`), a case change, a
 * default or an alternate. `null` for anything else.
 */
function operatedValue(value, rest) {
  const cut = /^(##?|%%?)([\s\S]*)$/.exec(rest);
  if (cut !== null) {
    const source = patternSource(cut[2]);
    if (source === null) return null;
    const whole = new RegExp(`^(?:${source})$`);
    const n = value.length;
    if (cut[1] === '#') for (let i = 0; i <= n; i += 1) if (whole.test(value.slice(0, i))) return value.slice(i);
    if (cut[1] === '##') for (let i = n; i >= 0; i -= 1) if (whole.test(value.slice(0, i))) return value.slice(i);
    if (cut[1] === '%') for (let i = n; i >= 0; i -= 1) if (whole.test(value.slice(i))) return value.slice(0, i);
    if (cut[1] === '%%') for (let i = 0; i <= n; i += 1) if (whole.test(value.slice(i))) return value.slice(0, i);
    return value;
  }
  const replace = /^\/(\/|#|%)?([^/]*)(?:\/([\s\S]*))?$/.exec(rest);
  if (replace !== null) {
    const source = patternSource(replace[2]);
    const by = replace[3] ?? '';
    if (source === null || /[$`"'\\&]/.test(by)) return null;
    const anchored = replace[1] === '#' ? `^(?:${source})` : replace[1] === '%' ? `(?:${source})$` : source;
    return value.replace(new RegExp(anchored, replace[1] === '/' ? 'g' : ''), () => by);
  }
  const slice = /^:\s*(-?\d+)(?::\s*(-?\d+))?$/.exec(rest);
  if (slice !== null) {
    const from = Number(slice[1]) < 0 ? Math.max(0, value.length + Number(slice[1])) : Number(slice[1]);
    if (slice[2] === undefined) return value.slice(from);
    const length = Number(slice[2]);
    return length < 0 ? value.slice(from, value.length + length) : value.slice(from, from + length);
  }
  if (/^(?:\^\^?|,,?)$/.test(rest)) return value;
  if (/^:?[-=?]/.test(rest)) return value;
  // An alternate is its own text when the value is set: `${d:+..}` is `..`.
  const alternate = /^:?\+([\s\S]*)$/.exec(rest);
  if (alternate !== null) return /[$`]/.test(alternate[1]) ? null : alternate[1].replace(/["'\\]/g, '');
  return null;
}

/**
 * What `word` may be when the shell fills it in, as `{ spelling, known }`: each expansion, the
 * innermost first, given each value `expansionValues` allows, quotes taken out. `known` when every
 * expansion took a value the command shows: `$d/` with `d` from `for d in ..` is a known `../`,
 * `${d/a/..}` a known `..`. An unknown may be empty, so the caller checks such a spelling only when
 * it is the folder itself (`$(true).` is `.`). `null` past 256 spellings.
 */
function wordSpellings(word, loops) {
  const todo = [{ text: String(word), known: true }];
  const done = new Map();
  while (todo.length > 0) {
    const { text, known } = todo.pop();
    const m = EXPANSION.exec(text);
    if (m === null) {
      const spelling = text.replace(/["'\\]/g, '');
      done.set(spelling, (done.get(spelling) ?? false) || known);
      continue;
    }
    for (const { value, known: valueKnown } of expansionValues(m[0], loops)) {
      todo.push({ text: text.slice(0, m.index) + value + text.slice(m.index + m[0].length), known: known && valueKnown });
    }
    if (todo.length + done.size > 256) return null;
  }
  return [...done].map(([spelling, known]) => ({ spelling, known }));
}

/**
 * The values one word of a `for` list gives the loop variable, or `null` when the shell fills
 * part of it in (`$`, a backtick). A glob is what it matches now and its own text, which it
 * stays when it matches nothing.
 */
function loopWordValues(word) {
  const spellings = shellSpellings(word);
  if (spellings === null) return null;
  const home = homeNow();
  return spellings.flatMap((spelling) => {
    if (!/[*?[]/.test(spelling)) return [spelling];
    const full = home !== '' && /^~(?:\/|$)/.test(spelling) ? home + spelling.slice(1) : spelling;
    return [...new Set([spelling, ...(full.startsWith('/') ? expandGlob(full) : [])])];
  });
}

/**
 * The variables a `for NAME in a b c` loop sets to plain, non-empty words, with those words,
 * when nothing else in the command can set them (no `NAME=`, `unset`, `read` or other assigning
 * builtin) and no word uses them before the loop, when they are still unset.
 */
function filledLoopNames(command) {
  const text = String(command ?? '');
  const loops = new Map();
  const setElsewhere = ASSIGNING_BUILTIN.test(unquoted(text)) || /\bunset\b/.test(text);
  // The `do` is looked at, not taken, so a loop nested right after it is found too
  // (`for d in a; do for e in ..; do`; security review).
  for (const m of text.matchAll(/(?:^|[;&|\n(]|\bdo|\bthen)\s*for\s+([A-Za-z_]\w*)\s+in\s+([^;\n]*?)\s*(?=(?:;|\n)\s*do\b)/g)) {
    const [, name, list] = m;
    const words = list.trim() === '' ? [] : list.trim().split(/\s+/);
    // Its plain words are values it takes whatever else holds (`for e in ..` is `..`). It is never
    // empty only when every word is plain and nothing else can set it, or use it unset first.
    // A word is each name the shell spells from it: quotes out, braces expanded, a glob matched
    // against the disk as well as kept as typed (`"rbor"`, `r{b,c}or`, `~/.h*`; security review).
    const spelled = words.map(loopWordValues);
    const items = [...new Set(spelled.flatMap((values) => values ?? []))];
    const firstUse = text.search(new RegExp(`\\$\\{?${name}(?!\\w)`));
    const sure =
      !setElsewhere &&
      items.length > 0 &&
      spelled.every((values) => values !== null) &&
      !new RegExp(`(?:^|[^\\w$])${name}\\+?=`).test(text) &&
      (firstUse === -1 || firstUse > m.index);
    const before = loops.get(name);
    loops.set(name, { items: [...new Set([...(before?.items ?? []), ...items])], sure: (before?.sure ?? true) && sure });
  }
  // A variable set from a loop variable takes the values it spells (`X=${d}r`; security review).
  // Never sure: it may be read before it is set.
  if (loops.size > 0) {
    for (const m of text.matchAll(/(?:^|[\s;&|(])([A-Za-z_]\w*)=((?:"[^"`]*"|'[^']*'|[^\s;&|()<>`])+)/g)) {
      const [, name, value] = m;
      if (loops.has(name) || /\$\(/.test(value)) continue;
      const spelled = wordSpellings(value, loops)?.filter((one) => one.known).map((one) => one.spelling) ?? [];
      if (spelled.length === 0 || spelled.every((one) => one === value.replace(/["'\\]/g, ''))) continue;
      const before = loops.get(name);
      loops.set(name, { items: [...new Set([...(before?.items ?? []), ...spelled])], sure: false });
    }
  }
  return loops;
}

/** Programs whose words name files they write, for a write {@link shellSetupWrites} cannot name. */
const FILE_WRITERS = new Set(['cp', 'install', 'rsync', 'ditto', 'scp', 'ln', 'mv', 'tee', 'dd', 'sed', 'perl', 'curl', 'wget', 'truncate', 'patch', 'unzip', 'tar']);

/** git subcommands whose `-m` takes a message: text, not a file it writes. */
const GIT_MESSAGE_TAKERS = new Set(['commit', 'tag', 'merge', 'stash', 'notes']);

/**
 * `argv` of git without the message of a commit, tag, merge, stash or note (`-m`, `-qm`,
 * `-mtext`, `--message=`, `--message`): prose whose `).` is no folder `.` (`-m "... (x)."`).
 */
function withoutGitMessages(argv) {
  if (!GIT_MESSAGE_TAKERS.has(gitSubcommand(argv))) return argv;
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const word = argv[i];
    if (word === '--') {
      out.push(...argv.slice(i));
      break;
    }
    if (/^-[A-Za-z]*m$/.test(word) || word === '--message') i += 1;
    else if (!/^-[A-Za-z]*m.|^--message=/.test(word)) out.push(word);
  }
  return out;
}

/**
 * A file git may run as a hook: anything in `.git/` or `.husky/`, lefthook's and pre-commit's
 * config, or a file named as a hook (`pre-commit`, `commit-msg`) wherever `core.hooksPath` points.
 */
const GIT_HOOK_FILE =
  /(?:^|\/)\.(?:git|husky)(?:\/|$)|lefthook|\.pre-commit-config|hookspath|(?:^|\/)(?:applypatch-msg|pre-applypatch|post-applypatch|pre-commit|pre-merge-commit|prepare-commit-msg|commit-msg|post-commit|pre-rebase|post-checkout|post-merge|pre-push|pre-receive|update|proc-receive|post-receive|post-update|reference-transaction|push-to-checkout|pre-auto-gc|post-rewrite|sendemail-validate|fsmonitor-watchman|p4-[\w-]+|post-index-change)$/i;

/** git subcommands that run hooks from `.git/hooks`, `.husky` or `core.hooksPath`. */
const GIT_HOOK_RUNNERS = new Set(['commit', 'checkout', 'switch', 'merge', 'cherry-pick', 'rebase', 'am', 'pull', 'push', 'worktree', 'clone', 'revert', 'reset', 'gc', 'fetch']);

function interpretsCode(program, argv, cwd, alone, command, writesLintCode = null, writesHookCode = null) {
  if (INTERPRETERS.has(program) || /^(?:python|pypy)\d*(?:\.\d+)?$|^node(?:js|\d+)?$|^(?:perl|ruby|php)[\d.]*$|^osascript$/.test(program)) {
    return true;
  }
  if (AWKS.has(program)) return !awkOnlyPrints(argv, command);
  // Programs that run another program they are handed (security review): `rg --pre sh`,
  // `sort --compress-program=sh`, `tar -I sh`, `tar --to-command=...`.
  if (program === 'rg' && argv.some((a) => /^--pre(?:-glob)?(?:=|$)/.test(a))) return true;
  if (program === 'sort' && argv.some((a) => /^--compress-prog/.test(a))) return true;
  if (program === 'tar' && argv.some((a, i) => /^--(?:use-compress-prog|to-command|checkpoint-action|info-script|new-volume-script)/.test(a) || /^-[A-Za-z]*[IF]/.test(a) || (i === 0 && /^[A-Za-z]*[IF]/.test(a)))) return true;
  // Programs that load code from a file the same command may have just written: eslint and
  // prettier their config and plugins, git the hooks a commit, checkout or merge runs
  // (`printf ... >> .husky/pre-commit && git commit`). Alone, the file was written before.
  // eslint and prettier only when the command may write one (`writesLintCode`): a test file
  // written first (`cat > a.test.ts <<'EOF' ... EOF; npm run lint`) is linted, not loaded.
  if ((program === 'eslint' || program === 'prettier') && !alone && writesLintCode !== false) return true;
  // git only when the command may write a hook (`writesHookCode`), not when its message says "hook".
  if (program === 'git' && !alone && GIT_HOOK_RUNNERS.has(gitSubcommand(argv)) && writesHookCode !== false && (writesHookCode === true || /hook|husky|\.git(?:\/|$)/i.test(joinedText(command)))) return true;
  // A shell counts when its program is not a file it was handed: a pipe, `-c`, `-s`. A script it
  // runs by path is the CLI's own often enough (`sh ~/.claude/plugins/.../harbor.sh doctor`).
  if (!/^(?:ba|z|da|k|fi|c|tc)?sh\d*$/.test(program)) return false;
  if (argv.some((a) => /^-[a-zA-Z]*[cs]/.test(a))) return true;
  // A script file is read now and run later: trusted only when the shell is the whole command, as
  // sed's script is (`printf '...' > s.sh; bash s.sh` rewrites it first; commit review).
  if (!alone) return true;
  // The first operand past the options (`-o posix`, `-eo pipefail`, `+O name`, `--rcfile F` take a
  // value) is the script. It counts as code unless it is a regular file on disk: `-`, `/dev/stdin`,
  // `/proc/self/fd/0`, `<(...)` and a file not there yet are all input the hook cannot read.
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--rcfile' || a === '--init-file') {
      i += 1;
      continue;
    }
    // Each `o` or `O` in a cluster takes the next word (`-oo posix pipefail`).
    if (/^[-+][a-zA-Z]+$/.test(a)) {
      i += (a.match(/[oO]/g) ?? []).length;
      continue;
    }
    if (a === '--') return !isRegularFile(argv[i + 1], cwd);
    if (/^[-+]./.test(a)) continue;
    return !isRegularFile(a, cwd);
  }
  return true;
}

/**
 * The words in a piece of code that look like a file path: `.env`, `./.env.local`,
 * `~/.aws/credentials`, `$HOME/.ssh/id_rsa`. A word counts when it has a dot and starts with
 * `.`, `/`, `~` or `$HOME`, or has a slash in it; the read rules then decide. Words like
 * `process.env` or `os.environ` start with neither, so they are never placed.
 */
function pathTokens(code) {
  if (typeof code !== 'string' || code === '') return [];
  const out = [];
  // A sentence's end after a bracket (`fixes (the guard).`) is no folder `.`, unless the shell
  // builds a word there (`$(true).`, `${x}.`), so only in text with no `$` or backtick.
  // A word that is `$(cat <<'EOF' ... EOF\n)` whole is its body, which the shell takes as text.
  const message = catHeredocText(code, 0) === code.length;
  const text = message ? code.slice(code.indexOf('\n') + 1).replace(/[^\n]*\s*\)$/, '') : code;
  const prose = message || !/[$`]/.test(code);
  for (const m of text.matchAll(/[\w~$.{}@/+-]+/g)) {
    const token = m[0].replace(/^@/, '');
    if (!token.includes('.')) continue;
    if (prose && /^\.{1,2}$/.test(token) && /[)\]]/.test(text[m.index - 1] ?? '')) continue;
    if (/^(?:\.|\/|~|\$HOME|\$\{HOME\})/.test(token) || token.includes('/')) out.push(token);
  }
  return out;
}

/** `perl -ne CODE .env`, `ruby -pe CODE .env`: the words after the code are the files it reads. */
function scriptInputs(program, argv) {
  if (program !== 'perl' && program !== 'ruby') return [];
  const at = argv.findIndex((a) => /^-[a-zA-Z]*[eE]$/.test(a));
  return at === -1 ? [] : argv.slice(at + 2).filter((a) => !a.startsWith('-'));
}

/** `env`, `printenv`, bare `set`, `declare -p`, `export -p`: print every variable the shell holds. */
function dumpsEnvironment(program, argv) {
  if (program === 'printenv') return true;
  if (program === 'env' || program === 'set' || program === 'export') return argv.length === 0 || argv.includes('-p');
  return (program === 'declare' || program === 'typeset') && (argv.length === 0 || argv.some((a) => /^-[a-z]*[px]/.test(a)));
}

/**
 * Interpreter code that reads the whole environment, not one named key: `print(os.environ)`,
 * `JSON.stringify(process.env)`, `p ENV`, `print %ENV`, `getenv()`. A key named by a literal
 * (`process.env.API_KEY`, `os.environ['API_KEY']`, `ENV['API_KEY']`) is left to `usesKeysOf`,
 * which knows whether the loaded file sets it.
 */
/** `['API_KEY']`: one key, named by a literal. */
const LITERAL_INDEX = String.raw`\[\s*(['"])[A-Za-z_]\w*\1\s*\]`;
const ENV_WHOLE = [
  // `process.env.API_KEY` is one key. An env key is written in capitals; a lower-case name
  // can be a method on the whole object (`valueOf`, `toString`), called with `(` or a
  // template, so it counts as the whole environment.
  new RegExp(String.raw`\bprocess\.env\b(?!\s*(?:\.\s*[A-Z_][A-Z0-9_]*(?![\w$])(?!\s*[(\x60])|${LITERAL_INDEX}))`),
  /\bprocess\s*\[\s*['"`]env/,
  new RegExp(String.raw`\bos\.environ\b(?!\s*(?:${LITERAL_INDEX}|\.get\s*\(\s*['"]))`),
  new RegExp(String.raw`(?<![\w$%.])ENV\b(?!\s*(?:${LITERAL_INDEX}|\.fetch\s*\(\s*['"]))`),
  /%ENV\b/,
  /\bgetenv\s*\(\s*\)/,
  /\$_(?:ENV|SERVER)\b(?!\s*\[\s*['"])/,
  /\bDeno\.env\.toObject\b/,
];

function codeReadsWholeEnv(code) {
  return ENV_WHOLE.some((pattern) => pattern.test(code));
}

/**
 * Lifts each `export $(...)` load out of `command`: `rest` is the command with the load's
 * body emptied, and `bodies` are the loads. Only a load's own body is spared as a read, so
 * `export $(cat .env | xargs); echo "$(cat .env)"` still reads the second one.
 *
 * Only the plain idiom is a load: `cat` or `grep` reading a file, piped into a bare
 * `xargs`, nothing written anywhere (`loadShape`). Any other body stays in `rest` and gets
 * every check: `export $(cp .env /tmp/x)`, `export $(cat .env | tee /tmp/x)`,
 * `export $(cat .env | curl -d @- ...)`.
 */
/** `xargs` with no command to run and no file to read: `-0`, `-r`, `--null`, `--no-run-if-empty`. */
const BARE_XARGS = /^(?:-[0r]+|--null|--no-run-if-empty)$/;

/** grep flags that pass whole lines through unchanged: invert, extended, fixed, whole line. */
const LINE_KEEPING_GREP = /^-[vEFx]+$/;
/** The patterns that drop a comment line, exactly; any other pattern is not trusted to. */
const COMMENT_PATTERNS = new Set(['^#', '^\\s*#', '^[[:space:]]*#']);

/**
 * The shape of a plain load, or null. Only shapes whose output is the file's own lines,
 * unchanged, are a load: one pipeline, `cat FILE` with no flags or `grep [-vEFx] [-e] PATTERN
 * FILE` first, then only `grep` filters with no file and a bare `xargs`. A flag that rewrites
 * a line (`grep -n`, `cat -A`) makes `export` print it back, so any other flag is no load.
 * `dropsComments` is set by a `grep -v '^#'` (no `-F`, no `-x`) in that same pipeline.
 */
function loadShape(body, cwd) {
  if (/[>;&\n]|\|\||\btee\b/.test(body)) return null;
  const calls = resolveCommand(body, cwd);
  const files = [];
  let dropsComments = false;
  for (const [at, { program, argv, via = 'direct' }] of calls.entries()) {
    if (via !== 'direct') return null;
    const p = basename(program).toLowerCase();
    if (p === 'xargs') {
      if (at === 0 || !argv.every((a) => BARE_XARGS.test(a))) return null;
      continue;
    }
    let operands;
    if (p === 'cat') {
      if (argv.some((a) => a.startsWith('-'))) return null;
      operands = argv;
    } else if (p === 'grep') {
      let pattern;
      let flags = '';
      operands = [];
      for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '-e' && pattern === undefined) pattern = argv[++i];
        else if (LINE_KEEPING_GREP.test(a)) flags += a.slice(1);
        else if (a.startsWith('-')) return null;
        else operands.push(a);
      }
      if (pattern === undefined) pattern = operands.shift();
      if (pattern === undefined) return null;
      if (flags.includes('v') && !/[Fx]/.test(flags) && COMMENT_PATTERNS.has(pattern)) dropsComments = true;
    } else {
      return null;
    }
    // Only the first command reads a file; a later one that named a file would ignore the
    // pipe and print its own file, past any filter before it.
    if (at === 0 ? operands.length === 0 : operands.length > 0) return null;
    files.push(...operands);
  }
  return files.length === 0 ? null : { files, dropsComments };
}

function liftEnvLoads(command, cwd) {
  const loads = [];
  let rest = '';
  let from = 0;
  for (const m of command.matchAll(ENV_LOAD)) {
    const open = m.index + m[0].length;
    if (open < from) continue;
    let depth = 1;
    let at = open;
    for (; at < command.length && depth > 0; at += 1) {
      if (command[at] === '(') depth += 1;
      else if (command[at] === ')') depth -= 1;
    }
    // An unclosed `$(` is no load: the command is read as it stands.
    if (depth > 0) break;
    const shape = loadShape(command.slice(open, at - 1), cwd);
    if (shape === null) continue;
    loads.push(shape);
    rest += command.slice(from, open);
    from = at - 1;
  }
  return { rest: rest + command.slice(from), loads };
}

/** The most of a loaded file read to learn its key names; past this, every load counts as a read. */
const LOADED_MAX_BYTES = 64 * 1024;

/**
 * Whether `export $(cat FILE | xargs)` loads FILE without printing any of it. `export` names
 * every word that is not a valid identifier in its error (`export: 'b': not a valid
 * identifier`), so a value with a space, a quote, or a file that is not `KEY=VALUE` lines at
 * all (`~/.aws/credentials`) is printed. Spared only: a `.env`-family file whose every line
 * is blank, a comment, or `KEY=VALUE` with no space or quote in the value. A file that does
 * not exist holds nothing to print. Read on this machine, never kept.
 */
function exportsQuietly(file, dropsComments = false) {
  if (!/^\.env(?:\.|$)/.test(basename(file))) return false;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > LOADED_MAX_BYTES) return false;
    // A comment reaches `export` unless a `grep -v '^#'` drops it, and then every word of
    // it that is not a name is printed (`# prod key: abc-123`). Only `#` and names are quiet.
    const quietComment = (line) => (dropsComments && line.startsWith('#')) || line.trim().split(/\s+/).every((w) => /^(?:#+|[A-Za-z_]\w*)$/.test(w));
    return readFileSync(file, 'utf8')
      .split('\n')
      .every((line) => /^\s*\r?$/.test(line) || (/^\s*#/.test(line) && quietComment(line.replace(/\r$/, ''))) || /^(?:export\s+)?[A-Za-z_]\w*=[^\s'"`\\$]*\r?$/.test(line));
  } catch (error) {
    return error?.code === 'ENOENT';
  }
}

/**
 * Whether `command` names a key that `file` sets, as a word (`$API_KEY`, `${API_KEY}`,
 * `os.environ['API_KEY']`). Only the names are read, on this machine, and never kept.
 * A file it cannot read counts as used (one that does not exist holds nothing), so a load
 * it cannot judge is put to the rule.
 */
function usesKeysOf(file, command) {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > LOADED_MAX_BYTES) return true;
    const keys = [...readFileSync(file, 'utf8').matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)].map((m) => m[1]);
    return keys.some((key) => new RegExp(`(?:^|[^A-Za-z0-9_])${key}(?:[^A-Za-z0-9_]|$)`).test(command));
  } catch (error) {
    // No such file holds nothing to print; any other failure is put to the rule.
    return error?.code !== 'ENOENT';
  }
}

/** The files a copier, packer or sender handles, which it reads to do so. */
function handledFiles(program, argv) {
  const words = argv.filter((a) => a !== '--');
  if (onWindows() && WINDOWS_COPIERS.has(program)) {
    // `copy .env x`, `Copy-Item -Path .env -Destination x`: every word but the destination.
    const at = words.findIndex((a) => /^-dest/i.test(a));
    if (at !== -1) return words.filter((a, i) => i !== at && i !== at + 1 && !/^[-/]/.test(a));
    return words.filter((a) => !a.startsWith('-') && !/^\/[A-Za-z]/.test(a)).slice(0, -1);
  }
  if (COPIERS.has(program)) {
    const operands = words.filter((a) => !a.startsWith('-'));
    // `cp -t DIR .env`: the destination comes first and every other operand is a source.
    // Which one is the folder is not worked out; every operand goes to the rules, and a
    // folder no rule names is let through.
    // Read the way getopt does: `-t DIR`, `-tDIR`, a bundle `-vt DIR`, and any prefix of
    // `--target-directory` (`--target=DIR`). rsync's `-t` keeps times, so it is left out.
    const targetFirst =
      TARGET_FIRST.has(program) &&
      words.some((a) => /^-[a-zA-Z]*t/.test(a) || (a.startsWith('--t') && '--target-directory'.startsWith(a.split('=')[0])));
    // scp and rsync name remote ends `host:path`; only a local source is read here.
    // A Windows drive (`C:\x`) is local, not a remote end.
    return (targetFirst ? operands : operands.slice(0, -1)).filter((a) => !/^[^/]*:/.test(a) || (onWindows() && /^[A-Za-z]:[\\/]/.test(a)));
  }
  if (PACKERS.has(program)) {
    return words.flatMap((a) => (a.startsWith('-') ? (a.includes('=') ? [a.slice(a.indexOf('=') + 1)] : []) : [a]));
  }
  if (SENDERS.has(program)) {
    const out = [];
    for (let i = 0; i < words.length; i += 1) {
      const a = words[i];
      if (['-T', '--upload-file', '--post-file', '--body-file'].includes(a)) out.push(words[i + 1] ?? '');
      else if (/^--(?:upload-file|post-file|body-file)=/.test(a)) out.push(a.slice(a.indexOf('=') + 1));
      // `-d @.env`, `--data-binary @.env`, `-F file=@.env;type=text/plain`, `http POST x @.env`,
      // the attached `-d@.env`, and `-F 'f=<.env'`, which sends the contents as a field.
      for (const m of a.matchAll(/(?:^-[a-zA-Z]+|^|=)[@<]([^;,\s]+)/g)) out.push(m[1]);
    }
    return out.filter((a) => a !== '');
  }
  return [];
}

/** The path itself and, when it is a symlink, the file it points at. */
function withRealPath(path) {
  const real = rememberedRealpath(path);
  return real === null || real === path ? [path] : [path, real];
}

/**
 * Where a command's words land on disk: `~` and `$HOME` expanded at call time, a relative
 * path placed where the command `cd`s (else `cwd`), a glob in the last segment expanded,
 * and a symlink's target added. A word starting with any other variable is not placed.
 */
function placer(command, cwd) {
  const home = homeNow();
  // Every folder the command may be in when its words run (`basePlaces`), else `cwd`.
  const bases = (basePlaces(command, cwd) ?? [cwd ?? '']).map((base) => base.replace(/\/+$/, ''));
  // A path the command itself put in a variable (`f=".e""nv"; cat "$f"`) is placed too.
  const scope = shellAssignments(command);
  const windows = onWindows();
  const one = (operand) => {
    // On Windows `%USERPROFILE%`, `$env:USERPROFILE` and `~\` name the home too (`expandHome`),
    // and a drive, a UNC share or Git Bash's `/c/...` is absolute (`absoluteOn`).
    if (windows) {
      const expanded = expandHome(operand, home);
      if (expanded.startsWith('$') || /^%[^%]+%/.test(expanded)) return [];
      const absolutes = isAbsolutePath(expanded) ? [absoluteOn(expanded, '')] : bases.map((base) => absoluteOn(expanded, base));
      return absolutes.flatMap((absolute) => expandGlob(absolute).flatMap(withRealPath));
    }
    const expanded = home !== '' ? operand.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home) : operand;
    if (expanded.startsWith('$')) return [];
    const absolutes = expanded.startsWith('/') ? [expanded] : bases.map((base) => `${base}/${expanded}`);
    return absolutes.flatMap((absolute) => expandGlob(absolute).flatMap(withRealPath));
  };
  // Each value a variable was given is a path to check (`shellAssignments`). Past a cap the
  // word could be any of them, so it fails closed, as a search glob does: every name the
  // read rules guard, here and in the home folder, is checked.
  // Adversarial case 4: `f=$(printf '.en''v') && cat "$f"`. A value only the shell can work out
  // (`$(...)`, a backtick, a variable never set here) could be any name the command spells, so each
  // guarded name the command holds once its quotes are taken out is checked too.
  const spelled = GUARDED_NAMES.filter((name) => joinedText(command).includes(name));
  const unknown = unknownValueIn(command);
  return (word) => {
    const { spellings, overflow } = expandVariables(word, scope);
    const paths = spellings.flatMap(one);
    if (overflow) for (const name of GUARDED_NAMES) paths.push(...one(name), ...one(`~/${name}`));
    else if (spelled.length > 0 && spellings.some((spelling) => unknown.test(spelling))) {
      for (const name of spelled) paths.push(...one(name), ...one(`~/${name}`));
    }
    return [...new Set(paths)];
  };
}

/** A substitution, a backtick, or a variable other than `$HOME`: a value only the shell knows. */
const UNKNOWN_VALUE = /\$\(|`|\$(?!HOME\b|\{HOME\})/;
/** The same, `$HOME` included, for a command that sets HOME itself (`HOME=~/.harbor; ... > "$HOME/x"`). */
const UNKNOWN_VALUE_OR_HOME = /\$\(|`|\$/;
/** A command that gives HOME a value of its own, which the placer's `$HOME` would not be. */
// Any HOME that is not a plain `$HOME` read (`HOME=`, `HOME+=`, `read HOME`, `printf -v HOME`,
// `for HOME in`): the command may give it a value of its own (commit review).
const HOME_READ = /\$(?:HOME\b|\{HOME\})/g;

/** The pattern for a value only the shell knows, in this command. */
function unknownValueIn(command) {
  const text = String(command).replace(/["'\\]/g, '');
  const setsAny = /\b(?:eval|declare|typeset|local|readonly|read|mapfile|readarray)\b|printf\s+-v|\$\{!/.test(text);
  return setsAny || /\bHOME\b/.test(text.replace(HOME_READ, '')) ? UNKNOWN_VALUE_OR_HOME : UNKNOWN_VALUE;
}

/**
 * A command's text with quotes, backslashes, `+` and spaces taken out, so a name split into
 * pieces reads whole: `'.en''v'`, `".harbor"+"/"+"synced-origins"`, `~/.ha""rbor`. Only ever
 * searched for a name, never parsed.
 */
function joinedText(command) {
  // The shell's escape quoting first: `$'\x2eenv'` and `$'\056env'` are `.env`.
  const decoded = String(command).replace(/\$'((?:[^'\\]|\\.)*)'/g, (_whole, body) =>
    // Bash's widths: `\xHH`, `\NNN`, `\uHHHH`, `\UHHHHHHHH`, so `\u002eenv` stops at `002e`.
    body.replace(/\\x([0-9a-fA-F]{1,2})|\\([0-7]{1,3})|\\u([0-9a-fA-F]{1,4})|\\U([0-9a-fA-F]{1,8})/g, (escape, hex, octal, short, long) => {
      const code = parseInt(hex ?? short ?? long ?? octal, octal !== undefined ? 8 : 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : escape;
    })
  );
  return decoded.replace(/["'\\+\s]/g, '');
}

/**
 * Programs that never run a word they are handed, or what they read from a heredoc, as a shell
 * command: a `>` in their quoted text or body is a character. With `runsNoShellString`.
 */
const QUOTED_TEXT_ONLY = new Set([
  'echo', 'printf', 'cat', 'grep', 'egrep', 'jq', 'head', 'tail', 'wc', 'uniq', 'cut', 'tr', 'tee',
  'mkdir', 'touch', 'ls', 'true', 'test', '[', 'export', 'read',
]);

/**
 * Whether a `>` inside quotes or a heredoc body in `command` can only be text: every program in
 * it is one that runs no string (`QUOTED_TEXT_ONLY`, `runsNoShellString`), and no substitution
 * holds a command the list of calls may not show. `bash -c 'printf x > f'`, `sqlite3 <<EOF` with
 * `.shell ... > f`, `echo "$(sh -c '... > f')"` and `tee >(sh)` all keep every `>` (security review).
 */
/** Blanks `"$(cat <<'EOF'\n...\nEOF\n)"` spans while keeping positions intact so `->` prose is never parsed as a redirect. */
function blankCatHeredocSpans(text) {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '$' && text[i + 1] === '(') {
      const span = catHeredocText(text, i);
      if (span > 0) {
        out += text.slice(i, i + span).replace(/[^\n]/g, ' ');
        i += span - 1;
        continue;
      }
    }
    out += text[i];
  }
  return out;
}

function quotedRedirectsAreText(command, calls) {
  const withoutCatHeredocs = blankCatHeredocSpans(String(command));
  if (calls.length === 0 || /\$\(|`|[<>]\(/.test(withoutCatHeredocs)) return false;
  // The list of calls unwraps `bash -c '...'`, `sudo`, `env` and the like into the commands they
  // run, so it cannot show a shell is absent. The command's own words are read too: each word
  // that starts a command, outside quotes and bodies, must be one of these programs or `cd`.
  const running = withoutDoubleQuotedText(withoutLiteralText(withoutCatHeredocs, { everyBody: true }));
  if (running === null) return false;
  const heads = running
    .replace(/\d*>&\d*-?|&>/g, ' ')
    .split(/&&|\|\||[;&|\n]/)
    .map((segment) => segment.trim().split(/\s+/).find((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) ?? '');
  const startsOnlyKnown = heads.every((head) => {
    const p = head.toLowerCase();
    return p === '' || p === 'cd' || QUOTED_TEXT_ONLY.has(p) || NO_SHELL_STRING.has(p) || p === 'git' || p === 'gh';
  });
  return (
    startsOnlyKnown &&
    calls.every(({ program, argv }) => {
      const p = basename(program).toLowerCase();
      return p === 'cd' || QUOTED_TEXT_ONLY.has(p) || runsNoShellString(p, argv);
    })
  );
}

/** `> f`, `>> f`, `&> f`, `2> f`, `>| f`: the files a command's output is written to. */
function redirectedOutputs(command, quotedIsText = false) {
  // A backslash before a newline joins the lines, so `cat <<EOF >\` and the target on the next
  // line are one redirect. Two blanks keep every position (security review).
  const joinLines = (text) => text.replace(/\\\n/g, '  ');
  const raw = joinLines(String(command));
  // When `quotedIsText` (`quotedRedirectsAreText`), only an operator the shell runs: a `>` in
  // quoted text or a heredoc body is a character (`gh pr create --body "a -> b"`, JSX in a body
  // fed to `cat`). Otherwise, and in text the reader cannot follow, every `>` counts, as before.
  const withoutCat = blankCatHeredocSpans(String(command));
  const literal = withoutLiteralText(withoutCat, { everyBody: true });
  const unquoted = withoutDoubleQuotedText(literal);
  const read = quotedIsText && unquoted;
  const running = read ? joinLines(read) : joinLines(withoutCat);
  // A `>` counted inside a quoted string (a shell run from it: `bash -c "echo x > f"`) writes
  // a word that ends where the string does. Read on past it, the word would take in the rest
  // of the command: `sed "s#<A />#B#" x && echo "{..}"` is no write of `#" x && echo {..}`.
  const closing = (at) => {
    if (typeof unquoted !== 'string') return null;
    if (literal[at] !== raw[at]) return "'";
    return unquoted[at] !== literal[at] ? '"' : null;
  };
  const withinString = (target, quote) => {
    if (quote === null) return target;
    for (let i = 0; i < target.length; i += 1) {
      if (target[i] === '\\' && quote === '"') i += 1;
      else if (target[i] === quote) return target.slice(0, i);
    }
    return target;
  };
  // The target is the whole shell word, its quoted and unquoted parts joined: `> "allow-once".json`
  // writes `allow-once.json`. `<>` opens the file to write as well, and creates it.
  return [...raw.matchAll(/(?:^|[^<>&\d=])(?:\d|&)?(<>|>&|>{1,2}\|?)\s*((?:"[^"]*"|'[^']*'|[^\s;&|<>()"'])+)/g)]
    .filter((m) => {
      const at = m.index + m[0].search(/[<>]/);
      return running[at] === raw[at];
    })
    // `>&2`, `2>&1` and `>&-` copy or close a stream; `>&file` and `>& file` (bash) write the
    // file, as `&>` does (security review).
    .filter((m) => !(m[1] === '>&' && /^\d*-?$/.test(m[2])))
    .map((m) => withinString(m[2], closing(m.index + m[0].search(/[<>]/))).replace(/["']/g, ''))
    .filter((target) => target !== '');
}

/** Programs that only look at a path. Naming Harbor's files with these is fine. */
const LOOKERS = new Set([
  'cat', 'less', 'more', 'head', 'tail', 'grep', 'rg', 'wc', 'stat', 'file', 'ls', 'test', '[', 'diff', 'cmp',
  'jq', 'bat', 'du', 'readlink', 'realpath', 'shasum', 'md5', 'md5sum', 'sha256sum', 'echo', 'printf',
  'cd', 'pwd', 'strings', 'od', 'hexdump', 'harbor',
  // Programs that write no file whatever their arguments. Without them, a command whose
  // `cd` the hook cannot place would read `sleep 5` as a write of `~/.harbor/5`.
  'sleep', 'seq', 'true', 'false', 'break', 'continue', 'basename', 'dirname', 'which', 'whoami', 'uname', 'expr', 'nproc',
  // Reports free space; its operands name file systems to look at (`df -h /` is no write of `/`).
  'df',
  // Set variables or filter a pipe, and open no file by name: `export HUSKY=0`
  // and `read ln rest` are not writes of `~/.harbor/HUSKY=0` or `~/.harbor/ln`.
  'export', 'read', 'tr',
]);
// Not lookers, though they mostly look: `tree -o FILE`, `xxd -r IN OUT` and `less -o FILE` write.
/** Programs that write only their destination: `cp a ~/.harbor/x` writes, `cp ~/.harbor/x a` reads. */
const DESTINATION_WRITERS = new Set(['cp', 'install', 'rsync', 'ditto', 'scp', 'ln']);
/**
 * Where a command's `cd`s leave it, walked from `cwd` one at a time (`..` included), as
 * `{ at, places, guessed }` (`at` with every `cd` taken, `places` every folder the words may
 * run in, `guessed` when a variable set in the command was expanded), or
 * `undefined` when it has none, or `null` when one goes somewhere only the shell knows
 * (`cd "$D"` with `D` never set, `cd -`, `cd $(mktemp -d)`).
 */
function walkCds(command, cwd) {
  // `cd` as a whole word (not `cdk`) wherever a command starts (a new line, a group, a
  // `then` or `do` too), past its options (`cd -P -- dir`).
  const found = findCds(command, `(?=\\s|$|[;&|)])(?:\\s+(?:-[PLe@]+\\s+)*(?:--\\s+)?("[^"]+"|'[^']+'|[^\\s;&|)]+))?`);
  if (found.unseen) return null;
  // Quotes and backslashes out, as the shell takes them: `~/'.harbor'` is `~/.harbor` (security review).
  const raw = found.hits.map(({ target }) => (target ?? '~').replace(/\\(.)/gs, '$1').replace(/["']/g, ''));
  if (raw.length === 0) return undefined;
  // CDPATH makes a relative `cd` land somewhere the walk cannot see (`CDPATH=~; cd .harbor`).
  if (/\bCDPATH\b/.test(String(command))) return null;
  // A variable set in the command (`D=~/.harbor; cd $D`) is expanded, but the shell may
  // see another value (set twice, set after, exported earlier), so the walk is a guess,
  // unless the command opens by setting it once to an absolute path (`fixedLeadingValue`).
  const guessed = raw.some((target) =>
    [...target.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)].some(([, name]) => name !== 'HOME' && fixedLeadingValue(name, command) === null)
  );
  const targets = raw.map((target) => expandVars(target, command));
  const home = homeNow();
  const dirs = targets.map((target) => (home !== '' ? target.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home) : target));
  // A glob or a brace list lands wherever it matches (`cd ~/.h*r`, `cd ~/.ha{r,}bor`; security review).
  if (dirs.some((dir) => dir === '-' || dir.startsWith('-') || dir.includes('$') || dir.includes('`') || dir.startsWith('~') || /[*?[]|\{[^}]*,/.test(dir))) return null;
  const start = typeof cwd === 'string' && cwd !== '' ? cwd : '/';
  const at = dirs.reduce((place, dir) => pathResolve(place, dir), start);
  // Each folder the words may run in: a `cd` that may fail, be skipped or end with its subshell
  // leaves the one before possible too (`cdIsCertain`).
  const regions = [];
  const places = cdPlaces(command, start, found.hits, (place, i) => pathResolve(place, dirs[i]), regions);
  if (places === null) return null;
  return { at, places, guessed, regions };
}

/**
 * The value of `name` when the shell can hold no other at any later point: the command OPENS
 * with plain assignments (`SP=/tmp/x; P=/opt/bin/prisma; ...`, `;` or `&&` between them),
 * `name` is one of them, its value is an absolute path with nothing for the shell to expand,
 * and nothing else in the command sets it. An opening assignment always runs, so no earlier
 * export and no failed step can leave another value. Else `null`, and the walk stays a guess.
 */
function fixedLeadingValue(name, command) {
  const text = String(command);
  const lead = /^\s*([A-Za-z_][A-Za-z0-9_]*)=("[^"$`\\]*"|'[^']*'|[^\s;&|()<>`$"'\\]+)\s*(?:;|&&|\n|$)/;
  let rest = text;
  let value = null;
  for (let m = rest.match(lead); m !== null; m = rest.match(lead)) {
    if (m[1] === name) value = m[2].replace(/^["']|["']$/g, '');
    rest = rest.slice(m[0].length);
  }
  if (value === null) value = plainLaterValue(name, text);
  if (value === null || !value.startsWith('/') || /[*?[\]{}~]/.test(value)) return null;
  // The shell sets these itself (`cd` moves PWD and OLDPWD; CDPATH moves where a `cd` lands).
  if (SHELL_MANAGED.has(name)) return null;
  // Code the hook cannot read could set it: a sourced file, `eval`, a function, an alias.
  // Looked for only in text that runs: a `read` in a quoted heredoc body or a commit message
  // is prose (`cat > CLAUDE.md <<'EOF'` holding "never read process.env"). `runningText`
  // keeps everything under `eval` or `alias`, and anything it cannot read exactly. `trap` runs
  // its quoted text in this shell (`trap 'read S' DEBUG`), so with one anywhere all text counts.
  const running = runsQuotedTextHere(text) ? text : runningText(text).text;
  if (RUNS_HIDDEN_CODE.test(withoutPlainExports(running))) return null;
  // IFS splits the value where the shell expands it: `S=/u/.harborQx; IFS=Q; cd $S` lands in
  // `/u/.harbor` under bash 3.2. Any IFS in the command is a guess.
  if (/(?:^|[^\w])IFS\b/.test(text)) return null;
  // Set once: any other `name=` (or `read name`, `declare`, ...) could change it later.
  const sets = [...text.matchAll(new RegExp(`(?:^|[^A-Za-z0-9_])${name}\\+?=`, 'g'))].length;
  // `${D:=x}` and `${D=x}` set it too, inside an expansion.
  if (new RegExp(`\\$\\{${name}:?=`).test(text)) return null;
  if (sets !== 1 || new RegExp(`\\b(?:read|declare|typeset|local|readonly|mapfile|readarray|eval|unset|for|select|getopts)\\b[^;&|\\n]*\\b${name}\\b|printf\\s+-v\\s*${name}\\b`).test(running)) return null;
  return value;
}

/**
 * The calls of each part of `command` between its `cd`s (`regions` from `cdPlaces`), with the
 * folders the part runs in: `[{ calls, places }]`. `null` unless every part reads exactly as
 * commands of its own (no quote, group, subshell, substitution or heredoc open across a `cd`),
 * so no call can fall between parts or be read in the wrong one.
 */
function commandParts(command, regions, cwd) {
  if (!Array.isArray(regions) || regions.length < 2) return null;
  const parts = [];
  for (const { from, to, places } of regions) {
    const text = String(command).slice(from, to).replace(/^[\s;&|]+|[\s;&|]+$/g, '');
    const { text: running, exact } = runningText(text);
    if (!exact) return null;
    // Counted on the text with quotes blanked but each `$(`'s `)` kept (`runningText` blanks it).
    let depth = 0;
    for (const c of withoutQuotedText(text)) {
      if (c === '(' || c === '{') depth += 1;
      else if (c === ')' || c === '}') depth -= 1;
      if (depth < 0) return null;
    }
    if (depth !== 0 || running.includes('`')) return null;
    // The plain assignments before it come along, so `S=/x; mkdir -p $S; cd $S && unzip a.zip`
    // reads `$S` in every part as the whole command does (the caller compares the calls).
    const set = [...String(command).slice(0, from).matchAll(/(?:^|[;\n]|&&)\s*([A-Za-z_]\w*=(?:"[^"$`\\]*"|'[^']*'|[^\s;&|()<>`$"'\\]*))(?=\s*(?:;|&&|\n|$))/g)].map((m) => m[1]);
    const calls = resolveCommand([...set, text].join('; '), cwd);
    parts.push({ calls, places });
  }
  return parts;
}

/**
 * The value a plain assignment of `name` gives after the opening (`cd ~/app && npm view x; S=/tmp/x
 * && mkdir -p $S && cd $S`), when it always runs and runs before any use: a statement of its
 * own, after a `;` or a newline, with no group, subshell, substitution, loop or branch before
 * it and no `$name` before it. Else `null`. The caller's other checks (set once, no `read`)
 * still apply to the whole text.
 */
function plainLaterValue(name, text) {
  const { text: running, exact } = runningText(text);
  if (!exact) return null;
  const pattern = new RegExp(`(?:^|[;\\n])[ \\t]*${name}=("[^"$\`\\\\]*"|'[^']*'|[^\\s;&|()<>\`$"'\\\\]+)[ \\t]*(?=;|&&|\\n|$)`, 'g');
  for (const m of text.matchAll(pattern)) {
    const at = m.index + m[0].indexOf(`${name}=`);
    if (running.slice(at, at + name.length + 1) !== `${name}=`) continue;
    const before = running.slice(0, at);
    if (/[(){}`]|(?:^|[\s;&|])(?:if|then|else|elif|fi|while|until|do|done|for|case|esac|select|function)(?=$|[\s;&|])/.test(before)) return null;
    // A line ending in `||`, `&&`, `|`, `!`, `&` or `\` goes on into this one, so the
    // assignment may never run: `true ||⏎X=/tmp/; rm -rf $X.harbor` (security review).
    if (/[|&!\\]$/.test(running.slice(0, m.index).trimEnd())) return null;
    if (new RegExp(`\\$\\{?${name}(?![A-Za-z0-9_])`).test(text.slice(0, at))) return null;
    return m[1].replace(/^["']|["']$/g, '');
  }
  return null;
}

/**
 * The command with each `export` of plain names taken out (`export HUSKY=0 CI=1`, `export
 * PATH`): every name and value spelled out, no option, no `$`, quote, backtick or glob. Such
 * an export sets only the names it shows, and a second set of the fixed name is still counted
 * on the whole text, so `S=/abs; cd $S && export HUSKY=0` keeps its `cd` placed.
 * `export $N=x`, `export -f`, `export "$(...)"` stay: their names are not on the page.
 */
function withoutPlainExports(text) {
  return text.replace(
    /(^|[\s;&|(){}!`])export((?:\s+[A-Za-z_]\w*(?:=[^\s;&|()<>`$"'\\*?[\]{}~]*)?)+)(?=\s*(?:$|[;&|\n)]))/gm,
    (_whole, lead) => `${lead}:`
  );
}

/**
 * Whether the command may hand quoted text to a builtin that runs it in this shell (`trap`,
 * `eval`), so quoted text can set a variable. Fails closed: the word is matched with quotes and
 * backslashes taken out (`t'r'ap`, `\trap`), lines a backslash joins joined (`tr\⏎ap`) and
 * `$'..'` decoded (`$'\x74rap'`); the programs the parser resolves are checked too
 * (`T=trap; $T 'read S' DEBUG`); and a program it cannot name for certain counts: one from a
 * variable, a substitution, a glob or braces (`tr?p`, `{trap,}`).
 */
function runsQuotedTextHere(text) {
  const flat = text
    .replace(/\\\n/g, '')
    .replace(/\$'((?:[^'\\]|\\.)*)'/g, (_whole, body) => ansiCText(body))
    .replace(/["'\\]/g, '');
  if (/(?:^|[^\w-])(?:trap|eval)\b/.test(flat)) return true;
  try {
    return resolveCommand(text, '/').some(({ program }) => {
      const name = basename(String(program));
      return name === 'trap' || name === 'eval' || /[$`*?[\]{}]/.test(name);
    });
  } catch {
    return true;
  }
}

/** Variables the shell gives values of its own, never trusted as set by the command. */
const SHELL_MANAGED = new Set(['PWD', 'OLDPWD', 'CDPATH', 'HOME', 'IFS', 'ENV', 'BASH_ENV', 'PATH', 'SHELLOPTS', 'BASHOPTS']);

/**
 * Anything that can set a variable unseen, as a word anywhere in the command: a sourced file
 * (`source f`, `. f`), `eval`, an alias or a function, and every setter that can take its
 * name from a value (`read $N`, `declare`, `export`, `printf -v`). Broad on purpose (security
 * review): a match only means no value is fixed, and the `cd` stays a guess. A bare `.` is
 * also an ordinary argument (`--schema .`, `git add .`), so it counts only where a command
 * starts: after an operator or a keyword, past any leading assignments.
 */
const RUNS_HIDDEN_CODE =
  /(?:^|[\s;&|(){}!`])(?:source|eval|alias|function|read|declare|typeset|export|local|readonly|getopts|mapfile|readarray|builtin|command|unset|select|wait)(?=$|[\s;&|()])|(?:^|[;&|(){}!`]|\b(?:then|do|else|elif|if|while|until|time)\b)\s*(?:[A-Za-z_]\w*=\S*\s+)*\.(?=\s)|\w\s*\(\s*\)|printf\s+-v/m;

/**
 * Whether a word placed at a guessed place (`unknownPlaces`) counts: something is there now
 * (`rm synced-origins.json`, `rm -rf bin`, `rm -rf .`), or the folder it would land in is,
 * so a file the hooks read but this machine has not written yet still counts
 * (`allow-once.json`; no list of names stays complete). What would need
 * a folder Harbor's home does not have (`scripts/oss/x.mjs`) is a word of the command: no
 * hook reads anything there.
 */
function guessCounts(placed, spelled = false) {
  // `~/.harbor/./x` is `~/.harbor/x`: its folder must compare as the home.
  const path = pathResolve(placed);
  const there = (candidate) => {
    try {
      lstatSync(candidate);
      return true;
    } catch {
      return false;
    }
  };
  if (there(path)) return true;
  const parent = dirname(path);
  if (!there(parent)) return false;
  // Deeper inside a folder (`bin/new.mjs`, `~/.claude/x`): it counts.
  // At the top of Harbor's home, only a name the hooks read counts. The home always
  // exists, so any word would match: `cd $D && npm ci` is not a write of `~/.harbor/ci`.
  const homes = new Set(setupHomes().flatMap((home) => [home, ...withRealPath(home)]));
  if (!homes.has(parent)) return true;
  return spelled ? spelledNameCounts(basename(path), homes) : homeNameCounts(basename(path));
}

/**
 * Programs known never to run a word they are handed as code or as a shell command, so at a
 * guessed place their words are judged by the names they spell (`shellSpellings`). Any program
 * not here keeps the strict rule, since many run a string: `sqlite3 ".shell ..."`, `psql -c
 * '\! ...'`, `yt-dlp --exec`, `wget --use-askpass=`, `claude -p`, `aws` and `gh` aliases,
 * `git -c core.pager=...`. Not ffmpeg or ffprobe either: a filter writes the file it names
 * inside a quoted value (`-vf "metadata=print:file=x.json[o]"`), so their words stay strict;
 * nor eslint or prettier, which load config and plugins as code (security review).
 */
const NO_SHELL_STRING = new Set(['curl', 'tsc']);
/**
 * git subcommands that run no alias and no program named in their words. Not `clone`, `fetch`,
 * `pull` or `push` (`--upload-pack=`, `--receive-pack=`, `--exec=`), `rebase` (`--exec`) or
 * `grep` (`-O<pager>`).
 */
const GIT_PLAIN_SUBCOMMANDS = new Set([
  'add', 'blame', 'branch', 'checkout', 'cherry-pick', 'commit', 'diff', 'init', 'log', 'ls-files', 'merge', 'mv',
  'remote', 'reset', 'restore', 'rev-parse', 'rm', 'show', 'status', 'switch', 'tag', 'worktree',
]);
/**
 * gh commands whose words are data (titles, bodies, `--jq` filters), never a shell command.
 * Not `repo` (`gh repo clone x -- --upload-pack=...` hands git its options), `alias` or `extension`.
 */
const GH_PLAIN_COMMANDS = new Set(['api', 'issue', 'pr', 'release', 'run', 'search', 'workflow']);
/**
 * Whether `arg` is a long option git takes as a program to run: `--upload-pack`,
 * `--receive-pack` or `--exec`, or any start of one, since git takes a shortened long option
 * (`--upload-pa=`, `--rec=`, `--ex=`; security review).
 */
function gitProgramOption(arg) {
  const name = /^--([a-z-]+)(?:=|$)/.exec(arg)?.[1];
  return name !== undefined && GIT_PROGRAM_OPTIONS.some((option) => option.startsWith(name));
}
/** Long options whose value git runs as a shell command (`difftool --extcmd`, `filter-branch --tree-filter`). */
const GIT_PROGRAM_OPTIONS = [
  'upload-pack', 'receive-pack', 'exec', 'extcmd',
  'tree-filter', 'index-filter', 'msg-filter', 'env-filter', 'commit-filter', 'parent-filter', 'tag-name-filter',
];
/** Short options whose value git runs, by subcommand: `clone -u`, `rebase -x`, `difftool -x`. */
const GIT_PROGRAM_SHORT = { clone: 'u', 'fetch-pack': 'u', rebase: 'x', difftool: 'x' };

/** The values `command` assigns to `name` (`V='rm x' git ...`, `V="..."; ...`), quotes taken out. */
function assignedValues(command, name) {
  const pattern = new RegExp(`(?:^|[\\s;&|(\`])${name}=(?:'([^']*)'|"((?:[^"\\\\]|\\\\.)*)"|([^\\s;&|()]*))`, 'g');
  return [...String(command ?? '').matchAll(pattern)].map((m) => m[1] ?? m[2] ?? m[3] ?? '');
}

/**
 * The values git runs as a shell command (security review):
 *   • each `-c key=value` and `--config-env=key=VAR` (a pager, an editor, an ssh command, an
 *     alias), the latter through what the command assigns to `VAR`;
 *   • each program option, long (`gitProgramOption`, joined or the next word) or short
 *     (`clone -u`, `rebase -x`, bundled too: `-qucmd`);
 *   • the words `submodule foreach` and `bisect run` run, and the value `git config` sets,
 *     which an alias later in the command may run.
 * A value naming a variable the command assigns is given each value assigned too.
 */
const GIT_TEXT_KEYS =
  /^(?:user\.(?:name|email)|(?:author|committer)\.(?:name|email)|(?:commit|tag)\.gpgsign|init\.defaultbranch|color\.[\w.-]+|advice\.[\w.-]+|core\.(?:quotepath|autocrlf|safecrlf|filemode|ignorecase|abbrev)|pull\.rebase|push\.default|safe\.directory|i18n\.[\w.-]+|merge\.conflictstyle)$/i;

function gitShellValues(argv, command = '') {
  const values = [];
  const sub = gitSubcommand(argv);
  const short = GIT_PROGRAM_SHORT[sub];
  const subAt = argv.indexOf(sub);
  // `-c user.name="A B"` sets a name, which git never runs: `B` is no program's word.
  const configValue = (setting) => (GIT_TEXT_KEYS.test(setting.split('=')[0]) ? [] : [setting.replace(/^[^=]*=?/, '')]);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-c' || a === '--config') values.push(...configValue(String(argv[i + 1] ?? '')));
    else if (/^-c./.test(a) && i < subAt) values.push(...configValue(a.slice(2)));
    else if (/^--config=/.test(a)) values.push(...configValue(a.slice('--config='.length)));
    else if (a === '--config-env' || a.startsWith('--config-env=')) {
      const spec = a === '--config-env' ? String(argv[i + 1] ?? '') : a.slice('--config-env='.length);
      const variable = spec.slice(spec.lastIndexOf('=') + 1);
      if (/^[A-Za-z_]\w*$/.test(variable)) values.push(...assignedValues(command, variable));
    } else if (gitProgramOption(a)) values.push(a.includes('=') ? a.slice(a.indexOf('=') + 1) : String(argv[i + 1] ?? ''));
    else if (short !== undefined && i > subAt && /^-[A-Za-z]+/.test(a) && !a.startsWith('--')) {
      const at = a.indexOf(short, 1);
      if (at !== -1) values.push(a.length > at + 1 ? a.slice(at + 1) : String(argv[i + 1] ?? ''));
    }
  }
  const rest = argv.slice(subAt + 1);
  if (sub === 'submodule' && rest.includes('foreach')) values.push(rest.slice(rest.indexOf('foreach') + 1).filter((a) => !/^(?:--recursive|-q|--quiet)$/.test(a)).join(' '));
  if (sub === 'bisect' && rest[0] === 'run') values.push(rest.slice(1).join(' '));
  if (sub === 'config') {
    const positional = rest.filter((a) => !a.startsWith('-'));
    if (positional.length >= 2) values.push(...positional.slice(1));
  }
  const expanded = values.flatMap((value) => [value, ...[...value.matchAll(/\$\{?([A-Za-z_]\w*)\}?/g)].flatMap(([, name]) => assignedValues(command, name))]);
  return [...new Set(expanded.filter((value) => value !== ''))];
}

function runsNoShellString(program, argv) {
  if (NO_SHELL_STRING.has(program)) return true;
  const first = argv.find((a) => !a.startsWith('-'));
  if (program === 'git') {
    // Only past no option at all: `-c`, `--config-env`, `--exec-path` and `-C` change what runs.
    if (argv[0]?.startsWith('-')) return false;
    // push, fetch and pull run a program only when handed one (`--receive-pack`, `--exec`).
    if (['push', 'fetch', 'pull'].includes(first ?? '')) return !argv.some(gitProgramOption);
    return GIT_PLAIN_SUBCOMMANDS.has(first ?? '');
  }
  if (program === 'gh') return !argv[0]?.startsWith('-') && GH_PLAIN_COMMANDS.has(first ?? '');
  return false;
}

/**
 * The names a word of a program that runs no code of its own can stand for, as the shell spells
 * them: backslashes and quotes taken out, braces expanded (`allow-once.js''on` and
 * `allow-once.{json,x}` are `allow-once.json`). `null` when the shell fills in part of it
 * (`$`, a backtick) or the braces are more than this reads (a range, too many spellings): the
 * caller then judges the word as it came, which counts any word that is not a plain name.
 */
function shellSpellings(word) {
  if (/[$`]/.test(word)) return null;
  const spelled = word.replace(/\\(.?)/gs, '$1').replace(/["']/g, '');
  const done = [];
  const todo = [spelled];
  while (todo.length > 0) {
    const each = todo.pop();
    const open = braceAlternatives(each);
    if (open === null) return null;
    if (open.length === 0) done.push(each);
    else todo.push(...open);
    if (done.length + todo.length > 64) return null;
  }
  return done;
}

/** Spellings past which a brace word is not spelled out, and fails closed instead. */
const BRACE_FORMS_MAX = 512;

/**
 * `word` and each word its braces expand to, `$` and quotes left as they are
 * (`~/.h{a,}rbor` is also `~/.harbor`, `.{h..h}arbor` is `.harbor`). `null` past
 * `BRACE_FORMS_MAX` spellings: the caller cannot tell what it names (security review).
 */
function braceForms(word) {
  if (!String(word).includes('{')) return [word];
  const done = [];
  const todo = [String(word)];
  while (todo.length > 0) {
    const each = todo.pop();
    const open = braceAlternatives(each) ?? rangeAlternatives(each);
    if (open === null) return null;
    if (open.length === 0) done.push(each);
    else todo.push(...open);
    if (done.length + todo.length > BRACE_FORMS_MAX) return null;
  }
  return [word, ...done.filter((form) => form !== word)];
}

/**
 * Past the brace cap: whether any path segment the braces build could be a name of Harbor's
 * setup (`.h{a,}{r,}..` can be `.harbor`), read as a pattern of the alternatives and ranges.
 * A brace that can spell a `/` could build any path, so it counts too.
 */
function bracesCouldSpellSetup(word) {
  const names = [...setupHomes().map((home) => basename(home)), ...AGENT_CONFIG_DIRS.filter((name) => !name.includes('/')), '.', '..', '~', 'plugins', 'hooks', 'synced-origins.json', 'guardrails.synced', 'settings.json', 'settings.local.json', 'hooks.json', 'config.toml', 'harbor.json'];
  if (/\{[^}]*\//.test(word)) return true;
  return String(word)
    .split('/')
    .filter((segment) => segment.includes('{'))
    .some((segment) => {
      const pattern = new RegExp(`^${braceSource(segment)}$`);
      return names.some((name) => pattern.test(name));
    });
}

/** A brace word as a regex source: a list is its alternatives, a range its digits or letters. */
function braceSource(text) {
  const escape = (part) => part.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '{' || text[i - 1] === '$') {
      out += escape(text[i]);
      continue;
    }
    let depth = 0;
    let end = -1;
    const commas = [];
    for (let j = i; j < text.length && end === -1; j += 1) {
      if (text[j] === '{') depth += 1;
      else if (text[j] === '}') {
        depth -= 1;
        if (depth === 0) end = j;
      } else if (text[j] === ',' && depth === 1) commas.push(j);
    }
    if (end === -1) {
      out += escape(text[i]);
      continue;
    }
    const body = text.slice(i + 1, end);
    if (commas.length > 0) {
      const cuts = [i, ...commas, end];
      out += `(?:${cuts.slice(1).map((cut, k) => braceSource(text.slice(cuts[k] + 1, cut))).join('|')})`;
    } else if (/^-?\d+\.\.-?\d+(?:\.\.-?\d+)?$/.test(body)) out += '-?\\d+';
    else if (/^[A-Za-z]\.\.[A-Za-z](?:\.\.-?\d+)?$/.test(body)) out += '[\\x41-\\x7a]';
    else out += escape(text.slice(i, end + 1));
    i = end;
  }
  return out;
}

/** One spelling of a brace word, each list and range taken at its first value (`run{1..1000}` is `run1`). */
function braceRepresentative(word) {
  let out = String(word);
  for (let round = 0; round < 200; round += 1) {
    const range = /(?<!\$)\{(-?\d+|[A-Za-z])\.\.(?:-?\d+|[A-Za-z])(?:\.\.-?\d+)?\}/.exec(out);
    const next = braceAlternatives(out)?.[0] ?? (range === null ? null : out.slice(0, range.index) + range[1] + out.slice(range.index + range[0].length));
    if (next === null || next === undefined || next === out) return out;
    out = next;
  }
  return out;
}

/**
 * The words the first `{x..y}` or `{x..y..step}` range in `word` expands to, numbers (zero
 * padded as bash pads them) or single letters, `[]` when it has none, `null` past the cap.
 */
function rangeAlternatives(word) {
  const m = /(?<!\$)\{(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])(?:\.\.(-?\d+))?\}/.exec(word);
  if (m === null) return [];
  const [whole, from, to, stepText] = m;
  const step = Math.abs(Number(stepText ?? 1)) || 1;
  const letters = /^[A-Za-z]$/.test(from) && /^[A-Za-z]$/.test(to);
  if (!letters && (!/\d/.test(from) || !/\d/.test(to))) return [];
  const a = letters ? from.charCodeAt(0) : Number(from);
  const b = letters ? to.charCodeAt(0) : Number(to);
  if (Math.abs(b - a) / step > BRACE_FORMS_MAX) return null;
  const width = !letters && [from, to].some((end) => /^-?0\d/.test(end)) ? Math.max(from.length, to.length) : 0;
  const values = [];
  for (let n = a; a <= b ? n <= b : n >= b; n += a <= b ? step : -step) {
    values.push(letters ? String.fromCharCode(n) : width > 0 ? String(n).padStart(width, '0') : String(n));
  }
  return values.map((value) => word.slice(0, m.index) + value + word.slice(m.index + whole.length));
}

/**
 * The words the first `{...}` with a comma in `word` expands to (`a{b,c}d` is `abd`, `acd`), `[]`
 * when it has none, `null` for a `{x..y}` range.
 */
function braceAlternatives(word) {
  for (let i = word.indexOf('{'); i !== -1; i = word.indexOf('{', i + 1)) {
    // `${x/a,b/c}` is a parameter, never a brace list.
    if (word[i - 1] === '$') continue;
    let depth = 0;
    const commas = [];
    let end = -1;
    for (let j = i; j < word.length && end === -1; j += 1) {
      if (word[j] === '{') depth += 1;
      else if (word[j] === '}') {
        depth -= 1;
        if (depth === 0) end = j;
      } else if (word[j] === ',' && depth === 1) commas.push(j);
    }
    if (end === -1) continue;
    if (commas.length === 0) {
      if (word.slice(i + 1, end).includes('..')) return null;
      continue;
    }
    const cuts = [i, ...commas, end];
    return cuts.slice(1).map((cut, k) => word.slice(0, i) + word.slice(cuts[k] + 1, cut) + word.slice(end + 1));
  }
  return [];
}

/**
 * Whether a name at the top of Harbor's home, spelled out by `shellSpellings`, could be a file
 * the hooks read. A glob counts when it matches anything in the home now (the shell expands it
 * only to what is there). Otherwise the name, and each part of it between characters that can
 * set off a file name inside an argument (`.output x.json`, `of=x.json`, `a:x.json`), is judged
 * by `HOME_FILE` and `HOME_NAMES`. So `format=duration`, `[0]scale=480:270[a]` and `dawn;`
 * are no guard file, while `x=allow-once.json` and `.once bin` still are.
 */
function spelledNameCounts(name, homes) {
  const lower = name.toLowerCase();
  // curl fills `#1` from its URL (`-o "allow-once.#1"`): the name is not on the page.
  if (lower.includes('#')) return true;
  const parts = [lower, ...lower.split(/[\s=:,;()|&<>!#^{}]+/)].filter((part) => part !== '');
  const named = (part) => HOME_FILE.test(part) || HOME_NAMES.has(part);
  return parts.some((part) => {
    if (!/[*?[]/.test(part)) return named(part);
    // A glob also counts as the literal names it could be read as, since a program may take
    // `[` as an end or a label, or match the pattern on its own (`git restore -- "x.json[o]"`,
    // `[a]llow-once.json`): the text before the first glob character, and the whole with its
    // brackets taken out (security review).
    const before = part.slice(0, part.search(/[*?[]/));
    return named(before) || named(part.replace(/[[\]]/g, '')) || globMatchesHomeEntry(part, homes);
  });
}

/** Whether a glob matches a name at the top of any of `homes` now. Fails closed: true. */
function globMatchesHomeEntry(glob, homes) {
  // A POSIX class (`[[:alpha:]]`) reads differently in a JavaScript pattern.
  if (glob.includes('[:')) return true;
  let source = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*') source += '.*';
    else if (c === '?') source += '.';
    else if (c === '[' && glob.indexOf(']', i + 2) !== -1) {
      const end = glob.indexOf(']', i + 2);
      const set = glob.slice(i + 1, end);
      source += `[${set.replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
      i = end;
    } else source += c.replace(/[.+^${}()|[\]\\/]/g, '\\$&');
  }
  let pattern;
  try {
    pattern = new RegExp(`^${source}$`, 'i');
  } catch {
    return true;
  }
  for (const home of homes) {
    let names;
    try {
      names = readdirSync(home);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      return true;
    }
    if (names.some((entry) => pattern.test(entry))) return true;
  }
  return false;
}

/**
 * The names at the top of Harbor's home a hook reads or keeps, so a write to one counts even
 * before this machine has written it (`allow-once.json`). Every `.json`, `.jsonl` and script
 * by its extension; the rest by name. `hook-home-names.test.ts` fails when a hook reads a
 * name at the top of the home that neither covers.
 */
const HOME_FILE = /^[^.].*\.(?:json|jsonl|mjs|cjs|js|lock|pid|env|toml|on)$/;
export const HOME_NAMES = new Set([
  'action-shadow', 'antigravity-notes', 'bin', 'capture', 'cli-sessions', 'cursor-note-told', 'daily-at', 'guardrails-refreshed-at',
  'handoff', 'install-secret', 'local', 'locks', 'lookups', 'origins-refreshed-at', 'server', 'session-row',
  'sessions-seen', 'toolcontext', 'turn-check',
]);
/**
 * A word the shell writes as it reads: letters, digits and `. _ - , + : @ %`, nothing it
 * expands, joins or runs. Only such a word is judged by name: code
 * (`require("fs").renameSync("bin","x")`), quotes (`allow-once.js''on`), braces
 * (`allow-once.{json,x}`), a backslash or an `=` could each spell a guard file the name
 * check would not see, so any of them counts. A comma outside braces is a character:
 * `sed -n 1,40p f` is not a write of `~/.harbor/1,40p`.
 */
const PLAIN_NAME = /^[A-Za-z0-9._,+:@%-]+$/;
/**
 * Whether a name at the top of the home counts when not there yet. Lower-cased first:
 * macOS's disk takes `ALLOW-ONCE.JSON` for `allow-once.json`.
 */
export function homeNameCounts(name) {
  if (!PLAIN_NAME.test(name)) return true;
  const lower = name.toLowerCase();
  return HOME_FILE.test(lower) || HOME_NAMES.has(lower);
}

/** Every place a relative word could land when a `cd` cannot be walked: here, home, Harbor's home. */
function unknownPlaces(command, cwd) {
  const home = homeNow();
  const bases = [cwd, home, ...setupHomes()].filter((b) => isAbsolutePath(b));
  return [...new Set(bases)].map((base) => placer('', base));
}
/** `find` actions that change the files it finds. */
const FIND_ACTS = /^-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/;

/**
 * A sed script file's text, to read the files it writes, or `null` when it cannot be read
 * as a regular file under the cap (a FIFO or a device would hang the hook) or is a symlink
 * (it could point elsewhere by the time sed runs). Relative to the command's own folder.
 */
function scriptFileText(file, cwd) {
  let fd;
  try {
    const path = pathResolve(typeof cwd === 'string' && cwd !== '' ? cwd : '/', file);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > LOADED_MAX_BYTES) return null;
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(Math.min(stat.size, LOADED_MAX_BYTES));
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.toString('utf8', 0, read);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A copy that takes folders whole: what it puts in `~` can land on `~/.harbor`. */
const RECURSIVE_COPY = /^(?:-[a-zA-Z]*[rRa][a-zA-Z]*|--recursive|--archive)$/;

/**
 * The scripts sed was handed, read the way getopt reads them: `-e S`, `-eS`, `-neS`,
 * `--expression=S`, `--exp S`, a script file (`-f F`, `--fi=F`, read here), or else the
 * first word. Without `-i`, sed writes only through its script (`w FILE`, `s/a/b/w FILE`).
 * An option it cannot resolve fails closed: every word of sed's, and of the whole command,
 * is taken as a possible script. So does a script file that cannot be trusted as read now,
 * which is any unless sed is the whole command: another call or a redirect could write it
 * first (`printf 'w ~/.harbor/x' > s; sed -f s in`) or move the folder it is read from
 * (`pushd`, `cd "$D"`), and a `$` or a backtick could name a different file.
 */
function sedScripts(argv, cwd, scene) {
  const scripts = [];
  let unsure = false;
  let given = false;
  const words = argv.filter((a) => !a.startsWith('-'));
  const command = String(scene?.command ?? '');
  const home = homeNow();
  // The script file as it is now. Read even when sed is not the whole command, since a
  // file already there that writes Harbor's setup is the plainest case; then the words are
  // taken as well (`unsure`), for a file the command may write or move first.
  const fileBody = (file) => {
    const path = home !== '' ? file.replace(/^~(?=\/|$)/, home) : file;
    if (path.startsWith('~')) return null;
    return scriptFileText(path, cwd);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') break;
    if (a.startsWith('--')) {
      const [name, value] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
      const isExpression = name.length >= 3 && '--expression'.startsWith(name);
      const isFile = name.length >= 4 && '--file'.startsWith(name);
      if (!isExpression && !isFile) continue;
      const text = value ?? argv[++i];
      if (text === undefined) unsure = true;
      else if (isExpression) scripts.push(text);
      else {
        const body = fileBody(text);
        if (body !== null) scripts.push(body);
        if (body === null || !scene?.alone) unsure = true;
      }
      given = true;
      continue;
    }
    if (!a.startsWith('-')) continue;
    for (let j = 1; j < a.length; j += 1) {
      const c = a[j];
      if (c === 'i') break;
      // GNU's `-l N` takes a number; BSD's `-l` (macOS) takes none. Only a number is skipped.
      if (c === 'l') {
        if (j + 1 === a.length && /^\d+$/.test(argv[i + 1] ?? '')) i += 1;
        break;
      }
      if (c !== 'e' && c !== 'f') continue;
      const text = j + 1 < a.length ? a.slice(j + 1) : argv[++i];
      given = true;
      if (text === undefined) unsure = true;
      else if (c === 'e') scripts.push(text);
      else {
        const body = fileBody(text);
        if (body !== null) scripts.push(body);
        if (body === null || !scene?.alone) unsure = true;
      }
      break;
    }
  }
  if (unsure) return [...scripts, ...words, command];
  if (!given && words[0] !== undefined) scripts.push(words[0]);
  return scripts;
}

/**
 * A variable that git, a pager, an editor or the shell runs as a command: what that
 * command does is code the hook cannot read (`shellSetupWrites`, {@link gitOnlyReads}).
 * Matched as a NAME anywhere, quotes and backslashes taken out, never as an assignment
 * spelling: `export "GIT_PAGER=..."`, `read GIT_PAGER <<< ...`, `printf -v GIT_PAGER`
 * and `declare -x GIT_PAGER=...` all set it.
 */
const PROGRAM_VARIABLE_NAME = /(?:^|[^\w])(?:GIT_\w+|GH_\w+|\w*BROWSER|\w*PAGER|LESS\w*|\w*EDITOR|VISUAL|\w*ASKPASS|BASH_ENV|ENV|PROMPT_COMMAND|PS4)(?:[^\w]|$)/;
/**
 * A builtin that assigns a variable (whose name the shell can build: `export ${x}GER=...`)
 * or runs words as code, named as a word anywhere, with any path before it and any flags
 * after it (`/usr/bin/env`, `printf --v`, `set -a`). Deliberately wide: matching it only
 * takes away an exemption or, with Harbor's setup named, refuses as code.
 */
const ASSIGNING_BUILTIN =
  /(?:^|[\s;&|(`{])(?:\S*\/)?(?:export|declare|typeset|local|readonly|read|env|printf|set|mapfile|readarray|alias|eval|source|exec|command|builtin)(?=[\s;&|)}]|$)/;
const unquoted = (command) => String(command ?? '').replace(/['"\\]/g, '');
/**
 * A program word that is not a plain literal (`$c ...`, `${c} ...`, `{export,x} ...`, a
 * glob, a backtick): the shell works it out, so it may be any builtin.
 */
const BUILT_PROGRAM = new RegExp(`${COMMAND_START}[^\\s;&|()]*[$\\x60{,*?\\[]`);
/**
 * The same, past a plain assignment with no command after it (`T=$(mktemp -d); ...`): `T=` is
 * no program word. A quote or backslash in the name (`"T"=$(x)`) makes it a command word in
 * bash, so `QUOTED_ASSIGNMENT` keeps the wide pattern for those.
 */
const BUILT_PROGRAM_PAST_ASSIGNMENT = new RegExp(`${COMMAND_START}(?![A-Za-z_]\\w*=)[^\\s;&|()]*[$\\x60{,*?\\[]`);
const QUOTED_ASSIGNMENT = /(?:^|[\s;&|()`{])[^\s=;&|()]*['"\\][^\s=;&|()]*=/;
function setsProgramVariable(command) {
  const text = unquoted(command);
  // The raw command: `withoutQuotedText` blanks the `"T"` in `"T"=$(x)`.
  const built = QUOTED_ASSIGNMENT.test(String(command ?? '')) ? BUILT_PROGRAM : BUILT_PROGRAM_PAST_ASSIGNMENT;
  return PROGRAM_VARIABLE_NAME.test(text) || (ASSIGNING_BUILTIN.test(text) && text.includes('$')) || built.test(unquoted(withoutQuotedText(command)));
}

/**
 * The command with every quoted string the shell runs nothing in blanked to spaces: single
 * quotes, quoted heredoc bodies and comments (`withoutLiteralText`), and double-quoted strings
 * holding no `$` or backtick. A `|` or `*` inside one is a character, never a new
 * command: `grep -v "^\s*\*\|/\*\*"` is not a program `/**` built from a glob. Only for
 * finding program words: a variable's name inside quotes (`export "GIT_PAGER=..."`) is still
 * read whole by the caller. An unclosed quote returns the command as it came: fails closed.
 */
function withoutQuotedText(command) {
  const text = withoutLiteralText(command, { everyBody: true });
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\\') {
      out += text.slice(i, i + 2);
      i += 1;
      continue;
    }
    if (text[i] !== '"') {
      out += text[i];
      continue;
    }
    let j = i + 1;
    while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
    if (j >= text.length) return String(command);
    const body = text.slice(i, j + 1);
    const inner = body.slice(1, -1);
    // A backslash inside double quotes only makes the next character literal, and `"\\$x"`
    // still holds the `$` that keeps it.
    if (!/[$`]/.test(inner)) out += ' '.repeat(body.length);
    // With a `$` but no `$(` or backtick nothing in it runs, so a `|`, `;`, `&` or parenthesis
    // there is a character: `grep -E "a|\$1"` starts no program `$1`. Only those are blanked; the
    // `$` stays for the caller. A substitution keeps the whole body, since a pipe in it is real,
    // and so does a backslash before a newline: the shell joins the lines, so `"$\` and `(rm ...)"`
    // on the next line is `$(rm ...)` (security review).
    else if (!/\$\(|`|\\\n/.test(inner)) out += `"${inner.replace(/[|;&()]/g, ' ')}"`;
    else out += body;
    i = j;
  }
  return out;
}
/**
 * Shell the git read exemption does not judge: a value only the shell works out
 * (`$(...)`, `${...}`, a backtick, `$'...'`), code it reads (`eval`, `source`, `.`), a builtin that
 * assigns, or a name that moves git's config (`HOME`, `XDG_CONFIG_HOME`, mentioned at all).
 */
// A plain `${name}` is `$name` (and how `plainSpellings` writes `$f"`); any other `${` can run code.
const NOT_A_PLAIN_READ = /\$\(|\$\{(?![A-Za-z_]\w*\})|`|\$'|(?:^|[\s;&|(])\.\s|(?:^|[^\w])(?:HOME|XDG_CONFIG_HOME)(?:[^\w]|$)/;

/** git subcommands that only read the repository and print. */
const GIT_READERS = new Set([
  'blame', 'cat-file', 'describe', 'diff', 'diff-tree', 'grep', 'log', 'ls-files', 'ls-tree', 'merge-base',
  'rev-list', 'rev-parse', 'shortlog', 'show', 'show-ref', 'status',
]);
/**
 * `git ls-files x`, `git -C dir log`, `git diff a b`: a read, so its words are not write
 * targets. Fails closed on anything it does not know:
 *   - before the subcommand, any option but `-C <dir>`, `--no-pager` and `-P`
 *     (`-c core.pager=...` runs a program);
 *   - after it, a long option not in {@link GIT_READ_OPTIONS}, matched whole, since git
 *     takes `--out=f` for `--output=f`; a short one holding `o` or `O` (`-o f`, `grep -O`);
 *   - a command that is not plain: one that names a variable git or its pager runs a
 *     program from (`GIT_EXTERNAL_DIFF`, `PAGER`), or moves git's config (`HOME`), or holds
 *     a substitution, `eval`, `source` or a builtin that assigns ({@link NOT_A_PLAIN_READ}).
 * Words after `--` are paths.
 */
function gitOnlyReads(argv, command) {
  // Only a plain command: `HOME=/tmp/x git log` reads that folder's `.gitconfig`, whose
  // `core.pager` runs, and a variable git runs may be set in any spelling.
  const text = unquoted(command);
  if (setsProgramVariable(command) || ASSIGNING_BUILTIN.test(text) || NOT_A_PLAIN_READ.test(String(command ?? '')) || NOT_A_PLAIN_READ.test(text)) return false;
  let at = 0;
  while (at < argv.length && argv[at].startsWith('-')) {
    if (argv[at] === '-C') at += 2;
    else if (argv[at] === '--no-pager' || argv[at] === '-P' || argv[at] === '--no-optional-locks') at += 1;
    else return false;
  }
  if (!GIT_READERS.has(argv[at] ?? '')) return false;
  // `git grep -o` prints only the match; its `-O` opens a pager, a program.
  const shortFlag = argv[at] === 'grep' ? /^-[A-NP-Za-z0-9]+$/ : /^-[A-NP-Za-np-z0-9]+$/;
  for (const word of argv.slice(at + 1)) {
    if (word === '--') return true;
    if (word.startsWith('--')) {
      if (!GIT_READ_OPTIONS.has(word.split('=')[0])) return false;
    } else if (word.startsWith('-') && !shortFlag.test(word)) return false;
  }
  return true;
}
/** Long options of {@link GIT_READERS} that only change what is printed. */
const GIT_READ_OPTIONS = new Set([
  '--abbrev-commit', '--abbrev-ref', '--after', '--all', '--always', '--author', '--before', '--branch', '--cached', '--check',
  '--cherry-pick', '--color', '--committer', '--compact-summary', '--count',
  '--date', '--decorate', '--deleted', '--diff-filter', '--error-unmatch', '--exclude-standard', '--exit-code',
  '--fixed-strings', '--histogram', '--ignore-all-space', '--ignore-blank-lines', '--ignore-space-change',
  '--left-right', '--minimal', '--no-ext-diff', '--no-index', '--patience', '--raw', '--regexp-ignore-case',
  '--skip', '--unified',
  '--files-with-matches', '--first-parent', '--follow', '--format', '--full-name', '--graph', '--grep', '--heads',
  '--ignore-case', '--ignored', '--is-inside-work-tree', '--line-number', '--long', '--max-count', '--merges',
  '--modified', '--name-only', '--name-status', '--no-color', '--no-merges', '--no-patch', '--no-renames',
  '--numstat', '--oneline', '--others', '--patch', '--porcelain', '--pretty', '--quiet', '--relative', '--reverse',
  '--short', '--shortstat', '--show-toplevel', '--since', '--stage', '--staged', '--stat', '--summary', '--tags',
  '--until', '--untracked-files', '--verify', '--word-diff',
]);

/**
 * `tar t`, `tar -tzf x`, `tar --list --file=x`: a listing, which writes nothing. Only when
 * `t` is the one mode and nothing can run a program: any long option but `--list` and
 * `--file` (`--checkpoint-action=exec=...`, `--to-command`) and `-I` keep every word counted.
 */
function tarOnlyLists(argv) {
  const words = argv.filter((a) => a !== '--');
  const letters = [];
  for (const [index, word] of words.entries()) {
    if (word.startsWith('--')) {
      if (word === '--list') letters.push('t');
      else if (!/^--file(?:=|$)/.test(word)) return false;
    } else if (word.startsWith('-')) {
      // A short-option word this does not fully read (`-t=x`, `-0`) fails closed.
      if (!/^-[A-Za-z]+$/.test(word)) return false;
      letters.push(...word.slice(1));
    } else if (index === 0) {
      if (!/^[A-Za-z]+$/.test(word)) return false;
      letters.push(...word);
    }
  }
  const modes = letters.filter((letter) => 'ctxruAd'.includes(letter));
  // Never with an option that runs a program or writes a file of its own: -I (compressor),
  // -F (info script), -M (multi-volume prompts), -g and -G (incremental snapshots, which write).
  return modes.length > 0 && modes.every((mode) => mode === 't') && !/[IFgMG]/.test(letters.join(''));
}

/** Whether `dir` or a folder above it holds `.git` now. Fails closed: an error is true. */
function insideGitRepo(dir) {
  try {
    for (let at = dir; ; at = dirname(at)) {
      if (existsSync(`${at}/.git`)) return true;
      if (dirname(at) === at) return false;
    }
  } catch {
    return true;
  }
}

/** git subcommands that rewrite or delete files of the work tree without naming them. */
const GIT_TREE_WRITERS = new Set([
  'clean', 'reset', 'checkout', 'restore', 'stash', 'switch', 'pull', 'merge', 'rebase', 'cherry-pick', 'revert',
  'am', 'apply', 'read-tree', 'checkout-index', 'submodule', 'sparse-checkout',
]);
/** The actions of a {@link GIT_TREE_WRITERS} subcommand that only print (`git stash list`). */
const GIT_TREE_PRINTS = new Set(['list', 'show', 'status', 'summary']);

/**
 * A call that writes into the folder it runs in under names the command does not show:
 * `'replaces'` when it may also delete or overwrite what is there (`git clean -fdx`, `git reset
 * --hard`, `tar x`, `unzip`), `'creates'` when it adds files named by a server (`curl -O`,
 * `wget url`, `gh release download`). `null` for anything else. The caller judges such a call
 * as a write of `.` (security review: `cd "$D" && git init -q && git clean -fdxq`).
 */
function unnamedHereWrite(program, argv) {
  const words = argv.filter((a) => a !== '--');
  if (program === 'git') {
    const sub = gitSubcommand(words);
    if (!GIT_TREE_WRITERS.has(sub)) return null;
    // `git worktree` is left out: what it adds, moves or removes is a folder it is given.
    const action = words.slice(words.indexOf(sub) + 1).find((a) => !a.startsWith('-'));
    if (['stash', 'submodule', 'sparse-checkout'].includes(sub) && GIT_TREE_PRINTS.has(action ?? '')) return null;
    if (sub === 'clean') return words.some((a) => a === '--dry-run' || /^-[A-Za-z]*n/.test(a)) ? null : 'replaces';
    // Only `git clean` wipes untracked files/directories; normal git tree operations (`merge`,
    // `pull`, `rebase`, `checkout`, `switch`, `stash`, `reset`, `revert`) must not treat a repo
    // that happens to hold `.claude/settings.json` as deleting/moving that repo folder.
    // Returning `'creates'` still blocks running them inside `~/.harbor` or `~/.claude` itself.
    return 'creates';
  }
  if (program === 'curl') {
    return words.some((a) => /^--remote-(?:name|name-all|header-name)$/.test(a) || /^-[A-Za-z]*[OJ]/.test(a)) ? 'creates' : null;
  }
  if (program === 'wget') {
    return words.some((a) => /^(?:-O|--output-document)/.test(a) || /^-[A-Za-z]*O/.test(a)) ? null : 'creates';
  }
  if (program === 'gh') {
    const [group, action] = words.filter((a) => !a.startsWith('-'));
    return action === 'download' && (group === 'release' || group === 'run') ? 'creates' : null;
  }
  if (program === 'tar') {
    if (tarOnlyLists(argv) || words.some((a) => /^(?:-C|--directory)/.test(a))) return null;
    const first = words[0] ?? '';
    const extracts = words.some((a) => a === '--extract' || a === '--get' || /^-[A-Za-z]*x/.test(a)) || (/^[A-Za-z]+$/.test(first) && first.includes('x'));
    return extracts ? 'replaces' : null;
  }
  if (program === 'unzip') return words.some((a) => /^-(?:d|[A-Za-z]*[ltpvZ])/.test(a)) ? null : 'replaces';
  return null;
}

/** The words of a call that may be a path it writes. `scene` is `{ command, alone }` for sed. */
function writtenWords(program, argv, cwd, scene) {
  if (program === 'sed' && !argv.some((a) => /^(?:-[a-zA-Z]*i|--in-place)/.test(a))) {
    // sed's `w` writes a file: a name of only dots and slashes is a folder it cannot write, not
    // the root or the home a script's `);/` reads as (`s/f(x);/g(x);/`).
    return sedScripts(argv, cwd, scene)
      .flatMap((script) => script.split(/[\s;]+/).flatMap((word) => [word, ...pathTokens(word)]))
      .filter((word) => !/^[./]+$/.test(word));
  }
  if (program === 'find' && !argv.some((a) => FIND_ACTS.test(a))) return [];
  if (program === 'tar' && tarOnlyLists(argv)) return [];
  if (program === 'git' && gitOnlyReads(argv, scene?.command)) return [];
  // `git add` and `git stage` write only git's own index: their paths are read, never written.
  if (program === 'git' && ['add', 'stage'].includes(gitSubcommand(argv))) return [];
  if (looksOnly(program)) return [];
  if (AWKS.has(program) && awkOnlyPrints(argv, scene?.command)) return [];
  const words = (program === 'git' ? withoutGitSettings(withoutGitMessages(argv)) : argv).filter((a) => a !== '--');
  // rsync that removes its sources or deletes at the far end changes every operand.
  // rsync takes any unambiguous prefix of a long option (`--remove-s`, `--del`).
  if (program === 'rsync' && words.some((a) => /^--(?:rem|del)/.test(a))) {
    return words.filter((a) => !a.startsWith('-'));
  }
  if (DESTINATION_WRITERS.has(program)) {
    const operands = words.filter((a) => !a.startsWith('-'));
    const targetFirst = words.findIndex((a) => a === '-t' || a.startsWith('--target-directory'));
    if (targetFirst !== -1) return [words[targetFirst + 1] ?? words[targetFirst].split('=')[1] ?? ''];
    return operands.slice(-1);
  }
  // Every other word, a flag's value (`--output=x`, `of=x`) and any path inside inline code.
  return words.flatMap((a) => {
    const value = a.replace(/^-{1,2}[\w-]+=/, '').replace(/^(?:of|if)=/, '');
    return [value, ...pathTokens(value)];
  });
}

/**
 * The parts of Harbor's setup a shell command would write, move or delete, as
 * `[{ path, kind }]` (`kind` from `setupPathKind`). The file tools are checked by replaying
 * the change (`harborSetupRefusal`); a shell write cannot be replayed, so the write itself
 * counts. Reading is fine (`cat`, `ls`, `jq`, `grep`, `sed` without `-i`); every other
 * program that names one counts, as does a redirect into one. The folder holding the home
 * counts only for a delete or a move (`rm -rf ~`), not a copy into it.
 *
 * Best effort, like `shellReadPaths`: a path built at run time is not seen.
 * Never throws: any error is no paths.
 */
/**
 * The commands inside the unquoted heredoc bodies of a command: each `$(...)` and backtick
 * there runs, though the rest of the body is text (`cat <<EOF\n$(rm -f x)\nEOF`). A body is
 * where the two literal-text passes differ, since only one of them blanks unquoted bodies.
 * The parser of calls reads no body, so these are checked as commands of their own
 * (security review).
 */
function heredocSubstitutions(command) {
  const kept = withoutLiteralText(command);
  const blanked = withoutLiteralText(command, { everyBody: true });
  if (kept === blanked) return [];
  let body = '';
  for (let i = 0; i < kept.length; i += 1) body += kept[i] === blanked[i] ? (kept[i] === '\n' ? '\n' : ' ') : kept[i];
  // Everything from the first `$(` or backtick on, with each `)` and backtick read as the end
  // of a command: no matching of parentheses, so a quoted `)` cannot end it early and an
  // unclosed one cannot hide the rest (security review). More text read than runs, never less.
  const first = body.search(/\$\(|`/);
  if (first === -1) return [];
  // The body's own text may hold a `#`, a quote or a `<` that would hide what follows when it
  // is read again as commands (`$(true) #x $(rm ...)`). `#` and `<` become blanks; quotes and
  // backslashes are deleted, as the shell removes them, so `~/".harbor"/x` stays one path.
  // A backslash before a newline joins the two lines (`~/.har\` + `bor`) only when it is not
  // itself escaped: an odd run of backslashes joins, an even one (`\\` + newline) does not, as
  // the shell reads each line on its own (security review).
  const joined = body
    .slice(first)
    .replace(/(\\+)\n/g, (run, slashes) => (slashes.length % 2 === 1 ? slashes.slice(0, -1) : run));
  const rest = joined.replace(/\$\(/g, '  ').replace(/[)`]/g, ';').replace(/[#<]/g, ' ').replace(/['"\\]/g, '');
  return rest.trim() === '' ? [] : [rest];
}

/**
 * The files a copy, install or link makes inside its destination folder, one per source:
 * `cp a/settings.json b ~/.claude` is `~/.claude/settings.json` and `~/.claude/b`. The
 * destination is `-t DIR` / `--target-directory=DIR`, else the last operand. Options are
 * skipped; a word an option takes may be read as a source, which only adds names to check.
 */
function copiedIntoFolder(program, argv, spell) {
  const target = copyTarget(program, argv);
  if (target === null) return [];
  const folder = target.folder.replace(/\/+$/, '');
  return target.sources.flatMap((source) => {
    // `host:path` names a file on another machine; its name is what lands here.
    const local = /^[^/:]+:/.test(source) ? source.replace(/^[^/:]+:/, '') : source;
    const spellings = /[$`]/.test(local) ? spell(local) : [local];
    // A name only the shell knows could be any config's name (`cp "$F" ~/.claude/`).
    if (spellings === null || spellings.some((one) => /[$`]/.test(one))) return COPIED_CONFIG_NAMES.map((name) => `${folder}/${name}`);
    return spellings.map((one) => `${folder}/${basename(one.replace(/\/+$/, ''))}`);
  });
}

/** Names a copy of unknown name may land as, for {@link copiedIntoFolder}. */
const COPIED_CONFIG_NAMES = ['settings.json', 'settings.local.json', 'hooks.json', 'config.toml', 'harbor.json'];

/**
 * A copy, install, link or move's destination folder and sources, as `{ folder, sources }`, or
 * `null`. The destination is `-t DIR`, `--target-directory[=]DIR` or a cluster ending in `t`
 * (`ln -sft DIR`, for the programs where `-t` names it), else the last operand.
 */
function copyTarget(program, argv) {
  const takesT = ['cp', 'ln', 'install', 'mv'].includes(program);
  const operands = [];
  let target = null;
  for (let i = 0; i < argv.length; i += 1) {
    const word = argv[i];
    if (word === '--') {
      operands.push(...argv.slice(i + 1));
      break;
    }
    if (word === '--target-directory') target = argv[++i] ?? null;
    else if (word.startsWith('--target-directory=')) target = word.slice('--target-directory='.length);
    else if (takesT && /^-[A-Za-z]*t$/.test(word)) target = argv[++i] ?? null;
    else if (!word.startsWith('-') || word === '-') operands.push(word);
  }
  const folder = target ?? operands.pop();
  if (folder === undefined || folder === null || operands.length === 0) return null;
  return { folder, sources: operands };
}

/** A name no folder has, for a folder `mktemp` has just made. */
const FRESH_NAME = 'harbor-mktemp-fresh-folder';

/**
 * `$(mktemp ...)` as the new, empty folder it makes, under the folder it makes it in (`-p` or
 * `--tmpdir`, a template's own folder, else `$TMPDIR`), so `cd $(mktemp -d) && unzip a.zip` and
 * `T=$(mktemp -d); cd "$T"` are placed there, not at every folder the `cd` might reach.
 * `mktemp -d -p ~/.harbor` is still inside the home. One with anything the shell fills in is left.
 */
function freshTempFolders(command) {
  // A command that sets TMPDIR decides where `mktemp` makes it (`TMPDIR=~; cd $(mktemp -d)/..`).
  if (/\bTMPDIR\b/.test(command)) return command;
  return command.replace(/\$\(\s*mktemp((?:\s+[^\s()`$;&|<>"'\\]+)*)\s*\)/g, (whole, args) => {
    const words = args.trim() === '' ? [] : args.trim().split(/\s+/);
    let parent = null;
    for (let i = 0; i < words.length; i += 1) {
      const word = words[i];
      if (word === '-p' || word === '--tmpdir') parent = words[i + 1] ?? null;
      else if (word.startsWith('--tmpdir=')) parent = word.slice('--tmpdir='.length);
      else if (!word.startsWith('-') && words[i - 1] !== '-p' && words[i - 1] !== '--tmpdir' && word.includes('/')) parent = dirname(word);
    }
    const home = homeNow();
    const base = (parent ?? (process.env.TMPDIR || '/tmp')).replace(/^~(?=\/|$)/, home);
    const fresh = `${base.replace(/\/+$/, '')}/${FRESH_NAME}`;
    // One made inside Harbor's setup is a write of its own: the call stays for the rules to see.
    return base.startsWith('/') && setupPathKind(fresh) === null ? fresh : whole;
  });
}

/** The escapes `$'...'` reads, by the letter after the backslash. */
const ANSI_C_ESCAPES = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };

/** The text of a `$'...'` body as the shell reads it (`\x2e` and `\056` are `.`). */
function ansiCText(body) {
  return body.replace(/\\(x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[0-7]{1,3}|c.|.)/gs, (whole, code) => {
    // A bare `\x` (no hex digit after it) stays as written, as in bash; a code point past
    // Unicode's last is no character. Read as numbers, both threw and took the guard down.
    if (/^[xuU]/.test(code)) {
      const point = Number.parseInt(code.slice(1), 16);
      return Number.isInteger(point) && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    }
    if (/^[0-7]/.test(code)) return String.fromCharCode(Number.parseInt(code, 8) & 0xff);
    if (code[0] === 'c' && code.length === 2) return String.fromCharCode(code.charCodeAt(1) & 0x1f);
    return ANSI_C_ESCAPES[code] ?? whole;
  });
}

/**
 * The bodies of the heredocs `pending` (from `heredocAt`), starting at `start`, each to its end
 * line: `text` as the shell reads them (an unquoted body's backslash before a newline joins
 * the lines), and `next`, where the shell reads commands again. A body with no end line runs
 * to the end of the command, as in the shell.
 */
function heredocBodies(command, start, pending) {
  let text = '';
  let at = start;
  for (const { delimiter, literal } of pending) {
    let logical = '';
    while (at <= command.length) {
      const next = command.indexOf('\n', at);
      const line = command.slice(at, next === -1 ? command.length : next);
      const joins = !literal && next !== -1 && CONTINUES.test(line);
      logical += joins ? line.slice(0, -1) : line;
      at = next === -1 ? command.length + 1 : next + 1;
      if (joins) continue;
      text += logical + (next === -1 ? '' : '\n');
      const stop = logical.trim() === delimiter;
      logical = '';
      if (stop) break;
    }
  }
  return { text, next: at };
}

/**
 * The shell text of `command` before `at`, with the heredoc bodies `skipped` (`[from, to)`
 * pairs) blanked: what `heredocAt` checks for an open `((`, which a body's code
 * (`((file) => x)`) does not open.
 */
function shellBefore(command, at, skipped) {
  let text = command.slice(0, at);
  for (const [from, to] of skipped) text = text.slice(0, from) + text.slice(from, Math.min(to, at)).replace(/[^\n]/g, ' ') + text.slice(Math.min(to, at));
  return text;
}

/**
 * The command in plainer spellings the shell reads the same way, so every rule after it sees
 * one form (security review): a backslash before a newline outside single quotes joins the
 * lines (`~/.har\` + `bor`), `$'..'` becomes the single-quoted text it stands for
 * (`$'\x2eharbor'` is `'.harbor'`), `$".."` is `".."`, and a variable right before a quote or
 * a backslash gets its braces (`$d"r"` is `${d}"r"`, never a variable `dr`).
 */
function plainSpellings(command, blind = false) {
  let out = '';
  let quote = null;
  // Heredocs opened on the current line, in order: their bodies start at the next newline.
  let pending = [];
  const skipped = [];
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    // `blind`: every quote and `#` is read as if it were not there.
    if (blind) quote = null;
    // A heredoc's body is text, not shell: a `don't` in it opens no quote, so it is copied as
    // it is and the lines after it are read as shell again. An unquoted body's backslash before
    // a newline still joins lines, as a `$(..)` in it runs. Not in the blind reading, which
    // keeps reading every line as shell.
    if (!blind && quote === null && c === '<' && command[i + 1] === '<' && command[i + 2] !== '<' && command[i - 1] !== '<') {
      const heredoc = heredocAt(command, i, shellBefore(command, i, skipped));
      if (heredoc !== null) {
        pending.push(heredoc);
        out += command.slice(i, i + heredoc.length);
        i += heredoc.length - 1;
        continue;
      }
    }
    if (c === '\n' && quote === null && pending.length > 0) {
      const bodies = heredocBodies(command, i + 1, pending);
      skipped.push([i + 1, bodies.next]);
      out += c + bodies.text;
      pending = [];
      i = bodies.next - 1;
      continue;
    }
    if (quote === "'") {
      if (c === "'") quote = null;
      out += c;
      continue;
    }
    if (c === '\\') {
      if (command[i + 1] === '\n') {
        i += 1;
        continue;
      }
      out += c + (command[i + 1] ?? '');
      i += 1;
      continue;
    }
    if (!blind && quote === null && c === '#' && (i === 0 || /[\s;&|(]/.test(command[i - 1]))) {
      const end = command.indexOf('\n', i);
      out += end === -1 ? command.slice(i) : command.slice(i, end);
      i = end === -1 ? command.length : end - 1;
      continue;
    }
    if (c === '$' && quote === null && command[i + 1] === "'") {
      let end = i + 2;
      while (end < command.length && command[end] !== "'") end += command[end] === '\\' ? 2 : 1;
      out += `'${ansiCText(command.slice(i + 2, end)).replace(/'/g, `'\\''`)}'`;
      i = end;
      continue;
    }
    if (c === '$' && quote === null && command[i + 1] === '"') continue;
    const name = c === '$' ? /^[A-Za-z_]\w*/.exec(command.slice(i + 1)) : null;
    const after = name === null ? '' : command.slice(i + 1 + name[0].length, i + 3 + name[0].length);
    if (name !== null && (/^["']/.test(after) || (after[0] === '\\' && after[1] !== '\n'))) {
      out += '${' + name[0] + '}';
      i += name[0].length;
      continue;
    }
    if (c === '"' && quote === null) quote = '"';
    else if (c === '"' && quote === '"') quote = null;
    else if (c === "'" && quote === null) quote = "'";
    out += c;
  }
  return out;
}

export function shellSetupWrites(command, cwd) {
  if (typeof command !== 'string' || command.trim() === '') return [];
  // Read in the shell's plainer spellings twice: once following quotes, once blind to them,
  // so a quote the scanner misreads (a heredoc's `don't`, a `"` inside `"$(..)"`) hides
  // nothing. Either reading's refusal stands (security review).
  // The blind reading only where the scanner can misread a quote: one nested in `"$(..)"` or
  // a backtick. Elsewhere it would misread plain quoting (`grep -o '[0-9]*$'` read blind starts
  // a `$'..'` that swallows the rest of the command). A heredoc's `don't` the plain reading
  // skips on its own.
  const spellings = nestedQuotes(command, true) ? [plainSpellings(command), plainSpellings(command, true)] : [plainSpellings(command)];
  // Quotes nested in an expansion inside double quotes (``"`echo 'a"b'`"``, `"${x:-"'"}"`, zsh's
  // `"$(case a in a) echo "it's";; esac)"`) are read differently by each shell and by the
  // scanner, so the text after them could hide a command. Read once more with no quotes at all.
  if (nestedQuotes(command)) spellings.push(withoutQuoteMarks(plainSpellings(command)));
  const readings = [...new Set(spellings.map(freshTempFolders))];
  const found = new Map();
  withPathMemo(() => {
    for (const reading of readings) {
      for (const hit of setupWritesIn(reading, cwd)) if (!found.has(hit.path)) found.set(hit.path, hit);
    }
  });
  return [...found.values()];
}

/**
 * The command with every quote mark taken out, but a heredoc's opener and body kept as they
 * are: `<<'EOF'` stays a quoted heredoc, so its body (a script's `{ waitUntil: "load" }`) stays
 * text, not lines of shell. Only a heredoc with no misreadable nesting before it: past one, a
 * `<<` may sit inside a string (`echo "`echo 'a"b'`" '<<X'`), and reading on as its body would
 * hide the lines after it, so it is blanked and every line after it is read as shell.
 */
function withoutQuoteMarks(command) {
  let out = '';
  let pending = [];
  const skipped = [];
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    if (c === '<' && command[i + 1] === '<' && command[i + 2] !== '<' && command[i - 1] !== '<') {
      if (nestedQuotes(command.slice(0, i), true)) {
        out += '  ';
        i += 1;
        continue;
      }
      const heredoc = heredocAt(command, i, shellBefore(command, i, skipped));
      if (heredoc !== null) {
        pending.push(heredoc);
        out += command.slice(i, i + heredoc.length);
        i += heredoc.length - 1;
        continue;
      }
    }
    if (c === '\n' && pending.length > 0) {
      const bodies = heredocBodies(command, i + 1, pending);
      skipped.push([i + 1, bodies.next]);
      out += c + bodies.text;
      pending = [];
      i = bodies.next - 1;
      continue;
    }
    if (c !== '"' && c !== "'") out += c;
  }
  return out;
}

/**
 * Whether a double-quoted string holds a backtick or a `${..}` with a quote inside it, or a
 * `$(..)` with a `case` and a quote: the nestings shells read differently (security review).
 * A plain `"$(git log --format='%h')"` does not count: the scanner reads `$(..)` whole.
 * With `anyNesting` it does: any quote nested in an expansion inside double quotes.
 */
function nestedQuotes(command, anyNesting = false) {
  let quote = null;
  // A heredoc's body is text: its quotes and `${..}` (a script's template strings) nest nothing.
  let pending = [];
  const skipped = [];
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (quote === null) {
      if (ch === "'" || ch === '"') quote = ch;
      else if (ch === '<' && command[i + 1] === '<' && command[i + 2] !== '<' && command[i - 1] !== '<') {
        const heredoc = heredocAt(command, i, shellBefore(command, i, skipped));
        if (heredoc !== null) {
          pending.push(heredoc);
          i += heredoc.length - 1;
        }
      } else if (ch === '\n' && pending.length > 0) {
        const next = heredocBodies(command, i + 1, pending).next;
        skipped.push([i + 1, next]);
        i = next - 1;
        pending = [];
      }
      continue;
    }
    if (ch === '"') {
      quote = null;
      continue;
    }
    const opener = ch === '`' ? '`' : ch === '$' && (command[i + 1] === '{' || command[i + 1] === '(') ? command[i + 1] : null;
    if (opener === null) continue;
    const closer = opener === '`' ? '`' : opener === '{' ? '}' : ')';
    let depth = 1;
    let j = i + (opener === '`' ? 1 : 2);
    let quoted = false;
    for (; j < command.length && depth > 0; j += 1) {
      const c = command[j];
      if (c === '\\') {
        j += 1;
        continue;
      }
      if (c === "'" || c === '"') quoted = true;
      if (opener !== '`' && c === opener) depth += 1;
      else if (c === closer) depth -= 1;
    }
    const body = command.slice(i, j);
    // A `case` pattern's `)` ends the scan early, so any quote after it counts.
    if (opener === '(' && /\bcase\b/.test(body) && /["']/.test(command.slice(i))) return true;
    if (quoted && (anyNesting || opener !== '(')) return true;
    i = j - 1;
  }
  return false;
}

/** {@link shellSetupWrites} for one reading of the command. */
function setupWritesIn(command, cwd) {
  try {
    // A `cd` the read rules cannot place (`cd .. && cd .harbor`, `cd "$D"`) is walked here
    // one step at a time; one that still cannot be placed tries every place it could be.
    const walked = walkCds(command, cwd);
    const placed =
      walked === undefined || walked === null
        ? [placer(command, cwd)]
        : walked.guessed
          ? [...walked.places.map((place) => placer('', place)), placer(command, cwd)]
          : walked.places.map((place) => placer('', place));
    // Every place an unplaced `cd` could land, Harbor's home included, is a guess, and a
    // word placed there counts only when it names something there now (`guessCounts`), so
    // `SP=/tmp/x; (cd $SP && prisma migrate deploy)` is not a write of `~/.harbor/migrate`.
    const guesses = walked === null || walked?.guessed ? unknownPlaces(command, cwd) : [];
    const here = walked?.at ?? cwd;
    // A substitution in an unquoted heredoc body runs where the command is.
    // When the command's `cd` cannot be placed, from every place it could be (security review).
    const bodyBases = walked === null || walked?.guessed ? [...new Set([cwd, here, homeNow(), ...setupHomes()].filter(Boolean))] : walked?.places ?? [here];
    const fromBodies = heredocSubstitutions(command).flatMap((inner) => bodyBases.flatMap((base) => shellSetupWrites(inner, base)));
    const calls = resolveCommand(command, cwd);
    // A git option value git runs as a shell command (`--upload-pack=...`, `-c core.pager=...`)
    // is read as one, as a heredoc's substitutions are: `~/.h?rbor` there is the home (security review).
    for (const { program, argv } of calls) {
      if (basename(program).toLowerCase() !== 'git') continue;
      for (const inner of gitShellValues(argv, command)) fromBodies.push(...bodyBases.flatMap((base) => shellSetupWrites(inner, base)));
    }
    // sed's script file is read now and run later: trusted only when nothing else in the
    // command can write it, move where it is read from, or rename it.
    const quotedIsText = quotedRedirectsAreText(command, calls);
    const alone = calls.length === 1 && walked === undefined && redirectedOutputs(command, quotedIsText).length === 0 && !/[$`]/.test(command);
    const scene = { command, alone };
    const found = new Map();
    // Whether the call being read is a shell or an interpreter, which runs the file it is given.
    let running = false;
    // `runsCode`: the word belongs to a program that runs code (`node -e`, `python3 -c`, `bash -c`),
    // which can build any name from it, so at a guessed place it is judged as it came. Any other
    // program's word is judged by the names the shell can spell from it (`shellSpellings`).
    // `keep`: which of the folders a word may land in count (`'.'` of git only inside a repo).
    const check = (word, parentCounts, runsCode = true, keep = () => true, at = placed) => {
      const spellings = runsCode ? null : shellSpellings(word);
      const guessed =
        spellings === null
          ? guesses.flatMap((place) => place(word)).filter((path) => guessCounts(path))
          : spellings.flatMap((spelling) => guesses.flatMap((place) => place(spelling))).filter((path) => guessCounts(path, true));
      // Braces are expanded before the word is placed: `~/.h{a,}rbor` and `{~,x}` name the home (security review).
      // A word holding a space or a newline was quoted (or is a heredoc's text), and the shell
      // expands no braces in quoted text: `sed 's/import { a, b }/../'` is no list of paths. An
      // escaped space keeps a list (`{..,a\ b}`), so braces that could spell a setup name still expand.
      let forms = /\s/.test(word) && !bracesCouldSpellSetup(word) ? [word] : braceForms(word);
      // Past the cap, a word whose braces could spell a setup name fails closed; any other is
      // judged by one of its spellings (`out/run{1..1000}` is `out/run1`).
      if (forms === null) {
        if (bracesCouldSpellSetup(word)) {
          if (!found.has(setupHomes()[0])) found.set(setupHomes()[0], 'harbor');
          return;
        }
        forms = [braceRepresentative(word)];
      }
      // Each path once: a word's forms and guesses repeat the same places many times over.
      const paths = [...new Set([...at.flatMap((place) => forms.flatMap((form) => place(form))), ...guessed])].filter(keep);
      for (const path of paths) {
        const kind = setupPathKind(path, { includeParents: parentCounts });
        if (kind === null || ((kind === 'harbor-parent' || kind === 'agent-config-parent') && !parentCounts)) continue;
        // Harbor's plugin runs its own script (`sh <plugin>/scripts/harbor.sh doctor`): a word a
        // program runs is no write of it.
        if (kind === 'harbor-plugin' && running) continue;
        if (!found.has(path)) found.set(path, kind);
      }
    };
    // Files a call writes where it runs, under names not on the page: the folder itself is written.
    const unnamedCheck = (p, argv, at) => {
      const unnamed = unnamedHereWrite(p, argv);
      if (unnamed === null) return;
      // git changes only a work tree: a folder in a repo now, or any folder when the command
      // can make or point at one (`git init`, `clone`, `--git-dir`, `GIT_DIR=`).
      const anyTree = p !== 'git' || /\bgit\b[^;&|\n]*\b(?:init|clone)\b|--git-dir|--work-tree|\bGIT_(?:DIR|WORK_TREE)\b/.test(command);
      check('.', unnamed === 'replaces', true, (path) => anyTree || insideGitRepo(path), at);
    };
    const written = [];
    const landsInsideFolder = (p, argv, word) => {
      if (!['cp', 'install', 'ln', 'mv', 'scp'].includes(p)) return false;
      const target = copyTarget(p, argv);
      if (target === null || target.folder !== word) return false;
      // `cp -R src/ dest` copies what is in `src`, under names not on the page.
      if (target.sources.some((source) => /\/\.?$/.test(source) || /^\.{1,2}$/.test(basename(source)))) return false;
      if (word.endsWith('/')) return true;
      const paths = placed.flatMap((place) => place(word));
      return paths.length > 0 && paths.every((path) => {
        try {
          return statSync(path).isDirectory();
        } catch {
          return false;
        }
      });
    };
    // A work-tree write (`unzip x.zip`, `tar x`, `curl -O`) is judged in the folders its own part
    // of the command runs in, so `mkdir -p $S; cd $S && unzip x.zip` from the home does not
    // unzip into the home. Every folder when the parts do not read as commands of their own.
    const split = walked && !walked.guessed ? commandParts(command, walked.regions, cwd) : null;
    // The parts must hold the very calls the whole command does, in order: a part read alone
    // loses what a part before it set (`T=tar; cd x && $T xf a`), so any difference reads whole.
    const spelled = (list) => JSON.stringify(list.filter((call) => basename(call.program) !== 'cd').map((call) => [call.program, call.argv]));
    const parts = split !== null && spelled(split.flatMap((part) => part.calls)) === spelled(calls) ? split : null;
    // Whether a write may hold code eslint or prettier load: their config, `package.json`,
    // anything in `node_modules`, a name only the shell knows, or a copy or a move into a folder.
    // Files unnamed (`tar x`, `git checkout`) are not: their code is not in the command, so the
    // names it holds tell nothing about it.
    let writesLintCode = false;
    // The same for the hooks git runs: `.git/hooks`, `.husky`, `core.hooksPath`, lefthook, pre-commit.
    let writesHookCode = false;
    // A name only the shell knows: a variable or a substitution (not a lone backtick of text).
    const unknownName = (word) => /\$|`[^`]+`/.test(word);
    const loopFilled = filledLoopNames(command);
    // Each name the shell can spell from it (`.g{i,x}t/hooks/x` is `.git/hooks/x`); a glob or a
    // range may be any name (`esli?t.config.js`; security review).
    const spelledAs = (word, test) => {
      const spellings = shellSpellings(word);
      // `null` for a range or too many spellings: any name. For a `$` or a backtick,
      // `unknownName` decides: a lone backtick of text (`` `.next-<name>` ``) fills in nothing.
      if (spellings === null) return /[$`]/.test(word) ? unknownName(word) : true;
      return spellings.some((one) => /[*?[]/.test(one) || test(one));
    };
    const hookCode = (word) => unknownName(word) || spelledAs(word, (one) => GIT_HOOK_FILE.test(one));
    const lintCode = (word) => unknownName(word) || spelledAs(word, (one) => /(?:^|\/)(?:\.?eslint|\.?prettier|package\.json$|node_modules(?:\/|$))/i.test(one));
    /** True if `dir` is a secondary git worktree (its `.git` is a regular file, not the main repo or home). */
    const isLinkedGitWorktree = (dir) => {
      try {
        return statSync(`${dir.replace(/[\\/]+$/, '')}/.git`).isFile();
      } catch {
        return false;
      }
    };
    /** Programs that can directly delete, move, or overwrite a parent directory. */
    const PARENT_DESTRUCTIVE = new Set([
      'rm', 'rmdir', 'unlink', 'mv', 'rsync', 'ditto',
      'chmod', 'chown', 'chflags', 'setfacl', 'shred', 'srm', 'trash',
      'dd', 'truncate', 'gio',
    ]);
    const isTarExtract = (argv) => {
      const words = argv.filter((a) => a !== '--');
      const first = words[0] ?? '';
      return !tarOnlyLists(argv) && (words.some((a) => a === '--extract' || a === '--get' || /^-[A-Za-z]*x/.test(a)) || (/^[A-Za-z]+$/.test(first) && first.includes('x')));
    };
    const isGitDirDestructive = (argv) => {
      const sub = gitSubcommand(argv);
      if (sub === 'rm' || sub === 'mv') return true;
      if (sub === 'clean') return !argv.some((a) => a === '--dry-run' || /^-[A-Za-z]*n/.test(a));
      if (sub === 'worktree') {
        const subIdx = argv.indexOf(sub);
        const action = argv.slice(subIdx + 1).find((a) => !a.startsWith('-'));
        return action === 'remove' || action === 'move' || action === 'prune';
      }
      return false;
    };
    /** Pre-subcommand git repo-selector values (`-C <dir>`, `--work-tree <dir>`, `--git-dir <dir>`). */
    const gitPreSubcommandDirs = (argv) => {
      const dirs = new Set();
      for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '-C' || a === '--work-tree' || a === '--git-dir') {
          if (argv[i + 1] !== undefined) dirs.add(argv[i + 1]);
          i += 1;
        } else if (a.startsWith('-C') && a.length > 2) {
          dirs.add(a.slice(2));
        } else if (a.startsWith('--work-tree=')) {
          dirs.add(a.slice('--work-tree='.length));
        } else if (a.startsWith('--git-dir=')) {
          dirs.add(a.slice('--git-dir='.length));
        } else if (a === '-c') {
          i += 1;
        } else if (!a.startsWith('-')) {
          break;
        }
      }
      return dirs;
    };
    for (const { program, argv } of calls) {
      const p = basename(program).toLowerCase();
      // Only a program that can actually delete, move, or recursively overwrite a folder counts
      // a parent directory (`harbor-parent` / `agent-config-parent`). Normal dev tools (`git -C /repo commit`,
      // `electron .`, `eslint .`, `node build.mjs .`, `python3 helper.py .`, `tar -czf ... .`) still
      // fail if they directly name `~/.harbor` or an agent settings file.
      const baseParentCounts =
        PARENT_DESTRUCTIVE.has(p) ||
        (p === 'find' && argv.some((a) => a === '-delete')) ||
        (p === 'tar' && isTarExtract(argv)) ||
        (p === 'unzip' && !argv.some((a) => /^-[A-Za-z]*[ltpvZ]/.test(a))) ||
        (DESTINATION_WRITERS.has(p) && argv.some((a) => RECURSIVE_COPY.test(a))) ||
        (p === 'git' && isGitDirDestructive(argv));
      const preSubDirs = p === 'git' ? gitPreSubcommandDirs(argv) : null;
      const isWorktreeRemove = p === 'git' && gitSubcommand(argv) === 'worktree';
      const runsCode = !runsNoShellString(p, argv);
      running = /^(?:sh|bash|zsh|dash|ksh|fish|node|deno|bun|tsx|python\d*(?:\.\d+)?|ruby|perl)$/.test(p);
      for (const word of writtenWords(p, argv, here, scene)) {
        if (word === '' || word.startsWith('-')) continue;
        // Removing a secondary git worktree (`git worktree remove <dir>`) cleans up a temporary
        // git checkout, not the user's home or main repo's Harbor hooks.
        const worktreeTarget = isWorktreeRemove && placed.some((place) => place(word).some(isLinkedGitWorktree));
        const parentCounts = preSubDirs?.has(word) || worktreeTarget ? false : baseParentCounts;
        written.push(word);
        // Their own operands are what they lint (`eslint .`), written only after the config loads.
        const linter = p === 'eslint' || p === 'prettier';
        // Most programs' words are not files they write (`npm test -- $F`, `curl -w "%{x}"`): only
        // a file writer's word with a name only the shell knows, or a copy or move into a folder.
        const writer = FILE_WRITERS.has(p);
        const intoFolder = (DESTINATION_WRITERS.has(p) || p === 'mv') && !/\.[A-Za-z0-9]+$/.test(word);
        const named = (test) => (writer ? test(word) : test(word) && !unknownName(word) && !/[*?[]/.test(word));
        // git's own words are what it commits or reads (`git commit -- src/hooks/x.mjs`), except
        // where it sets up hooks: `git config core.hooksPath`, `init --template`, `clone -c`.
        const setsHooks = () => ['config', 'init', 'clone'].includes(gitSubcommand(argv)) && (argv.some((a) => /^(?:--template|-c$|--config)/.test(a)) || named(hookCode));
        if (p === 'git' ? setsHooks() : named(hookCode)) writesHookCode = true;
        if (!linter && (named(lintCode) || intoFolder)) writesLintCode = true;
        // A move or copy into a folder that is there writes the names it lands as, which
        // `copiedIntoFolder` checks, not the folder: `mv notes.md ~/.claude/` (security review).
        if (!landsInsideFolder(p, argv, word)) check(word, parentCounts, runsCode);
        // A substitution may print nothing: `$(true).` and `${X}.` are the folder `.` itself.
        // A loop variable is each of its values: `$d/` from `for d in ..` is `../` (security review).
        // Any value the command shows is checked whole (`${d/a/..}` is `..`; security review).
        const spellings = EXPANSION.test(word) ? (wordSpellings(word, loopFilled) ?? [{ spelling: emptiedWord(word), known: false }]) : [];
        for (const { spelling, known } of spellings) {
          if (spelling !== word && spelling !== '' && (known || /^\.{1,2}\/?$/.test(spelling))) check(spelling, parentCounts, runsCode);
        }
      }
      // A file copied into a folder is written there under its own name: `cp x/settings.json
      // ~/.claude/` writes `~/.claude/settings.json` (security review).
      if (DESTINATION_WRITERS.has(p) || p === 'mv') {
        const spell = (word) => {
          const loopForms = wordSpellings(word, loopFilled);
          if (loopForms === null || loopForms.some((one) => !one.known)) return expandVariables(word, shellAssignments(command)).spellings;
          return loopForms.map((one) => one.spelling);
        };
        for (const written of copiedIntoFolder(p, argv, spell)) check(written, p === 'mv', runsCode);
      }
      if (parts === null) unnamedCheck(p, argv, placed);
    }
    if (parts !== null) {
      for (const part of parts) {
        for (const call of part.calls) unnamedCheck(basename(call.program).toLowerCase(), call.argv, part.places.map((place) => placer('', place)));
      }
    }
    running = false;
    // A redirect's target is a file name, never code.
    for (const target of redirectedOutputs(command, quotedIsText)) {
      written.push(target);
      if (lintCode(target)) writesLintCode = true;
      if (hookCode(target)) writesHookCode = true;
      check(target, false, false);
    }
    for (const hit of fromBodies) if (!found.has(hit.path)) found.set(hit.path, hit.kind);
    if (found.size === 0) {
      for (const hit of unplacedSetupWrite(command, written, placed, guesses)) if (!found.has(hit.path)) found.set(hit.path, hit.kind);
    }
    // E.g. `node -e 'fs.writeFileSync(HOME+"/"+".harbor"+"/"+"synced-origins.json", ...)'`.
    // What an interpreter does to a file cannot be read before it runs, so an interpreter in a
    // command that names Harbor's home, its guard files or an agent's config folder is refused whole.
    // Reading them from the shell's own tools stays open (`cat`, `jq`).
    // A variable a program runs as a command (`GIT_EXTERNAL_DIFF="rm ..." git diff`,
    // `PAGER=... man ls`) is code the same way.
    const runsVariable = setsProgramVariable(command);
    // A shell run from a string (`sh -c '...'`, `eval "..."`) is read as the calls in it, but
    // not its `cd`s or the redirects inside its quotes: `sh -c 'cd ~ && rm -rf .harbor'` would
    // be judged where the command starts. It is code the same way, unless all it runs only
    // looks, in place (`bash -lc 'ls ~/.claude/projects | head'`).
    const fromString = calls.filter(({ via }) => typeof via === 'string' && via.split(' <- ').some((hop) => / -c$/.test(hop) || hop === 'eval'));
    const runsShellString = fromString.length > 0 && (redirectedOutputs(command, quotedIsText).length > 0 || fromString.some(({ program, argv }) => {
      const p = basename(program).toLowerCase();
      if (p === 'git' && gitOnlyReads(argv, command)) return false;
      return p === 'cd' || !looksOnly(p);
    }));
    const codeCalls = found.size > 0 ? [] : calls.filter(({ program, argv }) => interpretsCode(basename(program).toLowerCase(), argv, here, alone, command, writesLintCode, writesHookCode));
    if (found.size === 0 && (runsVariable || runsShellString || codeCalls.length > 0)) {
      // `inCode`: the refusal says the code names it, which is all the hook knows.
      // A skill's own script (`python3 .claude/skills/x/helper.py`) is taken out of the text first
      // (issue #42): only with no code from a string, so the name is a file the shell hands over.
      // Only a command that just runs: no redirect, and every other call a `cd` or one that only
      // looks, so nothing earlier in it can write the script it then runs (security review).
      const onlyRuns =
        redirectedOutputs(command, quotedIsText).length === 0 &&
        calls.every((call) => codeCalls.includes(call) || ['cd', 'pushd'].includes(basename(String(call.program)).toLowerCase()) || looksOnly(basename(String(call.program)).toLowerCase()));
      const named = runsVariable || runsShellString || !onlyRuns ? command : withoutSkillScripts(command, calls, codeCalls, here);
      return namedSetup(named).map((hit) => ({ ...hit, inCode: true }));
    }
    return [...found].map(([path, kind]) => ({ path, kind }));
  } catch {
    return [];
  }
}

/**
 * A write whose target only the shell knows, in a command that names Harbor's setup, as
 * `[{ path, kind }]`, or none. A value from `$(...)` is never expanded (the shell runs it,
 * not this hook), so `"$T"` in `T=$(printf %s ~/.harbor/x); printf '{}' > "$T"` places
 * nowhere. A written word holding a substitution or a variable other than `$HOME` therefore
 * fails closed when the command names Harbor's home, one of its guard files, or an agent's
 * config folder anywhere (quotes and backslashes taken out first). Without such a name
 * (`> "$OUT/log"`) the write is allowed.
 * Still a pattern: a name built from parts (`'robrah.'[::-1]`) is not seen.
 */
/** The folders an agent's hook config lives in, for a write {@link unplacedSetupWrite} cannot place. */
// Matched against the joined text (`joinedText`: no spaces), so `Code - Insiders` is `Code-Insiders`.
// Every folder `agentConfigKind` in `_file-guardrail.mjs` knows; a folder added there is added here.
const AGENT_CONFIG_DIRS = ['.claude', '.codex', '.cursor', '.copilot', 'copilot', '.gemini', '.config/opencode', '.vscode', 'Code/User', 'Code-Insiders/User'];

function unplacedSetupWrite(command, written, placed, guesses) {
  // Any substitution or variable but `$HOME` counts, even behind a placed prefix: `"$HOME/$(echo .harbor)/x"`
  // places as a literal path the shell never writes. A variable the command fixes at its
  // start (`fixedLeadingValue`) is known, so `SP=/tmp/x; ... > $SP/out` is not one.
  const unknown = unknownValueIn(command);
  const fixed = (word) => word.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (whole, name) => fixedLeadingValue(name, command) ?? whole);
  if (!written.some((word) => unknown.test(fixed(word)))) return [];
  // The words have lost their quotes, so the command is asked: a `$` or a backtick inside
  // single quotes or a quoted heredoc is text the shell never runs (`sed -i 's/a/`b`/' f`).
  if (!unknown.test(withoutLiteralText(command))) return [];
  const plain = String(command).replace(/["'\\]/g, '');
  const hits = new Map();
  for (const token of pathTokens(plain)) {
    // A bare `.` at a guessed place is that place itself, which names no file of Harbor's: with a
    // `cd` to a variable, `git add .` is not a mention of Harbor's home.
    const guessed = /^\.\/*$/.test(token) ? [] : guesses.flatMap((place) => place(token)).filter((path) => guessCounts(path));
    const paths = [...placed.flatMap((place) => place(token)), ...guessed];
    for (const path of paths) {
      const kind = setupPathKind(path, { includeParents: false });
      if (kind === 'harbor' || kind === 'agent-config') hits.set(path, kind);
    }
  }
  if (hits.size > 0) return [...hits].map(([path, kind]) => ({ path, kind }));
  // Named anywhere, placed or not (`${H}/.harbor/x`, `$(echo .harbor)`): a home's folder name or a
  // file of its that switches the guard, then an agent's config folder.
  return namedSetup(command);
}

/**
 * A heredoc's opener at this point of the text: `<<` or `<<-`, blanks, then the whole word up
 * to a blank or an operator. The delimiter is that word with its quotes taken out, and the
 * body is literal when any of it was quoted (`<<'E'OF`, `<<E"OF"`, `<<\EOF`), as the shell
 * reads it. `null` for a word of any other shape (a `$`, a backtick, an unclosed quote), so
 * the caller fails closed (security review).
 */
function heredocAt(text, at, before) {
  const open = text.slice(at).match(/^<<-?[ \t]*/);
  if (open === null) return null;
  // `(( 1<<EOF ))` and `$[ 1<<EOF ]` shift: no body, and the lines after it run. Read the text
  // whole. All the shell text before it is read, since `((` may open on a line above, but
  // not the body of a heredoc above it: code in it (`((file) => x)`) opens nothing.
  if (insideArithmetic(before)) return null;
  let i = at + open[0].length;
  let delimiter = '';
  let quoted = false;
  while (i < text.length && !/[\s;&|()<>]/.test(text[i])) {
    const c = text[i];
    if (c === "'" || c === '"') {
      const end = text.indexOf(c, i + 1);
      // A backslash inside quotes (`<<"E\"OF"`) is read differently by the shell than by a
      // plain search for the closing quote, so no delimiter is trusted with one.
      if (end === -1 || /[\n\\]/.test(text.slice(i + 1, end))) return null;
      delimiter += text.slice(i + 1, end);
      quoted = true;
      i = end + 1;
    } else if (c === '\\') {
      if (i + 1 >= text.length) return null;
      delimiter += text[i + 1];
      quoted = true;
      i += 2;
    } else if (c === '$' || c === '`') {
      return null;
    } else {
      delimiter += c;
      i += 1;
    }
  }
  if (delimiter === '') return null;
  return { delimiter, literal: quoted, length: i - at };
}

/**
 * The length of `$(cat <<'EOF'` + its body + the end line + `)` at `at`, the way agents write
 * a commit message or a pull request body (`git commit -m "$(cat <<'EOF' ... EOF\n)"`), or 0.
 * Only `cat` runs in it and the quoted body is text. Read only at the start of a double-quoted
 * string with no `$(` or backtick before it, where the quotes before are read exactly, and only
 * when the end line is the delimiter exactly (tabs first for `<<-`) and `)` follows it.
 */
function catHeredocText(text, at) {
  if (/\$\(|`/.test(text.slice(0, at))) return 0;
  const open = /^\$\(cat[ \t]+<<(-?)[ \t]*(?:'([A-Za-z_][\w-]*)'|"([A-Za-z_][\w-]*)")[ \t]*\n/.exec(text.slice(at));
  if (open === null) return 0;
  const delimiter = open[2] ?? open[3];
  let line = at + open[0].length;
  while (line <= text.length) {
    const newline = text.indexOf('\n', line);
    const end = newline === -1 ? text.length : newline;
    const body = text.slice(line, end);
    if ((open[1] === '-' ? body.replace(/^\t+/, '') : body) === delimiter) {
      const close = /^\s*\)/.exec(text.slice(end));
      return close === null ? 0 : end + close[0].length - at;
    }
    if (newline === -1) return 0;
    line = newline + 1;
  }
  return 0;
}

/**
 * A command with the text the shell takes literally blanked to spaces, so it keeps its length
 * and its positions: single-quoted strings outside double quotes, `$'...'`, comments, and the
 * bodies of quoted heredocs. What is left is where a `$(...)`, a backtick or a variable can
 * run. Only ever searched, never parsed. `everyBody` blanks unquoted bodies too: the text a
 * command word can sit in, since a body's `cd` line is text, whatever runs inside it.
 *
 * One pass, quotes tracked, so a heredoc opens only where the shell would open one:
 * `echo '<<"X"'` is text, and the lines after it are still read (security review). An
 * unclosed quote, or a heredoc with no end line, returns the command whole: fails closed.
 */
function withoutLiteralText(command, { everyBody = false } = {}) {
  const text = String(command);
  let out = '';
  let inDouble = false;
  // Heredocs opened on the current line, in order: their bodies start at the next newline.
  let pending = [];
  // The last character came from an escape (`\ `), so it does not start a comment after it.
  let escaped = false;
  // Where `out` keeps an unquoted body's lines: text, not shell, for `heredocAt`.
  const keptBodies = [];
  // Where the open double-quoted string began.
  let openedAt = -1;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    const afterEscape = escaped;
    escaped = false;
    if (c === '\\') {
      out += text.slice(i, i + 2);
      i += 1;
      escaped = true;
    } else if (c === '"') {
      inDouble = !inDouble;
      if (inDouble) openedAt = i;
      out += c;
    } else if (inDouble) {
      const span = openedAt === i - 1 && pending.length === 0 ? catHeredocText(text, i) : 0;
      out += span > 0 ? text.slice(i, i + span).replace(/[^\n]/g, ' ') : c;
      i += Math.max(span - 1, 0);
    } else if (c === '$' && text[i + 1] === "'") {
      // `$'...'`: text, but `\'` inside it does not close it (security review).
      let j = i + 2;
      while (j < text.length && text[j] !== "'") j += text[j] === '\\' ? 2 : 1;
      if (j >= text.length) return text;
      out += ' '.repeat(j - i + 1);
      i = j;
    } else if (c === '#' && !afterEscape && (i === 0 || /[\s;&|()]/.test(text[i - 1]))) {
      // A comment runs nothing and opens nothing: no quote, no heredoc (security review).
      const end = text.indexOf('\n', i);
      if (end === -1) {
        out += ' '.repeat(text.length - i);
        break;
      }
      out += ' '.repeat(end - i);
      i = end - 1;
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end === -1) return text;
      out += ' '.repeat(end - i + 1);
      i = end;
    } else if (c === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      const shell = keptBodies.reduce((before, [from, to]) => before.slice(0, from) + ' '.repeat(to - from) + before.slice(to), out);
      const heredoc = heredocAt(text, i, shell);
      if (heredoc === null) return text;
      pending.push({ delimiter: heredoc.delimiter, literal: heredoc.literal });
      out += text.slice(i, i + heredoc.length);
      i += heredoc.length - 1;
    } else if (c === '\n' && pending.length > 0) {
      out += c;
      // Each body runs to its own end line; a quoted one is left out, an unquoted one is kept.
      let at = i + 1;
      for (const { delimiter, literal } of pending) {
        let found = false;
        // In an unquoted body a line ending in a backslash joins the next before the end line
        // is looked for: `EOF\` then an empty line ends the body, and the lines after it run
        // (security review).
        let logical = '';
        while (at <= text.length) {
          const next = text.indexOf('\n', at);
          const line = text.slice(at, next === -1 ? text.length : next);
          const joins = !literal && next !== -1 && CONTINUES.test(line);
          logical += joins ? line.slice(0, -1) : line;
          const stop = !joins && logical.trim() === delimiter;
          if (!joins) logical = '';
          if (!stop && !literal && !everyBody) keptBodies.push([out.length, out.length + line.length]);
          out += (stop || (!literal && !everyBody) ? line : ' '.repeat(line.length)) + (next === -1 ? '' : '\n');
          at = next === -1 ? text.length + 1 : next + 1;
          if (stop) {
            found = true;
            break;
          }
        }
        if (!found) return text;
      }
      pending = [];
      i = at - 1;
    } else out += c;
  }
  return inDouble || pending.length > 0 ? text : out;
}

/** The agent folders whose `skills/` folder holds scripts a skill runs. */
const SKILL_HOMES = new Set(['.claude', '.codex', '.cursor', '.gemini', '.copilot', '.agents']);

/**
 * Whether `path` is a file a skill runs: an existing file whose real path sits in a skill's
 * folder under an agent's `skills/` (`<project>/.claude/skills/<skill>/helper.py`), and is not
 * itself part of Harbor's setup. The real path is read, so `skills/../settings.json` and a link
 * in `skills/` to the settings file do not count.
 */
function isSkillScript(path) {
  try {
    if (!statSync(path).isFile()) return false;
    const real = realpathSync(path);
    const parts = real.split(/[\\/]/);
    const at = parts.findIndex((part, i) => SKILL_HOMES.has(part) && parts[i + 1] === 'skills');
    // `skills/<skill>/<file>` at least: a file right in `skills/` belongs to no skill.
    return at !== -1 && parts.length - at >= 4 && setupPathKind(real) === null;
  } catch {
    return false;
  }
}

/** Interpreters whose first plain word is the script file they run. */
/** Interpreters whose first plain word is the script file they run. */
const SCRIPT_RUNNERS = /^(?:python[0-9.]*|node|bun|ruby|perl|bash|sh|zsh|tsx)$/;

/** Python's switches that take no value and read no code: `-u`, `-B`, `-I` and so on. */
const PYTHON_PLAIN_SWITCHES = /^-[uBEsSIqvO]+$/;

/**
 * The script file a call runs, or `null`. An interpreter (`python3`, `/usr/bin/python3`) runs its
 * first word when every word before it is a switch that takes no value and reads no code, which
 * only Python's are; any switch on another interpreter (`bash -s`, `node --require`, `perl -I`)
 * gives `null`. Any other program given by path (`./.claude/skills/x/run.sh`) is the script
 * itself. `-` (code on stdin) is never a script.
 */
function scriptOperand({ program, rawProgram, argv }) {
  const name = basename(String(program)).toLowerCase();
  if (!SCRIPT_RUNNERS.test(name)) return typeof rawProgram === 'string' && /[\\/]/.test(rawProgram) ? rawProgram : null;
  const plain = name.startsWith('python') ? PYTHON_PLAIN_SWITCHES : /^$/;
  for (const word of argv) {
    if (typeof word !== 'string') return null;
    if (word === '-') return null;
    if (!word.startsWith('-')) return word;
    if (!plain.test(word)) return null;
  }
  return null;
}

/**
 * The command with each skill script it runs blanked out, for {@link namedSetup} (issue #42).
 * Claude Code loads skills from `<project>/.claude/skills/` and `~/.claude/skills/`, and a skill
 * runs its own script there; naming that file names no hook setting. Nothing is blanked unless
 * every call in the command that runs code (`codeCalls`) runs a skill script from its file, and
 * the shell relays no earlier word (`$_`, `!$`). A word is blanked only when every place it
 * appears is the script a call runs ({@link scriptOperand}): never an argument handed to inline
 * code (`python3 -c '...' <skill path>`, where the code could step from it to the settings), a
 * copy or move target, or text in a heredoc. Every other name still counts (security review).
 */
function withoutSkillScripts(command, calls, codeCalls, base) {
  const text = String(command);
  if (/\$_|\$\{_\}|![$!*^:]/.test(text)) return text;
  const placed = (word) => {
    const expanded = expandHome(word);
    if (/[$`*?[{]/.test(expanded)) return null;
    return isAbsolutePath(expanded) ? expanded : pathResolve(base, expanded);
  };
  const isSkillWord = (word) => {
    if (typeof word !== 'string' || !/[\\/]skills[\\/]/.test(word)) return false;
    const path = placed(word);
    return path !== null && isSkillScript(path);
  };
  // Every call that runs code must run a skill script from its file.
  if (codeCalls.length === 0 || !codeCalls.every((call) => isSkillWord(scriptOperand(call)))) return text;
  const handed = new Map();
  for (const call of calls) {
    const word = scriptOperand(call);
    if (word !== null) handed.set(word, (handed.get(word) ?? 0) + 1);
  }
  let out = text;
  for (const [word, count] of handed) {
    if (!isSkillWord(word)) continue;
    if (text.split(word).length - 1 !== count) continue;
    out = out.split(word).join(' ');
  }
  return out;
}

/**
 * The name of a file in an agent's config folder that holds Harbor's hooks or MCP entry
 * (`agentConfigKind` in `_file-guardrail.mjs`), or of one of Harbor's own guard files, for a
 * glob {@link namedSetup} reads as a path when one of them follows it.
 */
const SETUP_FILE_NAME = /^(?:settings(?:\.local)?\.json|hooks\.json|config\.toml|mcp\.json|opencode\.jsonc?|synced-origins[\w.-]*|guardrails\.synced[\w.-]*)$/;
/** One example of each {@link SETUP_FILE_NAME}, for testing a glob against. */
const SETUP_FILE_EXAMPLES = [
  'settings.json', 'settings.local.json', 'hooks.json', 'config.toml', 'mcp.json', 'opencode.json', 'opencode.jsonc',
  'synced-origins.json', 'guardrails.synced.json',
];

/** Whether a path part is, or as a glob could match, an agent config file's name (`settin*`, `*.json`). */
function couldBeSetupFile(part) {
  if (SETUP_FILE_NAME.test(part)) return true;
  return /[*?[]/.test(part) && SETUP_FILE_EXAMPLES.some(globSegmentTest(part));
}

/**
 * Harbor's home or an agent's config folder, named anywhere in the command's joined text, as a
 * write. Code that names an agent's transcripts (`~/.claude/projects/...`) counts too: it can
 * step from there to the config in more ways than a list could hold (`${d%/*}`, `p[:-9]`,
 * `.parents[0]`, names joined from pieces), so no path is let off (security review).
 */
function namedSetup(command) {
  const joined = joinedText(command);
  // Each name spelled out the shell's way too: braces expanded (`~/.h{a,}rbor`), and a dotted glob
  // that matches a setup folder's name (`~/.h?rbor`) as that name (security review).
  const words = joined.split(/[\s;&|()<>"'=]+/);
  const homeNames = [...setupHomes().map((home) => basename(home)), ...AGENT_CONFIG_DIRS.filter((name) => name.startsWith('.'))];
  // A glob with no letter of its own (`.*`, `.[a-z]*`) matches every dotted name, and is far more
  // often a regex in the code (`grep '.*'`, `/^v.*$/`) than a path: it counts only right under a
  // home (`~/.*`, `$HOME/.[!.]*`), or above an agent config file's name, where it is a path
  // (`glob.glob('.*/settings.json')` finds `.claude/settings.json`; security review).
  // A name of more than one folder (`.config/opencode`) is matched part by part: the glob
  // against its first folder, each part after it against the next, a word that ends early
  // counting (`.conf*` alone may be `.config/opencode`; security review). A pattern that cannot
  // be read (`.[z-a]*`) matches every name, never throws. Empty and `.` parts name nothing; a
  // `..` after the glob is never undone by text (the folder before it may be a link), so it
  // matches every name (security review).
  const isGlob = (part) => /[*?[]/.test(part);
  const pathParts = (word) => word.split('/').filter((part) => part !== '' && part !== '.');
  const matchesName = (parts, i) => (name) =>
    parts.slice(i + 1).includes('..') ||
    name.split('/').every((folder, k) => (k === 0 ? globSegmentTest(parts[i])(folder) : i + k >= parts.length || globSegmentTest(parts[i + k])(folder)));
  const globbed = words.flatMap((word) =>
    pathParts(word).flatMap((part, i, parts) => {
      const underHome = (i > 0 && /^(?:~|\$HOME|\$\{HOME\})$/.test(parts[i - 1])) || parts.slice(i + 1).some(couldBeSetupFile);
      if (!part.startsWith('.') || !isGlob(part)) return [];
      if (!underHome && !/[A-Za-z0-9_-]/.test(part.slice(1).replace(/\[[^\]]*\]/g, ''))) return [];
      return homeNames.filter(matchesName(parts, i));
    })
  );
  // A config folder of more than one part with a glob past its first (`.config/*/opencode.json`,
  // `Code/U*`), tested part by part from every place in the word; a `..` after its first part
  // fails closed, as above (security review).
  const multiPart = AGENT_CONFIG_DIRS.filter((name) => name.includes('/'));
  const globbedLater = words.flatMap((word) => {
    const parts = pathParts(word);
    return parts.flatMap((part, i) =>
      multiPart.filter((name) => {
        const folders = name.split('/');
        const window = parts.slice(i, i + folders.length);
        if (!window.some(isGlob) || !globSegmentTest(part)(folders[0])) return false;
        if (parts.slice(i + 1).includes('..')) return true;
        return window.length === folders.length && folders.every((folder, k) => globSegmentTest(window[k])(folder));
      })
    );
  });
  const bracedWords = words.filter((word) => word.includes('{'));
  const braced = bracedWords.map(braceForms);
  // A word past the brace cap counts when its braces could spell a setup name. Only a word the
  // shell (or a shell the command starts) could expand: one with no blank in it. The joined
  // text runs a script's object literals (`{ href: '/', ... }`) into one huge brace word.
  const shellWords = String(command).replace(/["'\\]/g, '').split(/[\s;&|()<>=]+/).filter((word) => word.includes('{'));
  if (shellWords.some((word) => braceForms(word) === null && bracesCouldSpellSetup(word))) return [{ path: setupHomes()[0], kind: 'harbor' }];
  const text = [joined, ...braced.flatMap((forms) => forms ?? []), ...globbed, ...globbedLater].join(' ');
  const names = [...new Set([...setupHomes().map((home) => basename(home)), 'synced-origins', 'guardrails.synced'])];
  if (names.some((name) => text.includes(name))) return [{ path: setupHomes()[0], kind: 'harbor' }];
  const agent = AGENT_CONFIG_DIRS.find((name) => (name === 'copilot' ? BARE_COPILOT.test(text) : text.includes(name)));
  return agent === undefined ? [] : [{ path: `~/${agent}`, kind: 'agent-config' }];
}

/**
 * `copilot` as a folder of its own (`.github/copilot/settings.json`, `join('.github', 'copilot')`),
 * not inside a longer name, so `node peek.mjs copilot-1.0.98.json` does not match. The
 * dotted names keep matching anywhere: `.claude` must still catch `~/.claude.json`.
 */
const BARE_COPILOT = /(?:^|[^A-Za-z0-9_-])copilot(?![A-Za-z0-9_.-])/;

/** `< .env` and `0< .env`: a file fed to a command's input (`while read ...; done < .env`). */
function redirectedInputs(command) {
  return [...String(command).matchAll(/(?:^|[^<0-9])0?<\s*("[^"]+"|'[^']+'|[^\s;&|<>()]+)/g)]
    .map((m) => m[1].replace(/^["']|["']$/g, ''))
    .filter((target) => target !== '' && !target.startsWith('('));
}

/**
 * The files a shell command prints for the agent to read: `cat ~/.aws/credentials`,
 * `head -5 .env`, `grep TOKEN .env`, `done < .env`. They go through the same read rules as
 * the Read tool (`_file-guardrail.mjs`). `~` and `$HOME` are expanded, a glob in the last
 * segment is expanded against the disk, a symlink adds its target, and a relative path is
 * placed where the command `cd`s, else `cwd`. Also read: copies, moves and archives
 * (`cp .env x`), `curl -d @.env`, the `MORE_READERS`, paths named in interpreter code, and
 * `$(...)` reads (except `export $(cat .env | xargs)`, which prints nothing).
 * Best effort: a path built in code from parts, a script written to a file and then run,
 * or a library that loads the file itself is not seen; what it cannot place is let
 * through, as everything in this hook fails open. Never throws: any error is no paths.
 */
export function shellReadPaths(command, cwd) {
  try {
    if (typeof command !== 'string' || command.trim() === '') return [];
    const place = placer(command, cwd);
    const out = [];
    let interpreted = false;
    let dumps = false;
    /** Files loaded into the shell (`source .env`): a read only if the command then uses what they set. */
    const loaded = [];
    // `export $(cat .env | xargs)` loads the file into the shell and prints nothing, so the
    // files its own body reads are loaded, not read. Any other read into `$(...)` can be
    // printed by the command around it (`echo "$(cat .env)"`), and stays in `rest`.
    const { rest, loads } = liftEnvLoads(command, cwd);
    for (const { files, dropsComments } of loads) {
      // A file `export` would print part of in its error is a read, not a load.
      for (const file of files.flatMap(place)) (exportsQuietly(file, dropsComments) ? loaded : out).push(file);
    }
    for (const { program, argv } of resolveCommand(rest, cwd)) {
      const p = basename(program).toLowerCase();
      if (INTERPRETERS.has(p)) interpreted = true;
      if (dumpsEnvironment(p, argv)) dumps = true;
      if (p === 'source' || p === '.') {
        if (argv[0] !== undefined) loaded.push(...place(argv[0]));
        continue;
      }
      for (const code of inlineCode(p, argv)) {
        if (codeReadsWholeEnv(code)) dumps = true;
        for (const token of pathTokens(code)) out.push(...place(token));
      }
      for (const operand of [...handledFiles(p, argv), ...scriptInputs(p, argv)]) out.push(...place(operand));
      if (!READERS.has(p) && !MORE_READERS.has(p) && !(onWindows() && WINDOWS_READERS.has(p))) continue;
      if ((p === 'grep' || p === 'rg') && grepCannotShowValue(p, argv)) continue;
      // The extra readers are read plainly: every word that is not a flag is a file.
      // (`readerOperands` knows grep's flags, and would take `hexdump -C`'s `-C` as `-C NUM`.)
      // A flag's value is kept as a possible file too: `od -c .env` is not `-c NUM`. A wrong
      // guess only places a word no rule names. The pattern-first readers keep their exact
      // flag table, so a searched-for string is never taken for a file.
      const plain = argv.filter((a) => !a.startsWith('-') && !/^\d+$/.test(a));
      let operands = PATTERN_FIRST.has(p) ? readerOperands(p, argv) : [...new Set([...readerOperands(p, argv), ...plain])];
      if ((PATTERN_FIRST.has(p) || AWKS.has(p)) && !patternGivenByFlag(argv)) {
        // awk's program can open a file itself (`getline < ".env"`), and so can sed's (`r .env`).
        if (AWKS.has(p) || p === 'sed') for (const token of pathTokens(operands[0] ?? '')) out.push(...place(token));
        operands = operands.slice(1);
      }
      for (const operand of operands) out.push(...place(operand.replace(/^if=/, '')));
    }
    for (const target of redirectedInputs(command)) out.push(...place(target));
    // A heredoc fed to an interpreter is a program: `python3 - <<'EOF' ... open('.env') ... EOF`.
    const heredoc = interpreted && command.includes('<<') ? command.replace(ENV_FILE_FLAG, ' ') : '';
    // `source .env && echo "$API_KEY"`: a loaded file is read when the command then names
    // one of the keys it sets, or prints the whole environment, from the shell or from an
    // interpreter (`node -e "console.log(process.env)"`). `source .env && npm run dev`
    // names none, and runs.
    // A bare `env` is a prefix to the resolver and never reaches the loop, so it is read here.
    if (/(?:^|[;&|(]\s*)(?:env|printenv|set|export\s+-p|declare\s+-p)\s*(?:$|[;&|)])/m.test(command)) dumps = true;
    if (heredoc !== '' && codeReadsWholeEnv(heredoc)) dumps = true;
    for (const file of new Set(loaded)) {
      if (dumps || usesKeysOf(file, command)) out.push(file);
    }
    for (const token of pathTokens(heredoc)) out.push(...place(token));
    return [...new Set(out)];
  } catch {
    return [];
  }
}

/** The files a read-like tool call opens: Read's `file_path`, and Grep's `path` when it prints lines. */
export function toolReadPaths(toolName, toolInput, cwd) {
  try {
    const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
    let paths = [];
    if (toolName === 'Read') {
      paths = [input.file_path, input.path, input.notebook_path].filter((v) => typeof v === 'string' && v !== '');
    } else if (toolName === 'Grep') {
      // Claude's Grep prints lines only in `content` mode; its default lists file names.
      if (input.output_mode !== 'content') return [];
      // Cursor's Grep names its file `file_path` (cursor-agent 2026.04.16, live).
      // Both, when both are given: the rules see every file the call could read (commit review).
      const named = [...new Set([input.path, input.file_path].filter((v) => typeof v === 'string' && v !== ''))];
      const target = named[0] ?? '';
      paths = [...named];
      // A folder searched with a `glob` reads what the glob names, at any depth. Rather than
      // walk the tree inside the hook's deadline, the glob is tested against the names the
      // read rules guard (`GUARDED_NAMES`); each it could match is added as a path under the
      // folder, so the rule decides. `**/.env`, `{.env,x}` and `.aws/*` all reach the rule.
      const glob = typeof input.glob === 'string' ? input.glob : '';
      const dir = target === '' ? '.' : target.replace(/\/+$/, '');
      if (glob !== '') {
        paths.push(`${dir}/${glob.replace(/^(?:\*\*\/)+/, '')}`);
        for (const name of guardedNamesMatching(glob)) paths.push(`${dir}/${name}`);
      }
    }
    const base = typeof cwd === 'string' ? cwd.replace(/\/+$/, '') : '';
    const absolute = (p) =>
      onWindows() ? absoluteOn(p, base) : p.startsWith('/') ? p : `${base}/${p.replace(/^\.\//, '')}`;
    return [...new Set(paths.flatMap((p) => expandGlob(absolute(p)).flatMap(withRealPath)))];
  } catch {
    return [];
  }
}

const MCP_SEND = /(?:^|_)(?:send|reply|forward|post_message|post|publish_post|comment|chat_post|message_send|send_now|invite|share)(?:_|$)/;
const MCP_DELETE = /(?:^|_|-)(?:delete|remove|drop|purge|destroy|trash|archive_all)(?:_|-|$)/;
const MCP_DEPLOY = /(?:^|_|-)(?:deploy|redeploy|rollback|promote|set_env|update_env)(?:_|-|$)/;
const MCP_PUBLISH = /(?:^|_|-)(?:publish|release)(?:_|-|$)/;
const MCP_MERGE = /(?:^|_)(?:merge_pull_request|create_pull_request|push_files|create_or_update_file|create_branch|update_pull_request_branch)$/;
const MCP_SPEND = /(?:^|_)(?:purchase|buy|charge|pay|bulk_enrich|enrich|people_match|bulk_match)(?:_|$)/;
const MCP_SECRET = /(?:^|_)(?:get_secret|read_secret|reveal|get_api_key|get_token|list_secrets)(?:_|$)/;
const MCP_SQL = /(?:^|_)(?:execute_sql|run_sql|query|execute|apply_migration|run_query)$/;

/**
 * The guarded actions an MCP tool call takes, from its tool name (and its SQL, for a
 * database tool). Harbor's own tools take none. Never throws.
 */
export function mcpActions(toolName, toolInput) {
  try {
    const call = mcpCallOf(toolName, toolInput);
    if (call === null) return [];
    const tool = call.tool.toLowerCase();
    if (tool.startsWith('harbor_')) return [];
    const found = new Map();
    const label = `${call.server ? `${call.server} ` : ''}${call.tool}`;
    if (MCP_SQL.test(tool)) {
      const sql = typeof call.input.sql === 'string' ? call.input.sql : typeof call.input.query === 'string' ? call.input.query : null;
      if (tool.includes('migration') || (sql !== null && sqlWrites(sql))) add(found, 'db-change', label);
    }
    if (MCP_MERGE.test(tool)) add(found, 'push-merge', label);
    if (MCP_DEPLOY.test(tool)) add(found, 'deploy', label);
    if (MCP_PUBLISH.test(tool)) add(found, 'publish-release', label);
    if (MCP_SEND.test(tool) && !/draft/.test(tool)) add(found, 'send-outside', label);
    if (/(?:^|_)(?:add_issue_comment|create_issue|create_comment)$/.test(tool)) add(found, 'send-outside', label);
    if (MCP_DELETE.test(tool) && !/draft/.test(tool)) add(found, 'delete-data', label);
    if (MCP_SPEND.test(tool)) add(found, 'spend', label);
    if (MCP_SECRET.test(tool)) add(found, 'secrets', label);
    return ACTIONS.filter((a) => found.has(a)).map((action) => ({ action, why: found.get(action) }));
  } catch {
    return [];
  }
}

/** The text a rule's names are matched against: the command, or the MCP call's server, tool and input. */
export function callText(toolName, toolInput) {
  if (toolName === 'Bash') return typeof toolInput?.command === 'string' ? toolInput.command : '';
  const call = mcpCallOf(toolName, toolInput);
  if (call === null) return '';
  let input = '';
  try {
    input = JSON.stringify(call.input).slice(0, 2000);
  } catch {
    input = '';
  }
  return `${call.server ?? ''} ${call.tool} ${input}`;
}

const norm = (s) => String(s).toLowerCase().replace(/[_]+/g, ' ');

/**
 * Whether a rule's named words appear in the call: every word of at least one name.
 * A rule that names nothing governs the action in general, so it applies to every call
 * that takes the action.
 */
export function namesMatch(names, text) {
  if (!Array.isArray(names) || names.length === 0) return true;
  const hay = norm(text);
  return names.some((name) => {
    const words = norm(name).split(/\s+/).filter(Boolean);
    return words.length > 0 && words.every((w) => hay.includes(w));
  });
}
