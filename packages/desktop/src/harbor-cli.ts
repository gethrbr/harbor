// Running the `harbor` command from the app.
//
// An app opened from the Dock gets a bare PATH and none of the shell's
// environment, so `harbor app` leaves `launch.json` beside the installed app,
// in Harbor's own folder: the exact command that runs the CLI, and the few
// variables it needs (PATH for the `node` that `harbor local` runs the server
// on, HARBOR_HOME, the port).

import { execFile } from 'node:child_process';
import { closeSync, existsSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, join, posix, win32 } from 'node:path';

import { isLaunchEnvName } from '../../cli/src/launch-env.js';
import { harborDir } from '../../cli/src/paths.js';

import type {
  AgentThread,
  CommandMatch,
  DoctorCheck,
  HiddenProject,
  ListedProject,
  PlanLimit,
  SetupReport,
  ThreadDelivery,
  ThreadDetail,
  ThreadEvent,
  ThreadHowTo,
  ThreadImage,
  ThreadLearning,
  ThreadBlock,
  ThreadPeerMessage,
  ThreadPr,
  ThreadPrAction,
  ThreadSentBack,
  ThreadSubagent,
  ThreadSubagentStep,
  LeftOffChat,
  ThreadPlanItem,
  CompactionKept,
  ThreadContext,
  ThreadMessage,
  ThreadBackgroundTask,
  ThreadStep,
  ThreadPrompt,
  ThreadUsage,
  ThreadUsageTurn,
  UsageCount,
  UsageTokens,
} from './bridge.js';
import type { RuleFlag } from './thread-changes.js';

export interface LaunchFile {
  readonly cli: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run the CLI; `env` adds to the environment it runs with, `cwd` is the folder it runs in. */
export type RunCli = (
  args: readonly string[],
  timeoutMs: number,
  env?: Readonly<Record<string, string>>,
  cwd?: string
) => Promise<CliResult>;

/** A scan or start the person asked for that did not happen, said in plain words. */
export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliError';
  }
}

/**
 * A full path on any system the app runs on: `/Users/me/x` on macOS and
 * Linux, `C:\Users\me\x` (or a `\\server\share` path) on Windows. The scan's
 * paths come from the CLI on this same computer; a relative one is not one.
 */
export function isAbsolutePath(path: string): boolean {
  return posix.isAbsolute(path) || win32.isAbsolute(path);
}

/**
 * Where `launch.json` is: `app/launch.json` in Harbor's folder, the file
 * `harbor app` writes. Never a file beside the running program: an app started
 * from a Downloads folder would otherwise run whatever command a `launch.json`
 * downloaded next to it names.
 */
export function launchFileCandidates(): string[] {
  return [join(harborDir(), 'app', 'launch.json')];
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === 'string' && part !== '');
}

/** Who owns a file, and its mode bits. */
export interface FileOwner {
  readonly uid: number;
  readonly mode: number;
}

/** A file's text and its owner, read from one open handle. */
export interface OwnedText {
  readonly text: string;
  readonly owner: FileOwner;
}

/**
 * Null when this person may trust the file: it is theirs and nobody else can
 * write it. Otherwise the reason it is not. Windows has no uid to compare, so
 * the check passes there.
 */
export function untrustedLaunchFile(owner: FileOwner, myUid: number | null = process.getuid?.() ?? null): string | null {
  if (myUid === null) return null;
  if (owner.uid !== myUid) return 'it belongs to another user';
  if ((owner.mode & 0o022) !== 0) return 'other users can change it';
  return null;
}

/** Reads a file and its owner from one open handle, so the two cannot differ. */
function readOwned(path: string): OwnedText {
  const fd = openSync(path, 'r');
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${path} is not a file`);
    return {
      text: readFileSync(fd, 'utf8'),
      owner: { uid: st.uid, mode: st.mode },
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * The first readable, well-formed `launch.json` that this person owns and only
 * they can write, or null. Its environment keeps only the names `harbor app`
 * saves (LAUNCH_ENV), so a NODE_OPTIONS in the file never reaches the CLI.
 */
export function readLaunchFile(
  candidates: readonly string[],
  read: (path: string) => OwnedText = readOwned
): LaunchFile | null {
  for (const path of candidates) {
    let parsed: unknown;
    try {
      const { text, owner } = read(path);
      if (untrustedLaunchFile(owner) !== null) continue;
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    const { cli, env } = parsed as { cli?: unknown; env?: unknown };
    if (!isStringArray(cli)) continue;
    const cleanEnv: Record<string, string> = {};
    if (typeof env === 'object' && env !== null) {
      for (const [name, value] of Object.entries(env)) {
        if (typeof value === 'string' && isLaunchEnvName(name)) cleanEnv[name] = value;
      }
    }
    return { cli, env: cleanEnv };
  }
  return null;
}

/** Folders where `harbor` and `node` usually are, for a run with no launch file. */
function usualBinDirs(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === 'win32') {
    // npm's global folder (`npm prefix -g`), and where the Node installer puts node.exe.
    const appData = env['APPDATA'] ?? win32.join(home, 'AppData', 'Roaming');
    const programFiles = env['ProgramFiles'] ?? 'C:\\Program Files';
    return [win32.join(appData, 'npm'), win32.join(programFiles, 'nodejs')];
  }
  return ['/opt/homebrew/bin', '/usr/local/bin', posix.join(home, '.local', 'bin'), posix.join(home, '.npm-global', 'bin'), '/usr/bin', '/bin'];
}

/**
 * How to run `harbor` on Windows with no launch file, with no shell. npm
 * installs it as `harbor.cmd`, which `execFile` cannot run, and a shell would
 * read the words of a command being checked (`harbor check -- "<cmd>"`). So
 * the shim's own target runs instead: `node <npm folder>\node_modules\harborloop\bin\harbor.mjs`.
 * A `harbor.exe` on the path runs as it is. Null when neither is found.
 */
export function windowsHarbor(
  dirs: readonly string[],
  exists: (path: string) => boolean
): { command: string; prefix: string[] } | null {
  const node = dirs.map((dir) => win32.join(dir, 'node.exe')).find(exists);
  for (const dir of dirs) {
    const exe = win32.join(dir, 'harbor.exe');
    if (exists(exe)) return { command: exe, prefix: [] };
    if (!exists(win32.join(dir, 'harbor.cmd'))) continue;
    const target = win32.join(dir, 'node_modules', 'harborloop', 'bin', 'harbor.mjs');
    if (!exists(target)) continue;
    // npm's shim runs the node beside it first, then the one on the path: the same here.
    const besideShim = win32.join(dir, 'node.exe');
    return {
      command: exists(besideShim) ? besideShim : (node ?? 'node.exe'),
      prefix: [target],
    };
  }
  return null;
}

/** The command and environment the CLI runs with. */
export function cliInvocation(
  launch: LaunchFile | null,
  env: NodeJS.ProcessEnv,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync
): { command: string; prefix: string[]; env: NodeJS.ProcessEnv } {
  const merged: NodeJS.ProcessEnv = { ...env, ...(launch?.env ?? {}) };
  const sep = platform === 'win32' ? win32.delimiter : platform === process.platform ? delimiter : posix.delimiter;
  // Windows spells it `Path`; only one spelling is passed on, or a child could read the old one.
  const inherited = merged['PATH'] ?? merged['Path'] ?? '';
  delete merged['Path'];
  // The PATH `harbor app` saved is the person's own shell PATH: it is used as it is.
  // The scanner counts an agent as present when its program is on PATH, so adding
  // folders to it would report agents this person's shell never sees. Only a run
  // with no saved PATH (a Dock launch with no launch file) gets the usual folders.
  const saved = launch?.env['PATH'];
  const path = saved
    ? saved
    : [inherited, ...usualBinDirs(home, platform, merged)].filter((part) => part !== '').join(sep);
  const runEnv: NodeJS.ProcessEnv = { ...merged, PATH: path, NO_COLOR: '1' };
  if (launch !== null) {
    const [command, ...prefix] = launch.cli;
    return { command: command!, prefix, env: runEnv };
  }
  if (platform === 'win32') {
    const found = windowsHarbor(
      path.split(sep).filter((dir) => dir !== ''),
      exists
    );
    if (found !== null) return { ...found, env: runEnv };
  }
  return { command: 'harbor', prefix: [], env: runEnv };
}

/** `RunCli` over a real child process. */
export function systemRunCli(invocation: ReturnType<typeof cliInvocation>): RunCli {
  return (args, timeoutMs, env = {}, cwd) =>
    new Promise((done) => {
      execFile(
        invocation.command,
        [...invocation.prefix, ...args],
        {
          env: { ...invocation.env, ...env },
          ...(cwd === undefined ? {} : { cwd }),
          encoding: 'utf8',
          timeout: timeoutMs,
          maxBuffer: 64 * 1024 * 1024,
        },
        (err, stdout, stderr) => {
          if (err !== null && typeof err.code === 'string') {
            // ENOENT and friends: the command itself could not start.
            done({
              code: 127,
              stdout: '',
              stderr: `${invocation.command}: ${err.message}`,
            });
            return;
          }
          const code = err === null ? 0 : typeof err.code === 'number' ? err.code : err.killed ? 124 : 1;
          done({ code, stdout: stdout ?? '', stderr: stderr ?? '' });
        }
      );
    });
}

/** The last line the CLI printed to stderr, without its `harbor:` prefix. */
export function lastSaid(result: CliResult): string {
  const lines = result.stderr
    .split('\n')
    .map((line) => line.replace(/^harbor:\s*/, '').trim())
    .filter((line) => line !== '');
  return lines.at(-1) ?? `it stopped with exit code ${result.code}`;
}

const NOT_FOUND =
  'Harbor could not find the harbor command on this computer. Run harbor app once from your terminal, so the app learns where it is.';

/** What the last scan of this Mac read, from the CLI's own output, not from the server. */
export interface ScanList {
  /** Each item's file and each file the scan sent whole. */
  readonly files: string[];
  /** Rules files an agent reads that are not there yet (`giveFiles`): Give may make them. */
  readonly makeable: string[];
  /** Each repo's folder. */
  readonly repos: string[];
  /** Each repo the scan listed, with the id the page knows it by. */
  readonly projects: ListedProject[];
  /** How many items each agent loads, by agent id: what the first-open screen counts. */
  readonly agents: Record<string, number>;
}

/** How many of the snapshot's items each agent loads, from each item's `loadedBy`. */
function agentCounts(items: unknown): Record<string, number> {
  const counts: Record<string, number> = {};
  if (!Array.isArray(items)) return counts;
  for (const item of items) {
    const loadedBy = typeof item === 'object' && item !== null ? (item as { loadedBy?: unknown }).loadedBy : null;
    if (!Array.isArray(loadedBy)) continue;
    for (const agent of loadedBy) {
      if (typeof agent === 'string') counts[agent] = (counts[agent] ?? 0) + 1;
    }
  }
  return counts;
}

/** Each repo in the snapshot with a string id, name and absolute path. */
function listedProjects(repos: unknown): ListedProject[] {
  if (!Array.isArray(repos)) return [];
  return repos.flatMap((repo): ListedProject[] => {
    const { id, name, path, origin } = (typeof repo === 'object' && repo !== null ? repo : {}) as Record<string, unknown>;
    if (typeof id !== 'string' || typeof name !== 'string' || typeof path !== 'string' || !isAbsolutePath(path)) return [];
    return [{ id, name, path, ...(typeof origin === 'string' ? { origin } : {}) }];
  });
}

/** The files and repos in a scan's JSON output; empty when the output is not a snapshot. */
export function scannedPaths(stdout: string): ScanList {
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(stdout);
  } catch {
    return { files: [], makeable: [], repos: [], projects: [], agents: {} };
  }
  const collect = (list: unknown, pathOf: (entry: Record<string, unknown>) => unknown): string[] => {
    const paths = new Set<string>();
    if (Array.isArray(list)) {
      for (const entry of list) {
        const path = typeof entry === 'object' && entry !== null ? pathOf(entry as Record<string, unknown>) : null;
        if (typeof path === 'string' && isAbsolutePath(path)) paths.add(path);
      }
    }
    return [...paths];
  };
  const { items, files, repos, giveFiles } = (snapshot ?? {}) as {
    items?: unknown;
    files?: unknown;
    repos?: unknown;
    giveFiles?: unknown;
  };
  const sourcePath = (item: Record<string, unknown>): unknown => (item['source'] as { path?: unknown } | undefined)?.path;
  return {
    files: [...new Set([...collect(items, sourcePath), ...collect(files, (file) => file['path'])])],
    makeable: collect(giveFiles, (give) => give['path']),
    repos: collect(repos, (repo) => repo['path']),
    projects: listedProjects(repos),
    agents: agentCounts(items),
  };
}

/**
 * Run `harbor knowledge --send --json`, the scanner, and return what it read.
 * Throws `CliError` with what to do.
 */
export async function runScan(run: RunCli): Promise<ScanList> {
  const result = await run(['knowledge', '--send', '--json'], 5 * 60_000);
  if (result.code === 0) return scannedPaths(result.stdout);
  if (result.code === 127) throw new CliError(NOT_FOUND);
  if (/there is no command "knowledge"/.test(result.stderr)) {
    throw new CliError(
      'This version of the harbor command cannot scan your rules yet. Run harbor update in your terminal, then scan again.'
    );
  }
  if (result.code === 124) throw new CliError('The scan took more than 5 minutes and was stopped. Try Scan now again.');
  // What the CLI said is the why; harbor doctor is the way out when it names no fix.
  throw new CliError(
    `The scan did not finish: ${lastSaid(result).replace(/[.\s]+$/, '')}. Run harbor doctor in your terminal to see why, then scan again.`
  );
}

/**
 * Turn Harbor on in the repo at `folder`: the CLI's own `harbor bind`, unchanged.
 * `--json` never asks a question, so with one Space the repo goes there; with
 * several, bind stops and says so, and the person picks one in a terminal.
 * `--no-import-rules`: the scan already reads the repo's rules files.
 * Throws `CliError` with what to do.
 */
export async function runBind(run: RunCli, folder: string, spaceId?: string): Promise<void> {
  const space = spaceId === undefined ? [] : ['--space', spaceId];
  const result = await run(['bind', ...space, '--json', '--no-import-rules'], 2 * 60_000, {}, folder);
  if (result.code === 0) return;
  if (result.code === 127) throw new CliError(NOT_FOUND);
  const name = basename(folder);
  if (/there was no terminal to ask which one/.test(result.stderr)) {
    throw new CliError(
      `Harbor has more than one Space, so it needs to know which one ${name} belongs to. ` +
        `Open a terminal in ${name} and run harbor bind to pick it.`
    );
  }
  if (result.code === 124) throw new CliError(`Connecting ${name} took more than 2 minutes and was stopped. Try again.`);
  throw new CliError(`Harbor could not connect ${name}: ${lastSaid(result)}`);
}

const PROJECTS_TOO_OLD =
  'This version of the harbor command cannot hide projects yet. Run harbor update in your terminal, then try again.';

/** Run `harbor projects <args> --json`; throws `CliError` with what to do. */
async function runProjects(run: RunCli, args: readonly string[], failure: string): Promise<CliResult> {
  const result = await run(['projects', ...args, '--json'], 2 * 60_000);
  if (result.code === 0) return result;
  if (result.code === 127) throw new CliError(NOT_FOUND);
  if (/there is no command "projects"/.test(result.stderr)) throw new CliError(PROJECTS_TOO_OLD);
  if (result.code === 124) throw new CliError(`${failure}: it took more than 2 minutes and was stopped. Try again.`);
  throw new CliError(`${failure}: ${lastSaid(result)}`);
}

/**
 * Take the repo at `path` out of Harbor: the CLI's own `harbor projects hide`.
 * `--yes`: the page already asked. Nothing in the folder is touched.
 */
export async function runHideProject(run: RunCli, path: string): Promise<void> {
  await runProjects(run, ['hide', path, '--yes'], `Harbor could not hide ${basename(path)}`);
}

/** Bring a hidden project back: the CLI's own `harbor projects show`. */
export async function runShowProject(run: RunCli, path: string): Promise<void> {
  await runProjects(run, ['show', path], `Harbor could not bring ${basename(path)} back`);
}

/** The hidden projects, from `harbor projects --json`. */
export async function readHiddenProjects(run: RunCli): Promise<HiddenProject[]> {
  const result = await runProjects(run, [], 'Harbor could not read the hidden projects');
  let rows: unknown;
  try {
    rows = (JSON.parse(result.stdout) as { projects?: unknown }).projects;
  } catch {
    rows = undefined;
  }
  if (!Array.isArray(rows)) throw new CliError('Harbor could not read the hidden projects: the harbor command gave no list. Run harbor update.');
  return rows.flatMap((row): HiddenProject[] => {
    const { name, path, connected, hidden, hiddenAt } = (typeof row === 'object' && row !== null ? row : {}) as Record<string, unknown>;
    if (hidden !== true || typeof name !== 'string' || typeof path !== 'string' || !isAbsolutePath(path)) return [];
    return [
      {
        name,
        path,
        connected: connected === true,
        hiddenAt: typeof hiddenAt === 'string' ? hiddenAt : '',
      },
    ];
  });
}

const CHECK_TOO_OLD =
  'This version of the harbor command cannot check a command yet. Run harbor update in your terminal, then check again.';

/** What `harbor check --json` said about one command in one folder. */
export interface CommandCheck {
  readonly guardOn: boolean;
  readonly matches: CommandMatch[];
}

/** The rules in `harbor check --json` output, or null when the output is not its answer. */
export function commandMatches(stdout: string): CommandCheck | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const { matches, toolGuard } = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>;
  if (!Array.isArray(matches)) return null;
  return {
    guardOn: toolGuard === true,
    matches: matches.flatMap((match): CommandMatch[] => {
      const { ruleId, mode, reason } = (typeof match === 'object' && match !== null ? match : {}) as Record<string, unknown>;
      if (typeof ruleId !== 'string') return [];
      // A mode this app does not know is read as the mildest: it never claims a stop it cannot vouch for.
      const known = mode === 'hold' || mode === 'block' ? mode : 'observe';
      return [
        {
          rule: ruleId,
          mode: known,
          told: typeof reason === 'string' ? reason : '',
        },
      ];
    }),
  };
}

/**
 * Ask which rule stops `command` in the project at `folder`: the CLI's own
 * `harbor check --json`, so the answer is the hook's matcher on this Mac's
 * rules. The command goes after a bare `--`, as one word, so none of its flags
 * is read as harbor's; nothing runs it, and nothing is sent.
 * Throws `CliError` with what to do.
 */
export async function runCommandCheck(run: RunCli, folder: string, command: string): Promise<CommandCheck> {
  const result = await run(['check', '--json', '--cwd', folder, '--', command], 60_000, {}, folder);
  if (result.code === 127) throw new CliError(NOT_FOUND);
  if (/there is no command "check"/.test(result.stderr)) throw new CliError(CHECK_TOO_OLD);
  if (result.code === 0) {
    const check = commandMatches(result.stdout);
    if (check !== null) return check;
    throw new CliError('Harbor could not check this command: the harbor command gave no answer. Run harbor update, then check again.');
  }
  // A folder no rule follows (no git remote): nothing applies there, which is an answer.
  if (/guardrails follow a repo, so none applies here/.test(result.stderr)) return { guardOn: true, matches: [] };
  const name = basename(folder);
  if (result.code === 124) throw new CliError(`Checking this command in ${name} took more than a minute and was stopped. Try again.`);
  throw new CliError(
    `Harbor could not check this command in ${name}: ${lastSaid(result).replace(/[.\s]+$/, '')}. Run harbor doctor in your terminal to see why.`
  );
}

/** The longest reason `harbor allow-once` keeps on the rule's record. */
const ALLOW_ONCE_REASON_MAX = 200;

/** What `harbor allow-once --json` granted: the call it lets through, and for how long. */
export interface AllowedOnce {
  readonly subject: string;
  readonly minutes: number;
}

/**
 * `harbor allow-once <code> --because "<why>"`: the person's own verb, run for them from
 * the chat. The reason goes as `--because=<why>`, so one that starts with a dash is still
 * the reason. Throws `CliError` with the CLI's own words when it refuses (an unknown or
 * expired code).
 */
export async function runAllowOnce(run: RunCli, code: string, because: string): Promise<AllowedOnce> {
  const named = code.replace(/[\s-]/g, '');
  if (!/^[0-9A-Za-z]{1,12}$/.test(named))
    throw new CliError('That code is not one Harbor gives. Codes are six letters and digits, from the refusal.');
  const why = because.replace(/\s+/g, ' ').trim().slice(0, ALLOW_ONCE_REASON_MAX);
  if (why === '') throw new CliError("Say why, for the rule's record. The call is let through only with a reason.");
  const result = await run(['allow-once', named, `--because=${why}`, '--json'], 30_000);
  if (result.code === 127) throw new CliError(NOT_FOUND);
  if (/there is no command "allow-once"/.test(result.stderr)) {
    throw new CliError('This harbor command is too old to allow a call once. Run harbor update, then try again.');
  }
  if (result.code !== 0) throw new CliError(`Harbor did not let it through: ${lastSaid(result).replace(/[.\s]+$/, '')}.`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    parsed = null;
  }
  const refusal = isObject(parsed) ? parsed['refusal'] : undefined;
  const grant = isObject(parsed) ? parsed['grant'] : undefined;
  const subject = isObject(refusal) && typeof refusal['subject'] === 'string' ? refusal['subject'] : '';
  const at = isObject(grant) ? Date.parse(String(grant['at'])) : Number.NaN;
  const until = isObject(grant) ? Date.parse(String(grant['expiresAt'])) : Number.NaN;
  const minutes = Number.isFinite(at) && Number.isFinite(until) && until > at ? Math.round((until - at) / 60_000) : 10;
  return { subject, minutes };
}

/** The most plan steps a chat carries, and file names a left-off chat carries, as the CLI caps them. */
const PLAN_MAX = 12;
const LEFT_OFF_FILES_MAX = 6;

/** A left-off chat's work (its plan, the files it changed, the steps open), each field checked; empty from an older CLI. */
function leftOffWork(chat: Record<string, unknown>): Pick<LeftOffChat, 'plan' | 'files' | 'open'> {
  const plan = planItems(chat['plan']);
  const files = Array.isArray(chat['files']) ? chat['files'].filter((file): file is string => typeof file === 'string').slice(0, LEFT_OFF_FILES_MAX) : [];
  return { plan: plan.length > 0 ? plan : null, files, open: plan.filter((item) => !item.done).length };
}

/** What `harbor threads --left-off --json` answered, or null when the output is not its answer. */
export function leftOffAnswer(stdout: string): { chats: LeftOffChat[]; block: string | null } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const chats = isObject(parsed) ? parsed['chats'] : undefined;
  if (!isObject(parsed) || !Array.isArray(chats)) return null;
  const rows = chats.flatMap((chat): LeftOffChat[] => {
    if (!isObject(chat)) return [];
    const { vendor, sessionId, at, title, summary, summaryFrom } = chat;
    if (typeof vendor !== 'string' || typeof sessionId !== 'string' || typeof title !== 'string' || typeof summary !== 'string') return [];
    if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return [];
    return [{ vendor, sessionId, at, title, summary, summaryFrom: summaryFrom === 'asks' ? 'asks' : 'reply', ...leftOffWork(chat) }];
  });
  const block = typeof parsed['block'] === 'string' && rows.length > 0 ? parsed['block'] : null;
  return { chats: rows, block };
}

/**
 * "Where you left off" for a new chat in `folder`: the CLI's own `harbor threads --left-off
 * --json`, the chats the prompt hook would brief the agent with, and the exact text it would
 * get. `exclude` leaves chats out with all their sessions (the one open beside the new chat).
 * Nothing when it cannot be had (an older CLI, no CLI, a failure): the card is then not shown
 * rather than guessed.
 */
export async function runLeftOff(
  run: RunCli,
  folder: string,
  exclude: readonly string[] = []
): Promise<{ chats: LeftOffChat[]; block: string | null }> {
  const none = { chats: [], block: null };
  const args = ['threads', '--left-off', '--json', '--cwd', folder, ...(exclude.length > 0 ? ['--exclude', exclude.join(',')] : [])];
  try {
    const result = await run(args, 15_000, {}, folder);
    return result.code === 0 ? (leftOffAnswer(result.stdout) ?? none) : none;
  } catch {
    return none;
  }
}

/** What `harbor check --turn --json` sent back, or null when the output is not its answer. */
export function turnCheckAnswer(stdout: string): { followUp: string | null; notice: string | null; rules: string[] } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isObject(parsed) || !Array.isArray(parsed['breaks'])) return null;
  const followUp = typeof parsed['followUp'] === 'string' ? parsed['followUp'] : null;
  const notice = typeof parsed['notice'] === 'string' ? parsed['notice'] : null;
  const rules = parsed['breaks'].flatMap((b): string[] => (isObject(b) && typeof b['rule'] === 'string' ? [b['rule']] : []));
  return {
    followUp: followUp !== null && rules.length > 0 ? followUp : null,
    notice,
    rules,
  };
}

/**
 * The turn check of chat `threadId`'s last turn: the CLI's own `harbor check --turn`, the
 * same check and once-only latch as the Stop hook. Null when it cannot be had (an older CLI
 * reads `--turn` as a command to check and fails, or no CLI): nothing is sent back then.
 */
export async function runTurnCheck(
  run: RunCli,
  folder: string,
  threadId: string
): Promise<{
  followUp: string | null;
  notice: string | null;
  rules: string[];
} | null> {
  try {
    const result = await run(['check', '--turn', threadId, '--json', '--cwd', folder], 30_000, {}, folder);
    return result.code === 0 ? turnCheckAnswer(result.stdout) : null;
  } catch {
    return null;
  }
}

/** One file a rule matches, and the rules, as `harbor check --files --json` names them. */
export type FileRuleHit = RuleFlag;

/** The files in `harbor check --files --json` output, or null when the output is not its answer. */
export function fileRuleHits(stdout: string): FileRuleHit[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const files = isObject(parsed) ? parsed['files'] : undefined;
  if (!Array.isArray(files)) return null;
  return files.flatMap((file): FileRuleHit[] => {
    if (!isObject(file) || typeof file['path'] !== 'string' || !Array.isArray(file['matches'])) return [];
    const rules = file['matches'].flatMap((match): RuleFlag['rules'] => {
      if (!isObject(match) || typeof match['ruleId'] !== 'string' || typeof match['rule'] !== 'string') return [];
      const mode = match['mode'] === 'hold' || match['mode'] === 'block' ? match['mode'] : 'observe';
      return [{ ruleId: match['ruleId'], mode, text: match['rule'] }];
    });
    return rules.length > 0 ? [{ path: file['path'], rules }] : [];
  });
}

/**
 * Which file rules the changes in `root` break: the CLI's own `harbor check --files
 * --json`, so the answer is the guard's file matcher on this Mac's rules. Each path is
 * `edit:` or `write:` and from `root`, after a bare `--`. Null when the answer cannot be
 * had (an older CLI, no CLI, a failure): the panel then flags nothing rather than guess.
 * A folder no rule follows answers with no files.
 */
export async function runFileCheck(run: RunCli, root: string, targets: readonly string[]): Promise<FileRuleHit[] | null> {
  if (targets.length === 0) return [];
  try {
    const result = await run(['check', '--files', '--json', '--cwd', root, '--', ...targets], 30_000, {}, root);
    if (result.code === 0) return fileRuleHits(result.stdout);
    if (/guardrails follow a repo, so none applies here/.test(result.stderr)) return [];
    return null;
  } catch {
    return null;
  }
}

const CHECK_STATES = new Set(['ok', 'warn', 'fail', 'unknown']);

/** doctor's checks from its `--json` output, or null when the output is not a report. */
export function doctorChecks(stdout: string): DoctorCheck[] | null {
  let rows: unknown;
  try {
    rows = (JSON.parse(stdout) as { checks?: unknown }).checks;
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  return rows.flatMap((row): DoctorCheck[] => {
    const { label, state, detail, fix } = (typeof row === 'object' && row !== null ? row : {}) as Record<string, unknown>;
    if (typeof label !== 'string' || typeof state !== 'string' || !CHECK_STATES.has(state)) return [];
    return [
      {
        label,
        state: state as DoctorCheck['state'],
        detail: typeof detail === 'string' ? detail : '',
        ...(typeof fix === 'string' && fix !== '' ? { fix } : {}),
      },
    ];
  });
}

/** "v22.12.0" as "22.12.0"; null for anything that is not a version. */
export function nodeVersionOf(stdout: string): string | null {
  return stdout.trim().match(/^v?(\d+\.\d+\.\d+)/)?.[1] ?? null;
}

/**
 * Check this Mac's setup for first-open, changing nothing: the harbor command
 * and its version (`harbor --version`), the Node on the PATH the app runs it
 * with (`runNode`), and `harbor doctor --json`. Doctor exits non-zero when a
 * check fails, so its output is read whatever the exit code.
 */
export async function checkSetup(run: RunCli, runNode: RunCli): Promise<SetupReport> {
  const [version, node] = await Promise.all([run(['--version'], 30_000), runNode(['--version'], 30_000)]);
  const nodeVersion = node.code === 0 ? nodeVersionOf(node.stdout) : null;
  if (version.code === 127) {
    return {
      cli: { found: false, version: null },
      node: nodeVersion,
      checks: null,
      error: NOT_FOUND,
    };
  }
  const cli = {
    found: true,
    version: version.stdout.trim().match(/\d+\.\d+\.\d+\S*/)?.[0] ?? null,
  };
  const doctor = await run(['doctor', '--json'], 2 * 60_000);
  const checks = doctorChecks(doctor.stdout);
  if (checks !== null) return { cli, node: nodeVersion, checks, error: null };
  const why =
    doctor.code === 124
      ? 'The check took more than 2 minutes and was stopped. Try again.'
      : `Harbor could not check your agents: ${lastSaid(doctor).replace(/[.\s]+$/, '')}. Run harbor doctor in your terminal to see why.`;
  return { cli, node: nodeVersion, checks: null, error: why };
}

/**
 * Run `harbor update`: install the latest release if this Mac is behind, then
 * relink every agent's hooks to it. Throws `CliError` with what to do.
 */
export async function runUpdate(run: RunCli): Promise<void> {
  const result = await run(['update', '--json'], 10 * 60_000);
  if (result.code === 0) return;
  if (result.code === 127) throw new CliError(NOT_FOUND);
  if (result.code === 124) throw new CliError('harbor update took more than 10 minutes and was stopped. Run it in your terminal.');
  throw new CliError(`harbor update did not finish: ${lastSaid(result).replace(/[.\s]+$/, '')}. Run it in your terminal to see why.`);
}

/**
 * Run `harbor local`, which starts the app (and sets it up the first time), on
 * the port of `origin`: the app the window will then open. Without it the CLI
 * starts the app on its default port, 4100, and the window waits on a port
 * nothing answers.
 */
export async function startLocalApp(run: RunCli, origin: string): Promise<void> {
  const url = new URL(origin);
  const port = url.port !== '' ? url.port : url.protocol === 'https:' ? '443' : '80';
  const result = await run(['local'], 10 * 60_000, { HARBOR_LOCAL_PORT: port });
  if (result.code === 0) return;
  if (result.code === 127) throw new CliError(NOT_FOUND);
  throw new CliError(`Harbor could not start: ${lastSaid(result)} Run harbor doctor in your terminal to see why.`);
}

/** A one-time sign-in link for the window (`harbor open --no-browser --json`). */
export async function signInLink(run: RunCli): Promise<string> {
  const result = await run(['open', '--no-browser', '--json'], 60_000);
  if (result.code === 127) throw new CliError(NOT_FOUND);
  if (result.code !== 0) throw new CliError(`Harbor could not sign this window in: ${lastSaid(result)}`);
  let url: unknown;
  try {
    url = (JSON.parse(result.stdout) as { url?: unknown }).url;
  } catch {
    url = undefined;
  }
  if (typeof url !== 'string') {
    throw new CliError('Harbor could not sign this window in: the harbor command gave no link. Run harbor update, then open the app again.');
  }
  return url;
}

const USAGE_TOO_OLD =
  'This version of the harbor command has no usage count yet. Run harbor update in your terminal, then try again.';

/** The usage count in `harbor telemetry --json` output, or null when the output is not its answer. */
export function parseUsageCount(stdout: string): UsageCount | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const row = parsed as Record<string, unknown>;
  if (typeof row['enabled'] !== 'boolean' || typeof row['asked'] !== 'boolean') return null;
  const blocked = row['blockedBy'];
  const next = row['next'];
  return {
    enabled: row['enabled'],
    asked: row['asked'],
    blockedBy: blocked === 'env' || blocked === 'off' || blocked === 'no-key' ? blocked : null,
    envVariable: typeof row['envVariable'] === 'string' ? row['envVariable'] : null,
    next: typeof next === 'object' && next !== null && !Array.isArray(next) ? (next as Record<string, unknown>) : null,
    nextAt: typeof row['nextAt'] === 'string' ? row['nextAt'] : null,
  };
}

/**
 * Read or change the usage count: the CLI's own `harbor telemetry status|on|off --json`,
 * so the app and the terminal change one setting the same way.
 */
export async function runUsageCount(run: RunCli, action: 'status' | 'on' | 'off'): Promise<UsageCount> {
  const failure = action === 'status' ? 'Harbor could not read the usage count' : 'Harbor could not change the usage count';
  const result = await run(['telemetry', action, '--json'], 60_000);
  if (result.code === 127) throw new CliError(NOT_FOUND);
  if (/there is no command "telemetry"/.test(result.stderr)) throw new CliError(USAGE_TOO_OLD);
  if (result.code === 124) throw new CliError(`${failure}: it took more than a minute and was stopped. Try again.`);
  if (result.code !== 0) throw new CliError(`${failure}: ${lastSaid(result)}`);
  const usage = parseUsageCount(result.stdout);
  if (usage === null) throw new CliError(USAGE_TOO_OLD);
  return usage;
}

const THREADS_TOO_OLD =
  'This version of the harbor command cannot list threads yet. Run harbor update in your terminal, then try again.';

const THREADS_UNREADABLE =
  'Harbor could not read the threads: the harbor command gave an answer the app does not understand. Run harbor update in your terminal, then try again.';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' ? value : undefined;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function threadPrompts(value: unknown): ThreadPrompt[] | null {
  if (!Array.isArray(value)) return null;
  const prompts: ThreadPrompt[] = [];
  for (const item of value) {
    if (!isObject(item) || typeof item['at'] !== 'string' || typeof item['text'] !== 'string') return null;
    prompts.push({ at: item['at'], text: item['text'] });
  }
  return prompts;
}

function threadDelivery(value: unknown): ThreadDelivery | null {
  if (!isObject(value)) return null;
  const start = count(value['start']);
  const updates = count(value['updates']);
  const afterCompact = count(value['afterCompact']);
  const nothingNew = count(value['nothingNew']);
  if (start === null || updates === null || afterCompact === null || nothingNew === null) return null;
  return { start, updates, afterCompact, nothingNew };
}

/** One row of `harbor threads --json`, copied field by field, or null when it is not one. */
function agentThread(value: unknown): AgentThread | null {
  if (!isObject(value)) return null;
  const { id, vendor, at } = value;
  if (typeof id !== 'string' || id === '' || typeof vendor !== 'string' || typeof at !== 'string') return null;
  if (!Number.isFinite(Date.parse(at))) return null;
  const originUrl = nullableString(value['originUrl']);
  const repo = nullableString(value['repo']);
  const branch = nullableString(value['branch']);
  const cwd = nullableString(value['cwd']);
  const reply = nullableString(value['reply']);
  const prompts = threadPrompts(value['prompts']);
  const delivery = threadDelivery(value['delivery']);
  if (originUrl === undefined || repo === undefined || branch === undefined || cwd === undefined || reply === undefined) return null;
  if (prompts === null || delivery === null) return null;
  return {
    id,
    vendor,
    originUrl,
    repo,
    branch,
    cwd,
    at,
    prompts,
    reply,
    delivery,
    // The chat's title from `harbor threads` (`hooks/_title.mjs`); absent from an older CLI.
    ...(typeof value['title'] === 'string' && value['title'].trim() !== '' ? { title: value['title'].trim().slice(0, 200) } : {}),
    // The asks an AI title is written from (`titleAsks` in `commands/threads.ts`); absent from an older CLI.
    ...(Array.isArray(value['asks']) ? { asks: threadAsks(value['asks']) } : {}),
    // Work the agent left running (`commands/thread-background.ts`); absent when none.
    ...(typeof value['background'] === 'number' && Number.isInteger(value['background']) && value['background'] > 0
      ? { background: value['background'] }
      : {}),
  };
}

/** The asks of a `harbor threads` row: strings only, at most 8, each at most 1,500 characters. */
function threadAsks(asks: readonly unknown[]): string[] {
  return asks
    .filter((ask): ask is string => typeof ask === 'string' && ask.trim() !== '')
    .slice(0, 8)
    .map((ask) => ask.slice(0, 1_500));
}

/**
 * The threads in `harbor threads --json` output, or null when the output is not
 * its answer. A row that is not a thread is left out, so one bad row never hides
 * the rest; the answer itself must be `{ threads: [...] }`.
 */
export function parseThreads(stdout: string): AgentThread[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isObject(parsed) || !Array.isArray(parsed['threads'])) return null;
  const threads: AgentThread[] = [];
  for (const row of parsed['threads']) {
    const thread = agentThread(row);
    if (thread !== null) threads.push(thread);
  }
  return threads;
}

/** Each agent session on this machine: the CLI's own `harbor threads --json`. Reads only. */
export async function runThreads(run: RunCli): Promise<AgentThread[]> {
  const failure = 'Harbor could not read the threads on this computer';
  const result = await run(['threads', '--json'], 60_000);
  if (result.code === 127) throw new CliError(NOT_FOUND);
  if (/there is no command "threads"/.test(result.stderr)) throw new CliError(THREADS_TOO_OLD);
  if (result.code === 124) throw new CliError(`${failure}: it took more than a minute and was stopped. Try again.`);
  if (result.code !== 0) throw new CliError(`${failure}: ${lastSaid(result)}`);
  const threads = parseThreads(result.stdout);
  if (threads === null) throw new CliError(THREADS_UNREADABLE);
  return threads;
}

const THREAD_TOO_OLD =
  'This version of the harbor command cannot open a thread yet. Run harbor update in your terminal, then try again.';

const THREAD_UNREADABLE =
  'Harbor could not open the thread: the harbor command gave an answer the app does not understand. Run harbor update in your terminal, then try again.';

/**
 * A session id the app passes on: 1 to 120 characters, naming one file and
 * nothing else, and not read as a flag (no leading `-`).
 */
export function isThreadId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 120 && !id.startsWith('-') && !/[/\\\0]/.test(id) && id !== '.' && id !== '..';
}

/** A pixel count, or null; undefined when it is neither. */
function sizeOrNull(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** One image of a message, with the thread it is in; null when it is not one. */
function threadImage(value: unknown, threadId: string): ThreadImage | null {
  if (!isObject(value)) return null;
  const { ref, mediaType } = value;
  if (typeof ref !== 'string' || !/^[0-9a-f]{32}$/.test(ref) || typeof mediaType !== 'string' || mediaType === '') return null;
  const bytes = value['bytes'] === null ? null : isCount(value['bytes']) ? value['bytes'] : undefined;
  const width = sizeOrNull(value['width']);
  const height = sizeOrNull(value['height']);
  if (bytes === undefined || width === undefined || height === undefined) return null;
  return { ref, threadId, mediaType, bytes, width, height };
}

function threadMessage(value: unknown, threadId: string): ThreadMessage | null {
  if (!isObject(value)) return null;
  const { role, text } = value;
  const at = nullableString(value['at']);
  if ((role !== 'user' && role !== 'agent') || typeof text !== 'string' || at === undefined) return null;
  const images = Array.isArray(value['images'])
    ? value['images'].map((image) => threadImage(image, threadId)).filter((image): image is ThreadImage => image !== null)
    : [];
  return {
    role,
    text,
    at,
    ...(images.length > 0 ? { images } : {}),
    // The person sent it while the agent worked (`cli/src/commands/thread.ts#steeredRow`).
    ...(role === 'user' && value['steered'] === true ? { steered: true as const } : {}),
    ...threadSteps(role, value['steps'], text.length),
  };
}

/** The tools an agent's reply used, each placed in its words; one that is not one is left out. */
function threadSteps(role: ThreadMessage['role'], value: unknown, length: number): Pick<ThreadMessage, 'steps'> {
  if (role !== 'agent' || !Array.isArray(value)) return {};
  const steps: ThreadStep[] = [];
  for (const step of value) {
    if (!isObject(step)) continue;
    const { name, detail, offset } = step;
    if (typeof name !== 'string' || name === '' || typeof detail !== 'string') continue;
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) continue;
    steps.push({ name, detail, offset: Math.min(offset, length) });
  }
  return steps.length > 0 ? { steps } : {};
}

/** What the agent left running in the background; absent when none, or from an older CLI. */
function threadBackground(thread: Record<string, unknown>): Pick<ThreadDetail, 'background'> {
  const value = thread['background'];
  if (!Array.isArray(value)) return {};
  const tasks: ThreadBackgroundTask[] = [];
  for (const task of value) {
    if (!isObject(task)) continue;
    const { id, tool, what } = task;
    const since = nullableString(task['since']);
    if (typeof id !== 'string' || id === '' || (tool !== 'Bash' && tool !== 'Monitor') || typeof what !== 'string' || since === undefined) continue;
    tasks.push({ id, tool, what, since });
  }
  return tasks.length > 0 ? { background: tasks } : {};
}

/** A list of plan steps as the CLI said them, capped; a step that is not one is dropped. */
function planItems(value: unknown): ThreadPlanItem[] {
  if (!Array.isArray(value)) return [];
  return value
    .flatMap((item): ThreadPlanItem[] => (isObject(item) && typeof item['text'] === 'string' ? [{ text: item['text'], done: item['done'] === true }] : []))
    .slice(0, PLAN_MAX);
}

/** What a compaction dropped, as the CLI said it, or null when it said nothing or not that. */
function compactionKept(value: unknown): CompactionKept | null {
  if (!isObject(value)) return null;
  const { files, asks } = value;
  if (typeof files !== 'number' || !Number.isInteger(files) || files < 0) return null;
  if (typeof asks !== 'number' || !Number.isInteger(asks) || asks < 0) return null;
  const plan = planItems(value['plan']);
  return { plan: plan.length > 0 ? plan : null, files, asks };
}

/** The chat's plan, as the CLI said it: left out when an older CLI said nothing. */
function threadPlan(thread: Record<string, unknown>): Pick<ThreadDetail, 'plan'> {
  const plan = thread['plan'];
  if (plan === null) return { plan: null };
  if (!Array.isArray(plan)) return {};
  const items = planItems(plan);
  return { plan: items.length > 0 ? items : null };
}

function threadEvent(value: unknown): ThreadEvent | null {
  if (!isObject(value)) return null;
  const { kind, at } = value;
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return null;
  if (kind === 'compacted') {
    const command = stringOrNull(value['command']);
    const said = typeof value['said'] === 'string' ? value['said'] : '';
    if (command === undefined) return null;
    const kept = compactionKept(value['kept']);
    return { kind, at, command, said, ...(kept === null ? {} : { kept }) };
  }
  if (kind !== 'start' && kind !== 'update' && kind !== 'afterCompact') return null;
  return { kind, at };
}

function stringOrNull(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : undefined;
}

function indexOrNull(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function threadLearning(value: unknown): ThreadLearning | null {
  if (!isObject(value)) return null;
  const { id, text, status, createdAt, sessionId } = value;
  if (typeof id !== 'string' || typeof text !== 'string' || typeof sessionId !== 'string') return null;
  if (status !== 'staged' && status !== 'live' && status !== 'dismissed') return null;
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) return null;
  const shortId = stringOrNull(value['shortId']);
  const kind = stringOrNull(value['kind']);
  const said = stringOrNull(value['said']);
  const recommendationId = stringOrNull(value['recommendationId']);
  const messageIndex = indexOrNull(value['messageIndex']);
  if (shortId === undefined || kind === undefined || said === undefined || recommendationId === undefined || messageIndex === undefined) {
    return null;
  }
  const rawRule = value['rule'];
  const ruleType = isObject(rawRule) ? rawRule['type'] : undefined;
  const ruleId = isObject(rawRule) ? rawRule['id'] : undefined;
  const rule: ThreadLearning['rule'] =
    (ruleType === 'convention' || ruleType === 'fact') && typeof ruleId === 'string' ? { type: ruleType, id: ruleId } : null;
  return {
    id,
    shortId,
    text,
    kind,
    status,
    createdAt,
    sessionId,
    said,
    recommendationId,
    rule,
    messageIndex,
  };
}

function threadBlock(value: unknown): ThreadBlock | null {
  if (!isObject(value)) return null;
  const { at, outcome, mode, via, subject, ruleId, rule } = value;
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return null;
  if (outcome !== 'denied' && outcome !== 'asked') return null;
  if (mode !== 'block' && mode !== 'hold') return null;
  if (via !== 'command' && via !== 'file' && via !== 'mcp') return null;
  if (typeof subject !== 'string' || typeof ruleId !== 'string' || typeof rule !== 'string') return null;
  const code = stringOrNull(value['code']);
  const messageIndex = indexOrNull(value['messageIndex']);
  if (code === undefined || messageIndex === undefined) return null;
  return { at, outcome, mode, via, subject, ruleId, rule, code, messageIndex };
}

function threadSentBack(value: unknown): ThreadSentBack | null {
  if (!isObject(value)) return null;
  const { at, mode, via, subject, ruleId, rule } = value;
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return null;
  if (mode !== 'block' && mode !== 'hold') return null;
  if (via !== 'command' && via !== 'file') return null;
  if (typeof subject !== 'string' || typeof ruleId !== 'string' || typeof rule !== 'string') return null;
  const messageIndex = indexOrNull(value['messageIndex']);
  if (messageIndex === undefined) return null;
  return { at, mode, via, subject, ruleId, rule, messageIndex };
}

/**
 * What Harbor learned, stopped and sent back, as the CLI said it: left out when an
 * older CLI said nothing, `learned: null` when Harbor could not be asked. A row that
 * is not one is dropped, so one bad row never hides the rest.
 */
function threadMemory(thread: Record<string, unknown>): Pick<ThreadDetail, 'learned' | 'blocked' | 'sentBack'> {
  const memory: Pick<ThreadDetail, 'learned' | 'blocked' | 'sentBack'> = {};
  const sentBack = thread['sentBack'];
  if (Array.isArray(sentBack)) memory.sentBack = sentBack.map(threadSentBack).filter((b): b is ThreadSentBack => b !== null);
  const learned = thread['learned'];
  if (learned === null) memory.learned = null;
  else if (Array.isArray(learned)) memory.learned = learned.map(threadLearning).filter((l): l is ThreadLearning => l !== null);
  const blocked = thread['blocked'];
  if (Array.isArray(blocked)) memory.blocked = blocked.map(threadBlock).filter((b): b is ThreadBlock => b !== null);
  return memory;
}

function threadPeer(value: unknown): ThreadPeerMessage | null {
  if (!isObject(value)) return null;
  const { from, text } = value;
  if (typeof from !== 'string' || from === '' || typeof text !== 'string') return null;
  const summary = stringOrNull(value['summary']);
  const at = stringOrNull(value['at']);
  const messageIndex = indexOrNull(value['messageIndex']);
  if (summary === undefined || at === undefined || messageIndex === undefined) return null;
  return { from, summary, text, at, messageIndex };
}

/** Messages other agent sessions sent into the chat; left out when an older CLI said nothing. */
function threadPeers(thread: Record<string, unknown>): Pick<ThreadDetail, 'peers'> {
  const peers = thread['peers'];
  if (!Array.isArray(peers)) return {};
  return { peers: peers.map(threadPeer).filter((peer): peer is ThreadPeerMessage => peer !== null) };
}

/**
 * The thread in `harbor thread <id> --json` output, copied field by field, or
 * null when the output is not its answer. A message or event that is not one is
 * left out, so one bad line never hides the rest.
 */
export function parseThread(stdout: string): ThreadDetail | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isObject(parsed) || parsed['ok'] !== true || !isObject(parsed['thread'])) return null;
  const thread = parsed['thread'];
  const { id, vendor, source, truncated } = thread;
  if (typeof id !== 'string' || id === '' || typeof vendor !== 'string') return null;
  if ((source !== 'transcript' && source !== 'snapshot') || typeof truncated !== 'boolean') return null;
  if (!Array.isArray(thread['messages']) || !Array.isArray(thread['events'])) return null;
  const messages = thread['messages'].map((m) => threadMessage(m, id)).filter((m): m is ThreadMessage => m !== null);
  const events = thread['events'].map(threadEvent).filter((e): e is ThreadEvent => e !== null);
  return {
    id,
    vendor,
    source,
    messages,
    events,
    truncated,
    ...threadMemory(thread),
    ...(thread['learnedLate'] === true ? { learnedLate: true as const } : {}),
    ...threadPeers(thread),
    ...threadEdited(thread),
    ...threadPlan(thread),
    ...threadUsage(thread),
    ...threadHowTos(thread),
    ...threadSubagents(thread),
    ...threadWorkingIn(thread),
    ...threadPrs(thread),
    ...threadBackground(thread),
  };
}

/**
 * Where the chat works now, as the CLI said it: left out when an older CLI said nothing,
 * null when it works where it started. A value that is not one reads as null.
 */
function threadWorkingIn(thread: Record<string, unknown>): Pick<ThreadDetail, 'workingIn'> {
  if (!('workingIn' in thread)) return {};
  const value = thread['workingIn'];
  if (!isObject(value)) return { workingIn: null };
  const { cwd, branch, since, how, kind, gone } = value;
  if (typeof cwd !== 'string' || cwd === '' || typeof since !== 'string') return { workingIn: null };
  if (how !== 'worktree' && how !== 'cd' && how !== 'edit' && how !== 'cwd') return { workingIn: null };
  return {
    workingIn: {
      cwd,
      since,
      how,
      kind: kind === 'clone' ? 'clone' : 'worktree',
      ...(typeof branch === 'string' && branch !== '' ? { branch } : {}),
      ...(gone === true ? { gone: true as const } : {}),
    },
  };
}

const PR_ACTIONS: ReadonlySet<string> = new Set<ThreadPrAction>(['opened', 'viewed', 'checked', 'merged', 'readied', 'edited', 'commented', 'reviewed', 'closed', 'reopened']);

/**
 * The pull requests the chat worked on, as the CLI said: left out when an older CLI said
 * nothing, null when it could not say. Entries that are not one are dropped.
 */
function threadPrs(thread: Record<string, unknown>): Pick<ThreadDetail, 'prs'> {
  if (!('prs' in thread)) return {};
  const value = thread['prs'];
  if (!Array.isArray(value)) return { prs: null };
  const prs: ThreadPr[] = [];
  for (const each of value) {
    if (!isObject(each)) continue;
    const { repo, number, firstAt, lastAt, did } = each;
    if (typeof repo !== 'string' || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) continue;
    if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) continue;
    if (typeof firstAt !== 'string' || typeof lastAt !== 'string') continue;
    const actions = Array.isArray(did) ? did.filter((action): action is ThreadPrAction => typeof action === 'string' && PR_ACTIONS.has(action)) : [];
    prs.push({ repo, number, url: `https://github.com/${repo}/pull/${number}`, firstAt, lastAt, did: actions });
  }
  return { prs };
}

/** A token count: a whole number, 0 or more. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** A cost: a finite number, 0 or more, or null when the model has no price. Undefined when it is neither. */
function costOrNull(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function usageTokens(value: Record<string, unknown>): UsageTokens | null {
  const { input, output, cacheRead, cacheWrite } = value;
  if (!isCount(input) || !isCount(output) || !isCount(cacheRead) || !isCount(cacheWrite)) return null;
  return { input, output, cacheRead, cacheWrite };
}

function usageTurn(value: unknown): ThreadUsageTurn | null {
  if (!isObject(value)) return null;
  const tokens = usageTokens(value);
  const at = stringOrNull(value['at']);
  const model = stringOrNull(value['model']);
  const estimatedCostUsd = costOrNull(value['estimatedCostUsd']);
  if (tokens === null || at === undefined || model === undefined || estimatedCostUsd === undefined) return null;
  return { ...tokens, at, model, estimatedCostUsd };
}

/** The context at the chat's last call, or null when the CLI did not say it (or said something that is not one). */
function usageContext(value: unknown): ThreadContext | null {
  if (!isObject(value)) return null;
  const { used, window } = value;
  const model = stringOrNull(value['model']);
  if (!isCount(used) || (window !== null && (!isCount(window) || window === 0)) || model === undefined) return null;
  return { used, window, model };
}

/** One plan limit window, or null when it is not one. */
function planLimit(value: unknown): PlanLimit | null {
  if (!isObject(value)) return null;
  const { label, usedPercent, windowMinutes, resetsAt } = value;
  if (typeof label !== 'string' || label === '' || typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0)
    return null;
  if (windowMinutes !== null && !(isCount(windowMinutes) && windowMinutes > 0)) return null;
  if (resetsAt !== null && (typeof resetsAt !== 'string' || !Number.isFinite(Date.parse(resetsAt)))) return null;
  return { label, usedPercent, windowMinutes, resetsAt };
}

/** The plan's limit windows, or null when the CLI said none (or is older); a window that is not one is dropped. */
function usageLimits(value: unknown): PlanLimit[] | null {
  if (!Array.isArray(value)) return null;
  return value.map(planLimit).filter((limit): limit is PlanLimit => limit !== null);
}

/**
 * The chat's tokens and cost estimate, as the CLI said them: left out when an older CLI
 * said nothing, null when it could not say or the answer is not one. A turn that is not
 * one is dropped.
 */
function threadUsage(thread: Record<string, unknown>): Pick<ThreadDetail, 'usage'> {
  const usage = thread['usage'];
  if (usage === undefined) return {};
  if (!isObject(usage)) return { usage: null };
  const tokens = usageTokens(usage);
  const estimatedCostUsd = costOrNull(usage['estimatedCostUsd']);
  const { pricesAsOf, models, turns } = usage;
  if (tokens === null || estimatedCostUsd === undefined || typeof pricesAsOf !== 'string') return { usage: null };
  const parsed: ThreadUsage = {
    ...tokens,
    estimatedCostUsd,
    pricesAsOf,
    models: Array.isArray(models) ? models.filter((model): model is string => typeof model === 'string' && model !== '') : [],
    turns: Array.isArray(turns) ? turns.map(usageTurn).filter((turn): turn is ThreadUsageTurn => turn !== null) : [],
    context: usageContext(usage['context']),
    billing: usage['billing'] === 'subscription' || usage['billing'] === 'api' ? usage['billing'] : null,
    limits: usageLimits(usage['limits']),
  };
  return { usage: parsed };
}

/**
 * The files the chat changed, as the CLI said them: left out when an older CLI said
 * nothing, null when it could not say. A path that is not a string is dropped.
 */
function threadEdited(thread: Record<string, unknown>): Pick<ThreadDetail, 'edited'> {
  const edited = thread['edited'];
  if (edited === null) return { edited: null };
  if (!Array.isArray(edited)) return {};
  return {
    edited: edited.filter((path): path is string => typeof path === 'string' && path !== ''),
  };
}

/**
 * The how-tos the agent saved, as the CLI said them: left out when an older CLI said
 * nothing, null when it could not say. A row that is not one is dropped.
 */
function threadHowTos(thread: Record<string, unknown>): Pick<ThreadDetail, 'howTos'> {
  const howTos = thread['howTos'];
  if (howTos === null) return { howTos: null };
  if (!Array.isArray(howTos)) return {};
  return {
    howTos: howTos.map(threadHowTo).filter((h): h is ThreadHowTo => h !== null),
  };
}

function threadHowTo(value: unknown): ThreadHowTo | null {
  if (!isObject(value)) return null;
  const { at, title, state } = value;
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return null;
  if (typeof title !== 'string' || title.trim() === '') return null;
  if (state !== 'live' && state !== 'waiting') return null;
  const messageIndex = indexOrNull(value['messageIndex']);
  if (messageIndex === undefined) return null;
  return { at, title, state, messageIndex };
}

/**
 * The subagents the chat's agent started, as the CLI said them: left out when an older CLI
 * said nothing, null when it could not say. A row that is not one is dropped.
 */
function threadSubagents(thread: Record<string, unknown>): Pick<ThreadDetail, 'subagents'> {
  const subagents = thread['subagents'];
  if (subagents === null) return { subagents: null };
  if (!Array.isArray(subagents)) return {};
  return {
    subagents: subagents.map(threadSubagent).filter((agent): agent is ThreadSubagent => agent !== null),
  };
}

const SUBAGENT_STATUSES: readonly string[] = ['running', 'done', 'failed', 'stopped'];

function subagentStep(value: unknown): ThreadSubagentStep | null {
  if (!isObject(value) || typeof value['name'] !== 'string' || value['name'] === '') return null;
  return { name: value['name'], detail: typeof value['detail'] === 'string' ? value['detail'] : '' };
}

function isoOrNullField(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined;
}

function threadSubagent(value: unknown): ThreadSubagent | null {
  if (!isObject(value)) return null;
  const { id, description, type, status } = value;
  if (typeof id !== 'string' || id === '' || typeof description !== 'string' || typeof type !== 'string') return null;
  if (typeof status !== 'string' || !SUBAGENT_STATUSES.includes(status)) return null;
  const startedAt = isoOrNullField(value['startedAt']);
  const endedAt = isoOrNullField(value['endedAt']);
  const messageIndex = indexOrNull(value['messageIndex']);
  if (startedAt === undefined || endedAt === undefined || messageIndex === undefined) return null;
  const durationMs = value['durationMs'];
  const steps = value['steps'];
  return {
    id,
    agentId: typeof value['agentId'] === 'string' && value['agentId'] !== '' ? value['agentId'] : null,
    description,
    type,
    name: typeof value['name'] === 'string' && value['name'] !== '' ? value['name'] : null,
    background: value['background'] === true,
    status: status as ThreadSubagent['status'],
    startedAt,
    endedAt,
    durationMs: typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : null,
    steps: typeof steps === 'number' && Number.isInteger(steps) && steps >= 0 ? steps : 0,
    lastStep: subagentStep(value['lastStep']),
    recentSteps: Array.isArray(value['recentSteps'])
      ? value['recentSteps'].map(subagentStep).filter((step): step is ThreadSubagentStep => step !== null)
      : [],
    answer: typeof value['answer'] === 'string' && value['answer'] !== '' ? value['answer'] : null,
    messageIndex,
  };
}

/** One thread's whole chat: the CLI's own `harbor thread <id> --json`. Reads only. */
export async function runThread(run: RunCli, id: string, waitLearned = false): Promise<ThreadDetail> {
  const failure = 'Harbor could not open the thread';
  const result = await run(['thread', id, '--json', ...(waitLearned ? ['--wait-learned'] : [])], 60_000);
  if (result.code === 127) throw new CliError(NOT_FOUND);
  if (/there is no command "thread"/.test(result.stderr)) throw new CliError(THREAD_TOO_OLD);
  if (result.code === 124) throw new CliError(`${failure}: it took more than a minute and was stopped. Try again.`);
  if (result.code !== 0) throw new CliError(`${failure}: ${lastSaid(result)}`);
  const thread = parseThread(result.stdout);
  if (thread === null) throw new CliError(THREAD_UNREADABLE);
  return thread;
}
