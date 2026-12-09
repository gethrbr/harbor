// Turning one Claude Code skill on, off or name-only, through `skillOverrides`
// in a Claude Code settings file, and one plugin on or off, through
// `enabledPlugins` there ("name@marketplace": true or false).
//
// The rules:
// - only two files: the user's `~/.claude/settings.json`, and a project's
//   `<repo>/.claude/settings.local.json` (personal, so not shared with the team);
// - the current value must equal the change's `before`, or nothing is written
//   (the scan was out of date, so the caller scans again);
// - one key changes; every other key keeps its value and its place. The file is
//   written with a 2-space indent and a trailing newline, in one rename;
// - a missing file is created only for settings.local.json, or when `before` is
//   null (nothing is lost by creating it). A file that is not JSON is never written;
// - undo writes `before` back the same way, if the value is still what Harbor set.
//
// These files are not tracked by git, so the git rule for rules files does not
// apply: what keeps them safe is that only the one key moves, and undo checks it.

import { randomBytes } from 'node:crypto';
import { chmod, lstat, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';

import {
  installedPluginKeys,
  notInstalledProblem,
  pluginKeyProblem,
  pluginLabel,
  pluginWords as sharedPluginWords,
} from '../plugin-setting.js';
import type { PluginSettingChange, SettingChange, SkillOverride, SkillSettingChange } from './changes.js';
import { SpliceError, spliceSetting } from '../json-splice.js';
import { hasUnsafe, visible } from './visible.js';

export const SKILL_OVERRIDES: readonly SkillOverride[] = ['on', 'name-only', 'user-invocable-only', 'off'];

/** A refusal in plain words; `stale` when the scan behind it is out of date. */
export class SettingRefusedError extends Error {
  constructor(
    message: string,
    readonly stale: boolean = false
  ) {
    super(message);
    this.name = 'SettingRefusedError';
  }
}

/** One setting the person is asked about, read and checked. */
export interface PlannedSetting {
  readonly change: SettingChange;
  readonly path: string;
  /** False when the file is not there yet and will be created. */
  readonly exists: boolean;
  /** The whole file as it is now, in base64; null when it is not there. Kept with the undo record. */
  readonly copy: string | null;
}

/** A value one setting can hold: a skill's override, or a plugin's on (true) or off (false). */
export type SettingValue = SkillOverride | boolean | null;

/** The settings field a change or restore moves a key of. */
type SettingField = 'skillOverrides' | 'enabledPlugins';

/** What undo needs to put one setting back. */
export interface SettingRestore {
  readonly path: string;
  /** The skill whose `skillOverrides` entry moved; absent for a plugin. */
  readonly skill?: string;
  /** The plugin whose `enabledPlugins` entry moved ("name@marketplace"); absent for a skill. */
  readonly plugin?: string;
  /** The value before Harbor's write; null for no key. */
  readonly before: SettingValue;
  /** The value Harbor wrote; undo refuses if the file holds anything else now. */
  readonly after: SettingValue;
  /** Harbor created the file: undo removes it again if nothing else was added. */
  readonly created: boolean;
  /**
   * The whole file before Harbor wrote it, in base64 (null when Harbor created it). Undo
   * moves only the one key back, so a later change to another setting survives; the copy
   * is there to recover the file by hand.
   */
  readonly copy?: string | null;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

export function isSkillOverride(value: unknown): value is SkillOverride {
  return typeof value === 'string' && (SKILL_OVERRIDES as readonly string[]).includes(value);
}

/** Which field and key a change, or a record to undo, moves. */
function slotOf(of: SettingChange | SettingRestore): { field: SettingField; key: string; what: string } {
  if ('type' in of) {
    return of.type === 'plugin-setting'
      ? { field: 'enabledPlugins', key: of.plugin, what: `the plugin ${visible(pluginLabel(of.plugin))}` }
      : { field: 'skillOverrides', key: of.skill, what: `the skill '${visible(of.skill)}'` };
  }
  if (of.plugin !== undefined) {
    return { field: 'enabledPlugins', key: of.plugin, what: `the plugin ${visible(pluginLabel(of.plugin))}` };
  }
  const skill = of.skill ?? '';
  return { field: 'skillOverrides', key: skill, what: `the skill '${visible(skill)}'` };
}

function shortPath(path: string, home: string): string {
  return visible(home !== '' && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path);
}

/**
 * "turn off the plugin 'posthog' from claude-plugins-official (posthog@claude-plugins-official)",
 * for the confirm sheet: the whole key that is written, so two plugins of one name from two
 * marketplaces never read the same.
 */
export function pluginWords(change: Pick<PluginSettingChange, 'plugin' | 'value'>): string {
  return sharedPluginWords(change.plugin, change.value, visible);
}

/** "turn off the skill 'release-notes'", for the confirm sheet. */
export function settingWords(change: Pick<SkillSettingChange, 'skill' | 'value'>): string {
  const skill = `the skill '${visible(change.skill)}'`;
  switch (change.value) {
    case 'off':
      return `turn off ${skill}`;
    case 'on':
      return `turn on ${skill}`;
    case 'name-only':
      return `keep only the name of ${skill}`;
    case 'user-invocable-only':
      return `let only you start ${skill}`;
    case null:
      return `put ${skill} back to its default`;
  }
}

/** The sheet's line for one setting: what changes, then the file it is kept in. */
export function settingLine(setting: PlannedSetting, home: string): string {
  const { change } = setting;
  const words = change.type === 'plugin-setting' ? pluginWords(change) : settingWords(change);
  return `Claude Code: ${words}\n    in ${shortPath(setting.path, home)}`;
}

/** The user's settings.json, or a project's .claude/settings.local.json; else a refusal. */
async function checkPath(path: string, home: string): Promise<void> {
  if (typeof path !== 'string' || !isAbsolute(path) || normalize(path) !== path || hasUnsafe(path)) {
    throw new SettingRefusedError(`Harbor only writes to a full, plain path, not "${visible(String(path))}".`);
  }
  const realHome = await realpath(home).catch(() => home);
  const userFile = join(realHome, '.claude', 'settings.json');
  const projectFile =
    basename(path) === 'settings.local.json' && basename(dirname(path)) === '.claude' && dirname(dirname(path)) !== realHome;
  if (path !== userFile && !projectFile) {
    throw new SettingRefusedError(
      `${visible(path)} is not a Claude Code settings file Harbor changes. It only changes ~/.claude/settings.json and a project's .claude/settings.local.json.`
    );
  }
  if (projectFile && !scannedRepos.has(dirname(dirname(path)))) {
    throw new SettingRefusedError(
      `${visible(dirname(dirname(path)))} was not in Harbor's last scan of this computer, so Harbor will not change its settings. Scan again, then try once more.`
    );
  }
  // The folder must be the very folder named, and the file, if there, a plain file:
  // a symlink could otherwise send the write somewhere the sheet never named.
  const folder = await realpath(dirname(path)).catch(() => null);
  if (folder !== dirname(path)) {
    throw new SettingRefusedError(`${dirname(path)} is not there, or points somewhere else on this computer, so Harbor left it alone.`);
  }
}

/** A settings file Harbor reads: past this it is not a settings file. */
const MAX_SETTINGS_BYTES = 1024 * 1024;

interface SettingsFile {
  readonly data: Json;
  /** The file as it is, so a write changes only the one key's bytes. */
  readonly text: string;
  readonly mode: number;
}

/**
 * The file's settings, or null when it is not there. Refuses a file that is not a
 * JSON object, or whose `field` (the one a change moves) is not an object.
 */
async function readSettings(path: string, field: SettingField = 'skillOverrides'): Promise<SettingsFile | null> {
  const info = await lstat(path).catch(() => null);
  if (info === null) return null;
  if (!info.isFile()) throw new SettingRefusedError(`${visible(path)} is not a plain file, so Harbor will not change it.`);
  if (info.size > MAX_SETTINGS_BYTES) {
    throw new SettingRefusedError(`${visible(path)} is larger than a settings file, so Harbor will not change it.`);
  }
  const text = await readFile(path, 'utf8');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new SettingRefusedError(`${visible(path)} is not valid JSON, so Harbor will not change it. Fix the file, then try again.`);
  }
  if (!isObject(data)) throw new SettingRefusedError(`${visible(path)} does not hold a JSON object, so Harbor will not change it.`);
  if (data[field] !== undefined && !isObject(data[field])) {
    throw new SettingRefusedError(`"${field}" in ${visible(path)} is not an object, so Harbor will not change it.`);
  }
  return { data, text, mode: info.mode & 0o777 };
}

/** Skill names that are an object's own machinery, not a key a person meant. */
const RESERVED_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * The repos the last scan of this Mac read. A project's settings.local.json is
 * written only inside one of them. Empty until the first scan: then none is.
 */
let scannedRepos: ReadonlySet<string> = new Set();

/** Main sets this after each scan, from the CLI's own output. */
export function setScannedRepos(paths: Iterable<string>): void {
  scannedRepos = new Set(paths);
}

/** Whether the last scan of this Mac read the repo at `path`. */
export function isScannedRepo(path: string): boolean {
  return scannedRepos.has(path);
}

/** The repos the last scan of this Mac read. */
export function scannedRepoPaths(): string[] {
  return [...scannedRepos];
}

/** The value set for `key` in `field` now; null for no key. */
function valueIn(file: SettingsFile | null, field: SettingField, key: string): unknown {
  const holder = file?.data[field];
  return isObject(holder) && Object.hasOwn(holder, key) ? holder[key] : null;
}

/** `data` with `skill` set to `value`, or its key removed for null. Every other key keeps its place. */
export function withOverride(data: Json, skill: string, value: SkillOverride | null): Json {
  return withSetting(data, 'skillOverrides', skill, value);
}

/** `data` with `field[key]` set to `value`, or its key removed for null. Every other key keeps its place. */
export function withSetting(data: Json, field: SettingField, key: string, value: SettingValue): Json {
  // Objects with no prototype: a key is only ever a key.
  const holder: Json = Object.assign(Object.create(null) as Json, isObject(data[field]) ? data[field] : {});
  if (value === null) delete holder[key];
  else holder[key] = value;
  const next: Json = Object.assign(Object.create(null) as Json, data);
  if (Object.keys(holder).length === 0) delete next[field];
  else next[field] = holder;
  return next;
}

/**
 * The file's text with only the one key changed, checked: read back, it must
 * equal the old settings with that one change. Otherwise nothing is written.
 */
function changedText(path: string, file: SettingsFile | null, field: SettingField, key: string, value: SettingValue): string {
  const text = file?.text ?? '{}\n';
  let next: string;
  try {
    next = spliceSetting(text, field, key, value);
  } catch (err) {
    const why = err instanceof SpliceError ? err.message : 'could not be read';
    throw new SettingRefusedError(`${visible(path)} ${why}, so Harbor cannot safely change one setting in it.`);
  }
  const expected = JSON.stringify(withSetting(file?.data ?? {}, field, key, value));
  let got: string | null;
  try {
    got = JSON.stringify(JSON.parse(next));
  } catch {
    got = null;
  }
  if (got !== expected) throw new SettingRefusedError(`Harbor cannot safely change one setting in ${visible(path)}, so it left the file alone.`);
  return next;
}

async function writeText(path: string, text: string, mode: number): Promise<void> {
  const temp = join(dirname(path), `.${basename(path)}.harbor-${randomBytes(4).toString('hex')}`);
  try {
    await writeFile(temp, text, { mode, flag: 'wx' });
    await chmod(temp, mode);
    await rename(temp, path);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}

/**
 * A plugin key Harbor writes: name@marketplace in plain characters, and installed in Claude
 * Code on this Mac (read from the same `installed_plugins.json` the scan reads, at the moment
 * of the write, so a plugin removed since the scan is refused too).
 */
async function checkPlugin(key: string, home: string): Promise<void> {
  const shape = pluginKeyProblem(key);
  if (shape !== null) throw new SettingRefusedError(shape);
  const realHome = await realpath(home).catch(() => home);
  const missing = notInstalledProblem(key, await installedPluginKeys(join(realHome, '.claude')));
  if (missing !== null) throw new SettingRefusedError(visible(missing));
}

/** Check one setting change before anything is written. Throws `SettingRefusedError`. */
export async function planSetting(change: SettingChange, home: string): Promise<PlannedSetting> {
  const plugin = change.type === 'plugin-setting';
  const { field, key, what } = slotOf(change);
  if (typeof key !== 'string' || key === '') throw new SettingRefusedError(`This change names no ${plugin ? 'plugin' : 'skill'}.`);
  if (RESERVED_NAMES.has(key)) {
    throw new SettingRefusedError(`"${visible(key)}" is not a ${plugin ? 'plugin' : 'skill'} name Harbor will write.`);
  }
  if (plugin) await checkPlugin(key, home);
  await checkPath(change.path, home);
  const data = await readSettings(change.path, field);
  if (data === null && basename(change.path) !== 'settings.local.json' && change.before !== null) {
    throw new SettingRefusedError(
      `${shortPath(change.path, home)} is not there any more. Harbor scans again; try once more.`,
      true
    );
  }
  if (valueIn(data, field, key) !== change.before) {
    throw new SettingRefusedError(
      `The setting for ${what} in ${shortPath(change.path, home)} changed since Harbor read it. Harbor scans again; try once more.`,
      true
    );
  }
  const copy = data === null ? null : Buffer.from(data.text, 'utf8').toString('base64');
  return { change, path: change.path, exists: data !== null, copy };
}

/** What undo needs to put a planned setting back once it is written. */
export function restoreOf(setting: PlannedSetting): SettingRestore {
  const { change } = setting;
  const who = change.type === 'plugin-setting' ? { plugin: change.plugin } : { skill: change.skill };
  return { path: change.path, ...who, before: change.before, after: change.value, created: !setting.exists, copy: setting.copy };
}

/** Write one checked setting. Checks the file again first, so a change since the plan is refused. */
export async function writeSetting(setting: PlannedSetting, home: string): Promise<void> {
  const { change } = setting;
  await planSetting(change, home);
  const { field, key } = slotOf(change);
  const file = await readSettings(change.path, field);
  await writeText(change.path, changedText(change.path, file, field, key, change.value), file?.mode ?? 0o600);
}

/**
 * The file's settings when undo may put `entry` back; null when there is nothing
 * to do. Throws when the value was changed after Harbor set it.
 */
export async function checkRestorable(entry: SettingRestore, home: string): Promise<SettingsFile | null> {
  await checkPath(entry.path, home);
  if (entry.plugin !== undefined) {
    // Undo may turn back on a plugin removed since, but only a well-formed key.
    const shape = pluginKeyProblem(entry.plugin);
    if (shape !== null) throw new SettingRefusedError(shape);
  }
  const { field, key, what } = slotOf(entry);
  const data = await readSettings(entry.path, field);
  if (data === null) {
    // Harbor's file is gone and there was no key before it: it is already as it was.
    if (entry.before === null) return null;
    throw new SettingRefusedError(`${shortPath(entry.path, home)} is not there any more, so Harbor cannot put the setting back.`);
  }
  if (valueIn(data, field, key) !== entry.after) {
    throw new SettingRefusedError(
      `The setting for ${what} in ${shortPath(entry.path, home)} was changed after Harbor set it, so undo would lose that change. Nothing was changed.`
    );
  }
  return data;
}

/** Put one setting back to `before`, unless it was changed after Harbor wrote it. */
export async function restoreSetting(entry: SettingRestore, home: string): Promise<void> {
  const file = await checkRestorable(entry, home);
  if (file === null) return;
  const { field, key } = slotOf(entry);
  const next = changedText(entry.path, file, field, key, entry.before);
  if (entry.created && Object.keys(JSON.parse(next) as object).length === 0) await rm(entry.path);
  else await writeText(entry.path, next, file.mode);
}

/** Check that a value from the page is a well-formed skill-setting change. */
export function asSkillSetting(change: Record<string, unknown>): SkillSettingChange | null {
  const { path, skill, value, before } = change;
  if (typeof path !== 'string' || typeof skill !== 'string') return null;
  if (!(value === null || isSkillOverride(value)) || !(before === null || isSkillOverride(before))) return null;
  return { type: 'skill-setting', path, skill, value, before };
}

/** Check that a value from the page is a well-formed plugin-setting change. */
export function asPluginSetting(change: Record<string, unknown>): PluginSettingChange | null {
  const { path, plugin, value, before } = change;
  if (typeof path !== 'string' || typeof plugin !== 'string') return null;
  if (pluginKeyProblem(plugin) !== null) return null;
  if (!(value === null || typeof value === 'boolean') || !(before === null || typeof before === 'boolean')) return null;
  return { type: 'plugin-setting', path, plugin, value, before };
}

/** In words for a list of what could not be put back: "the plugin 'posthog' in <path>". */
export function restoreWords(entry: SettingRestore): string {
  const what = entry.plugin !== undefined ? slotOf(entry).what : `the skill '${entry.skill ?? ''}'`;
  return `${what} in ${entry.path}`;
}
