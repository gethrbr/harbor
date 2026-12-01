// `~/.harbor/synced-origins.json` - the file the hooks read before every prompt.
//
// It carries three things in one file on purpose: the hooks must answer "should
// I do anything at all?" with a single local read, before any network call.
//
//   apiBase  where to POST (already ends in `/v1`)
//   origins  the engagement allowlist: repos this machine may talk about
//   pause    the off-switch, per repo and globally
//
// The pause state is local on purpose: a toggle that needs a round-trip fails
// exactly when the network does.

import { mkdir, readFile } from 'node:fs/promises';

import { updateFileLocked } from './lock.js';
import { OUTSIDE_REPOS_ORIGIN, normalizeOriginUrl } from './origin.js';
import { harborDir, syncedOriginsFile } from './paths.js';

/**
 * `off` stops both arms; `capture` keeps recall and records nothing; `on` is an
 * explicit un-pause.
 *
 * `on` is a stored value, not an absence, so `harbor on` inside a repo can beat
 * `harbor off --global`. Absence means "inherit", so deleting the entry would
 * inherit the global pause again.
 */
export type PauseMode = 'off' | 'capture' | 'on';

export interface PauseState {
  /** Machine-wide (`--global`). */
  readonly global: PauseMode | null;
  /** Keyed by normalised origin URL. */
  readonly repos: Readonly<Record<string, PauseMode>>;
}

export interface SyncedConfig {
  readonly apiBase: string;
  readonly origins: readonly string[];
  readonly pause: PauseState;
  /**
   * Whether the hooks show the person the receipt: the rules each answer
   * used, and each learning the agent saves (`hooks/_receipt.mjs`).
   * Default on. `harbor off --receipt` writes the `false` that turns it off.
   *
   * It lives here, not as a hand-edited key, because `serialise` drops every key
   * it does not know.
   */
  readonly receipt: boolean;
  /**
   * Whether this machine will let a guardrail stop a command.
   *
   * Default on: a refusal already needs a person to have set that matcher to
   * `block` in this workspace, and the refusal names its own off switch.
   *
   * Read as `!== false`, so the explicit opt-out is what must survive: `serialise`
   * writes a closed object, so this field is where a machine's `false` lives or
   * the next `bind` / `on` / `off` erases it.
   */
  readonly toolGuard: boolean;
  /**
   * The name of the Space the workspace sends work outside a repo to, when
   * `origins` holds {@link OUTSIDE_REPOS_ORIGIN}. Only for the lines a person
   * reads; the key in `origins` is what turns the hooks on. Absent when the
   * setting is off or the server sent no name.
   *
   * Same trap as `receipt` above: `serialise` writes a closed object, so every
   * writer that rebuilds `origins` from the bindings must set or clear this too
   * (`allowlistFromBindings`).
   */
  readonly outsideReposSpace?: string;
}

export const EMPTY_PAUSE: PauseState = { global: null, repos: {} };

/**
 * What an absent or unreadable config means.
 *
 * Named rather than repeated inline, so a new key's default is chosen in one
 * place. Both booleans default on.
 */
const EMPTY_CONFIG: SyncedConfig = {
  apiBase: '',
  origins: [],
  pause: EMPTY_PAUSE,
  receipt: true,
  toolGuard: true,
};

/** What the hooks resolve a repo to: two independent arms, both defaulting on. */
export interface RepoArms {
  readonly recall: boolean;
  readonly capture: boolean;
}

/**
 * Resolve the two arms for one repo.
 *
 * Repo wins over global, outright rather than merged, so `harbor on` in a repo
 * can un-pause a machine that was silenced with `--global`.
 */
export function resolveArms(pause: PauseState, originUrl: string): RepoArms {
  const mode = pause.repos[originUrl] ?? pause.global;
  if (mode === 'off') return { recall: false, capture: false };
  if (mode === 'capture') return { recall: true, capture: false };
  return { recall: true, capture: true };
}

const isMode = (value: unknown): value is PauseMode =>
  value === 'off' || value === 'capture' || value === 'on';

function parsePause(raw: unknown): PauseState {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return EMPTY_PAUSE;
  }
  const obj = raw as Record<string, unknown>;
  const global = isMode(obj.global) ? obj.global : null;
  const repos: Record<string, PauseMode> = {};
  const rawRepos = obj.repos;
  if (rawRepos !== null && typeof rawRepos === 'object' && !Array.isArray(rawRepos)) {
    for (const [key, value] of Object.entries(rawRepos as Record<string, unknown>)) {
      if (isMode(value)) repos[normalizeOriginUrl(key)] = value;
    }
  }
  return { global, repos };
}

/**
 * Why a read produced no config.
 *
 * `missing` and `damaged` are the same `null` to the hooks (a hook that cannot
 * read the allowlist no-ops either way) but must not be the same sentence to a
 * person. A truncated file (an interrupted write, a full disk) stops recall in
 * every repo, and `harbor bind` is the repair because it rewrites the file whole.
 */
export type SyncedConfigHealth = 'ok' | 'missing' | 'damaged';

export interface SyncedConfigRead {
  readonly config: SyncedConfig | null;
  readonly health: SyncedConfigHealth;
}

/**
 * Read the config and say why, for the two commands that report to a human.
 *
 * Everything else wants {@link readSyncedConfig}, which is this with the reason
 * thrown away.
 */
export async function readSyncedConfigWithHealth(): Promise<SyncedConfigRead> {
  let raw: string;
  try {
    raw = await readFile(syncedOriginsFile(), 'utf8');
  } catch (err) {
    // A file that exists and cannot be read (a permission, an I/O error) is a
    // fault, not an absence. Only ENOENT means "never set up".
    const code = (err as NodeJS.ErrnoException).code;
    return { config: null, health: code === 'ENOENT' ? 'missing' : 'damaged' };
  }
  // An empty file is what an interrupted write leaves behind, and it is not the
  // same as no file at all.
  if (raw.trim() === '') return { config: null, health: 'damaged' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { config: null, health: 'damaged' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { config: null, health: 'damaged' };
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.apiBase !== 'string' || !Array.isArray(obj.origins)) {
    return { config: null, health: 'damaged' };
  }

  // Older files carried a single global `capture: false` boolean. Honour it so an
  // update does not turn capture back on.
  const legacyCaptureOff = obj.capture === false;
  const pause = parsePause(obj.pause);
  return {
    config: {
      apiBase: obj.apiBase.replace(/\/+$/, ''),
      origins: obj.origins
        .map((o) => normalizeOriginUrl(String(o)))
        .filter((o) => o !== ''),
      pause:
        legacyCaptureOff && pause.global === null
          ? { ...pause, global: 'capture' }
          : pause,
      receipt: readReceipt(obj),
      toolGuard: readToolGuard(obj),
      ...readOutsideReposSpace(obj),
    },
    health: 'ok',
  };
}

/**
 * Read the config, tolerating every malformed shape.
 *
 * Returns null only when there is nothing usable; the hooks treat that as "not
 * set up yet" and no-op, so it must never become an exception.
 */
export async function readSyncedConfig(): Promise<SyncedConfig | null> {
  return (await readSyncedConfigWithHealth()).config;
}

function serialise(config: SyncedConfig): string {
  const body: Record<string, unknown> = {
    apiBase: config.apiBase,
    origins: [...config.origins],
  };
  // Only write `pause` when it says something. An always-present empty object
  // makes every `git diff` of a support bundle noisier than it needs to be.
  if (config.pause.global !== null || Object.keys(config.pause.repos).length > 0) {
    body.pause = { global: config.pause.global, repos: config.pause.repos };
  }
  // Same rule as `pause`: written only when it says something, which here is off.
  if (!config.receipt) body.receipt = false;
  // Written only when it is off, as `receipt` is. This function emits a closed
  // object, so dropping the `false` would let the next `bind` / `on` / `off`
  // re-arm a machine that opted out, with no diff and no log.
  if (!config.toolGuard) body.toolGuard = false;
  // Written only when there is a name, which is also how turning it Off in settings clears it.
  const outsideSpace = config.outsideReposSpace?.trim() ?? '';
  if (outsideSpace !== '') body.outsideReposSpace = outsideSpace;
  return `${JSON.stringify(body, null, 2)}\n`;
}

/**
 * Read-modify-write the config under the cross-process lock.
 *
 * Everything that touches this file goes through here (`init` writing the
 * apiBase, `bind` rewriting origins, `on`/`off` flipping a repo), so concurrent
 * writers do not clobber each other.
 */
export async function updateSyncedConfig(
  mutate: (current: SyncedConfig) => SyncedConfig
): Promise<SyncedConfig> {
  await mkdir(harborDir(), { recursive: true, mode: 0o700 });
  let result!: SyncedConfig;
  await updateFileLocked(syncedOriginsFile(), (existing) => {
    const current = parseOrEmpty(existing);
    result = mutate(current);
    return serialise(result);
  });
  return result;
}

function parseOrEmpty(existing: string): SyncedConfig {
  if (existing.trim() === '') {
    return EMPTY_CONFIG;
  }
  try {
    const obj = JSON.parse(existing) as Record<string, unknown>;
    return {
      apiBase: typeof obj.apiBase === 'string' ? obj.apiBase.replace(/\/+$/, '') : '',
      origins: Array.isArray(obj.origins)
        ? obj.origins.map((o) => normalizeOriginUrl(String(o))).filter((o) => o !== '')
        : [],
      pause: obj.capture === false && parsePause(obj.pause).global === null
        ? { ...parsePause(obj.pause), global: 'capture' }
        : parsePause(obj.pause),
      // `updateSyncedConfig` parses through here and re-serialises the whole file,
      // so a field this function forgot would be erased by the next `harbor bind`.
      // `readSyncedConfig` and this must not disagree.
      receipt: readReceipt(obj),
      // Same trap: a forgotten `toolGuard` would lose a machine's opt-out.
      toolGuard: readToolGuard(obj),
      // Same trap again: the next `harbor on` would erase the Space's name.
      ...readOutsideReposSpace(obj),
    };
  } catch {
    return EMPTY_CONFIG;
  }
}

/**
 * `receipt`, defaulting on.
 *
 * `!== false` and not a truthiness test, as {@link readToolGuard}: a missing key
 * or a stray value leaves it on, and only the literal `false` turns it off.
 * Mirrors `_shared.mjs`'s reader, which the hooks use.
 */
function readReceipt(obj: Record<string, unknown>): boolean {
  return obj.receipt !== false;
}

/**
 * `toolGuard`, defaulting on.
 *
 * `!== false` and not a truthiness test: a missing key, a `"true"` string or a
 * `1` do not disarm a machine, and only the literal `false` does. Mirrors
 * `_shared.mjs`'s reader, which is what the hooks consult, so the two must not
 * drift.
 */
function readToolGuard(obj: Record<string, unknown>): boolean {
  return obj.toolGuard !== false;
}

/**
 * `outsideReposSpace`, as a spread: present only when it is a non-blank string.
 * Mirrors `_shared.mjs`'s reader.
 */
function readOutsideReposSpace(obj: Record<string, unknown>): { outsideReposSpace?: string } {
  const name = typeof obj.outsideReposSpace === 'string' ? obj.outsideReposSpace.trim() : '';
  return name === '' ? {} : { outsideReposSpace: name };
}

/**
 * The allowlist half of the config, from the workspace's bindings: every origin,
 * and the name of the Space the reserved outside-repos binding points at.
 *
 * `outsideReposSpace` is always a key here, `undefined` when there is no such
 * binding, so spreading this over the current config clears a name the person
 * turned off.
 */
export function allowlistFromBindings(
  bindings: readonly { readonly originUrl: string; readonly spaceName: string | null }[]
): Pick<SyncedConfig, 'origins' | 'outsideReposSpace'> {
  const outside = bindings.find((b) => normalizeOriginUrl(b.originUrl) === OUTSIDE_REPOS_ORIGIN);
  const name = outside?.spaceName?.trim() ?? '';
  return {
    origins: bindings.map((b) => b.originUrl),
    outsideReposSpace: name === '' ? undefined : name,
  };
}

/**
 * Where work outside a repo stands on this machine: `off` when the workspace
 * sends it nowhere (or this machine has not synced), `paused` when the person
 * ran `harbor off` in such a folder, else `on`.
 */
export function outsideReposState(config: SyncedConfig | null): 'on' | 'off' | 'paused' {
  if (config === null || !config.origins.includes(OUTSIDE_REPOS_ORIGIN)) return 'off';
  return resolveArms(config.pause, OUTSIDE_REPOS_ORIGIN).recall ? 'on' : 'paused';
}

/** Set (or clear, with `null`) the pause mode for one repo. */
export function withRepoPause(
  config: SyncedConfig,
  originUrl: string,
  mode: PauseMode | null
): SyncedConfig {
  const repos = { ...config.pause.repos };
  if (mode === null) delete repos[originUrl];
  else repos[originUrl] = mode;
  return { ...config, pause: { ...config.pause, repos } };
}

/**
 * Set whether the recall hook prints the injection receipt.
 *
 * Machine-wide, with no per-repo arm: it is a property of the terminal the
 * person is sitting at, and a receipt that appeared in one checkout and not
 * another would read as a bug.
 */
export function withReceipt(config: SyncedConfig, receipt: boolean): SyncedConfig {
  return { ...config, receipt };
}

/** Set (or clear) the machine-wide pause mode. */
export function withGlobalPause(
  config: SyncedConfig,
  mode: PauseMode | null
): SyncedConfig {
  return { ...config, pause: { ...config.pause, global: mode } };
}

