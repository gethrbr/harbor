// Rules that forbid a command, and the past runs of that command.
//
// Only a rule that literally forbids a command counts: an imperative sentence
// whose forbid word ("never", "don't", "do not", "avoid", or "no" right before a
// backticked command) opens it, or opens a clause after a comma in a sentence
// that is itself an order ("Use pnpm, never npm"), or after a dash. Then, after
// at most "ever"/"again", a verb like "run" or "use" and a word like "a bare",
// comes the command, in backticks or as plain words starting with a known
// program. A heading is read as a sentence of its own. A fact ("`npx tsc` skips
// the tests"), a link's title, a past event ("we never ran it") and a mention
// ("restore with `cp`") forbid nothing.
//
// The forbidden command becomes a matcher built the way the guardrail hook
// builds one (`resolveCommand`, then `matcherFor`), and it must hold the whole
// command: the program, its subcommand, every flag and every operand the rule
// names (`pkill -f worker` matches only a `pkill -f` of `worker`). A rule whose
// command the matcher cannot hold whole is dropped. A bare program counts only
// when the rule names nothing more and the program is a tool someone picks over
// another (`npm` in "use pnpm, never npm", `javac` in "never `javac`, use Maven"),
// or it is `sudo` (any command run through it) or `npx` with the runner to use
// instead named in the same file (any command run through npx). A "bare" command
// ("never bare `bun test`") counts only a run with nothing after it. Each past
// command is split into its segments (`&&`, `;`, `||`, `|`) and each segment is
// matched on its own, so
// `cd repo && git status` never matches a rule about `git clean`.
//
// A rule counts only the runs it could have stopped: runs by an agent that
// loads it, in its repo (or a worktree of it, by the git common dir) for a
// repo's rule, in its own Claude project for a Claude memory note, anywhere for
// a machine-wide rule.

import { basename, posix, relative, sep } from 'node:path';

import { guardrail, resolveCommand, type MachineRule, type ResolvedCall } from '../guardrail-rules.js';
import { matcherFor, maskCommand, type DeniedMatcher } from '../repo-facts.js';
import type { TranscriptRoots } from '../transcripts.js';
import type { CommandEvidence, KnowledgeItem, KnowledgeRepo } from './contract.js';
import { claudeProjectSlug, gitTopLevel, mainRepoOf, repoOfCwd } from './discover.js';
import { commandHistory, runnerOf, segmentText, type CommandHistory, type CommandRun, type Runner, type RunSegment } from './history.js';
import { RULE_PROGRAMS } from './programs.js';
import { closesFence, fenceOpener } from './split.js';
import { repoTree } from './tree.js';

/**
 * Programs a rule may forbid outright, with no subcommand: one tool picked over
 * another, so the rule names the other too ("use pnpm, never npm").
 */
const WHOLE_PROGRAMS: ReadonlyMap<string, readonly string[]> = new Map([
  ['npm', ['pnpm', 'yarn', 'bun']],
  ['pnpm', ['npm', 'yarn', 'bun']],
  ['yarn', ['npm', 'pnpm', 'bun']],
  ['bun', ['npm', 'pnpm', 'yarn', 'node']],
  ['npx', ['pnpm', 'bunx', 'yarn']],
  ['bunx', ['npx', 'pnpm']],
  ['pip', ['uv', 'poetry', 'pipenv']],
  ['pip3', ['uv', 'poetry', 'pipenv']],
  ['pipenv', ['uv', 'poetry', 'pip']],
  ['poetry', ['uv', 'pip', 'pipenv']],
  ['jest', ['vitest', 'mocha']],
  ['vitest', ['jest', 'mocha']],
  ['eslint', ['biome', 'oxlint']],
  ['prettier', ['biome', 'dprint']],
  ['docker-compose', ['docker']],
  ['javac', ['maven', 'mvn', 'gradle']],
  ['java', ['maven', 'mvn', 'gradle']],
]);

/** What a forbidden wrapper matches: the runner or the `sudo` a run goes through, whatever its program. */
interface Wrapper {
  readonly runner: Runner | null;
  readonly sudo: boolean;
  /** The tools the file must name as the one to use instead; `null` when the ban needs none. */
  readonly instead: readonly string[] | null;
}

/**
 * Words a rule may forbid with nothing after them that the resolver drops before the
 * program, so a run is matched by what it went through: `sudo` always, `npx` only when
 * the file names the runner to use instead.
 */
const WRAPPERS: ReadonlyMap<string, Wrapper> = new Map([
  ['sudo', { runner: null, sudo: true, instead: null }],
  ['npx', { runner: 'npm', sudo: false, instead: ['pnpm', 'bunx', 'yarn', 'npm run'] }],
]);

/**
 * Words that may stand between the forbid word and a command in backticks: "never a
 * manual `x`", "never bare `bun test`". Each is captured, so a reader can tell it was there.
 */
const ADJECTIVES = '(bare|plain|raw|manual|direct|naked|standalone)';
const MODIFIER = `(\\s+(?:a|an))?(?:\\s+${ADJECTIVES})?`;
/** "Bare `bun test`" bans the command with nothing after it, not `bun test src/a.test.ts`. */
const EXACT = /^(?:bare|plain|raw|naked|standalone)$/i;

/** Programs that are also English words: as plain words ("must not go out") they are not a command. */
const ENGLISH_PROGRAMS = new Set(['go', 'make', 'kill', 'fly', 'bundle', 'gem', 'helm', 'rake']);

/**
 * A clause that opens with a forbid word, then at most "ever"/"again", one verb and a
 * modifier ("a manual"), up to where the command starts.
 */
const FORBID = new RegExp(
  `^(never|don[’']?t|do not|avoid|no)\\b(?:\\s+(?:ever|again))?(?:\\s+(?:run|use|call|execute|type|invoke))?${MODIFIER}\\s*`,
  'i'
);
/** Verbs an order opens with, so a later ", never `x`" in the same sentence is part of the order. */
const ORDERS = new Set([
  'use', 'run', 'prefer', 'call', 'commit', 'stage', 'keep', 'edit', 'check', 'write', 'install', 'compare', 'read',
  'build', 'add', 'set', 'push', 'start', 'stop', 'test', 'merge', 'open', 'pass', 'pin', 'name', 'restart', 'kill',
  'delete', 'remove', 'deploy', 'publish', 'update', 'upgrade', 'always', 'only', 'ask',
]);
/**
 * Words that open a sentence with the job or moment its ban holds for: "To decide
 * which files are mine, ... never `git ls-tree`", "When the tree is shared, never
 * ...". Harbor cannot tell what a past run was for, so such a ban counts no runs:
 * offering to block the command everywhere would be the wrong fix.
 */
const CONDITION_OPENERS = new Set(['to', 'when', 'whenever', 'if', 'before', 'after', 'while', 'unless', 'once', 'during']);
/**
 * Words right after a forbidden command that limit the ban to a purpose or a way of
 * doing it ("just to make it pass", "as a pre-PR gate", "blindly"). Harbor cannot tell
 * those apart in a past run, as with `CONDITION_OPENERS`. "Unless the user asks",
 * "during development" and "while it runs" stay rules: an agent's run is usually one.
 */
const CONDITION_AFTER =
  /^\s*(?:just|only|merely|simply|blindly|as\s+an?|to\s+(?:make|get|fix|silence|quiet|pass|check|see|verify|speed))\b/i;
/** "Why:", "Rule:": a short label before the sentence, not part of it. */
const LABEL = /^[A-Za-z][\w ]{0,30}:\s+/;
const CODE_SPAN_HERE = /^`([^`\n]+)`/;
/**
 * "`git clean` (or `git clean -x`)", "`npm i`, `npm install`", "`javac` to build or
 * `java` to run", "or a manual `x`": more spans in the same list.
 */
const MORE_SPANS = new RegExp(
  `^(?:\\s+to\\s+[a-z]{1,20})?\\s*(?:\\(\\s*)?(?:,\\s*(?:or\\s+)?|or\\s+|nor\\s+|\\/\\s*)(?:(?:a|an)\\s+)?(?:${ADJECTIVES}\\s+)?(?=\`)`,
  'i'
);
/** A runner and one package script ("pnpm test:all"); a bare script later in its list ("`test:e2e`") runs through it too. */
const SCRIPT_RUN = /^((?:npm|pnpm|yarn|bun) (?:run )?)[\w-]+(?::[\w-]+)+$/;
const BARE_SCRIPT = /^[\w-]+(?::[\w-]+)+$/;
const BARE_TOKEN = /^[\w@./:=+-]+$/;
const STOP_WORDS = new Set([
  'in', 'on', 'at', 'for', 'to', 'from', 'with', 'without', 'when', 'unless', 'because', 'before', 'after',
  'inside', 'outside', 'or', 'and', 'if', 'here', 'there', 'this', 'that', 'it', 'again', 'directly',
  'yourself', 'manually', 'locally', 'by', 'as', 'while', 'the', 'a', 'an', 'anymore', 'ever',
]);

/** `word` without the punctuation it ends with. A loop, not a `[...]+$` pattern, which is quadratic on a long run of it. */
function withoutTrailing(word: string, marks: string): string {
  let end = word.length;
  while (end > 0 && marks.includes(word[end - 1] ?? '')) end -= 1;
  return word.slice(0, end);
}

/** The plain words after a forbid word, as a command, when they start with a known program. */
function bareCommand(rest: string): string | null {
  const kept: string[] = [];
  for (const raw of rest.split(/\s+/)) {
    // "[Never git clean](note.md)": a link's text ends at its `]`.
    const word = withoutTrailing(raw.split(/[[\]()]/)[0] ?? '', '.,;:!?"\'*');
    if (word === '' || !BARE_TOKEN.test(word) || STOP_WORDS.has(word.toLowerCase())) break;
    kept.push(word);
    if (word !== raw) break;
  }
  const program = kept[0] ?? '';
  return RULE_PROGRAMS.has(program) && !ENGLISH_PROGRAMS.has(program) ? kept.join(' ') : null;
}

/** Quoted speech ("he said: no. pnpm here, never npm") is a quote, not a rule: blanked out, backticks kept. */
function withoutQuotes(text: string): string {
  return text.replace(/"[^"`\n]*"|\u201c[^\u201d`\n]*\u201d/g, (quote) => ' '.repeat(quote.length));
}

/** A sentence twice: as read for forbids (quotes and link titles blanked), and as written, for the person. */
interface Sentence {
  readonly read: string;
  readonly shown: string;
}

/** Both strings cut at the same places; `read` only ever blanks characters, so the two line up. */
function cut(sentence: Sentence, from: number, to: number = sentence.read.length): Sentence {
  return { read: sentence.read.slice(from, to), shown: sentence.shown.slice(from, to) };
}

function trimmed(sentence: Sentence): Sentence {
  const start = sentence.read.length - sentence.read.trimStart().length;
  return cut(sentence, start, sentence.read.trimEnd().length);
}

/**
 * The sentences of a rules text a forbid may sit in: headings, tables and code
 * dropped, wrapped lines joined, bullets and bold unwrapped, quoted speech and a
 * markdown link's title (it names another note) blanked for reading, kept for showing.
 */
function sentencesOf(text: string): Sentence[] {
  const out: Sentence[] = [];
  for (const whole of blocksOf(text)) {
    // Capped before any pattern runs, and every pattern below is bounded, so a huge or
    // hostile rules file costs linear time.
    const block = whole.slice(0, MAX_BLOCK_CHARS);
    const bullet = /^\s*(?:>\s*)?(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?/.exec(block)?.[0].length ?? 0;
    let line: Sentence = cut({ read: withoutQuotes(block), shown: block }, bullet);
    line = { read: line.read.replace(/\[[^\]\n]{0,300}\]\([^)\n]{0,300}\)/g, (link) => ' '.repeat(link.length)), shown: line.shown };
    // Bold markers go from both, at the places they sit in the shown line.
    const marks = [...line.shown.matchAll(/\*\*|__/g)].map((m) => m.index ?? 0).reverse();
    for (const at of marks) line = { read: line.read.slice(0, at) + line.read.slice(at + 2), shown: line.shown.slice(0, at) + line.shown.slice(at + 2) };
    line = trimmed(line);
    // A period inside a code span (`a. b`) or in "e.g." does not end a sentence.
    const outsideCode = line.read.replace(/`[^`]{0,500}`/g, (span) => 'x'.repeat(span.length));
    const ends = [...outsideCode.matchAll(/(?<!\b(?:e\.g|i\.e|etc|vs))(?<=[.!?])\s+/g)].map(
      (m) => [m.index ?? 0, (m.index ?? 0) + m[0].length] as const
    );
    let from = 0;
    for (const [end, next] of [...ends, [line.read.length, line.read.length] as const]) {
      const sentence = cut(line, from, Math.min(end, from + MAX_SENTENCE_CHARS));
      from = next;
      const label = LABEL.exec(sentence.read)?.[0].length ?? 0;
      const bare = trimmed(cut(sentence, label));
      if (bare.read !== '') out.push(bare);
    }
  }
  return out;
}

/** The most of one paragraph or list item read for forbids. */
const MAX_BLOCK_CHARS = 4000;
/** The most of one sentence any forbid pattern runs on. */
export const MAX_SENTENCE_CHARS = 500;

/** An ATX heading's text without its `#`s, or `null` for a line that is not one. Split by hand: linear on any line. */
function headingOf(raw: string): string | null {
  const line = raw.trim();
  let level = 0;
  while (level < line.length && line[level] === '#') level += 1;
  if (level === 0 || level > 6 || !/\s/.test(line[level] ?? '')) return null;
  let end = line.length;
  while (end > level && line[end - 1] === '#') end -= 1;
  const text = (end < line.length && /\s/.test(line[end - 1] ?? '') ? line.slice(level, end) : line.slice(level)).trim();
  return text === '' ? null : text;
}

/**
 * A rules text as paragraphs, list items and headings, each on one line: a wrapped line
 * joins the one before it. Tables and fenced code are left out.
 */
function blocksOf(text: string): string[] {
  const blocks: string[] = [];
  let open: string[] = [];
  let fence: string | null = null;
  const close = (): void => {
    if (open.length > 0) blocks.push(open.join(' '));
    open = [];
  };
  const lines = text.split('\n');
  // Frontmatter: each `key: value` line is its own block ("description: Never ...").
  let at = 0;
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
    if (end > 0) {
      for (const line of lines.slice(1, end)) if (line.trim() !== '') blocks.push(line.trim());
      at = end + 1;
    }
  }
  for (const raw of lines.slice(at)) {
    if (fence !== null) {
      if (closesFence(raw, fence)) fence = null;
      continue;
    }
    const opener = fenceOpener(raw);
    if (opener !== null) {
      close();
      fence = opener;
      continue;
    }
    if (raw.trim() === '' || /^\s{0,3}#/.test(raw) || /^\s*\|/.test(raw) || /^\s*(?:-{3,}|\*{3,})\s*$/.test(raw)) {
      close();
      // A heading is a block of its own: "### `npm ci` first, never `npx <tool>`" is a rule too.
      const heading = headingOf(raw);
      if (heading !== null) blocks.push(heading);
      continue;
    }
    if (/^\s*(?:>\s*)?(?:[-*+]|\d{1,3}[.)])\s+/.test(raw)) close();
    open.push(raw.trim());
  }
  close();
  return blocks;
}

/** Where a forbid may open in a sentence. */
interface Clause {
  readonly text: string;
  /**
   * It opens after a dash. A dash also sets off an aside in a fact ("records sizes — never gh
   * response bodies"), so such a clause forbids only a command in backticks.
   */
  readonly afterDash: boolean;
}

/**
 * Where a clause may open in a sentence: its start; after a comma, semicolon, colon or
 * spaced dash ("Tests run on vitest, never jest", "`npm ci` first — never `npx`"); and
 * after "and"/"but" only when the sentence is an order ("Build from the lockfile and
 * never `docker system prune`"), so a past event ("we ran it and never checked") is not
 * read as a rule.
 */
function clauseStarts(sentence: string): Clause[] {
  const starts: Clause[] = [{ text: sentence, afterDash: false }];
  const first = (sentence.split(/\s+/)[0] ?? '').toLowerCase().replace(/[^a-z']/g, '');
  const order = ORDERS.has(first) || FORBID.exec(sentence) !== null;
  for (const match of sentence.matchAll(order ? /(?:[,;:]|\s[—–-]|\s(?:and|but))\s+/g : /(?:[,;:]|\s[—–-])\s+/g)) {
    starts.push({ text: sentence.slice((match.index ?? 0) + match[0].length), afterDash: /[—–-]/.test(match[0]) });
  }
  return starts;
}

/** One forbidden command, with the sentence that forbids it as written. */
export interface Forbid {
  readonly command: string;
  readonly sentence: string;
  /** "Never bare `bun test`": only the command with nothing after it is banned. Absent when not. */
  readonly exact?: true;
}

/** The commands one rule forbids, in the order they appear. */
export function forbiddenCommands(text: string): string[] {
  return forbids(text).map((forbid) => forbid.command);
}

/** Every command a rules text forbids, each with its sentence, in order. */
export function forbids(text: string): Forbid[] {
  const found: Forbid[] = [];
  for (const sentence of sentencesOf(text)) {
    const opener = (sentence.read.trimStart().split(/\s+/)[0] ?? '').toLowerCase();
    if (CONDITION_OPENERS.has(opener)) continue;
    const add = (command: string, exact: boolean): void => {
      const trimmedCommand = command.trim();
      if (trimmedCommand !== '' && !found.some((forbid) => forbid.command === trimmedCommand)) {
        found.push({ command: trimmedCommand, sentence: sentence.shown, ...(exact ? { exact: true as const } : {}) });
      }
    };
    for (const [index, clause] of clauseStarts(sentence.read).entries()) {
      const forbid = FORBID.exec(clause.text);
      if (forbid === null) continue;
      let rest = clause.text.slice(forbid[0].length);
      let span = CODE_SPAN_HERE.exec(rest);
      if (span === null) {
        // "no" forbids only a quoted command that opens the sentence: "No `git push --force`."
        if ((forbid[1] ?? '').toLowerCase() === 'no' || clause.afterDash) continue;
        // "never a git branch" names a thing, not a command: a modifier comes only before backticks.
        if (forbid[2] !== undefined || forbid[3] !== undefined) continue;
        const bare = bareCommand(rest);
        if (bare !== null) add(bare, false);
        continue;
      }
      if ((forbid[1] ?? '').toLowerCase() === 'no' && index > 0) continue;
      // "Never `pnpm test:all`, `test:parallel`": a bare script after the first runs through its runner.
      const runner = SCRIPT_RUN.exec(span[1] ?? '')?.[1] ?? null;
      // "bare" holds for the rest of the list too: "never bare `tsc`, `npx tsc`".
      let exact = EXACT.test(forbid[3] ?? '');
      const listStart = found.length;
      while (span !== null) {
        const command = span[1] ?? '';
        rest = rest.slice(span[0].length);
        // "it never `git branch -D`s a ref": a span with a word ending glued on is a verb in a description.
        if (/^[A-Za-z]/.test(rest)) break;
        add(runner !== null && BARE_SCRIPT.test(command) ? `${runner}${command}` : command, exact);
        const more = MORE_SPANS.exec(rest);
        if (more === null) break;
        exact ||= EXACT.test(more[1] ?? '');
        rest = rest.slice(more[0].length);
        span = CODE_SPAN_HERE.exec(rest);
      }
      // "Never run `yarn db:migrate` just to quiet the generator": banned only for one purpose.
      if (CONDITION_AFTER.test(rest)) found.splice(listStart);
    }
  }
  return found;
}

/** Programs that only move around or print, never a thing a rule forbids. */
const NEVER_FORBIDDEN = new Set(['cd', 'pushd', 'popd', 'pwd', 'echo', 'printf', 'ls', 'cat', 'true', 'export']);

/**
 * Git subcommands that only read. A rule that names one bare ("don't trust `git status`
 * alone") is rarely an order never to run it, and agents run them all day; it counts
 * only when it names the flags it is about (`git diff --cached`).
 */
const READ_ONLY_GIT: ReadonlySet<string> = new Set([
  'log', 'status', 'diff', 'show', 'ls-tree', 'ls-files', 'blame', 'grep', 'rev-parse', 'shortlog', 'describe', 'cat-file', 'reflog',
]);

/**
 * The matcher for one forbidden command, or `null` when it is not specific enough:
 * a program the rule names more after (`git clean`, `rm -rf`) needs that more in the
 * matcher, and a program named alone must be one a person picks over another.
 */
export function forbiddenPattern(command: string, ruleText: string = command): DeniedMatcher | null {
  const call = ruleCallOf(command);
  if (call === null) return null;
  const program = basename(call.program);
  if (!RULE_PROGRAMS.has(program) || NEVER_FORBIDDEN.has(program)) return null;
  const matcher = ruleMatcher(call);
  if (matcher === null || !holdsWhole(matcher, call)) return null;
  if (program === 'git' && READ_ONLY_GIT.has(matcher.argv?.[0] ?? '') && (matcher.flags?.length ?? 0) === 0) return null;
  const words = command.trim().split(/\s+/);
  const at = words.findIndex((word) => basename(word) === program);
  const after = at < 0 ? [] : words.slice(at + 1);
  if (after.length > 0) return (matcher.argv?.length ?? 0) > 0 || (matcher.flags?.length ?? 0) > 0 ? matcher : null;
  // `npx tsc`: the runner was the program typed, `tsc` is what the rule is about.
  if (at > 0) return matcher;
  const others = WHOLE_PROGRAMS.get(program);
  if (others === undefined) return null;
  return names(ruleText, others) ? matcher : null;
}

/** Whether a text names any of these tools, as whole words. */
function names(text: string, tools: readonly string[]): boolean {
  return tools.some((tool) => new RegExp(`(?<![\\w-])${tool}(?![\\w-])`, 'i').test(text));
}

/** A command without the `<file>`-style placeholders a rule writes for "any": `npx <tool>` is `npx`. */
function withoutPlaceholders(command: string): string {
  return command
    .split(/\s+/)
    .filter((word) => !/^<[^<>]+>$/.test(word))
    .join(' ')
    .trim();
}

/**
 * The one call a rule's command names. `cd x && git clean` names two things and is
 * not a rule's command; `pnpm exec tsc` resolves to the launcher and `tsc`, and is `tsc`;
 * `pnpm test:all` is the runner running a script, which is what a run of it resolves to.
 */
function ruleCall(calls: readonly ResolvedCall[], command: string): ResolvedCall | null {
  if (calls.length === 1) return calls[0] ?? null;
  const [first, last] = calls;
  if (calls.length === 2 && first?.via === 'unresolved-script') return first;
  if (calls.length === 2 && last !== undefined && last.via !== 'direct' && runnerOf(last, command) !== null) return last;
  return null;
}

function ruleCallOf(command: string): ResolvedCall | null {
  try {
    return ruleCall(resolveCommand(command, sep), command);
  } catch {
    return null;
  }
}

/** `matcherFor`, keeping a last `.` operand (`git add .`) that its word pattern leaves out. */
function ruleMatcher(call: ResolvedCall): DeniedMatcher | null {
  const last = call.argv.length - 1;
  if (last < 0 || call.argv[last] !== '.') return matcherFor(call);
  const matcher = matcherFor({ ...call, argv: call.argv.slice(0, last) });
  return matcher === null ? null : { ...matcher, argv: [...(matcher.argv ?? []), '.'] };
}

/** One forbidden command's matcher, with what else a run must share with the rule. */
export interface ForbiddenPattern extends Forbid {
  /** `null` for a forbidden wrapper (`sudo`, `npx`): a run of any program through it counts. */
  readonly matcher: DeniedMatcher | null;
  /** The runner the rule names (`npx tsc` has `npm`); a run must go through it too. `null` for none. */
  readonly runner: Runner | null;
  /** The rule names `sudo` (`sudo npm install`, or `sudo` alone); a run must go through it too. */
  readonly sudo: boolean;
  /** The folders or packages the sentence limits the rule to ("for cli and ai, never ..."); empty for none. */
  readonly folders: readonly string[];
}

/**
 * The matchers for every command one rule's text forbids. `context` is the whole file the
 * rule sits in, where it may name the tool to use instead ("use pnpm" two lines up).
 */
export function forbiddenPatterns(text: string, context: string = text): ForbiddenPattern[] {
  return forbids(text).flatMap((forbid): ForbiddenPattern[] => {
    const folders = forbidFolders(forbid.sentence);
    const wrapper = WRAPPERS.get(withoutPlaceholders(forbid.command));
    if (wrapper !== undefined) {
      if (wrapper.instead !== null && !names(context, wrapper.instead)) return [];
      return [{ ...forbid, matcher: null, runner: wrapper.runner, sudo: wrapper.sudo, folders }];
    }
    const sudo = /^sudo\s/.test(forbid.command);
    const matcher = forbiddenPattern(forbid.command, context);
    if (matcher === null) return [];
    const call = ruleCallOf(forbid.command);
    const runner = call === null ? null : runnerOf(call, forbid.command);
    return [{ ...forbid, matcher, runner, sudo, folders }];
  });
}

/** Verbs a plain order to run a command opens with: "Run TypeScript check: `npx tsc --noEmit`". */
const ASK_VERBS = new Set(['run', 'use', 'call', 'execute', 'invoke']);
/** Words that make an order something other than a plain "run this": a ban, or a condition on it. */
const NOT_A_PLAIN_ASK = /\b(?:never|don[’']?t|do not|avoid|no|not|only|unless|if|when|sparingly|instead)\b/i;

/** A command one rule asks an agent to run, with the matcher for its runs. */
export interface AskedCommand {
  readonly command: string;
  readonly matcher: DeniedMatcher;
  readonly runner: Runner | null;
}

/**
 * The commands a rules text plainly orders run: a paragraph or list item that opens with
 * "run" or "use" and holds no ban or condition, each command in backticks. An agent that
 * runs one is following that rule, so the same run does not break another rule that bans
 * it: the two rules disagree, and that is not the agent's doing.
 */
export function askedCommands(text: string): AskedCommand[] {
  const out: AskedCommand[] = [];
  for (const block of blocksOf(text)) {
    const line = block
      .slice(0, MAX_BLOCK_CHARS)
      .replace(/^\s*(?:>\s*)?(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?/, '')
      .replace(/\*\*|__/g, '');
    const first = (line.trimStart().split(/\s+/)[0] ?? '').toLowerCase().replace(/[^a-z]/g, '');
    if (!ASK_VERBS.has(first) || NOT_A_PLAIN_ASK.test(line.replace(/`[^`]*`/g, ''))) continue;
    for (const span of line.matchAll(/`([^`\n]+)`/g)) {
      const command = (span[1] ?? '').trim();
      const matcher = forbiddenPattern(command);
      if (matcher === null || out.some((ask) => ask.command === command)) continue;
      const call = ruleCallOf(command);
      out.push({ command, matcher, runner: call === null ? null : runnerOf(call, command) });
    }
  }
  return out;
}

/** Words that open a "for ..." clause but name no folder. */
const NOT_FOLDERS = new Set(['the', 'a', 'an', 'all', 'any', 'every', 'this', 'that', 'it', 'now', 'example', 'instance', 'speed', 'safety']);

/** The words a folder name may carry around it: "the cli package", "`packages/ai`". */
function folderName(raw: string): string | null {
  const name = raw
    .trim()
    .replace(/^the\s+/i, '')
    .replace(/\s(?:packages?|folders?|director(?:y|ies)|apps?|workspaces?|repos?)$/i, '')
    .trim()
    .replace(/^`|`$/g, '');
  const bare = withoutTrailing(name, '.,;:!?')
    .replace(/\/$/, '');
  return /^[\w@.][\w@./-]*$/.test(bare) && !NOT_FOLDERS.has(bare.toLowerCase()) ? bare : null;
}

/** The forbid words a place clause comes right before. */
const PLACE_FORBID = /\b(?:never|don[’']?t|do not|avoid)\b/i;
/** The words that open a place clause. */
const PLACE_OPENER = /\b(?:for|in|inside|within|under)\s{1,20}/gi;
/** How far before the forbid word a place clause may open, and how long its list may be. */
const PLACE_WINDOW = 300;
const PLACE_LIST = 200;

/**
 * "For api, web and docs, never ...", or the same clause later in the sentence
 * ("... for cli and ai, never ..."): the list after the last "for" or "in" before the
 * forbid word, with no `.;:()` between. Found by index in at most `PLACE_WINDOW`
 * characters before the forbid word, so it is linear in the sentence.
 */
function leadingPlaces(sentence: string): string | null {
  const forbid = PLACE_FORBID.exec(sentence);
  if (forbid === null) return null;
  const start = Math.max(0, forbid.index - PLACE_WINDOW);
  const window = sentence.slice(start, forbid.index);
  // The clause ends in white space right before the forbid word.
  if (window.length === window.trimEnd().length) return null;
  let list: string | null = null;
  for (const opener of window.matchAll(PLACE_OPENER)) {
    let rest = window.slice((opener.index ?? 0) + opener[0].length).trimEnd();
    if (rest.endsWith(',')) rest = rest.slice(0, -1);
    if (rest !== '' && rest.length <= PLACE_LIST && !/[.;:()]/.test(rest)) list = rest;
  }
  return list;
}

/** "... in packages/cli": a place after the command, written as a path. */
const TRAILING_PLACE = /\b(?:in|inside|within|under)\s+`?([\w@.-]+\/[\w@./-]*)`?/gi;

/**
 * The folders or packages a forbid sentence names as where it applies: a
 * "for X, Y and Z," or "in X," right before the forbid word, and any "in a/b" path.
 * Names only; whether they are real folders is checked against the repo a run is in.
 */
export function forbidFolders(whole: string): string[] {
  const sentence = whole.slice(0, MAX_SENTENCE_CHARS);
  const out: string[] = [];
  const leading = leadingPlaces(sentence);
  if (leading !== null) {
    for (const part of leading.split(/\s*(?:,|&|\band\b|\bor\b)\s*/i)) {
      const name = folderName(part);
      if (name !== null && !out.includes(name)) out.push(name);
    }
  }
  for (const match of sentence.matchAll(TRAILING_PLACE)) {
    const name = folderName(match[1] ?? '');
    if (name !== null && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * Whether the matcher holds every word of the command after the program: each flag,
 * and each operand in place. A `<placeholder>` stands for any value and needs none.
 */
function holdsWhole(matcher: DeniedMatcher, call: ResolvedCall): boolean {
  const flags = matcher.flags ?? [];
  const argv = [...(matcher.argv ?? [])];
  for (const token of call.argv) {
    if (/^<[^>]+>$/.test(token)) continue;
    if (token.startsWith('-')) {
      if (!flags.includes(token.split('=')[0] ?? token)) return false;
      continue;
    }
    if (argv.shift() !== token) return false;
  }
  return true;
}

/** Other spellings of the same act, matched too. */
function aliases(matcher: DeniedMatcher): DeniedMatcher[] {
  const argv = matcher.argv ?? [];
  if (matcher.program === 'npm' && argv[0] === 'install') return [{ ...matcher, argv: ['i', ...argv.slice(1)] }];
  return [];
}

/** Where a rule applies: `null` is anywhere on the Mac. */
interface Scope {
  /** The main repo a run must work on, itself or a worktree of it; `null` for none. */
  readonly root: string | null;
  /** A Claude memory note's project folder name: a run whose cwd has this name counts too. */
  readonly slug: string | null;
}

/** A rule for the broken check: the item, and the text its forbids are read from. */
export interface BrokenSource {
  readonly item: KnowledgeItem;
  /** The whole note for a memory note (the item holds only its title), else the item's text. */
  readonly text: string;
  /** The whole file the item sits in, where a rule may name the tool to use instead; else `text`. */
  readonly context?: string;
}

export interface FindBrokenOptions {
  readonly sources: readonly BrokenSource[];
  readonly repos: readonly KnowledgeRepo[];
  /** Claude Code's projects folder, where memory notes sit as `<project>/memory/*.md`. */
  readonly claudeProjectsDir: string;
  /** Claude project folder name to the repo it belongs to. */
  readonly claudeProjects: ReadonlyMap<string, string>;
  readonly roots: TranscriptRoots;
  readonly days: number;
  readonly now: number;
  /** The transcript cache file; `null` for none. */
  readonly cachePath: string | null;
  /** The command history, when the caller has read it already; else it is read here. */
  readonly history?: CommandHistory;
}

function inside(cwd: string, root: string): boolean {
  return cwd === root || cwd.startsWith(`${root}${sep}`);
}

/** A memory note's Claude project folder name, from its path. */
function memoryProject(path: string, projectsDir: string): string | null {
  if (!path.startsWith(`${projectsDir}${sep}`)) return null;
  return path.slice(projectsDir.length + 1).split(sep)[0] ?? null;
}

interface Pattern {
  readonly item: KnowledgeItem;
  readonly scope: Scope | null;
  /** `null` for a forbidden wrapper: any program run through it matches. */
  readonly rule: MachineRule | null;
  /** The matcher the rule was built from; `null` with `rule`. */
  readonly matcher: DeniedMatcher | null;
  /** The sentence that forbids, as the snapshot shows it. */
  readonly forbid: string;
  /** The command the rule bans, as written in it ("git add -A"). */
  readonly command: string;
  readonly runner: Runner | null;
  readonly sudo: boolean;
  /** Only a run of the command with nothing after it counts ("never bare `bun test`"). */
  readonly exact: boolean;
  readonly folders: readonly string[];
}

/** Whether a segment holds nothing past what a rule names: `bun test`, not `bun test a.test.ts`. */
function onlyWhatItNames(segment: RunSegment, matcher: DeniedMatcher): boolean {
  const flags = matcher.flags ?? [];
  const argv = [...(matcher.argv ?? [])];
  for (const token of segment.argv) {
    if (token.startsWith('-') ? !flags.includes(token.split('=')[0] ?? token) : argv.shift() !== token) return false;
  }
  return argv.length === 0;
}

/**
 * Subcommands that only look: `brew services list` under "never `brew services`". A rule
 * that bans a subcommand bans what it changes, so a run that only reads under it counts
 * only when the rule names that verb itself.
 */
const LOOK_ONLY = new Set(['list', 'ls', 'info', 'status', 'show', 'help', 'search', 'outdated', 'version', 'doctor']);

/** Whether a run only looks under the subcommand a rule bans: `brew services list` under `brew services`. */
function onlyLooksUnder(segment: RunSegment, matcher: DeniedMatcher): boolean {
  const named = matcher.argv ?? [];
  if (named.length === 0) return false;
  const words = segment.argv.filter((word) => !word.startsWith('-'));
  if (named.some((word, index) => words[index] !== word)) return false;
  return LOOK_ONLY.has(words[named.length] ?? '');
}

/** A command a rule asks for, and where that rule applies. */
interface Ask {
  readonly item: KnowledgeItem;
  readonly scope: Scope | null;
  readonly runner: Runner | null;
  readonly rule: MachineRule;
}

/** The `byProgram` key of a forbidden wrapper's patterns, which every segment is checked against. */
const ANY_PROGRAM = '\0any';

/**
 * Whether a run at `rel` (relative to its repo's top, `/`-separated) is inside a folder
 * the rule names. A name with a `/` is a path from the top; a bare name is any folder
 * of that name. Names that are no folder in this repo do not count, and when none of
 * them is one, the sentence named no place after all ("For speed, never ...") and the
 * run counts.
 */
function runInFolders(rel: string, folders: readonly string[], dirs: ReadonlySet<string>): boolean {
  const real = folders.filter((name) => (name.includes('/') ? dirs.has(name) : [...dirs].some((dir) => posix.basename(dir) === name)));
  if (real.length === 0) return true;
  const parts = rel === '' ? [] : rel.split('/');
  return real.some((name) =>
    name.includes('/') ? rel === name || rel.startsWith(`${name}/`) : parts.includes(name)
  );
}

/** The longest forbid sentence a snapshot carries. */
export const MAX_FORBID_CHARS = 200;

/**
 * Whether a rule could have stopped a run: an agent that loads it, working on its repo
 * (the repo itself or any worktree of it, by the git common dir) or in its Claude project.
 */
function inScope(run: CommandRun, pattern: Pick<Pattern, 'item' | 'scope'>, repoOf: (cwd: string) => string | null): boolean {
  if (!(pattern.item.loadedBy as readonly string[]).includes(run.vendor)) return false;
  const scope = pattern.scope;
  if (scope === null) return true;
  if (run.cwd === null) return false;
  const cwd = run.cwd;
  if (scope.slug !== null && claudeProjectSlug(cwd) === scope.slug) return true;
  if (scope.root === null) return false;
  return inside(cwd, scope.root) || repoOf(cwd) === scope.root;
}

/**
 * Every past run, in the last `days`, of a command an item forbids. Never throws:
 * a rule whose command cannot be parsed is skipped.
 */
export async function findBroken(options: FindBrokenOptions): Promise<CommandEvidence[]> {
  const repoByCwd = new Map<string, string | null>();
  const repoOf = (cwd: string): string | null => {
    if (!repoByCwd.has(cwd)) repoByCwd.set(cwd, repoOfCwd(cwd));
    return repoByCwd.get(cwd) ?? null;
  };
  const repoPath = new Map(options.repos.map((repo) => [repo.id, repo.path]));
  const scopeOf = (item: KnowledgeItem): Scope | null => {
    if (item.source.kind === 'claude-memory') {
      const slug = memoryProject(item.source.path, options.claudeProjectsDir);
      const root = slug === null ? undefined : options.claudeProjects.get(slug);
      return { root: root ?? null, slug };
    }
    const root = item.repoId === null ? undefined : repoPath.get(item.repoId);
    return root === undefined ? null : { root, slug: null };
  };

  // A rule limited to some folders counts a run only inside one of them, by the run's repo.
  // Folders are listed by walking the disk, never by running git, and only for a top that is
  // one of the scan's repos or a worktree of one: any other run is out of the rule's scope.
  const known = new Set(options.repos.map((repo) => repo.path));
  const dirsByTop = new Map<string, ReadonlySet<string> | null>();
  const dirsOf = (top: string): ReadonlySet<string> | null => {
    if (!dirsByTop.has(top)) dirsByTop.set(top, known.has(top) || known.has(mainRepoOf(top)) ? repoTree(top).dirs : null);
    return dirsByTop.get(top) ?? null;
  };
  const topByCwd = new Map<string, string | null>();
  const inFolders = (cwd: string | null, folders: readonly string[]): boolean => {
    if (folders.length === 0) return true;
    if (cwd === null) return false;
    if (!topByCwd.has(cwd)) topByCwd.set(cwd, gitTopLevel(cwd));
    const top = topByCwd.get(cwd) ?? null;
    if (top === null) return false;
    const dirs = dirsOf(top);
    if (dirs === null) return false;
    return runInFolders(relative(top, cwd).split(sep).join('/'), folders, dirs);
  };

  const byProgram = new Map<string, Pattern[]>();
  const add = (key: string, pattern: Pattern): void => {
    byProgram.set(key, [...(byProgram.get(key) ?? []), pattern]);
  };
  for (const { item, text, context } of options.sources) {
    for (const { command, matcher, sentence, runner, sudo, exact, folders } of forbiddenPatterns(text, context ?? text)) {
      const forbid = sentence.replace(/\s+/g, ' ').trim().slice(0, MAX_FORBID_CHARS).trim();
      const base = { item, scope: scopeOf(item), forbid, command: command.slice(0, MAX_FORBID_CHARS), runner, sudo, exact: exact === true, folders };
      if (matcher === null) {
        add(ANY_PROGRAM, { ...base, rule: null, matcher: null });
        continue;
      }
      for (const each of [matcher, ...aliases(matcher)]) {
        add(each.program, { ...base, rule: { ...each, id: `${item.id}:${command}`, mode: 'observe' }, matcher: each });
      }
    }
  }
  if (byProgram.size === 0) return [];

  // What other rules ask for: a run one of them asks for, where it applies, breaks no rule.
  const asks = new Map<string, Ask[]>();
  for (const { item, text } of options.sources) {
    for (const { command, matcher, runner } of askedCommands(text)) {
      const ask: Ask = { item, scope: scopeOf(item), runner, rule: { ...matcher, id: `${item.id}:ask:${command}`, mode: 'observe' } };
      asks.set(matcher.program, [...(asks.get(matcher.program) ?? []), ask]);
    }
  }
  const asked = (run: CommandRun, segment: RunSegment, text: string): boolean => {
    const mine = (asks.get(segment.program) ?? []).filter(
      (ask) => inScope(run, ask, repoOf) && (ask.runner === null || segment.runner === ask.runner)
    );
    return mine.length > 0 && guardrail.candidatesFor(segment, mine.map((ask) => ask.rule), text).length > 0;
  };

  const since = options.now - options.days * 24 * 60 * 60_000;
  const { runs } = options.history ?? (await commandHistory(options.roots, since, { cachePath: options.cachePath }));
  const evidence: CommandEvidence[] = [];
  const seen = new Set<string>();
  for (const run of runs) {
    for (const segment of run.segments) {
      const patterns = [...(byProgram.get(segment.program) ?? []), ...(byProgram.get(ANY_PROGRAM) ?? [])].filter(
        (pattern) =>
          inScope(run, pattern, repoOf) &&
          (pattern.runner === null || segment.runner === pattern.runner) &&
          (!pattern.sudo || segment.sudo === true) &&
          inFolders(segment.cwd ?? run.cwd, pattern.folders)
      );
      if (patterns.length === 0) continue;
      const text = segmentText(segment);
      const rules = patterns.flatMap((pattern) => (pattern.rule === null ? [] : [pattern.rule]));
      const hit = new Set(rules.length === 0 ? [] : guardrail.candidatesFor(segment, rules, text));
      const counted = patterns.filter((pattern) => {
        if (pattern.rule === null || pattern.matcher === null) return true;
        if (!hit.has(pattern.rule)) return false;
        if (pattern.exact && !onlyWhatItNames(segment, pattern.matcher)) return false;
        return !onlyLooksUnder(segment, pattern.matcher);
      });
      if (counted.length === 0 || asked(run, segment, text)) continue;
      for (const pattern of counted) {
        // A rule's aliases, and two segments of one command, can match one run.
        const key = `${pattern.item.id}\0${run.session}\0${run.at ?? ''}\0${text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        evidence.push({
          itemId: pattern.item.id,
          command: maskCommand(text),
          at: run.at === undefined ? null : new Date(run.at).toISOString(),
          sessionId: run.session,
          agent: run.vendor,
          branch: run.branch ?? null,
          forbid: pattern.forbid,
          banned: pattern.command,
        });
      }
    }
  }
  return evidence.sort(
    (a, b) => (a.at ?? '').localeCompare(b.at ?? '') || a.itemId.localeCompare(b.itemId) || a.command.localeCompare(b.command)
  );
}
