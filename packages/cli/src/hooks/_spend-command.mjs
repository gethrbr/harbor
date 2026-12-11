// Does this shell command spend pay-per-use model budget? Read at PreToolUse, on this
// machine only. The command, not the prompt, is where the money goes out.
//
// It spends when a program it runs launches an agent (`claude -p`, `codex exec`,
// `cursor-agent -p`); when an interpreter or curl names a model id, a model or
// judge flag, or a provider endpoint; when an executed heredoc or `-c`/`-e` body
// calls a model client; or when a script it runs does, up to 3 imports deep. It
// cannot spend with a fake, blank or unset key, a localhost provider URL,
// `env -i`, or `--estimate` / `--dry-run`.
//
// The command never leaves the machine. Not adversarial, like
// `_resolve-command.mjs`, and it fails open: any error is "does not spend".

import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize } from 'node:path';

import { resolve as resolveCommand } from './_resolve-command.mjs';

const INTERPRETERS = new Set(['node', 'tsx', 'ts-node', 'python', 'python3', 'deno', 'bun', 'uv', 'bash', 'sh', 'zsh']);
const SCRIPT_EXT = /\.(?:m?[jt]s|cjs|mts|py|sh)$/;
const MODEL = new RegExp(
  String.raw`(?<![\w-])(?:claude-(?:haiku|sonnet|opus|fable)-?\d[\w.-]*|gpt-\d[\w.-]*|gpt-4o[\w.-]*|o[134]-mini|gemini-\d[\w.-]*|text-embedding-\d[\w-]*)\b` +
    String.raw`|--(?:models?|judge|grader|grade)(?:[=\s]|$)`,
  'i',
);
const ENDPOINT = /api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com/i;
const FAKE_KEYS = /\b(?:OPENAI|ANTHROPIC)_API_KEY=(?:["']{2}|(?=[\s;&|]|$)|["']?(?:x|none|[\w-]*(?:fake|dummy|invalid|test)[\w-]*)\b)/i;
/** `env -i` starts the run with no provider key at all. */
const ENV_CLEAN = /(?:^|[\s;&|(])env\s+(?:-\S+\s+)*?-i\b/;
/**
 * A provider key unset by `env -u`, `--unset` or `unset`. The prefix is a lookbehind, so each
 * name is its own match: `unset OPENAI_API_KEY ANTHROPIC_API_KEY` unsets both, and a prefix
 * consumed by the first name would hide the second.
 */
const UNSET_KEY = /(?<=(?:-u\s+|--unset[=\s]+|unset\s+(?:\w+\s+)*))(OPENAI|ANTHROPIC)_API_KEY\b/g;
/** Flags that say the run only prices or plans itself, or runs without a model. */
const DRY_FLAGS = new Set(['--estimate', '--dry-run', '--dryrun', '--dry', '--plan-only', '--price-only', '--cost-only', '--free', '--no-llm', '--offline']);
/** A script that starts a server is not a run: what it spends, it spends per request. */
const SERVER = /\.listen\(\s*[\w.]*(?:port|PORT)|\bcreateServer\(|uvicorn\.run\(|app\.run\(/i;
/** A provider pointed at this machine (a recorded or fake model server) cannot spend either. */
const LOCAL_PROVIDER = /\b(?:OPENAI|ANTHROPIC)_BASE_URL=["']?https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0)\b/i;
const AGENT_FLAG = /^--agent(?:=(?:codex|claude|cursor))?$/;
const AGENT_NAMES = /^(?:codex|claude|cursor)\b/;

/** A client import written anywhere on a line (used on whole JS and shell files). */
const CLIENT_IMPORT_ANYWHERE = [
  String.raw`from ['"](?:openai|@anthropic-ai/sdk|@ai-sdk/[\w-]+|ai|@harbor/ai)['"]`,
  String.raw`require\(['"](?:openai|@anthropic-ai/sdk|@ai-sdk/[\w-]+|@harbor/ai)['"]\)`,
  String.raw`^\s*(?:import|from) (?:openai|anthropic|google\.generativeai)\b`,
];
/** A call to a model client, a provider endpoint, or a launched agent CLI. */
const CLIENT_CALL_PARTS = [
  String.raw`\b(?:generateText|generateObject|generateStructuredObject|streamText|embedMany|rerankCandidates)\s*\(`,
  String.raw`chat\.completions\.create|messages\.create\(|api\.openai\.com|api\.anthropic\.com`,
  String.raw`\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|execa|fork)\s*\(\s*['"\x60](?:claude|codex|cursor-agent)\b`,
  String.raw`\b(?:spawn|spawnSync|execFile|execFileSync|execa)\s*\(\s*\w*(?:[cC]laude|[cC]odex)\w*\s*,`,
  String.raw`subprocess\.(?:run|Popen|call|check_output|check_call)\(\s*\[\s*['"](?:claude|codex|cursor-agent)['"]`,
  // An argv list built first and run later: `args = ['claude', '-p', ...]; subprocess.run(args)`.
  String.raw`\[\s*['"\x60](?:claude|codex|cursor-agent)['"\x60]\s*,\s*['"\x60](?:-p|--print|exec)['"\x60]`,
  String.raw`['"\x60](?:claude|codex)['"\x60]\s*,\s*\[\s*['"\x60](?:-p|--print|exec)['"\x60]`,
];
const CLIENT_CALL = new RegExp(CLIENT_CALL_PARTS.join('|'), 'm');
/** Any sign of a model client in a whole JS or shell file. Exported for tests. */
export const CLIENT = new RegExp([...CLIENT_IMPORT_ANYWHERE, ...CLIENT_CALL_PARTS].join('|'), 'm');
const BLOCK_LITERAL = /"""[\s\S]*?"""|'''[\s\S]*?'''|`[^`]*`/g;
const CLIENT_MODULE = String.raw`(?:openai|@anthropic-ai/sdk|@ai-sdk/[\w-]+|ai|@harbor/ai)`;
/** An import of a client module as a STATEMENT: at the start of a line, not inside a string. */
const CLIENT_IMPORT = new RegExp(
  String.raw`^\s*(?:import\b[^\n]*?from\s*|import\s*|export\b[^\n]*?from\s*)['"]${CLIENT_MODULE}['"]` +
    String.raw`|^\s*(?:const|let|var)\b[^\n]*?=\s*(?:await\s+import|require)\(\s*['"]${CLIENT_MODULE}['"]\s*\)` +
    String.raw`|^\s*(?:import|from)\s+(?:openai|anthropic|google\.generativeai)\b`,
  'm',
);
// Relative or absolute: a scratch script imports a worktree's built package by its full path.
const REL_IMPORT = /(?:from\s+|require\(\s*|import\(\s*)['"](\.{0,2}\/[^'"]+)['"]/g;
/** A shell script line that launches an agent run (`claude -p "..."`, `codex exec ...`), not a comment. */
const SHELL_AGENT = /^[^#\n]*?(?:^|[\s;&|(])(?:(?:claude|cursor-agent)\s(?:[^\n#]*\s)?(?:-p|--print)(?=\s|$)|codex\s+exec\b)/m;
const LOCAL_SCRIPT = /([\w./-]+\.(?:m?[jt]s|cjs|mts|py|sh))\b/g;
const HEREDOC = /([^\n]*?)<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n\s*\2\b/g;
const QUOTED = /'[^']*'|"(?:[^"\\]|\\.)*"/g;
const ASSIGN = /(?:^|[\s;&|(])(?:export\s+)?([A-Za-z_]\w*)=([^\s;&|()'"`]+)/g;

const MAX_FILES = 60;
const MAX_BYTES = 400_000;

/** The filesystem as this module sees it; tests and the offline replay swap it. */
export const defaultIo = {
  readText(path) {
    try {
      if (!statSync(path).isFile()) return null;
      return readFileSync(path, 'utf8').slice(0, MAX_BYTES);
    } catch {
      return null;
    }
  },
};

/**
 * A client in code that is run (a heredoc, `-c`/`-e`, a Python file): an import STATEMENT of a
 * client module, or a client call. Block strings (triple quotes, template literals) are blanked
 * first, so an edit script whose payload is source text carrying `import OpenAI from 'openai'`
 * is not a client; one-line strings stay, because `subprocess.run(['claude', '-p'])` is in them.
 */
export function codeCallsClient(code) {
  const unblocked = code.replace(BLOCK_LITERAL, '""');
  return CLIENT_IMPORT.test(unblocked) || CLIENT_CALL.test(unblocked);
}

function resolveImport(base, rel, io) {
  const p = normalize(isAbsolute(rel) ? rel : join(base, rel));
  const cands = [p, `${p}.ts`, `${p}.mts`, `${p}.js`, `${p}.mjs`, `${p}.cjs`, join(p, 'index.ts')];
  if (p.endsWith('.js')) cands.push(`${p.slice(0, -3)}.ts`);
  for (const c of cands) {
    const text = io.readText(c);
    if (text !== null) return { path: c, text };
  }
  return null;
}

/**
 * A JS or shell file is read raw: pairing quotes or backticks across a real one misreads it (a
 * backtick inside a regex swallows the code after it, and in shell a backtick runs a command).
 * A Python file is read as code, because a Python edit script carries its payload in strings.
 */
function fileTextCallsClient(path, text) {
  if (path.endsWith('.py')) return codeCallsClient(text);
  return CLIENT.test(text) || (path.endsWith('.sh') && SHELL_AGENT.test(text));
}

/** true / false when the file was read, null when it could not be. */
function fileCallsClient(path, io, depth = 3, seen = new Set()) {
  const text = io.readText(path);
  if (text === null) return null;
  if (SERVER.test(text)) return false;
  const queue = [{ path, text, depth }];
  seen.add(path);
  while (queue.length) {
    const cur = queue.shift();
    if (fileTextCallsClient(cur.path, cur.text)) return true;
    if (cur.depth === 0) continue;
    const base = dirname(cur.path);
    const next = [...cur.text.matchAll(REL_IMPORT)].map((m) => m[1]);
    if (cur.path.endsWith('.sh')) next.push(...[...cur.text.matchAll(LOCAL_SCRIPT)].map((m) => m[1]));
    for (const rel of next) {
      if (seen.size >= MAX_FILES) return false;
      const hit = resolveImport(base, rel, io);
      if (!hit || seen.has(hit.path)) continue;
      seen.add(hit.path);
      queue.push({ ...hit, depth: cur.depth - 1 });
    }
  }
  return false;
}

/** `NAME=value` assignments in the line, in order, so `node $P/x.mjs` can be found. */
function assignments(outer) {
  const vars = { HOME: homedir() };
  for (const m of outer.matchAll(ASSIGN)) vars[m[1]] = expand(m[2], vars);
  return vars;
}

function expand(token, vars) {
  const out = token
    .replace(/^~(?=\/|$)/, homedir())
    .replace(/\$\{(\w+)\}|\$(\w+)/g, (all, a, b) => vars[a ?? b] ?? all);
  return out.includes('$') ? null : out;
}

const basenameOf = (token) => token.split('/').pop();
const isNode = (program) => program === 'node' || program === 'tsx' || program === 'ts-node' || program === 'bun' || program === 'deno';
const isPython = (program) => /^python3?(?:\.\d+)?$/.test(program);

/** Flags that hand the interpreter code on the line instead of a file. */
function codeFlags(program) {
  if (isNode(program)) return ['-e', '--eval', '-p', '--print'];
  if (isPython(program)) return ['-c'];
  if (program === 'bash' || program === 'sh' || program === 'zsh') return ['-c'];
  return [];
}

/**
 * The script a call runs, as typed: the first argument that is not a flag. `-` is stdin
 * (a heredoc, read separately), `node --check` only parses, `python -m` runs a module.
 */
function scriptArg(program, argv) {
  let i = 0;
  if (program === 'uv' && argv[0] === 'run') i = 1;
  const code = codeFlags(program);
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-' || code.includes(a)) return null;
    if (isNode(program) && (a === '--check' || a === '-c')) return null;
    if (isPython(program) && a === '-m') return null;
    if (a === '-r' || a === '--require' || a === '--import' || a === '--loader') { i++; continue; }
    if (a.startsWith('-')) continue;
    return SCRIPT_EXT.test(a) ? a : null;
  }
  return null;
}

function inlineCode(program, argv) {
  const code = codeFlags(program);
  const at = argv.findIndex((a) => code.includes(a));
  return at >= 0 ? argv[at + 1] ?? null : null;
}

function agentRun(program, argv) {
  if (argv.some((a) => a === '--help' || a === '-h' || a === '--version' || a === '-v')) return false;
  if (program === 'claude' || program === 'cursor-agent') return argv.includes('-p') || argv.includes('--print');
  if (program === 'codex') return argv[0] === 'exec' || argv[0] === 'e';
  return false;
}

/** The directory a package-script hop runs in, from the resolver's `via` trail. */
function hopDir(via) {
  const m = /\(([^()]+package\.json)\)/.exec(via);
  return m ? dirname(m[1]) : null;
}

function scanHeredocs(cmd) {
  const executed = [];
  const written = new Map();
  const outer = cmd.replace(HEREDOC, (_all, head, _tag, body) => {
    const w = /(?:cat|tee)\s+>?\s*([\w./~$-]+)/.exec(head);
    if (w) written.set(w[1].split('/').pop(), body);
    // An interpreter followed only by flags reads the heredoc. Flags are split on spaces
    // alone: `-\S*` repeated with nothing between them let `tsx-----...` split many ways,
    // exponential on a long head that then failed.
    else if (/(?:python3?|node|tsx|deno|bun)\b[^|;&]*(?:\s-\s*(?:<<|$)|\s-\s)/.test(`${head} <<`) || /(?:python3?|node|tsx)\s*(?:-\S*(?:\s+-\S*)*)?\s*$/.test(head.trim())) executed.push(body);
    return `${head} `;
  });
  return { outer, executed, written };
}

/** The line runs with no usable provider key, or with the provider on this machine. */
function noProvider(cmd) {
  if (FAKE_KEYS.test(cmd) || LOCAL_PROVIDER.test(cmd) || ENV_CLEAN.test(cmd)) return true;
  return new Set([...cmd.matchAll(UNSET_KEY)].map((m) => m[1].toUpperCase())).size >= 2;
}

/**
 * Why `cmd`, run from `cwd`, spends pay-per-use model budget, as a short local reason
 * (`agent-run:codex`, `model:gpt-5-mini`, `endpoint:api.openai.com`, `file:judge.py`), or null.
 */
export function spendReason(cmd, cwd, io = defaultIo) {
  try {
    if (typeof cmd !== 'string' || cmd === '' || noProvider(cmd)) return null;
    const { outer, executed, written } = scanHeredocs(cmd);
    const lineText = outer.replace(QUOTED, "''");
    const vars = assignments(lineText);
    const calls = resolveCommand(cmd, cwd);
    let cur = cwd;
    let runs = false;
    let live = false;
    const pending = [];

    for (const { program, rawProgram, argv, via } of calls) {
      if (program === 'cd' && via === 'direct') {
        const target = argv.find((a) => !a.startsWith('-'));
        const dir = target ? expand(target, vars) : null;
        if (dir) cur = isAbsolute(dir) ? dir : join(cur, dir);
        continue;
      }
      if (agentRun(program, argv)) return `agent-run:${program}`;
      // A script run by its path (`./run.sh`, `$N/run.sh`) is read like one handed to an interpreter.
      if (via === 'direct' && SCRIPT_EXT.test(program) && typeof rawProgram === 'string' && rawProgram.includes('/')) {
        runs = true;
        live = true;
        pending.push({ rel: rawProgram, base: cur });
        continue;
      }
      const isInterp = INTERPRETERS.has(program) || /^python3(?:\.\d+)?$/.test(program);
      if (!isInterp && program !== 'curl' && program !== 'npm' && program !== 'npx' && program !== 'pnpm' && program !== 'yarn') continue;
      runs = true;
      if (argv.some((a, i) => AGENT_FLAG.test(a) && (a.includes('=') || AGENT_NAMES.test(argv[i + 1] ?? '')))) return 'agent-flag';
      if (!isInterp) continue;
      if (argv.some((a) => DRY_FLAGS.has(a.split('=')[0]))) continue;
      live = true;
      const code = inlineCode(program, argv);
      if (code && codeCallsClient(code)) return 'inline-client';
      const base = hopDir(via) ?? cur;
      const rel = scriptArg(program, argv);
      if (rel) pending.push({ rel, base });
      // A runner handed a command (`node env-run.mjs backend npx tsx scripts/x-eval.ts`) runs it too.
      argv.forEach((a, i) => {
        const inner = basenameOf(a);
        if (i === 0 || !(INTERPRETERS.has(inner) || isPython(inner))) return;
        const nested = scriptArg(inner, argv.slice(i + 1));
        if (nested) pending.push({ rel: nested, base });
      });
    }
    if (!runs || (!live && calls.some((c) => c.argv.some((a) => DRY_FLAGS.has(a.split('=')[0]))))) return null;
    const model = MODEL.exec(lineText);
    if (model) return `model:${model[0].trim().slice(0, 50)}`;
    const host = ENDPOINT.exec(lineText);
    if (host) return `endpoint:${host[0].toLowerCase()}`;
    if (executed.some(codeCallsClient)) return 'inline-client';

    for (const p of pending) {
      const file = p.rel.split('/').pop();
      if (written.has(file)) {
        if (codeCallsClient(written.get(file))) return `written-then-run:${file}`;
        continue;
      }
      const typed = expand(p.rel, vars);
      if (typed && fileCallsClient(isAbsolute(typed) ? typed : join(p.base, typed), io) === true) return `file:${file}`;
    }
    return null;
  } catch {
    return null;
  }
}
