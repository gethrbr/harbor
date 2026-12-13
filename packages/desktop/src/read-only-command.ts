// Commands that provably only read. When Claude Code asks about a shell command
// (most often a read outside the chat's folder), Harbor answers it itself when
// this parser can prove the command reads and nothing more: no writes, no
// redirects to files, no command substitution, no program off the list below,
// and no path that names a secret. Anything it cannot prove asks the person, as
// before. It is deliberately strict: a false "asks" costs one click, a false
// "reads" could cost the person's data.

/** Why a command was refused, for tests and logs; null when it only reads. */
export type ReadOnlyRefusal = string;

class Refused extends Error {}

const refuse = (why: string): never => {
  throw new Refused(why);
};

/** One word of a command after quotes are taken off; `glob` when an unquoted `*`, `?` or `[` is in it. */
interface Word {
  text: string;
  glob: boolean;
}

/** A redirect the shell may carry on a read: errors dropped, or errors joined to output. */
const SAFE_REDIRECT = /^(>&1|>[ \t]*\/dev\/null)(?=[\s;&|]|$)/;

/**
 * The command cut into its simple commands (split on `&&`, `||`, `;`, `|` and new
 * lines), each as its words with quotes taken off. Throws {@link Refused} on
 * anything the shell would do besides run those words: a redirect (other than
 * `2>/dev/null` and `2>&1`), `$` expansion, backticks, subshells and groups,
 * braces, background `&`, comments, or an unclosed quote.
 */
function simpleCommands(command: string): Word[][] {
  const segments: Word[][] = [];
  let words: Word[] = [];
  let buf = '';
  let raw = '';
  let inWord = false;
  let glob = false;
  /** After `&&`, `||` or `|`: a command must follow. */
  let needsMore = false;
  const endWord = (): void => {
    if (inWord) words.push({ text: buf, glob });
    buf = '';
    raw = '';
    inWord = false;
    glob = false;
  };
  const endSegment = (separator: string): void => {
    endWord();
    if (words.length === 0) {
      // Blank lines are nothing (a line may also go on after `&&` or `|`); an
      // empty command before an operator is a syntax error.
      if (separator === '\n') return;
      refuse(`nothing before ${separator}`);
    }
    segments.push(words);
    words = [];
    needsMore = separator === '&&' || separator === '||' || separator === '|';
  };
  const n = command.length;
  let i = 0;
  while (i < n) {
    const ch = command[i] ?? '';
    const code = ch.charCodeAt(0);
    if (code < 0x20 && ch !== '\t' && ch !== '\n') refuse('a control character');
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) refuse('an unclosed quote');
      buf += command.slice(i + 1, end);
      raw += command.slice(i, end + 1);
      inWord = true;
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      inWord = true;
      raw += ch;
      i += 1;
      for (;;) {
        if (i >= n) refuse('an unclosed quote');
        const inner = command[i] ?? '';
        raw += inner;
        if (inner === '"') {
          i += 1;
          break;
        }
        if (inner === '$' || inner === '`') refuse('an expansion inside double quotes');
        if (inner === '\\') {
          const next = command[i + 1];
          if (next === undefined) refuse('an unclosed quote');
          if (next !== undefined && '"\\$`\n'.includes(next)) {
            if (next !== '\n') buf += next;
            raw += next;
            i += 2;
            continue;
          }
        }
        buf += inner;
        i += 1;
      }
      continue;
    }
    if (ch === '\\') {
      const next = command[i + 1];
      if (next === undefined) refuse('a trailing backslash');
      i += 2;
      if (next === '\n') continue;
      buf += next;
      raw += `\\${next}`;
      inWord = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      endWord();
      i += 1;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      endSegment(ch);
      i += 1;
      continue;
    }
    if (ch === '&') {
      if (command[i + 1] !== '&') refuse('a background job or & redirect');
      endSegment('&&');
      i += 2;
      continue;
    }
    if (ch === '|') {
      if (command[i + 1] === '&') refuse('a |& pipe');
      const op = command[i + 1] === '|' ? '||' : '|';
      endSegment(op);
      i += op.length;
      continue;
    }
    if (ch === '>' || ch === '<') {
      const safe = ch === '>' && raw === '2' ? SAFE_REDIRECT.exec(command.slice(i)) : null;
      if (safe === null) refuse('a redirect');
      // The `2` was the redirect's, not a word.
      buf = '';
      raw = '';
      inWord = false;
      glob = false;
      i += safe?.[0].length ?? 1;
      continue;
    }
    if (ch === '$' || ch === '`') refuse('an expansion or command substitution');
    if ('(){}'.includes(ch)) refuse('a subshell, group or brace expansion');
    if (ch === '#' && !inWord) refuse('a comment');
    if (ch === '*' || ch === '?' || ch === '[') glob = true;
    buf += ch;
    raw += ch;
    inWord = true;
    i += 1;
  }
  endWord();
  if (words.length > 0) {
    segments.push(words);
    needsMore = false;
  }
  if (needsMore) refuse('an operator with nothing after it');
  if (segments.length === 0) refuse('an empty command');
  return segments;
}

// Sensitive paths. The agent's own config folders are built from their names so
// no home config path is spelled out here.
const AGENT_CONFIG_DIRS: readonly string[] = ['harbor', 'claude', 'codex'].map((name) => `.${name}`);
const SECRET_NAMES: ReadonlySet<string> = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.netrc', '.npmrc', '.pgpass', '.pypirc', ...AGENT_CONFIG_DIRS]);

/** Whether one path part names a secret: a key, a credentials file, an env file, a secrets folder. */
function secretPart(part: string): boolean {
  const lower = part.toLowerCase();
  if (SECRET_NAMES.has(lower)) return true;
  if (AGENT_CONFIG_DIRS.some((dir) => lower.startsWith(`${dir}.`))) return true;
  if (lower.startsWith('.env')) return true;
  if (lower.includes('credential') || lower.includes('keychain')) return true;
  if (/\.(pem|key|p12|pfx)$/.test(lower)) return true;
  return /^id_(rsa|dsa|ecdsa|ed25519)/.test(lower);
}

/** Names a glob must not be able to reach. `*` never matches a leading dot, so dot names are caught by the dot rule. */
const SECRET_SAMPLES: readonly string[] = ['credentials', 'credentials.json', 'server.pem', 'server.key', 'cert.p12', 'cert.pfx', 'id_rsa', 'id_rsa.pub', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'login.keychain-db'];

/** A glob part as a regular expression; null when it cannot be read as one. */
function globRegex(part: string): RegExp | null {
  let source = '';
  for (let i = 0; i < part.length; i += 1) {
    const ch = part[i] ?? '';
    if (ch === '*') source += '.*';
    else if (ch === '?') source += '.';
    else if (ch === '[') {
      const end = part.indexOf(']', i + 2);
      if (end < 0) return null;
      const body = part.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\');
      source += `[${body}]`;
      i = end;
    } else source += ch.replace(/[.+^${}()|\\/]/g, '\\$&');
  }
  try {
    return new RegExp(`^${source}$`, 'i');
  } catch {
    return null;
  }
}

/** Whether a word names, or as a glob could reach, a sensitive path. */
function touchesSecret(word: Word): boolean {
  const parts = word.text.split(/[/:=,\s]+/);
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? '';
    if (secretPart(part)) return true;
    if (part.toLowerCase() === 'gh' && (parts[i - 1] ?? '').toLowerCase() === '.config') return true;
    if (word.glob && /[*?[]/.test(part)) {
      // A glob that starts a part with a dot or a class may reach any dot folder.
      if (part.startsWith('.') || part.startsWith('[')) return true;
      const pattern = globRegex(part);
      if (pattern === null || SECRET_SAMPLES.some((name) => pattern.test(name))) return true;
    }
  }
  return false;
}

/** One program's flag check: null when its arguments only read, else why not. */
type ArgsCheck = (args: readonly string[]) => ReadOnlyRefusal | null;

const anyArgs: ArgsCheck = () => null;

/** Short option clusters (`-abc`) in the args, without their dash. */
const shortClusters = (args: readonly string[]): string[] => args.filter((arg) => /^-[^-]/.test(arg)).map((arg) => arg.slice(1));

/** Whether a short option cluster asks for `f` or `F` (`-f`, `-20f`) before a flag that takes the rest as its value (`-n5`, `-c+3`). */
const followsIn = (cluster: string): boolean => {
  for (const flag of cluster) {
    if (flag === 'f' || flag === 'F') return true;
    if (flag === 'n' || flag === 'c') return false;
  }
  return false;
};

const tail: ArgsCheck = (args) => {
  if (args.some((arg) => arg.startsWith('--follow') || arg === '--retry')) return 'tail follows';
  return shortClusters(args).some(followsIn) ? 'tail follows' : null;
};

const sort: ArgsCheck = (args) => {
  if (args.some((arg) => arg.startsWith('--output') || arg.startsWith('--compress-program'))) return 'sort writes or runs a program';
  return shortClusters(args).some((cluster) => cluster.includes('o')) ? 'sort -o writes a file' : null;
};

/** `uniq in out` writes `out`: at most one file. */
const uniq: ArgsCheck = (args) => {
  let operands = 0;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === '--') {
      operands += args.length - i - 1;
      break;
    }
    if (arg.startsWith('--')) {
      if (/^--(skip-fields|skip-chars|check-chars)$/.test(arg)) i += 1;
      continue;
    }
    if (/^-[^-]/.test(arg)) {
      // `-f N`, `-s N`, `-w N` take the next word when the number is not attached.
      if (/[fsw]$/.test(arg)) i += 1;
      continue;
    }
    operands += 1;
  }
  return operands > 1 ? 'uniq writes its second file' : null;
};

const file: ArgsCheck = (args) =>
  args.some((arg) => arg === '--compile') || shortClusters(args).some((cluster) => cluster.includes('C')) ? 'file -C writes a magic file' : null;

/** `printf -v name` sets a shell variable (even PATH) for what runs after it. */
const printf: ArgsCheck = (args) => ((args[0] ?? '').startsWith('-v') ? 'printf -v sets a variable' : null);

const rg: ArgsCheck = (args) => (args.some((arg) => arg.startsWith('--pre') || arg.startsWith('--hostname-bin')) ? 'rg runs a program' : null);

const FIND_ACTIONS = /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/;
const find: ArgsCheck = (args) => (args.some((arg) => FIND_ACTIONS.test(arg)) ? 'find runs, deletes or writes' : null);

/** jq's `env` and `$ENV` print the environment, which may hold secrets. */
const jq: ArgsCheck = (args) => (args.some((arg) => /\benv\b|\$ENV\b/.test(arg)) ? 'jq reads the environment' : null);

const SED_LONG_FLAGS: ReadonlySet<string> = new Set(['--regexp-extended', '--null-data', '--zero-terminated', '--separate', '--posix', '--sandbox', '--debug', '--unbuffered']);

const sed: ArgsCheck = (args) => {
  let quiet = false;
  const scripts: string[] = [];
  const operands: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === '--') {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      if (arg === '--quiet' || arg === '--silent') quiet = true;
      else if (arg.startsWith('--expression=')) scripts.push(arg.slice('--expression='.length));
      else if (arg === '--expression') {
        i += 1;
        scripts.push(args[i] ?? refuse('sed -e with no script'));
      } else if (arg.startsWith('--line-length=')) continue;
      else if (!SED_LONG_FLAGS.has(arg)) return `sed ${arg}`;
      continue;
    }
    if (/^-[^-]/.test(arg)) {
      for (let c = 1; c < arg.length; c += 1) {
        const flag = arg[c] ?? '';
        if (flag === 'n') quiet = true;
        else if ('Ersuz'.includes(flag)) continue;
        else if (flag === 'e' || flag === 'l') {
          const attached = arg.slice(c + 1);
          let value = attached;
          if (attached === '') {
            i += 1;
            value = args[i] ?? refuse(`sed -${flag} with nothing after it`);
          }
          if (flag === 'e') scripts.push(value);
          break;
        } else return `sed -${flag}`;
      }
      continue;
    }
    operands.push(arg);
  }
  if (!quiet) return 'sed without -n';
  if (scripts.length === 0) {
    const first = operands.shift();
    if (first === undefined) return 'sed with no script';
    scripts.push(first);
  }
  return scripts.every(sedScriptOnlyPrints) ? null : 'a sed command that is not a print';
};

/**
 * Whether a sed script only selects and prints: addresses (line numbers, `$`,
 * `/regex/`, ranges, steps) with `p`, `=`, `l`, `q`, `d`, `n` and the hold-space
 * moves, `s///` and `y///` with no `w` or `e` flag, `{ }` blocks and comments. Any
 * other command (`w`, `W`, `e`, `r`, `R`, `a`, `i`, `c`, labels and jumps) is no.
 */
export function sedScriptOnlyPrints(script: string): boolean {
  const s = script;
  const n = s.length;
  let i = 0;
  let depth = 0;
  const at = (k = i): string => s[k] ?? '';
  const blanks = (): void => {
    while (at() === ' ' || at() === '\t') i += 1;
  };
  /** From just past the opening delimiter to just past the closing one. */
  const delimited = (delim: string): boolean => {
    while (i < n) {
      const ch = at();
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '\n') return false;
      i += 1;
      if (ch === delim) return true;
    }
    return false;
  };
  const digits = (): boolean => {
    const start = i;
    while (/[0-9]/.test(at())) i += 1;
    return i > start;
  };
  /** One address; 'none' when there is none here. */
  const address = (second: boolean): boolean | 'none' => {
    const ch = at();
    if (/[0-9]/.test(ch)) {
      digits();
      if (at() === '~') {
        i += 1;
        return digits();
      }
      return true;
    }
    if (second && (ch === '+' || ch === '~')) {
      i += 1;
      return digits();
    }
    if (ch === '$') {
      i += 1;
      return true;
    }
    if (ch === '/' || ch === '\\') {
      let delim = '/';
      if (ch === '\\') {
        delim = at(i + 1);
        if (delim === '' || delim === '\n' || delim === '\\') return false;
        i += 1;
      }
      i += 1;
      if (!delimited(delim)) return false;
      while (at() === 'I' || at() === 'M') i += 1;
      return true;
    }
    return 'none';
  };
  for (;;) {
    while (i < n && /[\s;]/.test(at())) i += 1;
    if (i >= n) return depth === 0;
    if (at() === '#') {
      while (i < n && at() !== '\n') i += 1;
      continue;
    }
    if (at() === '}') {
      if (depth === 0) return false;
      depth -= 1;
      i += 1;
      continue;
    }
    const first = address(false);
    if (first === false) return false;
    if (first === true) {
      blanks();
      if (at() === ',') {
        i += 1;
        blanks();
        if (address(true) !== true) return false;
      }
    }
    blanks();
    if (at() === '!') {
      i += 1;
      blanks();
    }
    const cmd = at();
    i += 1;
    if (cmd === '{') {
      depth += 1;
      continue;
    }
    if (cmd === '') return false;
    if ('pP=dDnNgGhHxz'.includes(cmd)) {
      // Takes nothing more.
    } else if (cmd === 'q' || cmd === 'Q' || cmd === 'l') {
      blanks();
      digits();
    } else if (cmd === 's' || cmd === 'y') {
      const delim = at();
      if (delim === '' || delim === '\\' || delim === '\n' || delim === ' ') return false;
      i += 1;
      if (!delimited(delim) || !delimited(delim)) return false;
      if (cmd === 's') {
        while (at() !== '' && /[gpiImM0-9]/.test(at())) i += 1;
      }
    } else return false;
    blanks();
    const end = at();
    if (end !== '' && end !== ';' && end !== '\n' && end !== '}') return false;
  }
}

const GIT_BRANCH_FLAGS: ReadonlySet<string> = new Set(['-a', '-r', '--all', '--remotes', '--list', '-l', '--show-current', '-v', '-vv', '--verbose', '--no-color', '--color', '--no-column']);
const GIT_CONFIG_FLAGS: ReadonlySet<string> = new Set(['--get', '--get-all', '--local', '--global', '--system', '--worktree', '--show-origin', '--show-scope', '--null', '-z']);

/**
 * Git commands that never run a program the repo's own config names. `status`, `diff`,
 * `show`, `log` and `blame` are not here: `core.fsmonitor`, `diff.external` and a
 * `.gitattributes` textconv driver make them run whatever `.git/config` says, and a repo
 * from a tarball (or one the agent edited) sets that, so they ask (security review
 * 2026-12-13).
 */
const gitSub: Record<string, ArgsCheck> = {
  'rev-parse': anyArgs,
  'ls-files': anyArgs,
  branch: (args) => {
    const listing = args.includes('--list') || args.includes('-l');
    for (const arg of args) {
      if (arg.startsWith('-') ? !GIT_BRANCH_FLAGS.has(arg) : !listing) return `git branch ${arg}`;
    }
    return null;
  },
  remote: (args) => {
    if (args.length === 0) return null;
    if (args.length === 1 && (args[0] === '-v' || args[0] === '--verbose')) return null;
    if (args.length === 2 && args[0] === 'get-url') return null;
    return `git remote ${args.join(' ')}`;
  },
  config: (args) => {
    if (!args.some((arg) => arg === '--get' || arg === '--get-all')) return 'git config without --get';
    const flags = args.filter((arg) => arg.startsWith('-'));
    const bad = flags.find((flag) => !GIT_CONFIG_FLAGS.has(flag) && !flag.startsWith('--type='));
    if (bad !== undefined) return `git config ${bad}`;
    return args.length - flags.length > 2 ? 'git config with a value' : null;
  },
};

const git: ArgsCheck = (args) => {
  let i = 0;
  // Global options: only these. `-c`, `--config-env`, `--exec-path`, `--git-dir` and the rest ask.
  while (i < args.length && (args[i] ?? '').startsWith('-')) {
    const arg = args[i] ?? '';
    if (arg === '--no-pager' || arg === '--no-optional-locks' || arg === '--literal-pathspecs') i += 1;
    else if (arg === '-C') i += 2;
    else return `git ${arg}`;
  }
  const sub = args[i];
  if (sub === undefined) return 'git with no subcommand';
  const check = Object.hasOwn(gitSub, sub) ? gitSub[sub] : undefined;
  if (check === undefined) return `git ${sub}`;
  const rest = args.slice(i + 1);
  if (rest.some((arg) => arg.startsWith('--output') || arg === '--ext-diff')) return 'git writes a file or runs an external diff';
  return check(rest);
};

/** The programs that only read, each with the check its arguments must pass. */
const READERS: Record<string, ArgsCheck> = {
  cd: anyArgs,
  pwd: anyArgs,
  ls: anyArgs,
  cat: anyArgs,
  head: anyArgs,
  tail,
  wc: anyArgs,
  sed,
  grep: anyArgs,
  egrep: anyArgs,
  fgrep: anyArgs,
  rg,
  find,
  git,
  jq,
  sort,
  uniq,
  cut: anyArgs,
  tr: anyArgs,
  nl: anyArgs,
  file,
  stat: anyArgs,
  du: anyArgs,
  basename: anyArgs,
  dirname: anyArgs,
  realpath: anyArgs,
  echo: anyArgs,
  printf,
  true: anyArgs,
  which: anyArgs,
};

/**
 * Why this shell command is not provably read-only, or null when it is: every
 * simple command in it is a reader from the list, its flags pass that reader's
 * check, and no word names a sensitive path.
 */
export function readOnlyRefusal(command: string): ReadOnlyRefusal | null {
  try {
    for (const words of simpleCommands(command)) {
      const [program, ...rest] = words;
      if (program === undefined) return 'an empty command';
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(program.text)) return 'an environment assignment';
      if (program.glob || program.text.includes('/')) return `the program ${program.text}`;
      const check = Object.hasOwn(READERS, program.text) ? READERS[program.text] : undefined;
      if (check === undefined) return `${program.text} is not a known reader`;
      const secret = rest.find(touchesSecret);
      if (secret !== undefined) return `a sensitive path: ${secret.text}`;
      const why = check(rest.map((word) => word.text));
      if (why !== null) return why;
    }
    return null;
  } catch (err) {
    if (err instanceof Refused) return err.message;
    return 'the command could not be read';
  }
}

/** Whether this shell command provably only reads (see {@link readOnlyRefusal}). */
export function isReadOnlyCommand(command: string): boolean {
  return readOnlyRefusal(command) === null;
}
