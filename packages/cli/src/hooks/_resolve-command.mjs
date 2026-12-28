// Resolve a shell command to the set of programs it will actually run.
//
// A matcher anchored on the typed string misses most real spellings (`npx prisma` versus a
// bare `prisma`), so this compares the program and its argv instead. It normalizes `cd X &&`,
// `npx` / `pnpx` / `bunx`, `sudo`, `env` and `VAR=x` prefixes, and `npm` / `pnpm` / `yarn`
// scripts, which can alias something like `docker compose down -v`.
//
// Non-adversarial only: a substitution that computes a program name still wins
// (`$(echo npm) run reset` resolves to `echo`). The claim is "it cannot be run by accident",
// never "it cannot be run".
//
// It runs on every Bash call, so it is dependency-free, uncached and fails open.
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';

import { absoluteOn, onWindows } from './_os-path.mjs';

const LAUNCHERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const RUN_VERBS = new Set(['run', 'run-script', 'exec', 'dlx', 'x']);
/**
 * The subset of `RUN_VERBS` that runs a binary rather than a package script, so a name
 * that is not a script is a real program rather than a typo. `run` is deliberately out:
 * `npm run nope` names nothing and inventing a program called `nope` is the wrong answer.
 */
const BIN_VERBS = new Set(['exec', 'dlx', 'x']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
// launcher flags that take a directory as their value
const DIR_FLAGS = new Set(['--prefix', '-C', '--cwd', '--dir']);
// launcher flags that take a workspace *name* as their value
const PKG_FLAGS = new Set(['--filter', '-w', '--workspace', '--workspace-root']);
/**
 * The package a runner installs, which is not the program it runs. `npx -p harborloop harbor
 * logout` runs `harbor`, so the flag and its value are skipped. npx (which rewrites `-p` to
 * `--package`), `yarn dlx`, `pnpm dlx` and `bunx` all read it this way. `npm exec` alone
 * reads `-p` as `--parseable`, so there the named bin is an extra reading of a command that
 * runs the package instead; a person-only verb read that way is refused.
 */
const PACKAGE_FLAGS = new Set(['-p', '--package']);
/**
 * Flags that run a command line, as `bash -c` does: `npx -c` and `npm exec --call`
 * (`@npmcli/config`), and `pnpm dlx -c`/`--shell-mode`. Not yarn's or bun's, which have none.
 */
const CALL_FLAGS = new Set(['-c', '--call', '--shell-mode']);
/** npx's other options that take the next word as their value (`opts` in `npx-cli.js`). */
const NPX_VALUE_FLAGS = new Set(['--cache', '--userconfig', '--shell', '--npm', '--node-arg', '-n']);
// `sudo` and `timeout` are not here: both carry their own flags, and dropping the word alone
// would promote the flag to program (`sudo -u deploy git push` becoming a program named
// `-u`), and a wrong program name is a name a matcher can match.
const PREFIX_DROP = new Set(['command', 'time', 'nohup', 'nice', 'exec']);
/** sudo's own flags that take a value, so the command after them is not eaten. */
const SUDO_VALUE_FLAGS = new Set(['-u', '--user', '-g', '--group', '-p', '--prompt', '-r', '--role', '-t', '--type', '-C', '--close-from', '-h', '--host', '-U', '--other-user']);
/** `timeout`'s flags that take a value. The DURATION is positional and handled separately. */
const TIMEOUT_VALUE_FLAGS = new Set(['-s', '--signal', '-k', '--kill-after']);
/** `xargs` flags that take a value when written as a separate token (`-n 1`, not `-I{}`). */
const XARGS_VALUE_FLAGS = new Set(['-I', '-i', '-n', '-P', '-L', '-s', '-d', '-E', '-a', '--replace', '--max-args', '--max-procs', '--max-lines', '--max-chars', '--delimiter', '--eof', '--arg-file']);
/** `env`'s flags that take a value (`-u NAME`, `-C DIR`, `-S STRING`). */
const ENV_VALUE_FLAGS = new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string', '-P']);
/** `caffeinate`'s flags that take a value (`-t SECONDS`, `-w PID`). */
const CAFFEINATE_VALUE_FLAGS = new Set(['-t', '-w']);
/** A duration `timeout` accepts: a bare number with an optional unit suffix. */
const DURATION = /^[0-9]+(?:\.[0-9]+)?[smhd]?$/;

/**
 * A program token reduced to the name of the program.
 *
 * The matcher compares `program` for equality, so `/usr/bin/grep`, `./grep` and `grep` would
 * be three programs and a rule written as `grep` would guard one of them. This also lets
 * `SHELLS` recognise `/bin/bash -c "..."`, and `./node_modules/.bin/prisma` match `prisma`.
 *
 * Lexical, and deliberately not more: whether some `grep` on `PATH` is the same binary as
 * `/usr/bin/grep` is a filesystem question with a race in it.
 */
export function basename(token, windows = onWindows()) {
  if (typeof token !== 'string') return token;
  if (windows) return windowsBasename(token);
  const cut = token.lastIndexOf('/');
  if (cut === -1) return token;
  const tail = token.slice(cut + 1);
  // A token ending in `/` has no name after the slash. Returning '' would make every
  // such token compare equal to every other one, which is worse than leaving it alone.
  return tail === '' ? token : tail;
}

/**
 * {@link basename} as Windows reads a program: either separator cuts
 * (`C:\Program Files\Git\cmd\git.exe`), the launch suffix is not part of the name
 * (`git.exe`, `npx.cmd`, `deploy.bat`), and case does not matter (`GIT push` runs git).
 */
const WINDOWS_LAUNCH_SUFFIX = /\.(?:exe|cmd|bat|com)$/i;

function windowsBasename(token) {
  const cut = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
  const tail = cut === -1 ? token : token.slice(cut + 1);
  if (tail === '') return token;
  const name = tail.replace(WINDOWS_LAUNCH_SUFFIX, '');
  return (name === '' ? tail : name).toLowerCase();
}

/**
 * Drop heredoc bodies before anything else looks at the string.
 *
 * A heredoc body is data for another program: an agent writing `s = "rm -rf /tmp/x"` inside
 * a `python3 <<PY` block has run no such command, and a guardrail that fired on it would be
 * firing on text.
 *
 * A heredoc opens only where the shell opens one: not inside quotes (`git commit -m "a << b"`),
 * a comment, `$'...'`, arithmetic (`(( 1<<EOF ))`, `$[ 1<<EOF ]`) or `${x:0:1<<EOF}`. Each of those once hid
 * every later line from every guardrail (security review). A delimiter this does not read
 * (`<<E-1`, `<<$X`) opens nothing, so its body is read as commands: more read, never less.
 */
const HEREDOC_OPEN = /<<-?(?!<)[ \t]*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/y;

/**
 * Whether text ends inside arithmetic it opened and has not closed: `((`, `$((` or `$[`, or
 * inside a parameter expansion `${`, where a `<<` opens no heredoc either. Quoted
 * spans are left out (`sed 's/map((x/y/'` opens none); an unclosed quote reads as no quote, so
 * more is counted open, never less.
 */
export function insideArithmetic(before) {
  const bare = before.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, ' ');
  // Each `((` opens one, closed only by a `))` at its own depth: `(( (1+(2))<<EOF ))` is still
  // open at the `<<`, and a `))` that ends two substitutions closes no `((` opened after it.
  // `$[ ... ]` is the old spelling of `$(( ... ))`, closed by its own `]`.
  const open = [];
  for (let i = 0; i < bare.length; i += 1) {
    const top = open[open.length - 1];
    if (bare[i] === '(' && bare[i + 1] === '(') {
      open.push({ close: ')', depth: 0 });
      i += 1;
    } else if (bare[i] === '$' && bare[i + 1] === '[') {
      open.push({ close: ']', depth: 0 });
      i += 1;
    } else if (bare[i] === '$' && bare[i + 1] === '{') {
      // A parameter expansion: `<<` in it is a shift (`${x:0:1<<EOF}`) or pattern text, never a
      // heredoc, and the next line runs (security review).
      open.push({ close: '}', depth: 0 });
      i += 1;
    } else if (top === undefined) continue;
    else if (bare[i] === { ')': '(', ']': '[', '}': '{' }[top.close]) top.depth += 1;
    else if (bare[i] === top.close) {
      if (top.depth > 0) top.depth -= 1;
      else if (top.close !== ')') open.pop();
      else if (bare[i + 1] === ')') {
        open.pop();
        i += 1;
      }
    }
  }
  return open.length > 0;
}

/** A line ending in an odd run of backslashes: the shell joins it with the next one. */
export const CONTINUES = /(?:^|[^\\])(?:\\\\)*\\$/;

function stripHeredocs(cmd) {
  if (!cmd.includes('<<')) return cmd;
  let out = '';
  let quote = null;
  let pending = [];
  for (let i = 0; i < cmd.length; i += 1) {
    const c = cmd[i];
    if (quote !== null) {
      out += c;
      if (c === '\\' && quote === '"') {
        out += cmd[i + 1] ?? '';
        i += 1;
      } else if (c === quote) quote = null;
      continue;
    }
    if (c === '\\') {
      out += c + (cmd[i + 1] ?? '');
      i += 1;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      out += c;
      continue;
    }
    if (c === '$' && cmd[i + 1] === "'") {
      let j = i + 2;
      while (j < cmd.length && cmd[j] !== "'") j += cmd[j] === '\\' ? 2 : 1;
      out += cmd.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === '#' && (i === 0 || /[\s;&|()]/.test(cmd[i - 1]))) {
      const end = cmd.indexOf('\n', i);
      const stop = end === -1 ? cmd.length : end;
      out += cmd.slice(i, stop);
      i = stop - 1;
      continue;
    }
    if (c === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<' && !insideArithmetic(out)) {
      HEREDOC_OPEN.lastIndex = i;
      const m = HEREDOC_OPEN.exec(cmd);
      if (m !== null) {
        pending.push({ delimiter: m[1] ?? m[2] ?? m[3], literal: m[3] === undefined });
        out += m[0];
        i += m[0].length - 1;
        continue;
      }
    }
    if (c === '\n' && pending.length > 0) {
      out += c;
      let at = i + 1;
      for (const { delimiter, literal } of pending) {
        // The body runs to its end line. In an unquoted body a line ending in a backslash is
        // joined with the next first, as the shell does: `EOF\` then an empty line is `EOF`.
        let logical = '';
        while (at < cmd.length) {
          const next = cmd.indexOf('\n', at);
          const line = cmd.slice(at, next === -1 ? cmd.length : next);
          at = next === -1 ? cmd.length : next + 1;
          const joins = !literal && CONTINUES.test(line) && next !== -1;
          logical += joins ? line.slice(0, -1) : line;
          if (joins) continue;
          if (logical.trim() === delimiter) break;
          logical = '';
        }
      }
      pending = [];
      i = at - 1;
      continue;
    }
    out += c;
  }
  return out;
}

/**
 * Shell grammar is not a program: in `for f in a; do rm -rf $f; done` the middle segment
 * would resolve to program `do`, which no matcher anchored on `program` sees.
 *
 * Two kinds:
 *   - prefix: grammar in front of a real command. Shift it and keep resolving the segment.
 *   - segment: grammar that contains no command at all (`for f in a b c`, `done`). Skip it.
 */
const RESERVED_PREFIX = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{']);
const RESERVED_SEGMENT = new Set(['done', 'fi', 'esac', 'for', 'in', 'case', 'select', '}', ';;', ')']);

/**
 * Redirections are file plumbing, not argv. Left in, `tsc 2>&1` would group apart from
 * `tsc`, and `git checkout -- 2>/dev/null` would count `2>/dev/null` as the positional
 * argument `minPositional` tests for.
 *
 * Under-reads, like everything else here: `echo ">"` loses its argument because `tokenize`
 * has already dropped the quotes that made it literal. A lost argument costs a missed fire;
 * a redirection read as an argument costs a fire on a command that did nothing.
 */
const REDIR_BARE = /^(?:\d*(?:>>|>|<)|&>>|&>|\d*[<>]&|<<<)$/;
const REDIR_ATTACHED = /^(?:\d*(?:>>|>|<)|&>>|&>|\d*[<>]&|<<<).+$/;

function stripRedirections(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '&') continue; // backgrounding, not an argument
    if (REDIR_BARE.test(token)) { i += 1; continue; } // the operator and its target
    if (REDIR_ATTACHED.test(token)) continue; // `2>&1`, `>out.log`, `2>/dev/null`
    out.push(token);
  }
  return out;
}

/**
 * Read to the `)` that closes a `$(` at `start`, tracking depth so nesting survives.
 * Returns `null` for an unterminated substitution: reading nothing is an under-read,
 * and guessing where it ended would attribute a command to a body that never closed.
 */
function readParen(cmd, start) {
  let depth = 1;
  let quote = null;
  for (let i = start; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      if (c === '\\' && quote === '"') { i++; continue; }
      // A substitution inside double quotes has quotes of its own: `"$(echo 'x"y')"` (security review).
      if (quote === '"' && c === '$' && cmd[i + 1] === '(') {
        const inner = readParen(cmd, i + 2);
        if (inner === null) return null;
        i = inner.end;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '\\') { i++; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '(') { depth++; continue; }
    if (c === ')' && --depth === 0) return { text: cmd.slice(start, i), end: i };
  }
  return null;
}

/** The same, for the backtick form, whose terminator needs no depth. */
function readBacktick(cmd, start) {
  for (let i = start; i < cmd.length; i++) {
    if (cmd[i] === '\\') { i++; continue; }
    if (cmd[i] === '`') return { text: cmd.slice(start, i), end: i };
  }
  return null;
}

/**
 * The bodies of the `$(...)` and `` `...` `` substitutions in a command line. These run, but
 * `segments` does not split on them, so they are resolved separately.
 *
 * Quote state decides: a substitution inside double quotes is expanded and must be entered;
 * one inside single quotes is literal text (`echo '$(rm -rf /)'` runs nothing). Process
 * substitution is not here, since `segments` already splits on its paren. Nesting is handled
 * by the caller, which resolves each body recursively.
 */
function substitutions(cmd) {
  if (!cmd.includes('$(') && !cmd.includes('`')) return [];
  const out = [];
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    // Single quotes first and on their own: inside them nothing expands, not even the
    // backslash, so this branch runs before every other rule below.
    if (quote === "'") { if (c === "'") quote = null; continue; }
    if (c === '\\') { i++; continue; }
    if (c === "'" && quote === null) { quote = "'"; continue; }
    if (c === '"') { quote = quote === '"' ? null : '"'; continue; }
    // Reached with quote === null or quote === '"'. Both expand substitutions.
    if (c === '$' && cmd[i + 1] === '(') {
      const body = readParen(cmd, i + 2);
      if (body === null) continue;
      // `$((n+1))` is arithmetic, not a command, and resolving its body would invent a
      // program named `(n+1)`. A wrong program name is worse than a missed command,
      // because a matcher can match it.
      if (cmd[i + 2] !== '(') out.push(body.text);
      i = body.end;
      continue;
    }
    if (c === '`') {
      const body = readBacktick(cmd, i + 1);
      if (body === null) continue;
      out.push(body.text);
      i = body.end;
    }
  }
  return out;
}

/**
 * Split a command line on &&, ||, ;, | and newlines, respecting quotes and the inside of a
 * command substitution. Splitting a substitution body on its pipe would cut it in half and
 * report the one command twice with two different argvs.
 */
function segments(cmd) {
  const out = [];
  let cur = '';
  let quote = null;
  // Depth of `$(` nesting, and whether we are inside backticks. Delimiters below are
  // only delimiters at the top level; inside a substitution they belong to its body.
  let depth = 0;
  let tick = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      // A substitution inside double quotes is read whole, its own quotes included, so a `"`
      // in `"$(echo 'x"y')"` does not end the string and hide what follows (security review).
      if (quote === '"' && c === '$' && cmd[i + 1] === '(') {
        const inner = readParen(cmd, i + 2);
        if (inner !== null) { cur += cmd.slice(i, inner.end + 1); i = inner.end; continue; }
      }
      cur += c;
      if (c === '\\' && quote === '"') { cur += cmd[++i] ?? ''; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '\\') { cur += c + (cmd[++i] ?? ''); continue; }
    // A comment runs to the end of its LINE: the next line is read again (security review: a
    // `break` here hid every line after `echo hi # note` from every guardrail).
    if (c === '#' && (cur === '' || /\s$/.test(cur))) {
      const newline = cmd.indexOf('\n', i);
      if (newline === -1) break;
      i = newline - 1;
      continue;
    }
    if (c === '`') { tick = !tick; cur += c; continue; }
    if (c === '$' && cmd[i + 1] === '(') { depth += 1; cur += '$('; i += 1; continue; }
    // Inside a substitution every paren is part of its body, and the body is handed to
    // `substitutions()` whole rather than being cut up here.
    if (depth > 0 && c === '(') { depth += 1; cur += c; continue; }
    if (depth > 0 && c === ')') { depth -= 1; cur += c; continue; }
    const top = depth === 0 && !tick;
    if (top && c === '(') {
      /**
       * `( cd x && rm -rf y )`: a grouping paren in front of a real command would resolve to
       * the literal token `(cd` and hide it from every matcher, so the paren is a boundary.
       *
       * `name()` is a function definition and stays one token. Splitting there would expose
       * the body of a function nobody has called, a fire on a command that did not run.
       */
      const after = cmd.slice(i + 1);
      const fn = after.match(/^\s*\)/);
      if (fn) { cur += c + fn[0]; i += fn[0].length; continue; }
      // `((i < 10))` is an arithmetic command, and its inside is not one either.
      if (after.startsWith('(')) {
        const arith = readParen(cmd, i + 1);
        if (arith !== null) { i = arith.end; continue; }
      }
      out.push(cur); cur = ''; continue;
    }
    if (top && c === ')') { out.push(cur); cur = ''; continue; }
    const two = cmd.slice(i, i + 2);
    if (top && (two === '&&' || two === '||')) { out.push(cur); cur = ''; i++; continue; }
    if (top && (c === ';' || c === '|' || c === '\n')) { out.push(cur); cur = ''; continue; }
    // A lone `&` runs what is before it in the background and starts a new command: in
    // `sleep 1 & rm -rf x` the `rm` is a program, not an argument of `sleep` (security review).
    // Not the `&` of a redirect: `2>&1`, `&>f`, `<&3`.
    if (top && c === '&' && cmd[i - 1] !== '>' && cmd[i - 1] !== '<' && cmd[i + 1] !== '>') { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/**
 * Split one segment into argv, respecting and then stripping quotes.
 *
 * `windows` reads it as PowerShell and cmd.exe do, where `\` is a path separator, not an
 * escape: `C:\tools\git.exe` stays whole. Only `\"` still escapes the quote (agents write it
 * that way inside `-Command "..."`), and `\` before a blank or a line end is the bash escape
 * a Git Bash command may carry.
 */
function tokenize(seg, windows = false) {
  const argv = [];
  let cur = '';
  let quote = null;
  let started = false;
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (windows && c === '\\' && !/["\s]/.test(seg[i + 1] ?? '')) {
      cur += c;
      started = true;
      continue;
    }
    if (quote) {
      if (c === '\\' && quote === '"') { cur += seg[++i] ?? ''; continue; }
      if (c === quote) { quote = null; continue; }
      cur += c;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; started = true; continue; }
    // A backslash before a newline continues the line; it is not an argument.
    if (c === '\\' && seg[i + 1] === '\n') { i++; if (started || cur) { argv.push(cur); cur = ''; started = false; } continue; }
    if (c === '\\') { cur += seg[++i] ?? ''; started = true; continue; }
    if (/\s/.test(c)) { if (started || cur) { argv.push(cur); cur = ''; started = false; } continue; }
    cur += c;
    started = true;
  }
  if (started || cur) argv.push(cur);
  return argv;
}

function readPkg(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

/** package.json files from cwd upward, nearest first. */
function pkgChain(cwd) {
  const found = [];
  let d = cwd;
  for (let i = 0; i < 8; i++) {
    const p = join(d, 'package.json');
    if (existsSync(p)) {
      const j = readPkg(p);
      if (j) found.push({ path: p, dir: d, scripts: j.scripts || {} });
    }
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return found;
}

/** Locate a workspace package directory by its package.json "name". */
function dirForPackageName(name, cwd) {
  let d = cwd;
  for (let i = 0; i < 8; i++) {
    const root = readPkg(join(d, 'package.json'));
    if (root) {
      const globs = Array.isArray(root.workspaces) ? root.workspaces : root.workspaces?.packages || [];
      for (const g of globs) {
        if (typeof g !== 'string' || g.trim() === '' || g.startsWith('!')) continue;
        // a workspaces entry is either a concrete package dir or a glob over one
        const direct = join(d, g);
        if (!g.includes('*') && existsSync(join(direct, 'package.json'))) {
          const j = readPkg(join(direct, 'package.json'));
          if (j && (j.name === name || direct.endsWith(`/${name}`))) return direct;
          continue;
        }
        const base = join(d, g.replace(/\/?\*+$/, ''));
        if (!existsSync(base)) continue;
        let entries;
        try {
          entries = readdirSync(base, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const cand = join(base, entry.name);
          const j = readPkg(join(cand, 'package.json'));
          if (j && (j.name === name || entry.name === name)) return cand;
        }
      }
    }
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return null;
}

/** Whether a token leaves a `$(` or a backtick substitution open. */
function opensSubstitution(token) {
  let depth = 0;
  let tick = false;
  for (let i = 0; i < token.length; i++) {
    if (token[i] === '`') { tick = !tick; continue; }
    if (token[i] === '$' && token[i + 1] === '(') { depth += 1; i += 1; continue; }
    if (token[i] === ')' && depth > 0) depth -= 1;
  }
  return depth > 0 || tick;
}

/** Whether a token closes one. */
function closesSubstitution(token) {
  return token.includes(')') || token.includes('`');
}

function stripPrefixes(argv) {
  const out = [...argv];
  for (;;) {
    const head = out[0];
    if (!head) return out;
    if (PREFIX_DROP.has(head)) { out.shift(); continue; }
    if (RESERVED_PREFIX.has(head)) { out.shift(); continue; }
    if (head === 'env') {
      /**
       * Skip env's own flags as well as its assignments: `env -u NAME claude -p ...` runs
       * `claude`. A flag that takes a value takes the next word with it.
       */
      out.shift();
      while (out[0] && (out[0].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(out[0]))) {
        const tok = out.shift();
        if (tok === '--') break;
        if (ENV_VALUE_FLAGS.has(tok) && out.length > 0) out.shift();
      }
      continue;
    }
    if (head === 'caffeinate') {
      // macOS `caffeinate -i -s node bench.mjs` runs the command after its flags.
      const probe = out.slice(1);
      while (probe[0] && probe[0].startsWith('-')) {
        const tok = probe.shift();
        if (CAFFEINATE_VALUE_FLAGS.has(tok) && probe.length > 0) probe.shift();
      }
      if (!probe[0]) return out;
      out.length = 0;
      out.push(...probe);
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
      /**
       * An assignment whose value is a command substitution is a command, not a plain
       * `VAR=value` prefix: dropping it as one would promote the second word to program
       * (`v=$(aws ssm ...)` becoming `ssm`). `substitutions()` resolves that body, so this
       * branch skips the tokens the body was split into; reading them here too would report
       * one command twice, once with a mangled argv.
       */
      out.shift();
      // A substitution left open by the assignment token continues across the tokens
      // the segmenter split it on, and none of those are a command either. A token that
      // closes it may still be followed by a real command: `v=$(foo) bar` runs `bar`.
      while (opensSubstitution(head) && out.length > 0 && !closesSubstitution(out[0])) out.shift();
      if (opensSubstitution(head) && out.length > 0) out.shift();
      continue;
    }
    if (head === 'npx' || head === 'pnpx' || head === 'bunx') {
      out.shift();
      while (out[0]?.startsWith('-')) {
        const flag = out.shift();
        // The line `-c` runs is resolved by the shell branch, which is what runs it.
        if (head !== 'bunx' && flag.startsWith('--call=')) return ['sh', '-c', flag.slice('--call='.length)];
        if (head !== 'bunx' && CALL_FLAGS.has(flag) && out.length > 0) return ['sh', '-c', out[0]];
        if ((PACKAGE_FLAGS.has(flag) || NPX_VALUE_FLAGS.has(flag)) && out.length > 0) out.shift();
      }
      // `npx -y prisma@5 migrate reset` runs `prisma`, which is what a rule is written
      // against, so the version suffix is dropped.
      if (out[0]) out[0] = stripVersionSpec(out[0]);
      continue;
    }
    if (head === 'sudo') {
      out.shift();
      while (out[0] && out[0].startsWith('-')) {
        const tok = out.shift();
        if (tok === '--') break;
        if (!tok.includes('=') && SUDO_VALUE_FLAGS.has(tok) && out.length > 0) out.shift();
      }
      continue;
    }
    if (head === 'timeout') {
      /**
       * Stripped only when a duration is found. `timeout` without one is not the wrapper
       * this branch is for, and dropping the word anyway would promote whatever followed it
       * to program.
       */
      const probe = out.slice(1);
      while (probe[0] && probe[0].startsWith('-')) {
        const tok = probe.shift();
        if (tok === '--') break;
        if (!tok.includes('=') && TIMEOUT_VALUE_FLAGS.has(tok) && probe.length > 0) probe.shift();
      }
      if (!probe[0] || !DURATION.test(probe[0])) return out;
      probe.shift();
      out.length = 0;
      out.push(...probe);
      continue;
    }
    return out;
  }
}

/**
 * `pkg@5` and `@scope/pkg@5` name the same programs a rule is written against, `pkg` and
 * `@scope/pkg`. A scoped package's leading `@` is not a version and is left alone.
 */
function stripVersionSpec(token) {
  const at = token.lastIndexOf('@');
  return at > 0 ? token.slice(0, at) : token;
}

function resolved(token, argv, via, windows = onWindows()) {
  return { program: basename(token, windows || onWindows()), rawProgram: token, argv, via };
}

/** A token quoted so `tokenize` reads it back as the one token it was. */
function shellWord(token) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(token) ? token : `'${token.replace(/'/g, `'\\''`)}'`;
}

/**
 * A script body with the arguments typed after the script's name, as the launcher runs it.
 * One leading `--` is the separator npm needs before flags and is not passed on.
 *
 * Single quotes, so an argument stays data: `npm run x -- 'a && rm -rf /'` passes one string
 * to `x`, where a bare append would split into a second command that never ran. Flags typed
 * without the `--` are forwarded for every launcher (npm treats them as its own config), as
 * the script runs with that value either way.
 */
function withArgs(body, args) {
  const passed = args[0] === '--' ? args.slice(1) : args;
  return passed.length === 0 ? body : `${body} ${passed.map(shellWord).join(' ')}`;
}

/**
 * The work one command line may make the hook do. With `seen` kept per hop path, a
 * `package.json` whose scripts each call several others fans out as width^depth.
 *
 * A script read once is remembered, by its package and its body with the args. A repeat costs
 * no read and still reports every call it makes. Past `calls` it reports only the call as
 * typed. Past `reads`, a script below the typed line is opened only the first time it is
 * reached. A script typed on the line itself is always opened, inside a `bash -c` or an
 * `eval` too.
 */
const SCRIPT_BODY_BUDGET = 64;
const REPEATED_CALLS_BUDGET = 512;

function newBudget() {
  return { reads: SCRIPT_BODY_BUDGET, calls: REPEATED_CALLS_BUDGET, memo: new Map(), opened: new Set() };
}

/** A script's calls, from the memo when it was read at this depth or above. */
function scriptCalls(pkg, name, args, depth, seen, budget, windows = false) {
  const body = withArgs(pkg.scripts[name], args);
  const memoKey = `${pkg.dir}\0${body}`;
  const known = budget.memo.get(memoKey);
  if (known && known.depth <= depth) {
    if (known.calls.length > budget.calls) return [];
    budget.calls -= known.calls.length;
    return known.calls;
  }
  const opened = `${pkg.dir}\0${name}`;
  // `seen` is the hop path with this script on it: one entry means it was typed on the
  // line, wrapped or not (`bash -c`, `eval` and `$(...)` add depth, not hops).
  if (budget.reads <= 0 && seen.size > 1 && budget.opened.has(opened)) return [];
  budget.opened.add(opened);
  budget.reads -= 1;
  const calls = resolveOrThrow(body, pkg.dir, depth + 1, seen, budget, windows);
  budget.memo.set(memoKey, { depth, calls });
  return calls;
}

function resolveOrThrow(cmd, cwd, depth = 0, seen = new Set(), budget = newBudget(), windows = false) {
  if (depth > 6) return [{ program: '<recursion-limit>', rawProgram: '<recursion-limit>', argv: [], via: 'depth' }];
  const results = [];
  let cur = cwd;

  for (const seg of segments(stripHeredocs(windows ? withoutPowerShellEscapes(cmd) : cmd))) {
    const argv = stripPrefixes(stripRedirections(tokenize(seg, windows)));
    if (!argv.length) continue;
    const [token, ...rest] = argv;
    if (RESERVED_SEGMENT.has(token)) continue;
    // Routing below asks which program this is, and `npm` and `/usr/local/bin/npm` must
    // get the same answer (`/bin/bash -c "..."` has to pass the `SHELLS` test).
    const program = basename(token, windows || onWindows());

    // `cd x && ...` moves the cwd every later segment resolves against
    if (program === 'cd' || (windows && WINDOWS_CD.has(program))) {
      // cmd's `cd /d D:\x` changes the drive too; `/d` is a switch, not the place.
      const target = rest.find((a) => !a.startsWith('-') && !(windows && /^\/d$/i.test(a)));
      if (target) {
        if (onWindows()) cur = absoluteOn(target, cur);
        else cur = target.startsWith('/') ? target : join(cur, target);
      }
      results.push(resolved(token, rest, 'direct', windows));
      continue;
    }

    /**
     * PowerShell and cmd.exe hide a command line in an argument, as `bash -c` does:
     * `powershell -Command "..."`, `pwsh -c '...'`, `powershell -EncodedCommand <base64>`,
     * `cmd /c "..."`. The line is read the Windows way, on any platform (`pwsh` runs on macOS
     * and Linux too).
     */
    const hidden = windowsShellLine(program, rest);
    if (hidden !== null) {
      for (const r of resolveOrThrow(hidden, cur, depth + 1, seen, budget, true)) {
        results.push({ ...r, via: r.via === 'direct' ? `${program} -c` : `${r.via} <- ${program} -c` });
      }
      continue;
    }

    /**
     * PowerShell's and cmd.exe's ways to delete, in the spelling the rules are written in:
     * `Remove-Item -Recurse -Force x`, `rm -r -fo x`, `rd /s /q x`, `del /s /q x` are `rm -r -f x`.
     * Read only as Windows commands: `rmdir /s` under bash names a folder called `/s`. A typed
     * `rm` is replaced, so a rule on it cannot fire twice; any other name is kept as typed too.
     */
    const deletion = windows || onWindows() ? windowsDeletion(program, rest) : null;
    if (deletion !== null) {
      if (program !== 'rm') results.push(resolved(token, rest, 'direct', windows));
      results.push({ program: 'rm', rawProgram: token, argv: deletion, via: 'direct' });
      continue;
    }

    /**
     * `eval "git push --force"` is a shell, not a prefix: its arguments are joined into one
     * command line and run, so it is resolved like `bash -c`.
     */
    if (program === 'eval' && rest.length > 0) {
      for (const r of resolveOrThrow(rest.join(' '), cur, depth + 1, seen, budget, windows)) {
        results.push({ ...r, via: r.via === 'direct' ? 'eval' : `${r.via} <- eval` });
      }
      continue;
    }

    /**
     * PowerShell's own eval: `iex 'git push --force'`, `Invoke-Expression -Command "..."`.
     * Its string is a command line, read the PowerShell way, so it is resolved like `eval`;
     * left as typed, the program would be `iex` and a rule on the inner command never fires.
     */
    const invoked = windows || onWindows() ? invokeExpressionLine(program, rest) : null;
    if (invoked !== null) {
      for (const r of resolveOrThrow(invoked, cur, depth + 1, seen, budget, true)) {
        results.push({ ...r, via: r.via === 'direct' ? program : `${r.via} <- ${program}` });
      }
      continue;
    }

    /**
     * The hyphenated v1 binary runs the same command as `docker compose`, so one matcher
     * covers both spellings rather than every docker rule needing a twin. `rawProgram` keeps
     * what was typed, which is what a fire is reconciled against.
     */
    if (program === 'docker-compose') {
      results.push({ program: 'docker', rawProgram: token, argv: ['compose', ...rest], via: 'direct' });
      continue;
    }

    /**
     * Append, never replace. `xargs-git-checkout-paths` is a shipped candidate whose program
     * is `xargs`, so rewriting the call to its inner program would disarm it, and the inner
     * call alone names no paths (xargs feeds them on stdin). Both readings are kept.
     */
    if (program === 'xargs' && rest.length > 0) {
      results.push(resolved(token, rest, 'direct', windows));
      let x = 0;
      while (x < rest.length && rest[x].startsWith('-')) {
        const tok = rest[x];
        if (tok === '--') { x += 1; break; }
        // `-I{}` carries its value in the same token; `-n 1` does not.
        const attached = !tok.startsWith('--') && tok.length > 2;
        x += !attached && !tok.includes('=') && XARGS_VALUE_FLAGS.has(tok) && x + 1 < rest.length ? 2 : 1;
      }
      const [inner, ...innerRest] = rest.slice(x);
      if (inner) results.push(resolved(inner, innerRest, 'xargs', windows));
      continue;
    }

    // `bash -c "..."` hides a whole command line inside one argument
    if (SHELLS.has(program)) {
      /**
       * A short-flag cluster containing `c` counts (`-lc`, `-ec`, `-euc`), because that is how
       * a login or errexit shell is spelled. Only single letters: `--color` contains a `c` and
       * is not a request to run a command line.
       */
      const ci = rest.findIndex((a) => a === '-c' || (/^-[A-Za-z]+$/.test(a) && a.includes('c')));
      if (ci !== -1 && rest[ci + 1]) {
        for (const r of resolveOrThrow(rest[ci + 1], cur, depth + 1, seen, budget)) {
          results.push({ ...r, via: r.via === 'direct' ? `${program} -c` : `${r.via} <- ${program} -c` });
        }
        continue;
      }
    }

    if (LAUNCHERS.has(program)) {
      let runCwd = cur;
      let i = 0;
      // consume launcher flags, following --prefix/-C and --filter/workspace
      while (i < rest.length && rest[i].startsWith('-')) {
        const [flag, inlineVal] = rest[i].includes('=') ? rest[i].split(/=(.*)/) : [rest[i], null];
        const val = inlineVal ?? rest[i + 1];
        if (DIR_FLAGS.has(flag) && val) runCwd = onWindows() ? absoluteOn(val, cur) : val.startsWith('/') ? val : join(cur, val);
        else if (PKG_FLAGS.has(flag) && val) runCwd = dirForPackageName(val, cur) || runCwd;
        // `pnpm --package <name> dlx <bin>` names the package, not the bin. Long form only:
        // npm's top-level `-p` is `--parseable`, which takes no value.
        const takesValue = DIR_FLAGS.has(flag) || PKG_FLAGS.has(flag) || flag === '--package';
        i += inlineVal !== null || !val || !takesValue ? 1 : 2;
      }
      // `yarn workspace <name> run <script>`
      if (rest[i] === 'workspace' && rest[i + 1]) {
        runCwd = dirForPackageName(rest[i + 1], cur) || runCwd;
        i += 2;
      }
      let name = null;
      let nameAt = -1;
      const verb = RUN_VERBS.has(rest[i]) ? rest[i] : null;
      if (verb !== null) {
        // After `exec`/`dlx`/`x`, a package flag's value is not the bin (`PACKAGE_FLAGS`),
        // and npm's and pnpm's call flags hand over a whole line (`CALL_FLAGS`).
        const bin = BIN_VERBS.has(verb);
        const calls = bin && (program === 'npm' || program === 'pnpm');
        let j = i + 1;
        let line = null;
        while (j < rest.length && rest[j].startsWith('-')) {
          const flag = rest[j];
          if (calls && flag.startsWith('--call=')) line = flag.slice('--call='.length);
          else if (calls && CALL_FLAGS.has(flag) && rest[j + 1] !== undefined) line = rest[j + 1];
          if (line !== null) break;
          j += bin && PACKAGE_FLAGS.has(flag) ? 2 : 1;
        }
        if (line !== null) {
          results.push(resolved(token, rest, 'direct', windows));
          const label = `${program} ${verb} -c`;
          for (const r of resolveOrThrow(line, runCwd, depth + 1, seen, budget, windows)) {
            results.push({ ...r, via: r.via === 'direct' ? label : `${r.via} <- ${label}` });
          }
          continue;
        }
        name = rest[j] ?? null;
        nameAt = j;
      } else if (rest[i]) {
        name = rest[i]; // `yarn foo` / `pnpm foo` shorthand
        nameAt = i;
      }

      if (name) {
        // `run-script` is npm's alias for `run`: one matcher for both spellings, on every
        // as-typed entry below, as `docker-compose` above.
        const typed = verb === 'run-script' ? rest.map((a, k) => (k === i ? 'run' : a)) : rest;
        /**
         * `seen` is the hop path that led here, not a set the siblings share. Shared, the
         * second `npm run migrate` in `npm run migrate -- --env staging && npm run migrate
         * -- --env prod` would read as a call back into the first. A script calling itself,
         * or `a -> b -> a`, still finds its own key on the path and stops.
         */
        const key = `${runCwd}::${name}`;
        if (seen.has(key)) { results.push(resolved(token, typed, 'cycle', windows)); continue; }
        const chain = pkgChain(runCwd);
        const pkg = chain.find((p) => p.scripts[name] !== undefined);
        if (pkg) {
          /**
           * Append, never replace, and the args go with the body. Two readings, as for
           * `xargs`: the call as typed, for a rule that names the script, then the body with
           * the arguments appended the way npm, yarn and pnpm append them before handing the
           * line to a shell.
           */
          results.push(resolved(token, typed, 'direct', windows));
          const label = `${program} run ${name} (${pkg.path})`;
          for (const r of scriptCalls(pkg, name, rest.slice(nameAt + 1), depth, new Set([...seen, key]), budget, windows)) {
            results.push({ ...r, via: r.via === 'direct' ? label : `${r.via} <- ${label}` });
          }
        } else {
          results.push(resolved(token, typed, 'unresolved-script', windows));
          /**
           * A name that is not a package script is a binary the launcher runs, so
           * `pnpm prisma migrate reset` reaches the same rule `npx prisma migrate reset` does.
           *
           * Appended, never substituted, which protects `npm publish`: npm has no binary
           * fallback for its bare shorthand, and rewriting `npm publish` to a program called
           * `publish` would disarm `npm-publish`. An explicit `npm exec` / `npm x` does get
           * the binary reading.
           */
          const LAUNCHER_BUILTINS = new Set([
            'install', 'i', 'add', 'remove', 'rm', 'uninstall', 'un', 'update', 'up', 'upgrade',
            'publish', 'unpublish', 'pack', 'link', 'unlink', 'patch', 'patch-commit', 'env',
            'store', 'config', 'cache', 'audit', 'outdated', 'list', 'ls', 'why', 'info', 'view',
            'login', 'logout', 'whoami', 'init', 'create', 'prune', 'dedupe', 'rebuild', 'doctor',
            'help', 'version', 'workspaces',
          ]);
          const asBinary = verb !== null ? BIN_VERBS.has(verb) : program !== 'npm' && !LAUNCHER_BUILTINS.has(name);
          if (asBinary && nameAt >= 0) {
            results.push(resolved(stripVersionSpec(name), rest.slice(nameAt + 1), `${program} ${verb ?? 'bin'}`, windows));
          }
        }
        continue;
      }
    }

    results.push(resolved(token, rest, 'direct', windows));
  }

  /**
   * Command substitutions, resolved as the commands they are. Append, never replace, so this
   * cannot turn a match into a miss. Not deduped: `rm -rf x && echo $(rm -rf x)` runs `rm`
   * twice. Resolved against the entry cwd, not one a `cd` in a prior segment moved to.
   */
  for (const body of substitutions(stripHeredocs(cmd))) {
    for (const r of resolveOrThrow(body, cwd, depth + 1, seen, budget, windows)) {
      results.push({ ...r, via: r.via === 'direct' ? 'substitution' : `${r.via} <- substitution` });
    }
  }

  return results;
}

/** `NAME=value`, a shell variable set on its own. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** The builtins that set a variable the way a bare assignment does. */
const DECLARERS = new Set(['export', 'local', 'declare', 'readonly', 'typeset']);
/** A value longer than this is not followed: no path is, and doubling (`b=$a$a`) must not grow without end. */
const VARIABLE_VALUE_MAX = 4096;
/** At most this many spellings of one word, and of one name's values. */
const VARIABLE_VARIANTS_MAX = 32;

/**
 * Every spelling of `word` with `$NAME` and `${NAME}` replaced by each value the command
 * gave that name (`scope` from `shellAssignments`). A name with no known value is left as
 * written.
 *
 * `overflow` is true when the word names a variable whose values passed a cap, or its own
 * spellings did, so the caller fails closed instead of losing a spelling quietly. Never
 * throws.
 */
export function expandVariables(word, scope) {
  const values = scope?.values;
  const overflowed = scope?.overflowed ?? new Set();
  if (typeof word !== 'string' || !(values instanceof Map) || !word.includes('$')) return { spellings: [word], overflow: false };
  try {
    let overflow = false;
    let out = [''];
    const pattern = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;
    let at = 0;
    for (const match of word.matchAll(pattern)) {
      const name = match[1] ?? match[2];
      if (overflowed.has(name)) overflow = true;
      const plain = word.slice(at, match.index);
      const known = values.get(name);
      const choices = known && known.length > 0 ? known : [match[0]];
      const next = [];
      for (const head of out) {
        for (const value of choices) {
          const joined = head + plain + value;
          if (joined.length > VARIABLE_VALUE_MAX || next.length >= VARIABLE_VARIANTS_MAX) overflow = true;
          else next.push(joined);
        }
      }
      out = next;
      at = match.index + match[0].length;
    }
    const tail = word.slice(at);
    const spellings = [];
    for (const head of out) {
      const spelling = head + tail;
      if (spelling.length > VARIABLE_VALUE_MAX) overflow = true;
      else spellings.push(spelling);
    }
    return { spellings: spellings.length > 0 ? [...new Set(spellings)] : [word], overflow };
  } catch {
    return { spellings: [word], overflow: true };
  }
}

/**
 * The plain variables a command line sets for itself, so a path split across them is still
 * placed: `f=".e""nv"; cat "$f"` reads `.env`. A segment counts only when every word in it is
 * an assignment (`a=.e b=nv`, `export f=.env`); `f=.env cat "$f"` sets `f` for `cat`'s
 * environment, not its arguments. Every value a name was given is kept, so
 * `f=.env; cat "$f"; f=x` cannot hide the read. A value from `$(...)` or backticks is unknown.
 * Returns `{ values, overflowed }` (names past a cap). Never throws.
 */
export function shellAssignments(cmd) {
  const values = new Map();
  const overflowed = new Set();
  try {
    if (typeof cmd !== 'string' || cmd === '') return { values, overflowed };
    for (const seg of segments(stripHeredocs(cmd))) {
      let argv = tokenize(seg);
      if (DECLARERS.has(argv[0])) argv = argv.slice(1).filter((word) => !word.startsWith('-'));
      if (argv.length === 0 || !argv.every((word) => ASSIGNMENT.test(word))) continue;
      for (const word of argv) {
        const at = word.indexOf('=');
        const name = word.slice(0, at);
        const value = word.slice(at + 1);
        if (/`|\$\(/.test(value)) continue;
        const known = values.get(name) ?? [];
        const { spellings, overflow } = expandVariables(value, { values, overflowed });
        if (overflow) overflowed.add(name);
        for (const spelling of spellings) {
          if (known.includes(spelling)) continue;
          if (known.length >= VARIABLE_VARIANTS_MAX) {
            overflowed.add(name);
            break;
          }
          known.push(spelling);
        }
        if (known.length > 0) values.set(name, known);
      }
    }
  } catch {
    // What was read so far stands, and nothing it missed is trusted.
    return { values, overflowed: new Set([...overflowed, ...values.keys()]) };
  }
  return { values, overflowed };
}

/**
 * `resolve(cmd, cwd)` returns `[{ program, rawProgram, argv, via }]`: `argv` excludes the
 * program, `via` is the hop trail (`direct`, `bash -c`, `substitution`,
 * `npm run x (/path/package.json)`, `cycle`, `unresolved-script`, `depth`). A package script
 * call yields the call as typed, then the script's body with the arguments appended.
 * `program` is a basename and is what a matcher compares; `rawProgram` is the token as typed
 * and stays on this machine.
 *
 * Fails open: a throw inside `PreToolUse` would brick a terminal over a malformed command,
 * so any error returns an empty list.
 */
export function resolve(cmd, cwd) {
  try {
    if (typeof cmd !== 'string' || cmd === '') return [];
    const base = typeof cwd === 'string' && cwd !== '' ? cwd : '/';
    if (!onWindows()) return resolveOrThrow(cmd, base);
    // On Windows the agent's shell may be PowerShell or cmd.exe (Codex, Copilot, Gemini CLI,
    // Cursor) or Git Bash (Claude Code), and the command does not say which. Both readings
    // count; a call both find is kept once (`mergedReadings`).
    return mergedReadings(resolveOrThrow(cmd, base, 0, new Set(), newBudget(), true), resolveOrThrow(cmd, base));
  } catch {
    return [];
  }
}

/**
 * The Windows reading's calls, then each call only the bash reading found. A call is the same
 * in both when its program and argv are, backslashes aside: bash reads `C:\x` as `C:x`.
 * Counted, not a set: `rm -rf x && rm -rf x` runs twice in either reading.
 */
function mergedReadings(windowsCalls, bashCalls) {
  const key = (call) => [call.program, ...call.argv].map((part) => String(part).replace(/\\/g, '')).join('\0');
  const counts = new Map();
  for (const call of windowsCalls) counts.set(key(call), (counts.get(key(call)) ?? 0) + 1);
  const out = [...windowsCalls];
  for (const call of bashCalls) {
    const left = counts.get(key(call)) ?? 0;
    if (left > 0) counts.set(key(call), left - 1);
    else out.push(call);
  }
  return out;
}

/** PowerShell's and cmd.exe's ways to change folder, read as `cd`. */
const WINDOWS_CD = new Set(['set-location', 'sl', 'chdir', 'pushd', 'push-location']);

/**
 * PowerShell's backtick escapes, in the form the reader knows: a backtick before a line end
 * continues the line, `` `" `` is an escaped quote, and any other escaped character is
 * itself. Inside single quotes a backtick is literal text and is kept.
 */
function withoutPowerShellEscapes(cmd) {
  if (!cmd.includes('`')) return cmd;
  let out = '';
  let single = false;
  for (let i = 0; i < cmd.length; i += 1) {
    const c = cmd[i];
    if (c === "'") single = !single;
    if (c !== '`' || single) {
      out += c;
      continue;
    }
    const next = cmd[i + 1] ?? '';
    if (next === '\r' && cmd[i + 2] === '\n') {
      out += ' ';
      i += 2;
    } else if (next === '\n') {
      out += ' ';
      i += 1;
    } else if (next === '"') {
      out += '\\"';
      i += 1;
    } else if (next === ' ' || next === '\t') {
      // An escaped blank joins the word, as bash's `\ ` does: a space in `C:\Program Files`
      // written with a backtick before it.
      out += `\\${next}`;
      i += 1;
    } else {
      out += next;
      i += 1;
    }
  }
  return out;
}

/** PowerShell's own options that take the next word as their value (lower case, no dash). */
const POWERSHELL_VALUE_OPTIONS = [
  'executionpolicy',
  'ep',
  'ex',
  'windowstyle',
  'w',
  'outputformat',
  'o',
  'of',
  'inputformat',
  'if',
  'inp',
  'configurationname',
  'config',
  'workingdirectory',
  'wd',
  'settingsfile',
  'custompipename',
  'psconsolefile',
  'version',
  'v',
];

/** Whether `typed` names the PowerShell option `full`, as PowerShell reads a prefix. */
function namesOption(typed, full, shortest) {
  return typed.length >= shortest && full.startsWith(typed);
}

/**
 * The command line `iex` / `Invoke-Expression` runs, or `null` when `program` is neither or
 * names no line. Its one parameter is `-Command`, by any prefix PowerShell accepts (`-c`).
 */
function invokeExpressionLine(program, rest) {
  const name = String(program).toLowerCase();
  if (name !== 'iex' && name !== 'invoke-expression') return null;
  const args = [...rest];
  if (args.length > 0 && /^-/.test(args[0]) && namesOption(args[0].slice(1).toLowerCase(), 'command', 1)) {
    args.shift();
  }
  return args.length > 0 ? args.join(' ') : null;
}

/**
 * The command line a Windows shell call runs, or `null` when it runs none this can read (a
 * script file, an interactive shell, stdin). `program` is the call's program as typed.
 */
function windowsShellLine(program, rest) {
  const name = windowsBasename(String(program));
  if (name === 'powershell' || name === 'pwsh') {
    for (let i = 0; i < rest.length; i += 1) {
      const word = rest[i];
      if (!/^(?:-{1,2}|\/)[A-Za-z]/.test(word)) {
        // Windows PowerShell runs the words as a command; `pwsh` runs them as a script file.
        return name === 'powershell' ? rest.slice(i).join(' ') : null;
      }
      const option = word.replace(/^(?:-{1,2}|\/)/, '').replace(/:.*$/, '').toLowerCase();
      if (option === 'c' || namesOption(option, 'command', 3)) {
        const line = rest.slice(i + 1).join(' ');
        return line === '' || line === '-' ? null : line;
      }
      if (option === 'e' || option === 'ec' || namesOption(option, 'encodedcommand', 3)) {
        return decodedPowerShell(rest[i + 1]);
      }
      if (option === 'f' || namesOption(option, 'file', 2)) return null;
      if (POWERSHELL_VALUE_OPTIONS.includes(option)) i += 1;
    }
    return null;
  }
  if (name === 'cmd') {
    const at = rest.findIndex((word) => /^\/[ckr]$/i.test(word));
    if (at === -1) return null;
    const line = rest.slice(at + 1).join(' ');
    return line === '' ? null : line;
  }
  return null;
}

/** `-EncodedCommand`'s text: base64 of UTF-16LE. `null` when it is not that. */
function decodedPowerShell(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(value)) return null;
  const text = Buffer.from(value, 'base64').toString('utf16le');
  return text.trim() === '' ? null : text;
}

/** The delete commands of PowerShell (and its aliases) and cmd.exe. */
const POWERSHELL_DELETERS = new Set(['remove-item', 'ri', 'rm', 'del', 'erase', 'rd', 'rmdir']);
/** The cmd.exe builtins among them, whose switches are `/s`, `/q`, `/f`. */
const CMD_DELETERS = new Set(['del', 'erase', 'rd', 'rmdir']);
/** `Remove-Item` parameters whose value is the path to delete. */
const REMOVE_ITEM_PATH_OPTIONS = ['path', 'literalpath', 'lp', 'pspath'];
/** `Remove-Item` parameters whose value is not a path. */
const REMOVE_ITEM_VALUE_OPTIONS = ['filter', 'include', 'exclude', 'credential', 'stream'];

/**
 * A Windows delete as `rm`'s argv (`-r` for recursive, `-f` for no prompt, then the paths),
 * or `null` when `program` is no delete command. An option this does not know stays as typed.
 */
function windowsDeletion(program, rest) {
  const name = windowsBasename(String(program));
  if (!POWERSHELL_DELETERS.has(name)) return null;
  const flags = [];
  const paths = [];
  let changed = name !== 'rm';
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i];
    if (CMD_DELETERS.has(name) && /^\/[A-Za-z]/.test(word)) {
      const switchName = word.slice(1, 2).toLowerCase();
      if (switchName === 's') flags.push('-r');
      else if (switchName === 'q' || switchName === 'f') flags.push('-f');
      changed = true;
      continue;
    }
    if (!word.startsWith('-') || word === '-' || word === '--') {
      paths.push(word);
      continue;
    }
    const option = word.slice(1).replace(/:.*$/, '').toLowerCase();
    if (namesOption(option, 'recurse', 1)) {
      flags.push('-r');
      changed = changed || word !== '-r';
    } else if (namesOption(option, 'force', 1)) {
      flags.push('-f');
      changed = changed || word !== '-f';
    } else if (REMOVE_ITEM_PATH_OPTIONS.some((full) => namesOption(option, full, full === 'lp' ? 2 : 1))) {
      if (rest[i + 1] !== undefined) paths.push(rest[i + 1]);
      i += 1;
      changed = true;
    } else if (REMOVE_ITEM_VALUE_OPTIONS.some((full) => namesOption(option, full, 2))) {
      i += 1;
      changed = true;
    } else {
      flags.push(word);
    }
  }
  if (!changed) return null;
  // A path list (`Remove-Item a,b`) names each path.
  return [...flags, ...paths.flatMap((path) => path.split(',').filter((part) => part !== ''))];
}
