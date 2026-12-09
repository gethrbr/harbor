/**
 * The changes Harbor's knowledge manager asks this Mac to make, and how a
 * write ended. The backend answers them; the desktop app and the `harbor`
 * CLI both write them through this folder's applier.
 */
import type { Change as ContractChange } from '../contract.js';

/** A value of Claude Code's `skillOverrides`, as the contract names them. */
export type SkillOverride = 'on' | 'name-only' | 'user-invocable-only' | 'off';

/**
 * Set one skill's `skillOverrides` entry in a Claude Code settings file; null
 * removes the entry. The backend contract defines it; the CLI's copy
 * of the contract does not carry it, so it is defined here.
 */
export interface SkillSettingChange {
  type: 'skill-setting';
  path: string;
  skill: string;
  value: SkillOverride | null;
  before: SkillOverride | null;
}

/**
 * Turn one Claude Code plugin on (true) or off (false) through `enabledPlugins`
 * in a Claude Code settings file; null removes the entry. `plugin` is the key
 * as Claude Code writes it, "name@marketplace". Defined here like `skill-setting`.
 */
export interface PluginSettingChange {
  type: 'plugin-setting';
  path: string;
  plugin: string;
  value: boolean | null;
  before: boolean | null;
}

/** A change to one key of a Claude Code settings file. */
export type SettingChange = SkillSettingChange | PluginSettingChange;

/**
 * A Claude Code skill's whole folder, `<place>/.claude/skills/<name>/`, named
 * by its SKILL.md `path`: made with `text` as its SKILL.md, taken away (Harbor
 * keeps it for undo), or moved so its SKILL.md is at `to`. The backend
 * contract defines these; like `skill-setting`, they are defined here.
 */
export type SkillFolderChange =
  | { type: 'skill-create'; path: string; text: string }
  | { type: 'skill-remove'; path: string }
  | { type: 'skill-move'; path: string; to: string };

export type Change = ContractChange | SkillSettingChange | PluginSettingChange | SkillFolderChange;

export interface ApplyResult {
  ok: boolean;
  error?: string;
  /** The person chose Cancel in the diff dialog: nothing was written, and nothing went wrong. */
  cancelled?: true;
}
