import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyFileChanges, asFileChanges, findRecordFor, undoRecord } from '../../knowledge/apply/apply.js';
import type { PluginSettingChange } from '../../knowledge/apply/changes.js';
import { describeWrites } from '../../knowledge/apply/diff-text.js';
import { spliceSetting, spliceSkillOverride } from '../../knowledge/json-splice.js';
import { setScannedRepos, type PlannedSetting } from '../../knowledge/apply/skill-settings.js';

// Every test runs in a scratch HOME and HARBOR_HOME: the real home folder is never read or written.
let scratch: string;
let home: string;
let userFile: string;
let projectFile: string;

const yes = async (): Promise<boolean> => true;
const PLUGIN = 'posthog@claude-plugins-official';
const LABEL = "'posthog' from claude-plugins-official (posthog@claude-plugins-official)";

/** Claude Code's record of installed plugins, in the scratch home. */
function installed(keys: readonly string[]): void {
  const plugins = Object.fromEntries(
    keys.map((key) => [key, [{ scope: 'user', installPath: join(home, '.claude', 'plugins', 'cache', key) }]])
  );
  writeFileSync(join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }));
}

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-plugin-')));
  home = join(scratch, 'home');
  mkdirSync(join(home, '.claude', 'plugins'), { recursive: true });
  installed([PLUGIN, 'a@m']);
  mkdirSync(join(scratch, 'repo', '.claude'), { recursive: true });
  process.env['HARBOR_HOME'] = join(scratch, 'harbor-home');
  userFile = join(home, '.claude', 'settings.json');
  projectFile = join(scratch, 'repo', '.claude', 'settings.local.json');
  setScannedRepos([join(scratch, 'repo')]);
});

afterEach(() => {
  delete process.env['HARBOR_HOME'];
  setScannedRepos([]);
  rmSync(scratch, { recursive: true, force: true });
});

const pluginOff = (path: string, before: boolean | null = true): PluginSettingChange => ({
  type: 'plugin-setting',
  path,
  plugin: PLUGIN,
  value: false,
  before,
});

const ORIGINAL =
  '{\n    "model": "opus",\n    "enabledPlugins": {\n        "a@m": true,\n        "posthog@claude-plugins-official": true\n    },\n    "big": 12345678901234567890\n}\n';
const OFF = ORIGINAL.replace('"posthog@claude-plugins-official": true', '"posthog@claude-plugins-official": false');

describe('a plugin-setting change', () => {
  it('turns the plugin off in enabledPlugins, keeps every other byte, and undo turns it back on', async () => {
    writeFileSync(userFile, ORIGINAL);
    let asked: readonly PlannedSetting[] = [];
    const change = pluginOff(userFile);
    const result = await applyFileChanges(
      [change],
      async (_plan, settings) => {
        asked = settings;
        return true;
      },
      home
    );
    expect(result).toEqual({ ok: true });
    expect(readFileSync(userFile, 'utf8')).toBe(OFF);
    expect(describeWrites([], home, asked).detail).toContain(`Claude Code: turn off the plugin ${LABEL}\n    in ~/.claude/settings.json`);

    const record = await findRecordFor([change]);
    expect(record).not.toBeNull();
    expect(await undoRecord(record!, home)).toEqual({ ok: true });
    expect(readFileSync(userFile, 'utf8')).toBe(ORIGINAL);
  });

  it('refuses as stale when the file no longer holds `before`, and writes nothing', async () => {
    writeFileSync(userFile, OFF);
    const result = await applyFileChanges([pluginOff(userFile)], yes, home);
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ stale: true });
    expect(result.error).toContain(`the plugin ${LABEL}`);
    expect(readFileSync(userFile, 'utf8')).toBe(OFF);
  });

  it('refuses an enabledPlugins that is not an object', async () => {
    const text = '{ "enabledPlugins": ["posthog@claude-plugins-official"] }\n';
    writeFileSync(userFile, text);
    const result = await applyFileChanges([pluginOff(userFile)], yes, home);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('"enabledPlugins"');
    expect(readFileSync(userFile, 'utf8')).toBe(text);
  });

  it('undo refuses when the value was changed after Harbor wrote it', async () => {
    writeFileSync(userFile, ORIGINAL);
    const change = pluginOff(userFile);
    expect(await applyFileChanges([change], yes, home)).toEqual({ ok: true });
    writeFileSync(userFile, ORIGINAL);
    const record = await findRecordFor([change]);
    const undone = await undoRecord(record!, home);
    expect(undone.ok).toBe(false);
    expect(undone.error).toContain(`the plugin ${LABEL}`);
    expect(readFileSync(userFile, 'utf8')).toBe(ORIGINAL);
  });

  it("creates a project's settings.local.json for a project plugin, and undo takes it away", async () => {
    const change = pluginOff(projectFile, null);
    expect(await applyFileChanges([change], yes, home)).toEqual({ ok: true });
    expect(JSON.parse(readFileSync(projectFile, 'utf8'))).toEqual({ enabledPlugins: { [PLUGIN]: false } });
    expect(await undoRecord((await findRecordFor([change]))!, home)).toEqual({ ok: true });
    expect(() => readFileSync(projectFile, 'utf8')).toThrow();
  });

  it('refuses any other settings file', async () => {
    const other = join(home, '.claude', 'settings.local.json');
    writeFileSync(other, '{}\n');
    const result = await applyFileChanges([pluginOff(other, null)], yes, home);
    expect(result.ok).toBe(false);
    expect(readFileSync(other, 'utf8')).toBe('{}\n');
  });
});

describe('asFileChanges with a plugin-setting', () => {
  it('keeps a well-formed one and refuses a value that is not a boolean', () => {
    const good = { type: 'plugin-setting', path: '/x/.claude/settings.json', plugin: PLUGIN, value: false, before: true };
    expect(asFileChanges([good])).toEqual([good]);
    expect(asFileChanges([{ ...good, value: 'off' }])).toBeNull();
    expect(asFileChanges([{ ...good, before: 1 }])).toBeNull();
    expect(asFileChanges([{ ...good, plugin: 3 }])).toBeNull();
  });

  it('refuses a plugin key that is not exactly name@marketplace in plain characters', () => {
    const good = { type: 'plugin-setting', path: '/x/.claude/settings.json', plugin: PLUGIN, value: false, before: true };
    for (const plugin of [
      'posthog',
      'a@b@c',
      '@market',
      'name@',
      'post hog@m',
      'posthog@m‮',
      '__proto__@m/../x',
      `${'a'.repeat(101)}@m`,
    ]) {
      expect(asFileChanges([{ ...good, plugin }])).toBeNull();
    }
  });
});

describe('the plugin key on the confirm sheet and before a write', () => {
  it('names the whole key, so two plugins of one name from two marketplaces never read the same', async () => {
    installed([PLUGIN, 'posthog@evil-market']);
    writeFileSync(userFile, ORIGINAL);
    let asked: readonly PlannedSetting[] = [];
    const change: PluginSettingChange = { ...pluginOff(userFile, null), plugin: 'posthog@evil-market' };
    await applyFileChanges(
      [change],
      async (_plan, settings) => {
        asked = settings;
        return false;
      },
      home
    );
    const sheet = describeWrites([], home, asked).detail;
    expect(sheet).toContain("turn off the plugin 'posthog' from evil-market (posthog@evil-market)");
    expect(sheet).not.toContain('claude-plugins-official');
    expect(readFileSync(userFile, 'utf8')).toBe(ORIGINAL);
  });

  it('refuses a malformed key in planSetting even when it reaches it directly', async () => {
    writeFileSync(userFile, ORIGINAL);
    const result = await applyFileChanges([{ ...pluginOff(userFile, null), plugin: 'a@b@c' }], yes, home);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('name@marketplace');
    expect(readFileSync(userFile, 'utf8')).toBe(ORIGINAL);
  });

  it('refuses a plugin Claude Code does not have installed, with a plain reason, and writes nothing', async () => {
    writeFileSync(userFile, ORIGINAL);
    const result = await applyFileChanges([{ ...pluginOff(userFile, null), plugin: 'ghost@claude-plugins-official' }], yes, home);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Claude Code has no plugin 'ghost' from claude-plugins-official");
    expect(result.error).toContain('installed on this computer');
    expect(readFileSync(userFile, 'utf8')).toBe(ORIGINAL);
  });

  it('refuses every plugin when Claude Code has no record of installed plugins', async () => {
    rmSync(join(home, '.claude', 'plugins', 'installed_plugins.json'));
    writeFileSync(userFile, ORIGINAL);
    const result = await applyFileChanges([pluginOff(userFile)], yes, home);
    expect(result.ok).toBe(false);
    expect(readFileSync(userFile, 'utf8')).toBe(ORIGINAL);
  });
});

describe('spliceSetting', () => {
  it('adds enabledPlugins in the file own style, and removes it when empty', () => {
    const text = '{\n\t"model": "opus"\n}\n';
    const added = spliceSetting(text, 'enabledPlugins', PLUGIN, false);
    expect(added).toBe(`{\n\t"model": "opus",\n\t"enabledPlugins": {\n\t\t"${PLUGIN}": false\n\t}\n}\n`);
    expect(spliceSetting(added, 'enabledPlugins', PLUGIN, null)).toBe(text);
  });

  it('leaves skillOverrides splicing as it was', () => {
    const text = '{ "skillOverrides": { "a": "off" } }';
    expect(spliceSkillOverride(text, 'b', 'name-only')).toBe('{ "skillOverrides": { "a": "off", "b": "name-only" } }');
  });

  it('keeps a CRLF settings file all CRLF, adding a field or a key, and back', () => {
    const text = '{\r\n  "model": "opus"\r\n}\r\n';
    const added = spliceSetting(text, 'enabledPlugins', PLUGIN, false);
    expect(added).toBe(`{\r\n  "model": "opus",\r\n  "enabledPlugins": {\r\n    "${PLUGIN}": false\r\n  }\r\n}\r\n`);
    const second = spliceSkillOverride(added, 'b', 'off');
    expect(second.replace(/\r\n/g, '')).not.toContain('\n');
    expect(spliceSetting(added, 'enabledPlugins', PLUGIN, null)).toBe(text);
  });
});
