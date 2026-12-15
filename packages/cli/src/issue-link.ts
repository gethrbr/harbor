/**
 * "Report it": a link that opens a filled-in GitHub issue for gethrbr/harbor.
 *
 * The link is built on this machine and only opened when the person clicks it,
 * so nothing leaves the machine on its own. Even so, it carries only facts that
 * say nothing about the person: OS and versions, the edition, which agents are
 * installed (names only), and the failing check with its plain message. Every
 * free-text field goes through `scrubText`, which removes paths, URLs, emails,
 * quoted names (workspaces, repos) and anything that looks like a credential.
 *
 * The fields are the ids of `.github/ISSUE_TEMPLATE/bug_report.yml`. A change
 * to that template's ids must change `TEMPLATE_FIELD` here too.
 */

import { homedir, platform, release, arch, userInfo } from 'node:os';

import { readAuth } from './auth/store.js';
import { readCliVersion } from './machine.js';
import { detectAgents, type AgentId, type AgentPresence } from './providers/detect.js';

export const ISSUE_REPO = 'gethrbr/harbor';
export const ISSUE_TEMPLATE = 'bug_report.yml';

/**
 * GitHub answers 414 above about 8 KB of URL. The link stays well below that,
 * so a browser or a terminal that adds its own bytes still gets through.
 */
export const MAX_ISSUE_URL_LENGTH = 7500;

/** The field ids in `bug_report.yml`, the names its query parameters prefill. */
const TEMPLATE_FIELD = {
  what: 'what',
  steps: 'steps',
  version: 'version',
  agent: 'agent',
  os: 'os',
  doctor: 'doctor',
} as const;

/** The `agent` dropdown's options in `bug_report.yml`, by agent. */
const AGENT_OPTION: Record<AgentId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'GitHub Copilot',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  antigravity: 'Antigravity CLI',
};

const NO_AGENTS: AgentPresence = {
  claude: false,
  codex: false,
  cursor: false,
  copilot: false,
  gemini: false,
  opencode: false,
  antigravity: false,
};

const AGENT_ORDER: readonly AgentId[] = ['claude', 'codex', 'cursor', 'copilot', 'gemini', 'opencode', 'antigravity'];

/** One check that failed: its name, and the plain message the person saw. */
export interface FailedCheck {
  readonly name: string;
  readonly message: string;
}

/** The machine facts a report carries. Nothing here names a person or a file. */
export interface IssueFacts {
  /** `macOS`, `Linux`, `Windows`, or the raw platform id. */
  readonly osName: string;
  readonly osRelease: string;
  readonly arch: string;
  readonly nodeVersion: string;
  readonly harborVersion: string;
  /** `local`, `hosted`, or `not set up`. */
  readonly edition: string;
  readonly agents: readonly AgentId[];
}

export interface IssueLinkInput {
  /** What the person ran: `harbor doctor`, `harbor local`, `the Harbor app`. */
  readonly command: string;
  readonly failures: readonly FailedCheck[];
  readonly facts: IssueFacts;
  /**
   * Strings known to be private on this machine (the home folder, the user
   * name), removed wherever they appear. `collectIssueFacts` callers pass
   * `privateWords()`; tests pass their own.
   */
  readonly privateWords?: readonly string[];
}

/** The most failures one report lists, and the longest message it keeps. */
const MAX_FAILURES = 5;
const MAX_MESSAGE = 300;

const OS_NAME: Record<string, string> = {
  darwin: 'macOS',
  linux: 'Linux',
  win32: 'Windows',
};

/**
 * Credentials first, so a token inside a URL or a path is never half-kept.
 * The last pattern catches any long opaque run (hex, base64), which is what a
 * key looks like when no prefix gives it away.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\beyJ[\w-]+\.[\w-]+(?:\.[\w-]*)?/g,
  /\b(?:sk|pk|rk)-[\w-]{8,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_\w{8,}/g,
  /\bxox[abprs]-[\w-]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:bearer|token|api[_-]?key|key|secret|password)\s*[:=]\s*[^\s,;]{4,}/gi,
  /[A-Za-z0-9+/_=-]{32,}/g,
];

/*
 * Every pattern below must stay linear on long input. The lookbehinds let a
 * match start only at the beginning of a run, so a run with no `@`, `://` or
 * slash is scanned once, not once per character. The path pattern's segments
 * are split by the slash, so no two quantifiers can claim the same character.
 * The test "scrubs a 100 KB message" guards this.
 */
const EMAIL = /(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const URL_PATTERN = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>),;]+/gi;
/** `~/x`, `/x`, `\\x` and `C:\x`: always a path. */
const PATHS: readonly RegExp[] = [
  /~[/\\][^\s"'`<>),;]*/g,
  /\b[A-Za-z]:\\[^\s"'`<>),;]*/g,
  /(^|[\s"'`(=:[,])[/\\]{1,2}[^\s"'`<>),;]+/g,
];
/** Relative `a/b`: a path only when it has a letter, so `3/4` stays a ratio. */
const RELATIVE_PATH = /(?<![\w.@-])[\w.@-]+(?:[/\\][\w.@-]+)+[/\\]?/g;
const HAS_LETTER = /[A-Za-z]/;

/** The longest text the patterns ever see; callers clip to far less. */
const MAX_SCRUB_INPUT = 4000;
const QUOTED = /"[^"\n]*"|“[^”\n]*”/g;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Login names that are also ordinary words: Harbor's own name and the generic
 * accounts machines ship with. Such a name identifies nobody, and Harbor's own
 * messages use these words ("Harbor's database", "run harbor local"), so a bare
 * word in prose is left as it is. Inside the home folder or any path the name is
 * still removed, because the whole path is.
 */
const PUBLIC_LOGIN_NAMES: ReadonlySet<string> = new Set([
  'harbor',
  'admin',
  'administrator',
  'user',
  'users',
  'guest',
  'test',
  'tester',
  'dev',
  'developer',
  'owner',
  'root',
  'ubuntu',
  'runner',
  'vagrant',
  'pi',
]);

/**
 * Labels Harbor itself puts in quotes in its messages: words on the person's own
 * screen, never their data. Every other quoted text may be a file, repo or
 * workspace name and becomes `"<name>"`.
 */
export const PUBLIC_QUOTED_LABELS: ReadonlySet<string> = new Set(['run as administrator']);

/** True when `word` is a bare login name (no path) that is also an ordinary word. */
function isPublicLoginName(word: string): boolean {
  return !/[/\\]/.test(word) && PUBLIC_LOGIN_NAMES.has(word.trim().toLowerCase());
}

function scrubQuoted(match: string): string {
  const inner = match.slice(1, -1).trim().toLowerCase();
  return PUBLIC_QUOTED_LABELS.has(inner) ? match : '"<name>"';
}

/**
 * This machine's own private words: the home folder and the login name. Each
 * read is guarded, since `userInfo` throws on a user with no passwd entry.
 */
export function privateWords(home: string = homedir()): readonly string[] {
  const words = [home];
  try {
    words.push(userInfo().username);
  } catch {
    // No passwd entry: there is no login name to hide.
  }
  return words.filter((word) => word.trim().length >= 2);
}

/**
 * The text with everything private taken out. Never returns more than it was
 * given: each match becomes a short marker such as `<path>`.
 *
 * `maxInput` clips the text after the private words are gone (a literal
 * replace, so a word is never half-cut and half-kept) and before any pattern
 * runs, so a huge error message costs no more than a short one.
 */
export function scrubText(
  text: string,
  words: readonly string[] = [],
  maxInput: number = MAX_SCRUB_INPUT
): string {
  let out = text;
  // Longest first, so the home folder goes before the login name inside it.
  for (const word of [...words].sort((a, b) => b.length - a.length)) {
    if (word.trim().length < 2) continue;
    // A login name like "harbor" or "admin" would eat Harbor's own words; the
    // home folder above still goes, and every other path is removed below.
    if (isPublicLoginName(word)) continue;
    const bounded = /^\w/.test(word) && /\w$/.test(word);
    const pattern = new RegExp(bounded ? `\\b${escapeRegExp(word)}\\b` : escapeRegExp(word), 'gi');
    out = out.replace(pattern, word.includes('/') || word.includes('\\') ? '~' : '<user>');
  }
  out = clip(out, maxInput);
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '<secret>');
  out = out.replace(EMAIL, '<email>');
  out = out.replace(URL_PATTERN, '<url>');
  for (const pattern of PATHS) {
    out = out.replace(pattern, (match: string, lead?: unknown) =>
      typeof lead === 'string' && match.startsWith(lead) && lead.length > 0 ? `${lead}<path>` : '<path>'
    );
  }
  out = out.replace(RELATIVE_PATH, (match: string) => (HAS_LETTER.test(match) ? '<path>' : match));
  out = out.replace(QUOTED, scrubQuoted);
  return out.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
}

/** A version-shaped string, or `unknown`: a fact field never carries free text. */
function versionish(value: string): string {
  return /^[\w.+-]{1,40}$/.test(value) ? value : 'unknown';
}

/**
 * The text cut to `max` characters, ending in `...`. The run the cut lands in
 * is dropped whole: a token cut below a secret pattern's minimum length would
 * otherwise slip past it and leak its prefix. This does what
 * `replace(/\S*$/, '')` would, with one backward scan instead of a regex that
 * rescans the run from every position.
 */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, Math.max(0, max - 3));
  let end = cut.length;
  while (end > 0 && !/\s/.test(cut.charAt(end - 1))) end -= 1;
  return `${cut.slice(0, end).trimEnd()}...`;
}

function agentNames(agents: readonly AgentId[]): string[] {
  return AGENT_ORDER.filter((id) => agents.includes(id)).map((id) => AGENT_OPTION[id]);
}

function osLine(facts: IssueFacts): string {
  const name = OS_NAME[facts.osName] ?? versionish(facts.osName);
  const kernel = facts.osName === 'darwin' ? `Darwin ${versionish(facts.osRelease)}` : versionish(facts.osRelease);
  return `${name} (${kernel}, ${versionish(facts.arch)}), Node ${versionish(facts.nodeVersion)}`;
}

/** The input after scrubbing: built once, then clipped by each try in the shrink loop. */
interface ScrubbedInput {
  readonly command: string;
  readonly failures: readonly FailedCheck[];
  /** How many failed in all, including any past the ones kept. */
  readonly total: number;
  readonly facts: IssueFacts;
}

function scrubInput(input: IssueLinkInput): ScrubbedInput {
  const words = input.privateWords ?? [];
  return {
    command: clip(scrubText(input.command, words, 80), 40),
    failures: input.failures.slice(0, MAX_FAILURES).map((failure) => ({
      name: clip(scrubText(failure.name, words, 120), 60),
      // Twice the longest message kept: room for markers to shorten it, and a
      // bound on what the patterns read.
      message: scrubText(failure.message, words, 2 * MAX_MESSAGE),
    })),
    total: input.failures.length,
    facts: input.facts,
  };
}

function buildUrl(input: ScrubbedInput, messageMax: number, failureMax: number): string {
  const command = input.command;
  const failures = input.failures.slice(0, failureMax).map((failure) => ({
    name: failure.name,
    message: clip(failure.message, messageMax),
  }));
  const more = input.total - failures.length;
  const agents = agentNames(input.facts.agents);
  const edition = ['local', 'hosted', 'not set up'].includes(input.facts.edition) ? input.facts.edition : 'unknown';

  const first = failures[0];
  const title = first ? `${command}: ${first.name} fails` : `${command} fails`;
  const failedLines = failures.map((failure) => `${failure.name}: ${failure.message}`);
  if (more > 0) failedLines.push(`and ${more} more`);

  const what = [
    first
      ? `I ran \`${command}\` and it failed at "${first.name}": ${first.message}`
      : `I ran \`${command}\` and it failed.`,
    '',
    'What I expected instead: ',
  ].join('\n');
  const doctor = [
    `Harbor: ${versionish(input.facts.harborVersion)}`,
    `Edition: ${edition}`,
    `Agents found: ${agents.length > 0 ? agents.join(', ') : 'none'}`,
    `OS: ${osLine(input.facts)}`,
    ...(failedLines.length > 0 ? ['Failed:', ...failedLines.map((line) => `  ${line}`)] : []),
  ].join('\n');

  const params = new URLSearchParams();
  params.set('template', ISSUE_TEMPLATE);
  params.set('title', title);
  params.set(TEMPLATE_FIELD.what, what);
  params.set(TEMPLATE_FIELD.steps, `1. ${command}\n2. `);
  params.set(TEMPLATE_FIELD.version, versionish(input.facts.harborVersion));
  if (agents.length > 0) params.set(TEMPLATE_FIELD.agent, agents.join(','));
  params.set(TEMPLATE_FIELD.os, osLine(input.facts));
  params.set(TEMPLATE_FIELD.doctor, doctor);
  return `https://github.com/${ISSUE_REPO}/issues/new?${params.toString()}`;
}

/**
 * The "new issue" URL for one failed run, never longer than
 * `MAX_ISSUE_URL_LENGTH`. It shortens the messages first, then lists fewer
 * failures, so the first failure's name always survives.
 */
export function buildIssueUrl(input: IssueLinkInput): string {
  const scrubbed = scrubInput(input);
  for (const failureMax of [MAX_FAILURES, 1]) {
    for (let messageMax = MAX_MESSAGE; messageMax >= 40; messageMax = Math.floor(messageMax / 2)) {
      const url = buildUrl(scrubbed, messageMax, failureMax);
      if (url.length <= MAX_ISSUE_URL_LENGTH) return url;
    }
  }
  // Unreachable with the caps above (every field is clipped), kept as a floor.
  return buildUrl(scrubbed, 0, 1).slice(0, MAX_ISSUE_URL_LENGTH);
}

/** The one line a failed command prints. */
export function reportLine(url: string): string {
  return `Report it: ${url}`;
}

/**
 * This machine's facts for a report. `home` is a test seam: agents are looked
 * for under it, never under the real home, when a test passes one.
 */
export async function collectIssueFacts(
  opts: { readonly home?: string; readonly edition?: string } = {}
): Promise<IssueFacts> {
  const [present, version, edition] = await Promise.all([
    // A report must still be possible when the agent scan cannot run: it then
    // says no agents were found rather than failing the failed command twice.
    detectAgents(opts.home ?? homedir()).catch((): AgentPresence => NO_AGENTS),
    readCliVersion(),
    opts.edition !== undefined ? Promise.resolve(opts.edition) : readEdition(),
  ]);
  return {
    osName: platform(),
    osRelease: release(),
    arch: arch(),
    nodeVersion: process.versions.node,
    harborVersion: version,
    edition,
    agents: AGENT_ORDER.filter((id) => present[id]),
  };
}

async function readEdition(): Promise<string> {
  try {
    const auth = await readAuth();
    if (auth === null) return 'not set up';
    return auth.edition === 'local' ? 'local' : 'hosted';
  } catch {
    return 'unknown';
  }
}

/**
 * The whole job for a caller that has only the failures: read this machine's
 * facts and build the link. The desktop app's Help menu calls this with no
 * failures and `the Harbor app` as the command.
 */
export async function issueUrlFor(
  command: string,
  failures: readonly FailedCheck[],
  opts: { readonly home?: string; readonly edition?: string } = {}
): Promise<string> {
  const facts = await collectIssueFacts(opts);
  return buildIssueUrl({ command, failures, facts, privateWords: privateWords(opts.home) });
}
