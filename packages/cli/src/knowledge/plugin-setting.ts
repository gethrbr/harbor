// Turning a Claude Code plugin on or off: `enabledPlugins["name@marketplace"]` in the
// user's settings.json. Shared by `harbor plugins` and the desktop app's `plugin-setting`
// writes, so both check a plugin key the same way, name it the same way on the
// confirmation, and change the file the same way (one key's bytes, `json-splice.ts`).
//
// Which plugins Harbor suggests cleaning up follows context-tax's cost per use
// (src/ledger/index.ts there), with the backend card's own thresholds
// (`pluginFindings` in packages/backend/src/knowledge/checks.ts).

import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import type { KnowledgeSnapshot, SkillSourceCost } from './contract.js';
import { SpliceError, spliceSetting } from './json-splice.js';
import { installedPlugins } from './skill-list.js';

/**
 * A plugin key as Claude Code writes one in `enabledPlugins`: a name and its marketplace,
 * each of letters, digits, `.`, `_` and `-`, joined by exactly one `@`.
 */
export const PLUGIN_KEY = /^[A-Za-z0-9._-]{1,100}@[A-Za-z0-9._-]{1,100}$/;

/** Why `key` is not a plugin key Harbor writes, in plain words; null when it is one. */
export function pluginKeyProblem(key: unknown): string | null {
  if (typeof key !== 'string' || key === '') return 'This change names no plugin.';
  if (!PLUGIN_KEY.test(key)) {
    return 'A plugin is named as name@marketplace, with letters, digits, dots, dashes and underscores only, so Harbor will not write this one.';
  }
  return null;
}

/** "'posthog' from claude-plugins-official (posthog@claude-plugins-official)": the whole key, never just the name. */
export function pluginLabel(key: string): string {
  const at = key.indexOf('@');
  if (at < 0) return `'${key}'`;
  return `'${key.slice(0, at)}' from ${key.slice(at + 1)} (${key})`;
}

/** "turn off the plugin 'posthog' from claude-plugins-official (posthog@claude-plugins-official)". */
export function pluginWords(key: string, value: boolean | null, show: (text: string) => string = (text) => text): string {
  const plugin = `the plugin ${show(pluginLabel(key))}`;
  if (value === null) return `put ${plugin} back to its default`;
  return `turn ${value ? 'on' : 'off'} ${plugin}`;
}

/** The plugin keys Claude Code has installed, read as the scan reads them. */
export async function installedPluginKeys(claudeDir: string): Promise<Set<string>> {
  return new Set((await installedPlugins(claudeDir)).keys());
}

/** Why `key` may not be written: not installed on this Mac; null when it is. */
export function notInstalledProblem(key: string, installed: ReadonlySet<string>): string | null {
  return installed.has(key)
    ? null
    : `Claude Code has no plugin ${pluginLabel(key)} installed on this computer, so Harbor will not change its setting. Check the name with /plugin in Claude Code.`;
}

// ===== Worth cleaning up =====

/** Uses per chat under which a plugin is paid for far more than it is used: context-tax's `RARELY_CALLED`. */
export const PLUGIN_RARELY_USED = 0.1;
/** Under this many tokens a turn a plugin is not worth losing: context-tax's `RARE_FLOOR`. */
export const PLUGIN_FLOOR_TOKENS = 500;
/** Too few chats to judge how often a plugin is used. */
export const PLUGIN_MIN_SESSIONS = 10;

export interface CleanupPlugin {
  readonly source: SkillSourceCost & { plugin: string };
  /** Claude Code chats in the window where the plugin is on. */
  readonly sessions: number;
}

/** The plugins worth turning off, costliest over the window first: the backend's plugin cards. */
export function worthCleaningUp(snapshot: KnowledgeSnapshot): CleanupPlugin[] {
  const out: CleanupPlugin[] = [];
  for (const source of snapshot.skillSources ?? []) {
    if (source.source !== 'plugin' || source.plugin === null) continue;
    const plugin = source.plugin;
    if (source.uses30 === null || source.tokensPerTurn < PLUGIN_FLOOR_TOKENS) continue;
    // The person's own chats (Harbor's temp-folder runs left out); else the session counts.
    const sessions =
      source.chats30 ??
      (source.repoId === null
        ? (snapshot.sessions.byAgent.claude ?? 0)
        : (snapshot.sessions.byRepo?.[source.repoId]?.claude ?? 0));
    if (sessions < PLUGIN_MIN_SESSIONS || source.uses30 / sessions >= PLUGIN_RARELY_USED) continue;
    out.push({ source: { ...source, plugin }, sessions });
  }
  return out.sort((a, b) => b.source.tokensPerTurn * b.source.turns30 - a.source.tokensPerTurn * a.source.turns30);
}

/**
 * A part of a whole in plain words: "about 1 in 7", "about half", "under 1%". The
 * backend card's `shareSaid` (packages/backend/src/knowledge/checks.ts), so the CLI and
 * the app say the same.
 */
export function shareSaid(part: number, whole: number): string {
  if (whole <= 0 || part <= 0) return 'none';
  const share = part / whole;
  if (share >= 0.9) return 'almost all';
  if (share >= 0.4) return 'about half';
  if (share < 0.01) return 'under 1%';
  const oneIn = Math.round(1 / share);
  return oneIn <= 20 ? `about 1 in ${oneIn}` : `about ${Math.round(share * 100)}%`;
}

// ===== The settings file =====

/** A settings file Harbor reads: past this it is not a settings file. */
const MAX_SETTINGS_BYTES = 1024 * 1024;

/** A refusal in plain words: nothing was written. */
export class PluginSettingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PluginSettingError';
  }
}

/** One plugin's setting, read and checked, before anything is written. */
export interface PluginSettingPlan {
  readonly path: string;
  readonly plugin: string;
  readonly value: boolean | null;
  /** The value now; null for no key. */
  readonly before: boolean | null;
  /** The whole file now (`{}` when it is not there) and after the change. */
  readonly beforeText: string;
  readonly afterText: string;
  readonly exists: boolean;
  readonly mode: number;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

async function readSettingsFile(path: string): Promise<{ text: string; data: Record<string, unknown>; mode: number } | null> {
  const info = await fsp.lstat(path).catch(() => null);
  if (info === null) return null;
  if (!info.isFile()) throw new PluginSettingError(`${path} is not a plain file, so Harbor will not change it.`);
  if (info.size > MAX_SETTINGS_BYTES) throw new PluginSettingError(`${path} is larger than a settings file, so Harbor will not change it.`);
  const text = await fsp.readFile(path, 'utf8');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new PluginSettingError(`${path} is not valid JSON, so Harbor will not change it. Fix the file, then try again.`);
  }
  if (!isObject(data)) throw new PluginSettingError(`${path} does not hold a JSON object, so Harbor will not change it.`);
  if (data['enabledPlugins'] !== undefined && !isObject(data['enabledPlugins'])) {
    throw new PluginSettingError(`"enabledPlugins" in ${path} is not an object, so Harbor will not change it.`);
  }
  return { text, data, mode: info.mode & 0o777 };
}

/**
 * The change to `enabledPlugins[plugin]` in `<claudeDir>/settings.json`, checked: the key is
 * well formed and installed, the file is a JSON object, and the new text reads back as the
 * old settings with only that one value moved. Throws `PluginSettingError`.
 */
export async function planPluginSetting(claudeDir: string, plugin: string, value: boolean | null): Promise<PluginSettingPlan> {
  const problem = pluginKeyProblem(plugin) ?? notInstalledProblem(plugin, await installedPluginKeys(claudeDir));
  if (problem !== null) throw new PluginSettingError(problem);
  const path = join(claudeDir, 'settings.json');
  const file = await readSettingsFile(path);
  const enabled = file?.data['enabledPlugins'];
  const now = isObject(enabled) && Object.hasOwn(enabled, plugin) ? enabled[plugin] : null;
  if (now !== null && typeof now !== 'boolean') {
    throw new PluginSettingError(`The setting for ${pluginLabel(plugin)} in ${path} is not true or false, so Harbor will not change it.`);
  }
  const beforeText = file?.text ?? '{}\n';
  let afterText: string;
  try {
    afterText = spliceSetting(beforeText, 'enabledPlugins', plugin, value);
  } catch (err) {
    const why = err instanceof SpliceError ? err.message : 'could not be read';
    throw new PluginSettingError(`${path} ${why}, so Harbor cannot safely change one setting in it.`);
  }
  // Read back, it must be the old settings with only this one value moved.
  const expected: Record<string, unknown> = { ...(file?.data ?? {}) };
  const plugins: Record<string, unknown> = { ...(isObject(enabled) ? enabled : {}) };
  if (value === null) delete plugins[plugin];
  else plugins[plugin] = value;
  if (Object.keys(plugins).length === 0) delete expected['enabledPlugins'];
  else expected['enabledPlugins'] = plugins;
  let got: unknown = null;
  try {
    got = JSON.parse(afterText);
  } catch {
    got = null;
  }
  if (JSON.stringify(got) !== JSON.stringify(expected)) {
    throw new PluginSettingError(`Harbor cannot safely change one setting in ${path}, so it left the file alone.`);
  }
  return { path, plugin, value, before: now, beforeText, afterText, exists: file !== null, mode: file?.mode ?? 0o600 };
}

/** Writes a plan, in one rename, only while the file still holds what the plan read. */
export async function writePluginSetting(plan: PluginSettingPlan): Promise<void> {
  const now = await readSettingsFile(plan.path);
  if ((now?.text ?? '{}\n') !== plan.beforeText || (now !== null) !== plan.exists) {
    throw new PluginSettingError(`${plan.path} changed since Harbor read it, so nothing was written. Run the command again.`);
  }
  const temp = join(dirname(plan.path), `.${basename(plan.path)}.harbor-${randomBytes(4).toString('hex')}`);
  try {
    await fsp.writeFile(temp, plan.afterText, { mode: plan.mode, flag: 'wx' });
    await fsp.chmod(temp, plan.mode);
    await fsp.rename(temp, plan.path);
  } catch (err) {
    await fsp.rm(temp, { force: true });
    throw err;
  }
}
