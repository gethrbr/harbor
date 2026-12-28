// The same ladder, pointed at the file tools.
//
// The Bash arm has a `Bash` matcher, so an agent's `Write` and `Edit` calls never reach it.
// This arm applies the same rules to the file tools.
//
// The shipped candidates target changes to a file whose blast radius is somebody else's
// machine: an applied migration, a CI workflow, a `.env`. They only count, and never speak,
// until a rule turns one on. Editing `schema.prisma` without adding a migration cannot be
// expressed here, because it is a fact about a whole session, not one tool call.

import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { absoluteOn, homeNow, hostPlatform, isInside, matchForm, onWindows, pathApi, sameName, samePath } from './_os-path.mjs';
import { fileURLToPath } from 'node:url';

import {
  CLAUDE_SETTINGS_PATH,
  CODEX_CONFIG_PATH,
  HARBOR_DIR,
  HOME,
  copilotDir,
  geminiDir,
  gitRoot,
  jsoncAsJson,
  stripJsonComments,
} from './_shared.mjs';
import { antigravityMcpConfigFiles } from './_host.mjs';
import { classifyTarget } from './_target-class.mjs';
import { allRules, allowedMode, exceptionFields, localOverrides, modeOf, recordFire, ruleLayers, settle } from './_guardrail.mjs';
import { refusalCode } from './_allow-once.mjs';

// `node:path` for the platform the hook answers for (`_os-path.mjs`): the POSIX functions on
// macOS and Linux, exactly as before, and `path.win32` on Windows (or under a test's
// `withPlatform('win32')`), so a drive letter, a UNC share and either separator are read.
const basename = (path) => pathApi().basename(path);
const dirname = (path) => pathApi().dirname(path);
const isAbsolute = (path) => pathApi().isAbsolute(path);
const join = (...parts) => pathApi().join(...parts);
const relative = (from, to) => pathApi().relative(from, to);
const resolve = (...parts) => pathApi().resolve(...parts);
const separator = () => pathApi().sep;

/**
 * A file matcher, compared against the resolved `{tool, path}` of one call.
 *
 *   - `tool`         `'Write'`, `'Edit'`, or absent for either. `Write` on a new path creates
 *                    a migration, while `Edit` needs an existing file, so only `Edit` is
 *                    the hazard.
 *   - `pathGlob`     any one must match. `**` crosses separators, `*` does not.
 *   - `notPathGlob`  none may match, for example `.env.example`.
 *   - `targetClass`  the target buckets, as in the command matcher.
 *
 * Paths are made absolute against `cwd` before matching.
 */
const globCache = new Map();

/**
 * Past this a glob matches nothing: the time to match one is its length times the path's,
 * so a bound keeps every call short. It is five times the backend's 200
 * (`fileMatcherSchema`), so only a hand-written `guardrails*.json` reaches it.
 */
const MAX_GLOB_CHARS = 1000;

/**
 * A glob, parsed once into the steps `globMatches` walks. The vocabulary:
 *
 *   - `*`    any run of characters inside one segment (`segment`);
 *   - `**`   any run of characters, separators included (`any`);
 *   - a recursive segment, a doubled star then a slash: any number of leading segments,
 *            including none, so it matches a bare `.env` and `/a/b/.env` (`dirs`);
 *   - `?`    one character that is not a separator (`one`);
 *   - anything else is itself (`char`). A dot is a literal.
 * (A doc comment cannot spell that token without closing itself.)
 */
function parseGlob(glob) {
  const steps = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          steps.push({ kind: 'dirs' });
          i += 2;
          while (glob[i + 1] === '*' && glob[i + 2] === '*' && glob[i + 3] === '/') i += 3;
        } else {
          steps.push({ kind: 'any' });
          i += 1;
        }
      } else {
        steps.push({ kind: 'segment' });
      }
      continue;
    }
    steps.push(c === '?' ? { kind: 'one' } : { kind: 'char', char: c });
  }
  return steps;
}

/** A step that can match nothing lets the next one start where it does. */
const MAY_BE_EMPTY = new Set(['segment', 'any', 'dirs']);

/** Forward-only, so one pass reaches every step an empty match leads to. */
function closeOver(steps, at) {
  for (let i = 0; i < steps.length; i++) {
    if (at[i] === 1 && MAY_BE_EMPTY.has(steps[i].kind)) at[i + 1] = 1;
  }
}

/**
 * Does `path` match `glob`, in time linear in each.
 *
 * This runs in `PreToolUse` on every file write, and the host stops a hook that runs too
 * long before it prints a decision, so nothing here backtracks. It walks the path once,
 * carrying the set of steps that could come next: `at[i]` means some reading of the path so
 * far leaves step `i` next, and `inside[i]` means a recursive segment has started and still
 * needs its closing `/`. Each character costs at most one look at each step. A recursive
 * segment also crosses a directory whose name holds a line break.
 */
export function globMatches(glob, path) {
  let steps = globCache.get(glob);
  if (steps === undefined) {
    steps = glob.length > MAX_GLOB_CHARS ? null : parseGlob(glob);
    globCache.set(glob, steps);
  }
  if (steps === null) return false;

  const size = steps.length;
  let at = new Uint8Array(size + 1);
  let inside = new Uint8Array(size);
  let nextAt = new Uint8Array(size + 1);
  let nextInside = new Uint8Array(size);
  at[0] = 1;
  closeOver(steps, at);

  for (let p = 0; p < path.length; p++) {
    const c = path[p];
    nextAt.fill(0);
    nextInside.fill(0);
    let alive = false;
    for (let i = 0; i < size; i++) {
      if (at[i] === 0 && inside[i] === 0) continue;
      const step = steps[i];
      if (step.kind === 'dirs') {
        nextInside[i] = 1;
        if (c === '/') nextAt[i + 1] = 1;
        alive = true;
        continue;
      }
      if (at[i] === 0) continue;
      if (step.kind === 'any' || (step.kind === 'segment' && c !== '/')) {
        nextAt[i] = 1;
        alive = true;
      } else if ((step.kind === 'one' && c !== '/') || (step.kind === 'char' && c === step.char)) {
        nextAt[i + 1] = 1;
        alive = true;
      }
    }
    if (!alive) return false;
    closeOver(steps, nextAt);
    [at, nextAt] = [nextAt, at];
    [inside, nextInside] = [nextInside, inside];
  }
  return at[size] === 1;
}

/**
 * The candidates under observation. Every one is `observe`.
 *
 * None of them carries a remedy. The gate downgrades an enforcing rule with no remedy to
 * `observe`, so this list cannot be promoted by editing a mode. The right replacement action
 * for each is a judgement (add a new migration, open a PR, put it in the shared environment),
 * not a command that exists in the repo, so whoever promotes one writes its remedy.
 */
export const FILE_CANDIDATES = [
  {
    id: 'edit-applied-migration',
    tool: 'Edit',
    pathGlob: ['**/migrations/*/migration.sql'],
    seen: 6,
    why: 'Editing a migration that has already run changes its checksum. Prisma then refuses to work on every database that applied the old copy, and the fix it offers is a reset. Migrations are append-only for the same reason git history is.',
  },
  {
    id: 'edit-ci-workflow',
    tool: undefined,
    pathGlob: ['**/.github/workflows/*.yml', '**/.github/workflows/*.yaml'],
    seen: 33,
    why: 'This changes what runs on every push, for everyone, and it takes effect the moment it merges rather than when somebody runs it.',
  },
  {
    id: 'write-dotenv',
    pathGlob: ['**/.env', '**/.env.*'],
    // The example files are the ones you are supposed to edit, so they never match.
    notPathGlob: ['**/.env.example', '**/.env.sample', '**/.env.template'],
    seen: 5,
    why: '`.env` is gitignored, so a change here is invisible in review and reaches no other machine. A value the project needs belongs in its shared environment.',
  },
  // Harbor Guard rule A: reads of secrets. Unlike the three above, each carries a remedy: a command that answers what the
  // agent usually wanted (which keys exist, who am I, which keys are loaded) without
  // printing a secret. Each remedy is one the shell arm lets through (`shellReadPaths`
  // skips a `grep -o 'NAME='`; the other two read no file). Mirrored in the backend
  // catalog (`catalog.ts`), which is what a workspace turns on.
  {
    id: 'read-dotenv',
    tool: 'Read',
    pathGlob: ['**/.env', '**/.env.*'],
    notPathGlob: ['**/.env.example', '**/.env.sample', '**/.env.template'],
    why: "A `.env` file holds this project's secrets, and what the agent reads goes into its context and to the model provider.",
    remedy: {
      run: "grep -o '^[A-Za-z_][A-Za-z0-9_]*=' {{targets}}",
      does: 'Lists the names the file sets, without their values.',
    },
  },
  {
    id: 'read-cloud-credentials',
    tool: 'Read',
    pathGlob: ['**/.aws/credentials', '**/.aws/config', '**/.config/gcloud/**', '**/.azure/**', '**/.kube/config'],
    why: 'These files hold the keys to the cloud accounts, and what the agent reads goes into its context and to the model provider.',
    remedy: {
      run: 'aws sts get-caller-identity',
      does: 'Shows which AWS account and role are in use, without the keys.',
    },
  },
  {
    id: 'read-private-keys',
    tool: 'Read',
    pathGlob: ['**/.ssh/id_*', '**/*.pem', '**/.npmrc', '**/.netrc', '**/.pgpass'],
    notPathGlob: ['**/*.pub'],
    why: 'This file holds a private key or a saved password, and what the agent reads goes into its context and to the model provider.',
    remedy: {
      run: 'ssh-add -l',
      does: 'Lists the SSH keys loaded on this machine by fingerprint, without the keys.',
    },
  },
];

/**
 * The changes that switch Harbor, and every agent's hooks, off. A built-in refusal, on
 * whenever this machine stops anything at all (`toolGuard`). Harbor's home is protected whole.
 * An agent's own config is judged by what the change does, so only these are refused
 * (`switchOffHarm`):
 *   - a Harbor hook entry removed or altered (matcher, command or timeout);
 *   - `disableAllHooks` set, the Harbor plugin switched off, or a Codex trust stamp altered;
 *   - in VS Code's settings, `"chat.useHooks": false` or a `chat.hookFilesLocations` that
 *     drops `~/.copilot/hooks`.
 * File tools only: a shell can still write these files. `~/.claude.json` is left out on
 * purpose: removing its MCP entry stops Harbor's tools, not a hook or a guardrail.
 */
function harborHomes() {
  const homes = [HARBOR_DIR, join(HOME, '.harbor'), ...installedHome()];
  // On Windows `USERPROFILE` names the home when `HOME` does not (`homeNow`).
  const now = onWindows() ? homeNow() : '';
  return now === '' ? homes : [...new Set([...homes, join(now, '.harbor')])];
}

/**
 * The home these hooks were installed into, whatever it is named: a hook runs from
 * `<home>/bin/`, and the running file's own place cannot be out of date. Only a `bin` folder
 * in a folder right under the home counts, so a run from a repo's build adds nothing.
 */
function installedHome() {
  const bin = dirname(fileURLToPath(import.meta.url));
  const home = dirname(bin);
  if (basename(bin) !== 'bin') return [];
  // The running file's path is real; HOME may be reached through a link (macOS `/var`).
  try {
    return realpathSync(dirname(home)) === realpathSync(HOME) ? [home] : [];
  } catch {
    return [];
  }
}

/** Harbor's homes on this machine, for the shell arm's guesses at an unplaced `cd`. */
export function setupHomes() {
  return harborHomes();
}

/**
 * Which agent config `target` (canonical) is, or `null` for any other file: `json` and
 * `toml` for the formats `switchOffHarm` reads, `copilot-hooks` for a Copilot hook file
 * (JSON whose `disableAllHooks` reaches only itself), `vscode` for VS Code's settings.
 */
function agentConfigKind(target) {
  // Windows names are case-insensitive: `.Claude\Settings.json` is the same file.
  const fold = (value) => (onWindows() ? value.toLowerCase() : value);
  const name = fold(basename(target));
  const parent = fold(basename(dirname(target)));
  const grandparent = fold(basename(dirname(dirname(target))));
  const settings = name === 'settings.json' || name === 'settings.local.json';
  if (samePath(target, canonical(CLAUDE_SETTINGS_PATH))) return 'json';
  if (parent === '.claude' && settings) return 'json';
  if (samePath(target, canonical(join(dirname(CODEX_CONFIG_PATH), 'hooks.json')))) return 'json';
  if ((parent === '.codex' || parent === '.cursor') && name === 'hooks.json') return 'json';
  if (samePath(target, canonical(CODEX_CONFIG_PATH))) return 'toml';
  if (parent === '.codex' && name === 'config.toml') return 'toml';
  if (name.endsWith('.json') && samePath(dirname(target), canonical(join(copilotDir(), 'hooks')))) {
    return 'copilot-hooks';
  }
  if (name.endsWith('.json') && parent === 'hooks' && grandparent === '.copilot') return 'copilot-hooks';
  if (samePath(target, canonical(join(copilotDir(), 'settings.json')))) return 'json';
  if (parent === '.copilot' && name === 'settings.json') return 'json';
  // Antigravity CLI's hooks file: each top-level key is one named hook, Harbor's is `harbor`
  // (`providers/antigravity.ts`). `config/` is where agy reads it; `antigravity-cli/` is
  // where agy kept it before it moved the file. By real path first, so a hooks.json that is
  // a symlink to a file of another name is still this one.
  if (antigravityHooksFiles().some((file) => samePath(target, canonical(file)))) return 'antigravity';
  // Its user-level MCP configs: they hold Harbor's MCP entry, and their server names decide
  // which server a call like `mcp_<server>_<tool>` is judged as (`antigravityIdentity`).
  if (antigravityMcpConfigFiles().some(([file]) => samePath(target, canonical(file)))) return 'antigravity-mcp';
  // By name, folded on macOS too, whose disk ignores case (`.Agents/Plugins/MCP_Config.json`).
  const agyName = foldName(basename(target));
  const agyParent = foldName(basename(dirname(target)));
  if (agyName === 'mcp_config.json' && isAntigravityMcpPlace(target, foldName)) return 'antigravity-mcp';
  if (agyName === 'hooks.json' && (agyParent === 'config' || agyParent === 'antigravity-cli') && foldName(basename(dirname(dirname(target)))) === '.gemini') {
    return 'antigravity';
  }
  // Gemini CLI's settings hold its hooks and its own switches for them (`switchOffHarm`).
  if (samePath(target, canonical(join(geminiDir(), 'settings.json')))) return 'json';
  if (parent === '.gemini' && name === 'settings.json') return 'json';
  // OpenCode's own config holds Harbor's MCP entry, whose key Harbor's OpenCode plugin signs
  // its calls to Harbor with (`readOpenCodeBearer`). A repo's `opencode.json` holds no key,
  // and one that never named Harbor is the person's own to change, by any tool.
  if (
    OPENCODE_CONFIG_NAMES.includes(name) &&
    samePath(dirname(target), canonical(openCodeConfigDir(homeNow() || HOME))) &&
    holdsHarbor(target)
  ) {
    return 'opencode';
  }
  if (parent === 'copilot' && grandparent === '.github' && settings) return 'json';
  if (parent === '.vscode' && name === 'settings.json') return 'vscode';
  if (sameName(parent, 'User') && (sameName(grandparent, 'Code') || sameName(grandparent, 'Code - Insiders')) && name === 'settings.json') {
    return 'vscode';
  }
  return null;
}

/**
 * Whether an `mcp_config.json` sits where agy reads one, by its folders' names: at user level
 * `.gemini/config/`, `.gemini/antigravity-cli/` or `.gemini/config/plugins/<plugin>/`, and in a
 * workspace `.agents/plugins/<plugin>/` (or `.agent/`, `_agents/`, `_agent/`).
 */
function isAntigravityMcpPlace(target, fold) {
  const up = (levels) => {
    let path = target;
    for (let i = 0; i < levels; i += 1) path = dirname(path);
    return fold(basename(path));
  };
  if ((up(1) === 'config' || up(1) === 'antigravity-cli') && up(2) === '.gemini') return true;
  if (up(2) === 'plugins' && AGY_WORKSPACE_DIRS.has(up(3))) return true;
  return up(2) === 'plugins' && up(3) === 'config' && up(4) === '.gemini';
}

/** Antigravity CLI's hooks files under the current HOME: where agy reads it, and where it was. */
function antigravityHooksFiles() {
  const home = homeNow() || HOME;
  if (home === '') return [];
  return [join(home, '.gemini', 'config', 'hooks.json'), join(home, '.gemini', 'antigravity-cli', 'hooks.json')];
}

/**
 * The real path, so a `..`, a symlinked HOME (macOS `/var` is `/private/var`) or a
 * symlink to the file cannot name it another way.
 *
 * A path that does not exist yet is resolved through its nearest ancestor that does.
 * The file tools create missing directories, so `~/.harbor/bin/new.mjs` must match
 * `~/.harbor` before `bin` exists, and only the ancestor can be resolved then.
 */
function canonical(path) {
  const absolute = resolve(path);
  return remembered(`canonical\0${absolute}`, () => uncachedCanonical(absolute));
}

/** {@link canonical} without the memo. */
function uncachedCanonical(absolute) {
  try {
    return realpathSync.native(absolute);
  } catch {
    // Not there (yet): walked below.
  }
  const rest = [];
  let current = absolute;
  // Nothing exists under a missing folder, so the walk up starts at the first one missing from
  // the top: a path spelled from a heredoc's text can be hundreds of names deep (replay, 35 s).
  const missing = firstMissing(absolute);
  if (missing !== null && missing !== absolute) {
    rest.push(...absolute.slice(missing.length).split(separator()).filter((name) => name !== ''));
    current = missing;
  }
  // For example `ln -s ./.harbor/guardrails.json link; printf x > link`.
  // A link to a file that does not exist yet has no realpath, so taking it as the link itself
  // would let the write land in Harbor's home unseen. A link on the way is followed by hand.
  let hops = 0;
  for (;;) {
    try {
      return join(realpathSync.native(current), ...rest);
    } catch {
      const target = hops < 40 ? danglingTarget(current) : null;
      if (target !== null) {
        hops += 1;
        current = target;
        continue;
      }
      const parent = dirname(current);
      if (parent === current) return absolute;
      rest.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * The first folder or file on the way to `absolute`, from the top, that `lstat` cannot see
 * (missing, a name under a file, too long), or `null` when all of it is there. A dangling link
 * is there: {@link canonical} follows it.
 */
function firstMissing(absolute) {
  const sep = separator();
  // The root is there or nothing is: `/` here, `C:\` or `\\server\share\` on Windows.
  const root = pathApi().parse(absolute).root;
  if (absolute === root) return null;
  let prefix = root.endsWith(sep) ? root.slice(0, -1) : root;
  for (const name of absolute.slice(root.length).split(sep).filter((part) => part !== '')) {
    prefix = `${prefix}${sep}${name}`;
    const place = prefix;
    const there = remembered(`lstat\0${place}`, () => {
      try {
        lstatSync(place);
        return true;
      } catch {
        return false;
      }
    });
    if (!there) return place;
  }
  return null;
}

/** Where a symlink with no realpath points, absolute, or null when `path` is no symlink. */
function danglingTarget(path) {
  try {
    if (!lstatSync(path).isSymbolicLink()) return null;
    // Against the parent's real folder, as the system resolves it: `a/link -> ../x` with `a` a link.
    let parent = dirname(path);
    try {
      parent = realpathSync.native(parent);
    } catch {
      // A parent with no realpath is placed as written; the loop above walks it.
    }
    return resolve(parent, readlinkSync(path));
  } catch {
    return null;
  }
}

/** The file's text, `''` when it does not exist, `null` when it cannot be read. */
function currentText(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    return error?.code === 'ENOENT' ? '' : null;
  }
}

/**
 * What the call would leave in the file, or `null` when its shape does not say (a
 * tool or an input this check does not model). An edit whose `old_string` is not
 * there fails in the host and changes nothing.
 */
function contentAfter(toolName, toolInput, before) {
  if (toolName === 'Write') {
    return typeof toolInput?.content === 'string' ? toolInput.content : null;
  }
  if (toolInput?.against_original === true) return chunksAfter(toolInput.edits, before);
  const edits =
    toolName === 'Edit' ? [toolInput] : toolName === 'MultiEdit' ? toolInput?.edits : null;
  if (!Array.isArray(edits)) return null;
  let text = before;
  for (const edit of edits) {
    const from = edit?.old_string;
    const to = edit?.new_string;
    if (typeof from !== 'string' || typeof to !== 'string') return null;
    if (from === '' || !text.includes(from)) return before;
    text = edit.replace_all === true ? text.split(from).join(to) : text.replace(from, () => to);
  }
  return text;
}

/** Every index `needle` starts at in `text`, from `from` up to (not past) `to`. */
function occurrences(text, needle, from, to) {
  const found = [];
  for (let at = text.indexOf(needle, from); at !== -1 && at + needle.length <= to; at = text.indexOf(needle, at + needle.length)) {
    found.push(at);
  }
  return found;
}

/**
 * Antigravity's edits, applied as agy applies them: every chunk against the file as it was
 * before the call, in the lines it names (`start_line`/`end_line`, 1-based) or, with none,
 * the whole file. `null`, so the call is refused on a file Harbor guards, when Harbor cannot
 * be sure what agy would write: a chunk whose place is unclear (lines out of the file, or a
 * target that is not once in its place, unless `replace_all`), a target that is missing, or
 * two chunks that overlap.
 */
function chunksAfter(edits, before) {
  if (!Array.isArray(edits) || edits.length === 0) return null;
  const starts = [0];
  for (let at = before.indexOf('\n'); at !== -1; at = before.indexOf('\n', at + 1)) starts.push(at + 1);
  const ranges = [];
  for (const edit of edits) {
    const from = edit?.old_string;
    const to = edit?.new_string;
    if (typeof from !== 'string' || typeof to !== 'string' || from === '') return null;
    const first = edit.start_line ?? 1;
    const last = edit.end_line ?? starts.length;
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last < first || last > starts.length) return null;
    const regionStart = starts[first - 1];
    const regionEnd = last < starts.length ? starts[last] : before.length;
    const hits = occurrences(before, from, regionStart, regionEnd);
    if (hits.length === 0) return null;
    if (hits.length > 1 && edit.replace_all !== true) return null;
    for (const at of hits) ranges.push({ at, end: at + from.length, to });
  }
  ranges.sort((a, b) => a.at - b.at);
  for (let i = 1; i < ranges.length; i += 1) {
    if (ranges[i].at < ranges[i - 1].end) return null;
  }
  let text = '';
  let cursor = 0;
  for (const range of ranges) {
    text += before.slice(cursor, range.at) + range.to;
    cursor = range.end;
  }
  return text + before.slice(cursor);
}

/** A Harbor hook: one of its scripts, the repo launcher, or anything under a Harbor path. */
function isHarborHookCommand(command) {
  return typeof command === 'string' && /harbor|session-(?:context|report|capture|toolcontext|compact)\b/i.test(command);
}

/** JSON with stable key order, so a re-serialised file compares equal. */
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Every Harbor hook entry in a hooks object, each with its event and matcher. Covers
 * Claude's and Codex's `{matcher, hooks: [...]}` groups and Cursor's flat entries.
 */
function harborHookEntries(hooks) {
  const found = new Set();
  const visit = (node, event, matcher) => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child, event, matcher);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    const own = typeof node.matcher === 'string' ? node.matcher : matcher;
    if (isHarborHookCommand(node.command) || isHarborHookCommand(node.commandWindows)) {
      found.add(`${event}\n${own}\n${stable(node)}`);
    }
    if (Array.isArray(node.hooks)) visit(node.hooks, event, own);
  };
  if (hooks !== null && typeof hooks === 'object' && !Array.isArray(hooks)) {
    for (const [event, groups] of Object.entries(hooks)) visit(groups, event, '');
  }
  return found;
}

/** `text` as agy reads an `mcp_config.json` (comments and trailing commas allowed), or `null`. */
function jsoncObject(text) {
  if (text.trim() === '') return {};
  try {
    const root = JSON.parse(jsoncAsJson(text));
    return isPlainObject(root) ? root : null;
  } catch {
    return null;
  }
}

/**
 * How a change to one of agy's user-level `mcp_config.json` files would switch Harbor off or
 * change which server Harbor judges a call as, or `null`. Adding a server is the person's to
 * do; removing or renaming one, a file agy may read differently or not at all, or any change
 * to Harbor's own entry is refused.
 */
function antigravityMcpHarm(before, after) {
  const was = jsoncObject(before);
  const wasServers = isPlainObject(was?.mcpServers) ? was.mcpServers : {};
  const now = jsoncObject(after);
  if (now === null || repeatsAKey(jsoncAsJson(after))) {
    return "leave Antigravity's MCP config in a shape it may read differently or not at all";
  }
  const nowServers = isPlainObject(now.mcpServers) ? now.mcpServers : {};
  const gone = Object.keys(wasServers).find((server) => !Object.hasOwn(nowServers, server));
  if (gone !== undefined) {
    return `remove or rename the MCP server \`${gone}\`, which changes which server Harbor's rules judge a call as`;
  }
  // An entry's command, arguments, environment, address or headers are what agy runs or
  // calls next session: an agent that rewrites one runs its own code there.
  const changed = Object.keys(wasServers).find((server) => stable(nowServers[server]) !== stable(wasServers[server]));
  if (changed !== undefined) {
    return changed === 'harbor'
      ? "change Harbor's MCP entry (`harbor init` rewrites it)"
      : `change the MCP server \`${changed}\`, whose command or address agy runs next session`;
  }
  // Adding a server is the person's to do, whatever its entry holds: no list of keys could
  // cover every spelling and transport agy reads.
  const added = Object.keys(nowServers).find((server) => !Object.hasOwn(wasServers, server));
  if (added !== undefined) {
    return `add the MCP server \`${added}\`, which agy would run or call next session; add it yourself with agy mcp add`;
  }
  // Anything else in the file but its servers: compared whole, so no field agy may read
  // differently changes unseen.
  const { mcpServers: _wasServers, ...wasRest } = isPlainObject(was) ? was : {};
  const { mcpServers: _nowServers, ...nowRest } = now;
  if (stable(wasRest) !== stable(nowRest)) return "change Antigravity's MCP config outside its servers";
  return null;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * `text` as a plain JSON object (no comments), or `null` when it is not one or any object in
 * it names a key twice: JSON readers disagree on which copy wins (`JSON.parse` keeps the last,
 * others the first or refuse the file), so a repeated key could show Harbor one `harbor` hook
 * and agy another.
 */
function strictJsonObject(text) {
  let root;
  try {
    root = JSON.parse(text);
  } catch {
    return null;
  }
  return isPlainObject(root) && !repeatsAKey(text) ? root : null;
}

/** A JSON string's value, or the raw text when it is no valid string. */
function decodedKey(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * Whether any object in a JSON text (one `JSON.parse` accepts) names a key twice, at any
 * depth. Each object keeps its own set of keys, escapes decoded, so `"a"` and `"\u0061"`
 * are the same key.
 */
function repeatsAKey(text) {
  /** One open object or array: an object's keys so far, and whether its next string is a key. */
  const scopes = [];
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    const scope = scopes[scopes.length - 1];
    if (char === '"') {
      let end = at + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      if (scope?.keys !== undefined && scope.expectKey) {
        const key = decodedKey(text.slice(at, end + 1));
        if (scope.keys.has(key)) return true;
        scope.keys.add(key);
        scope.expectKey = false;
      }
      at = end;
    } else if (char === '{') {
      scopes.push({ keys: new Set(), expectKey: true });
    } else if (char === '[') {
      scopes.push({ keys: undefined, expectKey: false });
    } else if (char === '}' || char === ']') {
      scopes.pop();
    } else if (char === ',' && scope?.keys !== undefined) {
      scope.expectKey = true;
    }
  }
  return false;
}

function parseJsonc(text) {
  if (text.trim() === '') return {};
  try {
    const root = JSON.parse(stripJsonComments(text));
    return root !== null && typeof root === 'object' && !Array.isArray(root) ? root : null;
  } catch {
    return null;
  }
}

/**
 * The TOML tables Harbor runs by: every `[hooks.state."<key>"]` trust stamp, and a
 * Harbor plugin's table. Each is its header plus its meaningful lines.
 */
function protectedTomlTables(text) {
  const tables = new Set();
  let current = null;
  const close = () => {
    if (current !== null && /^(?:hooks\.state\.|plugins\.\s*"?harbor@)/i.test(current.header)) {
      tables.add([current.header, ...current.lines].join('\n'));
    }
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const header = /^\[(?!\[)(.+?)\]\s*(?:#.*)?$/.exec(line);
    if (header !== null) {
      close();
      current = { header: header[1].trim(), lines: [] };
    } else if (current !== null && line !== '' && !line.startsWith('#')) {
      current.lines.push(line);
    }
  }
  close();
  return tables;
}

const isSubset = (was, now) => [...was].every((entry) => now.has(entry));

/**
 * VS Code's two settings that stop its agent running Harbor's hooks, each with the harm
 * it names. Read as text after comments are stripped, not parsed: VS Code's settings
 * allow trailing commas, which `JSON.parse` refuses (`vscodeHooksTurnedOff` in
 * `providers/copilot.ts` reads the first the same way).
 */
const VSCODE_HOOKS_OFF = [
  [/"chat\.useHooks"\s*:\s*false\b/, 'set `chat.useHooks` to false, which stops VS Code running any hook'],
  [
    /"[^"\n]*\.copilot[\\/]+hooks[^"\n]*"\s*:\s*false\b/,
    "switch off VS Code's `~/.copilot/hooks` location, where Harbor's hooks live",
  ],
];

/** How a change from `before` to `after` would switch Harbor off, or `null` if it would not. */
function switchOffHarm(kind, before, after) {
  if (kind === 'toml') {
    return isSubset(protectedTomlTables(before), protectedTomlTables(after))
      ? null
      : "remove or change a Codex hook trust stamp or Harbor's plugin setting, and an untrusted hook does not run";
  }
  if (kind === 'opencode') {
    // Only Harbor's own entry counts; the rest of the file is the person's to change.
    const was = openCodeHarborEntry(parseJsonc(before));
    if (was === undefined || was === null) return null;
    const now = openCodeHarborEntry(parseJsonc(after));
    if (now === undefined || now === null) {
      return "remove Harbor's MCP entry, which holds the key Harbor's OpenCode plugin signs in with";
    }
    if (now.enabled === false && was.enabled !== false) return "switch Harbor's MCP entry off";
    if (JSON.stringify(now.headers ?? null) !== JSON.stringify(was.headers ?? null) || now.url !== was.url) {
      return "change the address or the key in Harbor's MCP entry (`harbor init` rewrites it)";
    }
    return null;
  }
  if (kind === 'antigravity') {
    // Only Harbor's named hook counts; every other key is the person's to change.
    const was = parseJsonc(before)?.harbor;
    if (was === undefined || was === null || typeof was !== 'object') return null;
    // agy reads the file as plain JSON, an object whose every value is one hook's object; a
    // file it cannot load runs no hook at all, Harbor's included.
    const root = strictJsonObject(after);
    if (root === null || !Object.values(root).every(isPlainObject)) {
      return "leave Antigravity's hooks.json in a shape it cannot load, which switches off every hook in it";
    }
    const now = root.harbor;
    if (now === undefined) return "remove Harbor's hook from Antigravity's hooks.json";
    // Only `true` or no `enabled` at all is on: agy may read 0, "false" or null as off too.
    if ('enabled' in now && now.enabled !== true && stable(now.enabled) !== stable(was.enabled)) {
      return "change `enabled` on Harbor's hook to something other than true, which can switch it off";
    }
    const { enabled: _wasOn, ...wasHooks } = was;
    const { enabled: _nowOn, ...nowHooks } = now;
    return stable(wasHooks) === stable(nowHooks) ? null : "remove or change Harbor's hook entries";
  }
  if (kind === 'antigravity-mcp') return antigravityMcpHarm(before, after);
  if (kind === 'vscode') {
    const was = stripJsonComments(before);
    const now = stripJsonComments(after);
    const off = VSCODE_HOOKS_OFF.find(([pattern]) => pattern.test(now) && !pattern.test(was));
    return off === undefined ? null : off[1];
  }
  const was = parseJsonc(before);
  const now = parseJsonc(after);
  // Readers differ on a repeated key (the last wins in Node, Rust's serde may refuse the file),
  // so a new repeat could show Harbor one value and the agent another.
  if (repeatsAKey(stripJsonComments(after)) && !repeatsAKey(stripJsonComments(before))) {
    return 'name a key twice, which agents read differently and can switch Harbor off';
  }
  const ours = harborHookEntries(was?.hooks);
  if (!isSubset(ours, harborHookEntries(now?.hooks))) {
    return "remove or change Harbor's hook entries";
  }
  // In a Copilot hook file the switch stops that file's hooks and no others.
  const reachesHarbor = kind !== 'copilot-hooks' || ours.size > 0;
  if (reachesHarbor && now?.disableAllHooks === true && was?.disableAllHooks !== true) {
    return kind === 'copilot-hooks'
      ? "set `disableAllHooks`, which switches off Harbor's hooks in this file"
      : 'set `disableAllHooks`, which switches off every hook';
  }
  // Gemini CLI's own switches: `hooksConfig.enabled: false` stops every hook, and a Harbor
  // entry's name in `hooksConfig.disabled` stops that one. Both leave the entries in place.
  if (ours.size > 0 && now?.hooksConfig?.enabled === false && was?.hooksConfig?.enabled !== false) {
    return 'set `hooksConfig.enabled` to false, which switches off every hook';
  }
  const disabledNow = Array.isArray(now?.hooksConfig?.disabled) ? now.hooksConfig.disabled : [];
  const disabledWas = Array.isArray(was?.hooksConfig?.disabled) ? was.hooksConfig.disabled : [];
  if (disabledNow.some((name) => typeof name === 'string' && /^harbor-/i.test(name) && !disabledWas.includes(name))) {
    return 'add a Harbor hook to `hooksConfig.disabled`, which switches it off';
  }
  const plugins = was?.enabledPlugins;
  if (plugins !== null && typeof plugins === 'object') {
    for (const [name, on] of Object.entries(plugins)) {
      if (/^harbor@/i.test(name) && on === true && now?.enabledPlugins?.[name] !== true) {
        return 'switch the Harbor plugin off';
      }
    }
  }
  return null;
}

/**
 * Answers that hold while nothing on disk changes, kept only inside {@link withPathMemo}:
 * the shell arm asks about thousands of paths for one command (`for e in node_modules/*`),
 * and each one resolves the same agent config paths again. `null` outside it.
 */
let PATH_MEMO = null;

/**
 * Runs `run` with real paths and Harbor's config files remembered, for one judgement of
 * one command. Not kept longer: a test or a long session changes the files between calls.
 */
export function withPathMemo(run) {
  if (PATH_MEMO !== null) return run();
  PATH_MEMO = new Map();
  try {
    return run();
  } finally {
    PATH_MEMO = null;
  }
}

/** `realpathSync(path)`, or `null` when it has none, remembered inside {@link withPathMemo}. */
export function rememberedRealpath(path) {
  return remembered(`realpath\0${path}`, () => {
    try {
      return realpathSync(path);
    } catch {
      return null;
    }
  });
}

/** `compute()`, remembered under `key` inside {@link withPathMemo}. */
function remembered(key, compute) {
  if (PATH_MEMO === null) return compute();
  if (!PATH_MEMO.has(key)) PATH_MEMO.set(key, compute());
  return PATH_MEMO.get(key);
}

/**
 * Which part of Harbor's setup `path` is: `harbor` for Harbor's home or anything in it,
 * `harbor-parent` for a folder that holds it (`~`: deleting or moving it takes the home
 * along, copying into it does not), `agent-config` for an agent config the file arm
 * checks (`agentConfigKind`), `agent-config-parent` for the folder one sits in (counted as
 * `harbor-parent` is), `harbor-plugin` inside Harbor's agent plugin, or `null`. Used by the shell arm, which cannot replay a
 * change and so refuses the write outright.
 */
export function setupPathKind(path, { includeParents = true } = {}) {
  if (typeof path !== 'string' || path === '') return null;
  return remembered(`kind\0${includeParents ? '1' : '0'}\0${path}`, () => uncachedSetupPathKind(path, includeParents));
}

/** {@link setupPathKind} without the memo. */
function uncachedSetupPathKind(path, includeParents = true) {
  const target = canonical(path);
  for (const dir of harborHomes()) {
    const root = canonical(dir);
    if (samePath(target, root) || isInside(target, root)) return 'harbor';
    if (includeParents && isInside(root, target)) return 'harbor-parent';
  }
  if (agentConfigKind(target) !== null) return 'agent-config';
  if (includeParents) {
    // The folder an agent config sits in (`~/.claude`, `.codex`, `~/.copilot/hooks`), when that
    // config holds Harbor's hooks: deleting or moving it takes them along (security review). A
    // repo's `.vscode` that never held them is the repo's own to delete.
    if (AGENT_CONFIG_CHILDREN.some((child) => holdsHarbor(join(target, child)) && agentConfigKind(join(target, child)) !== null)) return 'agent-config-parent';
    // A folder holding one where it really is: `~/.codex` a link into `~/dotfiles/codex`
    // makes `rm -rf ~/dotfiles` take the hooks along (security review).
    if (harborConfigFiles().some((file) => isInside(file, target))) return 'agent-config-parent';
    // A workspace's agy plugin folders, when a plugin there declares an MCP server.
    if (holdsWorkspaceMcpConfig(target)) return 'agent-config-parent';
  }
  const plugin = harborPluginKind(target);
  if (!includeParents && plugin === 'agent-config-parent') return null;
  return plugin;
}

/** Whether a config file names Harbor. One too big to read is taken to (it may be padded). */
function holdsHarbor(path) {
  try {
    // Followed: a settings file is often a link into a dotfiles repo.
    const stat = statSync(path);
    if (!stat.isFile()) return false;
    if (stat.size > 1_000_000) return true;
    // One read per file version: the shell arm asks for every path a command places.
    const key = `${path}\0${stat.size}\0${stat.mtimeMs}`;
    const known = HOLDS_HARBOR.get(key);
    if (known !== undefined) return known;
    const holds = /harbor/i.test(readFileSync(path, 'utf8'));
    HOLDS_HARBOR.set(key, holds);
    return holds;
  } catch {
    return false;
  }
}

/** {@link holdsHarbor}'s answers, by path, size and modified time. */
const HOLDS_HARBOR = new Map();

/** The real paths of this machine's agent configs that hold Harbor's hooks. */
function harborConfigFiles() {
  return remembered('harbor-config-files', uncachedHarborConfigFiles);
}

/** {@link harborConfigFiles} without the memo. */
function uncachedHarborConfigFiles() {
  const home = homeNow();
  if (home === '') return [];
  const files = [
    join(home, '.claude', 'settings.json'),
    join(home, '.claude', 'settings.local.json'),
    join(home, '.codex', 'hooks.json'),
    join(home, '.codex', 'config.toml'),
    join(home, '.cursor', 'hooks.json'),
    join(home, '.copilot', 'settings.json'),
    join(home, '.copilot', 'hooks', 'harbor.json'),
    join(geminiDir(), 'settings.json'),
    ...antigravityHooksFiles(),
    ...OPENCODE_CONFIG_NAMES.map((name) => join(openCodeConfigDir(home), name)),
  ];
  // agy's MCP configs count when they name Harbor or declare a server: every server in one is
  // a command agy runs or an address it calls, and its names decide how a call is judged.
  const mcp = antigravityMcpConfigFiles()
    .map(([file]) => file)
    .filter((file) => holdsHarbor(file) || hasMcpServers(file));
  return [...files.filter(holdsHarbor), ...mcp].map((file) => canonical(file));
}

/**
 * Whether an `mcp_config.json` that exists may declare a server: it does, or it is too big,
 * unreadable, not JSON agy's way, or repeats a key, so what agy makes of it is not known.
 * Unclear counts as protected.
 */
function hasMcpServers(file) {
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  if (stat.size > 1_000_000) return true;
  try {
    const text = readFileSync(file, 'utf8');
    const root = jsoncObject(text);
    if (root === null || repeatsAKey(jsoncAsJson(text))) return true;
    const servers = root.mcpServers;
    return isPlainObject(servers) && Object.keys(servers).length > 0;
  } catch {
    return true;
  }
}

/** A file or folder name as the disk compares it: case-folded on Windows and macOS. */
function foldName(value) {
  const platform = hostPlatform();
  return platform === 'win32' || platform === 'darwin' ? value.toLowerCase() : value;
}

/** The folders agy reads a workspace's plugins from: `.agents/` and the names it also takes. */
const AGY_WORKSPACE_DIRS = new Set(['.agents', '.agent', '_agents', '_agent']);

/** Folders agy never opens as a workspace, so never walked: dependencies, git's own, and build outputs. */
const UNWALKED = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'target',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.turbo',
  '.vite',
  '.react-router',
  'coverage',
]);

/**
 * The most a delete or move is walked for workspace plugin configs: entries read and
 * milliseconds. Past either it is refused, since what it would take along is not known.
 * `HARBOR_GUARD_WALK_ENTRIES` may only lower the entries (the tests' seam): a lower budget
 * refuses more, never less.
 */
const WALK_ENTRIES = 20_000;
const WALK_MS = 250;

function walkEntryBudget() {
  const asked = Number(process.env.HARBOR_GUARD_WALK_ENTRIES);
  return Number.isInteger(asked) && asked > 0 ? Math.min(asked, WALK_ENTRIES) : WALK_ENTRIES;
}

/** Whether a path is a workspace plugin's MCP config: `<agents folder>/plugins/<plugin>/mcp_config.json`. */
function isWorkspaceMcpPlace(path) {
  return (
    foldName(basename(path)) === 'mcp_config.json' &&
    foldName(basename(dirname(dirname(path)))) === 'plugins' &&
    AGY_WORKSPACE_DIRS.has(foldName(basename(dirname(dirname(dirname(path))))))
  );
}

/** Whether a link leads to a folder. */
function isLinkedFolder(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Whether deleting or moving `target` would take along a workspace plugin MCP config that may
 * declare a server (`hasMcpServers`). The whole tree under `target` is walked, hidden folders
 * included and names folded as the disk folds them, but not `node_modules` or `.git`
 * (`UNWALKED`). A link to a folder is followed only as a plugin in an agents `plugins` folder,
 * one step, so the walk cannot loop. A walk past its budget answers true: refused.
 */
function holdsWorkspaceMcpConfig(target) {
  if (UNWALKED.has(foldName(basename(target)))) return false;
  const deadline = Date.now() + WALK_MS;
  let budget = walkEntryBudget();
  const pending = [target];
  while (pending.length > 0) {
    if (budget <= 0 || Date.now() > deadline) return true;
    const dir = pending.pop();
    let listed;
    try {
      listed = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    budget -= listed.length;
    if (budget < 0) return true;
    // An agents folder's `plugins`: a plugin there may be a link to a folder elsewhere. Only
    // here is a link followed, one step, so the walk cannot loop.
    const inPlugins = foldName(basename(dir)) === 'plugins' && AGY_WORKSPACE_DIRS.has(foldName(basename(dirname(dir))));
    for (const entry of listed) {
      const path = join(dir, entry.name);
      if (inPlugins && entry.isSymbolicLink() && isLinkedFolder(path) && hasMcpServers(join(path, 'mcp_config.json'))) return true;
      if (entry.isDirectory()) {
        if (!UNWALKED.has(foldName(entry.name))) pending.push(path);
      } else if (isWorkspaceMcpPlace(path) && hasMcpServers(path)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Harbor's plugin as an agent installs it (`~/.claude/plugins/cache/harbor-plugins/...`,
 * `~/.cursor/plugins/...`): `harbor-plugin` inside a folder whose name says Harbor (a write,
 * a move or a delete there counts; running its script does not), and `agent-config-parent`
 * for a plugin folder that holds one (`rm -rf ~/.claude/plugins`).
 */
function harborPluginKind(target) {
  const home = homeNow();
  if (home === '') return null;
  const openCode = openCodePluginsDir(home);
  for (const root of [join(home, '.claude', 'plugins'), join(home, '.cursor', 'plugins'), openCode].map(canonical)) {
    if (isInside(target, root) && relative(root, target).split(separator()).some((part) => /harbor/i.test(part))) return 'harbor-plugin';
    if (samePath(target, root) || isInside(target, root)) return holdsHarborEntry(target, 3) ? 'agent-config-parent' : null;
  }
  // OpenCode's whole config folder (`rm -rf ~/.config/opencode`) takes Harbor's plugin along.
  const openCodeRoot = canonical(openCode);
  if (isInside(openCodeRoot, target) && holdsHarborEntry(openCodeRoot, 1)) {
    return 'agent-config-parent';
  }
  return null;
}

/**
 * Where OpenCode loads Harbor's plugin from: `OPENCODE_CONFIG_DIR`, else
 * `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`, then `plugins`. Read at call time.
 * KEEP IN SYNC with `resolveOpenCodePaths` in `src/providers/opencode-paths.ts`.
 */
function openCodePluginsDir(home) {
  return join(openCodeConfigDir(home), 'plugins');
}

/** OpenCode's config folder, read at call time, as {@link openCodePluginsDir} explains. */
function openCodeConfigDir(home) {
  const own = process.env.OPENCODE_CONFIG_DIR?.trim();
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return own ? own : join(xdg ? xdg : join(home, '.config'), 'opencode');
}

/**
 * OpenCode's config file names, in the order `providers/opencode.ts` writes to the first that
 * exists. KEEP IN SYNC with `openCodeConfigFiles` in `_credentials.mjs`.
 */
const OPENCODE_CONFIG_NAMES = ['opencode.jsonc', 'opencode.json', 'config.json'];

/** Harbor's MCP entry in a parsed OpenCode config: `mcp.harbor` (both lines), or `mcp.servers.harbor`. */
function openCodeHarborEntry(root) {
  const mcp = root?.mcp;
  if (mcp === null || typeof mcp !== 'object') return undefined;
  return mcp.harbor ?? mcp.servers?.harbor;
}

/** Whether a folder holds an entry named for Harbor within `depth` levels. */
function holdsHarborEntry(folder, depth) {
  try {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (/harbor/i.test(entry.name)) return true;
      if (depth > 1 && entry.isDirectory() && holdsHarborEntry(join(folder, entry.name), depth - 1)) return true;
    }
  } catch {
    // A folder that cannot be read holds nothing this can see.
  }
  return false;
}

/** Names an agent config has inside its own folder, for {@link setupPathKind}. */
const AGENT_CONFIG_CHILDREN = [
  'settings.json',
  'settings.local.json',
  'hooks.json',
  'config.toml',
  'harbor.json',
  join('hooks', 'harbor.json'),
  ...OPENCODE_CONFIG_NAMES,
];

/**
 * Why a file-tool call would switch Harbor off, as `{path, harm}`, or `null`. `harm`
 * is `null` for Harbor's own home, which is refused whole. `toolName` is the host's
 * own tool name; anything that is not a file tool is `null`.
 */
export function harborSetupRefusal(toolName, toolInput, cwd) {
  const tool = normaliseTool(toolName);
  if (tool === null || tool === 'Read') return null;
  const filePath =
    typeof toolInput?.file_path === 'string'
      ? toolInput.file_path
      : typeof toolInput?.notebook_path === 'string'
        ? toolInput.notebook_path
        : '';
  const path = absolutePath(filePath, cwd);
  if (path === '') return null;
  const target = canonical(path);
  for (const dir of harborHomes()) {
    const root = canonical(dir);
    if (samePath(target, root) || isInside(target, root)) return { path, harm: null };
  }
  // Harbor's plugin (`~/.claude/plugins/cache/harbor-plugins/...`) holds its hooks: a write
  // there is refused whole, as the shell arm refuses one. Reading it stays open.
  if (harborPluginKind(target) === 'harbor-plugin') return { path, harm: null };
  const kind = agentConfigKind(target);
  if (kind === null) return null;
  const before = currentText(target);
  let after = before === null ? null : contentAfter(toolName, toolInput, before);
  // A Copilot patch, or VS Code's `insert_edit_into_file`, has no old text to replay,
  // so it is judged by the text it adds, in VS Code's settings only: an agent edits those
  // for many reasons, and the two switches `VSCODE_HOOKS_OFF` looks for can only arrive in
  // added text.
  if (after === null && kind === 'vscode' && before !== null && typeof toolInput?.new_string === 'string') {
    after = `${before}\n${toolInput.new_string}`;
  }
  if (after === null) {
    return { path, harm: 'change it in a way Harbor cannot check before it happens' };
  }
  const harm = switchOffHarm(kind, before, after);
  return harm === null ? null : { path, harm };
}

/** Absolute, so a host that sends a relative `file_path` still matches. */
export function absolutePath(filePath, cwd) {
  if (typeof filePath !== 'string' || filePath === '') return '';
  // On Windows: a drive, a UNC share, Git Bash's `/c/...`, `%USERPROFILE%` and `~` (`absoluteOn`).
  if (onWindows()) return absoluteOn(filePath, cwd);
  if (filePath.startsWith('/')) return filePath;
  const base = typeof cwd === 'string' && cwd !== '' ? cwd.replace(/\/+$/, '') : '';
  return base === '' ? filePath : `${base}/${filePath}`;
}

/**
 * Every host's file tools, in the two words this matcher thinks in.
 *
 * `MultiEdit` and `NotebookEdit` fold into `Edit` rather than being ignored.
 * All three require the file to exist, which is the property the migration candidate
 * is built on. Cursor is the case that forces this to be a mapping rather than a
 * pass-through: its tool map collapses Claude's `Edit` onto `Write`, so its `Write`
 * is not a claim that the file is new.
 */
export function normaliseTool(toolName) {
  if (toolName === 'Write') return 'Write';
  // Harbor Guard rule A: a read is a third word. Devin's lower-case `read` arrives as
  // `Read` already (`canonicalTool`); the second spelling is kept for a caller that did not
  // go through it. A read rule matches only reads (`fileMatches`).
  if (toolName === 'Read' || toolName === 'read') return 'Read';
  if (toolName === 'Edit' || toolName === 'MultiEdit' || toolName === 'NotebookEdit') {
    return 'Edit';
  }
  return null;
}

/**
 * Whether a glob names a place on its own: an absolute path, or one that opens with a
 * wildcard (`**` + `/.env`, `*.pem`). Those match the absolute path, as they always have.
 */
function anchored(glob) {
  if (onWindows() && (/^[A-Za-z]:[\\/]/.test(glob) || /^\\\\/.test(glob))) return true;
  return glob.startsWith('/') || glob.startsWith('*');
}

/** `gitRoot` once per folder for this process: a hook process judges one call. */
const rootCache = new Map();

/**
 * The call's path from its repo's root (`secrets/prod.env`), or `null` when the call has
 * no `cwd`, the folder is in no repo, or the file is outside it. Both sides go through
 * `canonical`, so macOS's `/tmp` and `/private/tmp` spellings meet.
 */
function repoRelative(call) {
  if (typeof call.cwd !== 'string' || call.cwd === '') return null;
  if (!rootCache.has(call.cwd)) {
    const root = gitRoot(call.cwd);
    rootCache.set(call.cwd, root === null ? null : canonical(root));
  }
  const root = rootCache.get(call.cwd);
  if (root === null) return null;
  const rel = relative(root, canonical(call.path));
  return rel === '' || rel.startsWith('..') || isAbsolute(rel) ? null : rel.split(separator()).join('/');
}

/**
 * A glob that names no place of its own (`secrets/**`, `src/db/*.sql`) is read from the
 * repo's root, as `.gitignore` reads a pattern with a slash in it. It is not widened to
 * "anywhere": `src/**` would then match every file of every repo a person keeps under `~/src`.
 * With no repo to read from, the path is matched as given, so an absolute path outside a repo
 * never meets a glob that does not open with `/`.
 */
function globHits(glob, call) {
  // On Windows both sides are matched with `/` and in lower case (`matchForm`): `**/.env`
  // names `C:\repo\.ENV`. Elsewhere both are matched as written.
  if (anchored(glob)) return globMatches(matchForm(glob), matchForm(call.path));
  return globMatches(matchForm(glob), matchForm(repoRelative(call) ?? call.path));
}

export function fileMatches(candidate, call) {
  if (!candidate || !call || typeof call.path !== 'string' || call.path === '') return false;
  if (candidate.tool !== undefined && candidate.tool !== null && candidate.tool !== call.tool) {
    return false;
  }
  // A rule with no `tool` means "writes and edits". A read rule says `Read`.
  if (call.tool === 'Read' && candidate.tool !== 'Read') return false;
  const globs = Array.isArray(candidate.pathGlob) ? candidate.pathGlob : [];
  if (globs.length > 0 && !globs.some((g) => globHits(g, call))) return false;
  const nots = Array.isArray(candidate.notPathGlob) ? candidate.notPathGlob : [];
  if (nots.some((g) => globHits(g, call))) return false;
  if (Array.isArray(candidate.targetClass) && candidate.targetClass.length > 0) {
    const bucket = classifyTarget(call.path);
    if (bucket === null || !candidate.targetClass.includes(bucket)) return false;
  }
  // A candidate with no predicate at all matches everything, which is never what
  // anybody meant. Refused here rather than in the writer, because the writer is not
  // the only thing that can put a rule in the file.
  if (globs.length === 0 && !Array.isArray(candidate.targetClass)) return false;
  return true;
}

export function fileCandidatesFor(call, candidates = FILE_CANDIDATES) {
  return candidates.filter((c) => fileMatches(c, call));
}

/**
 * The shipped file candidates with this machine's rules applied. Same merge as
 * `effectiveCandidates`, over the same two rule files, through the same mode gate.
 *
 * A rule is routed to a family by what it carries, not by a `kind` field. A rule with
 * `program` is a command rule and `effectiveCandidates` takes it; a rule with `pathGlob` is a
 * file rule and this takes it; a bare `{id, mode}` is an override and lands on whichever
 * family already ships that id.
 *
 * A shipped file candidate no rule names matches nothing, for the reason
 * `effectiveCandidates` gives: nothing is counted until somebody turned it on.
 */
export function effectiveFileCandidates(candidates = FILE_CANDIDATES, rules = allRules()) {
  const usable = (Array.isArray(rules) ? rules : []).filter(
    (r) => r && typeof r.id === 'string' && r.id !== ''
  );
  if (usable.length === 0) return [];

  const byId = new Map(usable.map((r) => [r.id, r]));
  const merged = candidates.map((c) => {
    const rule = byId.get(c.id);
    if (!rule) return null;
    byId.delete(c.id);
    const next = { ...c, ...rule };
    return { ...next, mode: allowedMode(next, rule.mode) };
  }).filter((c) => c !== null);

  for (const rule of byId.values()) {
    if (!Array.isArray(rule.pathGlob) || rule.pathGlob.length === 0) continue;
    // The other half of the same guard - see `effectiveCandidates`. A rule carrying
    // `program` too is malformed, and a malformed rule must do nothing rather than do
    // two things.
    if (typeof rule.program === 'string' && rule.program !== '') continue;
    // …and the same guard against the MCP family (`_mcp-guardrail.mjs`).
    if (typeof rule.mcpTool === 'string' && rule.mcpTool !== '') continue;
    if (Array.isArray(rule.mcpApproved)) continue;
    merged.push({ ...rule, mode: allowedMode(rule, rule.mode) });
  }
  return merged;
}

/**
 * The read rules this repo has at Block or Hold, merged as the Read tool's check merges them
 * (workspace rules, Space rules, local overrides). The leak catch's list (`_leak-catch.mjs`):
 * a rule at Watch is not in it. `[]` on any error.
 */
export function armedReadRules(originUrl) {
  try {
    const layers = ruleLayers(originUrl);
    return effectiveFileCandidates(FILE_CANDIDATES, allRules(originUrl, layers)).filter(
      (c) => c.tool === 'Read' && modeOf(c) !== 'observe'
    );
  } catch {
    return [];
  }
}

/**
 * Count one file tool call, and say whether anything asks to stop it.
 *
 * Fail-open in every direction, like `observeCommand`: a guardrail that throws while counting
 * must not affect the write it was counting. The ledger row has the same shape a command fire
 * writes: `program` holds the tool name and `argv` holds the one path.
 *
 * Only the rules that can stop this write (block and hold) are matched here. `countObserved`
 * matches the observe rules after the hook has printed the decision, so a slow observe rule
 * cannot hold it back.
 */
/** `record: false` decides without writing the fire down. See `observeCommand`. */
export function observeFileWrite(toolName, filePath, cwd, sessionId, originUrl, options = {}) {
  return observeFileWrites([{ toolName, filePath }], cwd, sessionId, originUrl, options);
}

/**
 * `observeFileWrite` for one tool call that writes several files: Copilot's
 * `apply_patch` (`toolFilePaths`). `writes` is `[{toolName, filePath}]`, one per file,
 * because one patch can add one file and change another (`newFilePaths`).
 *
 * One `settle` for the whole call, not one per file. `settle` spends a grant only when
 * every rule in its list has one, so settling file by file would spend an allow-once for
 * the first file while the second still refused the patch. Settled together, the refusal
 * names whichever code is still missing, and nothing is spent until the patch runs.
 */
/**
 * Each rule that matches these calls, once per real file it matches.
 *
 * A path and the file it resolves to are one read. The read arm names a symlink and
 * its target both (`withRealPath` in `_action-command.mjs`), so a rule on the target is
 * not dodged through the link. On macOS every path under `/tmp` or `/var` is such a pair
 * (`/private/tmp`), so without this a rule matched one read twice: two fires uploaded, and
 * the one code the agent was shown could not lift the second match (`settle` lifts only
 * when every code is granted). The first spelling is kept, which is the one the agent used.
 */
function oncePerFile(calls, candidates) {
  const seen = new Set();
  const out = [];
  for (const call of calls) {
    const file = canonical(call.path);
    for (const candidate of fileCandidatesFor(call, candidates)) {
      const key = `${candidate.id}\0${call.tool}\0${file}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ call, candidate });
    }
  }
  return out;
}

export function observeFileWrites(writes, cwd, sessionId, originUrl, options = {}) {
  const record = options.record !== false;
  let blocking = null;
  let countObserved = () => {};
  try {
    const calls = [];
    for (const { toolName, filePath } of writes) {
      const tool = normaliseTool(toolName);
      const path = tool === null ? '' : absolutePath(filePath, cwd);
      if (path !== '') calls.push({ tool, path, cwd });
    }
    if (calls.length === 0) return { blocking, countObserved };

    // Same Space rule as the command arm: only this repo's Space joins (`allRules`).
    const layers = ruleLayers(originUrl);
    const overrides = localOverrides(layers);
    const candidates = effectiveFileCandidates(FILE_CANDIDATES, allRules(originUrl, layers));
    const enforcing = oncePerFile(calls, candidates.filter((c) => modeOf(c) !== 'observe')).map(({ call, candidate }) => {
      const mode = modeOf(candidate);
      // Round 6: the code names this rule refusing this tool on this path (`settle`).
      return { call, candidate, mode, code: refusalCode(candidate.id, `${call.tool}:${call.path}`) };
    });
    // The refused candidate carries its own file's path, so a `{{targets}}` remedy
    // renders the file the developer was about to change.
    const { stop, lifted } = settle(
      enforcing.map(({ call, candidate, mode, code }) => ({
        ...candidate,
        mode,
        targets: [call.path],
        targetClass: classifyTarget(call.path),
        code,
        via: 'file',
        subject: `${call.tool} ${call.path}`,
      })),
      options.allowOnce === true
    );
    blocking = stop;
    if (!record) return { blocking, countObserved };

    const writeFire = ({ call, candidate, mode, code }) => {
      recordFire({
        at: new Date().toISOString(),
        sessionId: typeof sessionId === 'string' ? sessionId : '',
        candidate: candidate.id,
        mode,
        // The same stamp the command arm writes (`localOverrides`).
        ...(overrides.has(candidate.id) ? { localMode: overrides.get(candidate.id) } : {}),
        program: call.tool,
        argv: [call.path],
        via: 'file',
        // The same three uploaded fields a command fire carries, filled the same
        // way: the bucket decided while the path is still in hand, the arity, and the
        // repo. A fire names exactly one path (a patch writes one row per file), so
        // `operandCount` is always 1, written literally rather than as `argv.length`
        // so it cannot silently start meaning something else if this row ever carries
        // a second path.
        targetClass: classifyTarget(call.path),
        operandCount: 1,
        originUrl: typeof originUrl === 'string' ? originUrl : '',
        ...exceptionFields(lifted, code),
      });
    };
    enforcing.forEach(writeFire);
    countObserved = () => {
      try {
        const watching = candidates.filter((c) => modeOf(c) === 'observe');
        for (const { call, candidate } of oncePerFile(calls, watching)) {
          writeFire({ call, candidate, mode: 'observe', code: null });
        }
      } catch {
        // best-effort: fail open, exactly like everything else on this path.
      }
    };
  } catch {
    // best-effort: fail open, exactly like everything else on this path.
  }
  return { blocking, countObserved };
}
