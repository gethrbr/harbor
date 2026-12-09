// `harbor plugins`: the Claude Code plugins on this Mac, and turning one on or off.
//
// The CLI side of the app's "Turn the plugin off" card: the same key check, the same
// words and the same one-key splice (knowledge/plugin-setting.ts, shared with the
// desktop app). It shows the change to settings.json as a diff and asks before it
// writes; the line it prints after puts the setting back.

import { homedir } from 'node:os';
import { join } from 'node:path';

import { ApiError } from '../api.js';
import { signedInSession, type Session } from '../console-api.js';
import { NotSignedInError } from './bind.js';
import { askYes } from '../console-prompt.js';
import type { Endpoints } from '../endpoints.js';
import { reportEdit, setPlugin } from '../knowledge/items-api.js';
import {
  installedPluginKeys,
  planPluginSetting,
  pluginLabel,
  pluginWords,
  PluginSettingError,
  writePluginSetting,
  type PluginSettingPlan,
} from '../knowledge/plugin-setting.js';
import { keepVersion, VersionStoreError } from '../knowledge/versions.js';
import { printable } from '../printable.js';
import type { SpacePromptIo } from '../space-choice.js';

export type PluginAction = 'list' | 'on' | 'off' | 'default';

/**
 * Harbor's History for a plugin change: `open` before the write (null when no
 * Harbor is signed in here, or one too old for the route), `report` after it,
 * answering the History id. The app's own skill switch goes the same way.
 */
export interface PluginHistory {
  readonly open: (plan: Pick<PluginSettingPlan, 'path' | 'plugin' | 'value' | 'before'>) => Promise<{ readonly editId: string } | null>;
  readonly report: (editId: string, outcome: { ok: boolean; error?: string }) => Promise<string | null>;
}

export interface PluginsOptions {
  readonly action: PluginAction;
  readonly plugin?: string;
  /** `--yes`: write without asking. */
  readonly yes: boolean;
  /** A terminal to ask in. */
  readonly interactive: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly io?: SpacePromptIo;
  /** Where the diff is shown before the question. */
  readonly show?: (text: string) => void;
  /** History for the change; none writes the file alone, as before. */
  readonly history?: PluginHistory;
}

export interface PluginRow {
  readonly plugin: string;
  /** `enabledPlugins` in settings.json: true on, false off, null not set (Claude Code decides). */
  readonly setting: boolean | null;
}

export type PluginsResult =
  | { readonly kind: 'list'; readonly path: string; readonly plugins: readonly PluginRow[] }
  | {
      readonly kind: 'changed';
      readonly path: string;
      readonly plugin: string;
      readonly before: boolean | null;
      readonly value: boolean | null;
      /** The command that puts it back. */
      readonly undo: string;
      /** Its History entry, when a Harbor recorded it. */
      readonly historyId?: string;
      /** Why it is not in History, when a Harbor was asked and could not record it. */
      readonly notRecorded?: string;
    }
  | { readonly kind: 'unchanged'; readonly path: string; readonly plugin: string; readonly value: boolean | null }
  | { readonly kind: 'declined'; readonly path: string; readonly plugin: string }
  | { readonly kind: 'refused'; readonly reason: string };

/** Claude Code's folder, as the scan finds it: `CLAUDE_CONFIG_DIR`, else ~/.claude. */
export function claudeDirOf(env: NodeJS.ProcessEnv, home: string): string {
  const set = env['CLAUDE_CONFIG_DIR']?.trim();
  return set ? set : join(home, '.claude');
}

const VALUE_OF: Record<Exclude<PluginAction, 'list'>, boolean | null> = { on: true, off: false, default: null };

/** The `harbor plugins` word that sets `value`. */
function verbOf(value: boolean | null): Exclude<PluginAction, 'list'> {
  if (value === null) return 'default';
  return value ? 'on' : 'off';
}

/**
 * The lines that differ between two texts, as `-` and `+` lines with a line of
 * context each side. A splice changes one run of lines, so one hunk says it all.
 */
export function lineDiff(before: string, after: string): string {
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const lines: string[] = [];
  if (start > 0) lines.push(shownLine('  ', a[start - 1]!));
  for (const line of a.slice(start, endA)) lines.push(shownLine('- ', line));
  for (const line of b.slice(start, endB)) lines.push(shownLine('+ ', line));
  if (endA < a.length && a[endA] !== '') lines.push(shownLine('  ', a[endA]!));
  return lines.join('\n');
}

/** One diff line: its mark, its own indent kept, and the rest made safe to print. */
function shownLine(mark: string, line: string): string {
  const indent = /^[ \t]*/.exec(line)?.[0] ?? '';
  return `${mark}${indent}${printable(line.slice(indent.length))}`;
}

/** What the person sees before saying yes: the change in words, the file, and its diff. */
export function planText(plan: PluginSettingPlan): string {
  const created = plan.exists ? '' : ' (a new file)';
  return [
    `Claude Code: ${pluginWords(plan.plugin, plan.value, printable)}`,
    `    in ${printable(plan.path)}${created}`,
    '',
    lineDiff(plan.beforeText, plan.afterText),
    '',
  ].join('\n');
}

async function listPlugins(claudeDir: string): Promise<PluginsResult> {
  const path = join(claudeDir, 'settings.json');
  const keys = [...(await installedPluginKeys(claudeDir))].sort();
  const rows: PluginRow[] = [];
  for (const plugin of keys) {
    try {
      // Reading the plan reads the setting the same way a change would.
      const plan = await planPluginSetting(claudeDir, plugin, null);
      rows.push({ plugin, setting: plan.before });
    } catch (err) {
      if (err instanceof PluginSettingError) return { kind: 'refused', reason: err.message };
      throw err;
    }
  }
  return { kind: 'list', path, plugins: rows };
}

export async function runPlugins(opts: PluginsOptions): Promise<PluginsResult> {
  const env = opts.env ?? process.env;
  const claudeDir = claudeDirOf(env, opts.home ?? homedir());
  if (opts.action === 'list') return listPlugins(claudeDir);
  const plugin = opts.plugin ?? '';
  const value = VALUE_OF[opts.action];
  let plan: PluginSettingPlan;
  try {
    plan = await planPluginSetting(claudeDir, plugin, value);
  } catch (err) {
    if (err instanceof PluginSettingError) return { kind: 'refused', reason: err.message };
    throw err;
  }
  if (plan.before === value) return { kind: 'unchanged', path: plan.path, plugin, value };
  if (!opts.yes) {
    if (!opts.interactive) {
      return {
        kind: 'refused',
        reason: `Nothing was written: there is no terminal to ask in. To go ahead: harbor plugins ${opts.action} ${plugin} --yes`,
      };
    }
    (opts.show ?? ((text: string) => process.stderr.write(`${text}\n`)))(planText(plan));
    if (!(await askYes('Write this change?', opts.io))) return { kind: 'declined', path: plan.path, plugin };
  }
  // Harbor holds the change first, so once it is written it lands in History with an
  // Undo, as the app's switch does. No Harbor here, or one that cannot, writes it alone.
  let editId: string | null = null;
  let notRecorded: string | undefined;
  if (opts.history !== undefined) {
    try {
      editId = (await opts.history.open(plan))?.editId ?? null;
    } catch (err) {
      notRecorded = err instanceof Error ? err.message : String(err);
    }
  }
  try {
    // The whole settings file as it is now, kept first, so it can be put back
    // whatever this write does (`harbor restore --file <path>`).
    await keepVersion(plan.path, { reason: 'before Harbor changed it' });
    await writePluginSetting(plan);
  } catch (err) {
    if (editId !== null && opts.history !== undefined) {
      await opts.history.report(editId, { ok: false, error: err instanceof Error ? err.message : String(err) }).catch(() => null);
    }
    if (err instanceof PluginSettingError || err instanceof VersionStoreError) return { kind: 'refused', reason: err.message };
    throw err;
  }
  let historyId: string | null = null;
  if (editId !== null && opts.history !== undefined) {
    try {
      historyId = await opts.history.report(editId, { ok: true });
    } catch (err) {
      notRecorded = err instanceof Error ? err.message : String(err);
    }
  }
  return {
    kind: 'changed',
    path: plan.path,
    plugin,
    before: plan.before,
    value,
    undo: `harbor plugins ${verbOf(plan.before)} ${plugin}`,
    ...(historyId === null ? {} : { historyId }),
    ...(notRecorded === undefined ? {} : { notRecorded }),
  };
}

function stateWord(setting: boolean | null): string {
  if (setting === null) return "not set (Claude Code's default)";
  return setting ? 'on' : 'off';
}

export function renderPlugins(result: PluginsResult): string {
  switch (result.kind) {
    case 'list': {
      if (result.plugins.length === 0) return 'Claude Code has no plugins installed on this computer.';
      const lines = [`Claude Code plugins on this computer, as set in ${printable(result.path)}:`];
      for (const row of result.plugins) lines.push(`  ${printable(row.plugin).padEnd(44)} ${stateWord(row.setting)}`);
      lines.push('');
      lines.push('Turn one off with: harbor plugins off <name@marketplace>. harbor knowledge lists the ones worth turning off.');
      return lines.join('\n');
    }
    case 'changed':
      return [
        `Done: ${pluginWords(result.plugin, result.value, printable)} in ${printable(result.path)}.`,
        'Claude Code reads it in its next chat.',
        `To put it back: ${printable(result.undo)}${result.historyId === undefined ? '' : `, or: harbor history undo ${result.historyId.slice(-6)}`}`,
        ...(result.notRecorded === undefined ? [] : [`Not in Harbor's History: ${printable(result.notRecorded)}`]),
      ].join('\n');
    case 'unchanged':
      return `Nothing to change: the plugin ${printable(pluginLabel(result.plugin))} is already ${result.value === null ? 'at its default' : result.value ? 'on' : 'off'} in ${printable(result.path)}.`;
    case 'declined':
      return `Nothing was written to ${printable(result.path)}.`;
    case 'refused':
      return printable(result.reason);
  }
}

/** 1 when the change was refused, else 0. */
export function pluginsExitCode(result: PluginsResult): number {
  return result.kind === 'refused' ? 1 : 0;
}

/**
 * History through the Harbor this computer is signed in to. Not signed in, or
 * an app older than the route, records nothing and says nothing: the change is
 * still written, as before there was History for it.
 */
export function harborPluginHistory(endpoints: Endpoints): PluginHistory {
  let session: Session | null = null;
  return {
    open: async (plan) => {
      try {
        session = await signedInSession(endpoints);
      } catch (err) {
        if (err instanceof NotSignedInError) return null;
        throw err;
      }
      try {
        const answer = await setPlugin(session, { path: plan.path, plugin: plan.plugin, value: plan.value, before: plan.before });
        return answer.editId === null ? null : { editId: answer.editId };
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    report: async (editId, outcome) => (session === null ? null : (await reportEdit(session, editId, outcome)).historyId),
  };
}
