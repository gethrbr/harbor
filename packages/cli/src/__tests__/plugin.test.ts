/**
 * Harbor's Claude Code, Codex and Cursor plugins as this machine sees them: the hooks a
 * plugin registers match what harbor init registers, and doctor, status and uninstall
 * find an installed or enabled one.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { hookPathsIn } from '../install-hooks.js';
import {
  codexPluginTrustPrefix,
  findEnabledCodexPlugin,
  findEnabledHarborPlugin,
  findInstalledCursorPlugin,
  harborPluginSetting,
  pluginHookCount,
  pluginHooksJson,
  type PluginAgent,
} from '../plugin.js';
import { mergeHooks } from '../providers/claude.js';
import * as codex from '../providers/codex.js';
import * as cursor from '../providers/cursor.js';

interface HookGroup {
  matcher?: string;
  hooks: { type: string; command: string; timeout: number; statusMessage?: string }[];
}

/** `/h/.harbor/bin/session-context.mjs` and `sh ".../run.sh" session-context` alike. */
const hookOf = (command: string): string => command.split(/[/ ]/).pop()!.replace(/\.mjs$/, '');

const withoutCommands = (list: HookGroup[]): unknown =>
  list.map((g) => ({ ...g, hooks: g.hooks.map((h) => ({ ...h, command: '' })) }));

describe('the plugin registers what harbor init registers', () => {
  it('Claude Code: the same events, matchers and timeouts as settings.json, and only the command differs', () => {
    const settings = JSON.parse(mergeHooks('{}', hookPathsIn('/h/.harbor/bin'))) as {
      hooks: Record<string, HookGroup[]>;
    };
    const plugin = pluginHooksJson('claude').hooks as Record<string, HookGroup[]>;

    expect(Object.keys(plugin).sort()).toEqual(Object.keys(settings.hooks).sort());
    for (const [event, groups] of Object.entries(settings.hooks)) {
      expect(withoutCommands(plugin[event]!), event).toEqual(withoutCommands(groups));
      // Same hook, launched instead of run.
      expect(plugin[event]!.map((g) => hookOf(g.hooks[0]!.command)), event).toEqual(
        groups.map((g) => hookOf(g.hooks[0]!.command))
      );
    }
  });

  it("Codex: the same groups as init's hooks.json, plus the sign-in hint on SessionStart", () => {
    const init = JSON.parse(codex.mergeHooks('', hookPathsIn('/h/.harbor/bin'))) as {
      hooks: Record<string, HookGroup[]>;
    };
    const { SessionStart: start, ...plugin } = pluginHooksJson('codex').hooks as Record<
      string,
      HookGroup[]
    >;

    expect(Object.keys(plugin).sort()).toEqual(Object.keys(init.hooks).sort());
    for (const [event, groups] of Object.entries(init.hooks)) {
      expect(withoutCommands(plugin[event]!), event).toEqual(withoutCommands(groups));
      expect(plugin[event]!.map((g) => hookOf(g.hooks[0]!.command)), event).toEqual(
        groups.map((g) => hookOf(g.hooks[0]!.command))
      );
    }
    // Positive control: init registers nothing on SessionStart, so the hint is the plugin's own.
    expect(init.hooks.SessionStart).toBeUndefined();
    expect(start!.map((g) => hookOf(g.hooks[0]!.command))).toEqual(['session-start']);
  });

  it("Cursor: init's hooks.json exactly, version and matchers included, and only the command differs", () => {
    interface Entry {
      command: string;
      matcher?: string;
      timeout: number;
    }
    const init = JSON.parse(cursor.mergeHooks('', hookPathsIn('/h/.harbor/bin'))) as {
      version: number;
      hooks: Record<string, Entry[]>;
    };
    const plugin = pluginHooksJson('cursor') as { version?: number; hooks: Record<string, Entry[]> };
    const blank = (list: Entry[]): unknown => list.map((e) => ({ ...e, command: '' }));

    expect(plugin.version).toBe(init.version);
    expect(Object.keys(plugin.hooks).sort()).toEqual(Object.keys(init.hooks).sort());
    for (const [event, entries] of Object.entries(init.hooks)) {
      expect(blank(plugin.hooks[event]!), event).toEqual(blank(entries));
      expect(plugin.hooks[event]!.map((e) => hookOf(e.command)), event).toEqual(
        entries.map((e) => hookOf(e.command))
      );
    }
    // Recall rides sessionStart and every prompt in Cursor.
    expect(plugin.hooks.sessionStart!.map((e) => hookOf(e.command))).toEqual(['session-context']);
    expect(plugin.hooks.beforeSubmitPrompt!.map((e) => hookOf(e.command))).toEqual(['session-context']);
  });

  it('counts the hook entries each plugin registers', () => {
    // SubagentStart runs the recall script for a subagent.
    expect(pluginHookCount('claude')).toBe(7);
    // Codex has no SessionEnd, so Stop carries two, and the hint adds one.
    // SubagentStart adds one on Codex too.
    expect(pluginHookCount('codex')).toBe(8);
    // Cursor's preToolUse carries three, one per matcher (the third is `^MCP:`), and
    // recall rides two events. No SubagentStart: Cursor cannot pass it context.
    // beforeMCPExecution adds one: Harbor Guard rule B, which needs the server it names.
    // Rule A adds `Read` and `Grep` on preToolUse, and the leak catch `Shell`, `Read` and
    // `Grep` on postToolUse: Cursor sends a hook only the tools its matchers name.
    expect(pluginHookCount('cursor')).toBe(15);
  });

  /**
   * Codex asks each person to approve a plugin's hooks again when a hook
   * definition changes. A release changes the binary behind these
   * commands, never the commands, so a change here is a decision, not a refactor.
   */
  it('keeps its hook commands exactly as they were', () => {
    const commands = (agent: PluginAgent): string[] => [
      ...new Set(
        Object.values(pluginHooksJson(agent).hooks as Record<string, (HookGroup | { command: string })[]>)
          .flat()
          .flatMap((g) => ('hooks' in g ? g.hooks.map((h) => h.command) : [g.command]))
      ),
    ].sort();
    expect(commands('claude')).toEqual([
      'sh "${CLAUDE_PLUGIN_ROOT}/hooks/run.sh" session-capture',
      'sh "${CLAUDE_PLUGIN_ROOT}/hooks/run.sh" session-compact',
      'sh "${CLAUDE_PLUGIN_ROOT}/hooks/run.sh" session-context',
      'sh "${CLAUDE_PLUGIN_ROOT}/hooks/run.sh" session-report',
      'sh "${CLAUDE_PLUGIN_ROOT}/hooks/run.sh" session-toolcontext',
    ]);
    expect(commands('codex')).toEqual([
      'sh "${PLUGIN_ROOT}/hooks/run.sh" session-capture',
      'sh "${PLUGIN_ROOT}/hooks/run.sh" session-compact',
      'sh "${PLUGIN_ROOT}/hooks/run.sh" session-context',
      'sh "${PLUGIN_ROOT}/hooks/run.sh" session-report',
      'sh "${PLUGIN_ROOT}/hooks/run.sh" session-start',
      'sh "${PLUGIN_ROOT}/hooks/run.sh" session-toolcontext',
    ]);
    expect(commands('cursor')).toEqual([
      'sh "${CURSOR_PLUGIN_ROOT}/hooks/run.sh" session-capture',
      'sh "${CURSOR_PLUGIN_ROOT}/hooks/run.sh" session-compact',
      'sh "${CURSOR_PLUGIN_ROOT}/hooks/run.sh" session-context',
      'sh "${CURSOR_PLUGIN_ROOT}/hooks/run.sh" session-report',
      'sh "${CURSOR_PLUGIN_ROOT}/hooks/run.sh" session-toolcontext',
    ]);
    // The status line Codex shows on every prompt is part of the definition too.
    const prompt = (pluginHooksJson('codex').hooks.UserPromptSubmit as HookGroup[])[0]!;
    expect(prompt.hooks[0]!.statusMessage).toBe('Loading Harbor context');
  });
});

describe('finding the Cursor plugin on disk', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'harbor-plugin-cursor-find-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function plant(dir: string, name: string): void {
    mkdirSync(join(dir, '.cursor-plugin'), { recursive: true });
    writeFileSync(join(dir, '.cursor-plugin', 'plugin.json'), JSON.stringify({ name }));
  }

  it('finds it in the marketplace cache or the local folder, by its manifest name', async () => {
    expect(await findInstalledCursorPlugin(home)).toBeNull();

    const cached = join(home, '.cursor', 'plugins', 'cache', 'harbor', 'harbor', '0.5.11');
    plant(cached, 'harbor');
    expect(await findInstalledCursorPlugin(home)).toBe(cached);

    const local = join(home, '.cursor', 'plugins', 'local', 'harbor');
    plant(local, 'harbor');
    expect(await findInstalledCursorPlugin(home)).toBe(local);
  });

  it('ignores a folder named harbor that holds another plugin', async () => {
    plant(join(home, '.cursor', 'plugins', 'local', 'harbor'), 'not-harbor');
    plant(join(home, '.cursor', 'plugins', 'cache', 'm', 'harbor', 'v1'), 'harbor-extra');
    expect(await findInstalledCursorPlugin(home)).toBeNull();
  });
});

describe('finding the plugin in Claude Code settings', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'harbor-plugin-settings-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function write(path: string, enabledPlugins: Record<string, boolean>): void {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify({ enabledPlugins }));
  }

  it('matches the plugin by name under any marketplace, and nothing else', () => {
    expect(harborPluginSetting('{"enabledPlugins":{"harbor@acme-tools":true}}')).toEqual({
      key: 'harbor@acme-tools',
      enabled: true,
    });
    expect(harborPluginSetting('{"enabledPlugins":{"harbor-extra@x":true}}')).toBeNull();
    expect(harborPluginSetting('{"enabledPlugins":{"harbor@x":false}}')).toEqual({
      key: 'harbor@x',
      enabled: false,
    });
    expect(harborPluginSetting('not json')).toBeNull();
  });

  it("lets the repo's settings switch it off over the user's", async () => {
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });
    write(join(home, '.claude', 'settings.json'), { 'harbor@harbor': true });
    expect(await findEnabledHarborPlugin(repo, home)).toBe('harbor@harbor');

    write(join(repo, '.claude', 'settings.json'), { 'harbor@harbor': false });
    expect(await findEnabledHarborPlugin(repo, home)).toBeNull();

    write(join(repo, '.claude', 'settings.local.json'), { 'harbor@harbor': true });
    expect(await findEnabledHarborPlugin(repo, home)).toBe('harbor@harbor');
  });

});

describe('finding the plugin in Codex config.toml', () => {
  it('matches the plugin by name under any marketplace, and reads an explicit off', () => {
    expect(findEnabledCodexPlugin('[plugins."harbor@harbor"]\nenabled = true\n')).toBe(
      'harbor@harbor'
    );
    expect(findEnabledCodexPlugin('[plugins."harbor@acme"]\nenabled = true\n')).toBe('harbor@acme');
    expect(findEnabledCodexPlugin('[plugins."harbor@harbor"]\nenabled = false\n')).toBeNull();
    expect(findEnabledCodexPlugin('[plugins."harbor-extra@x"]\nenabled = true\n')).toBeNull();
    // A trust stamp names the plugin too, and is not the plugin's table.
    expect(
      findEnabledCodexPlugin(
        '[hooks.state."harbor@harbor:hooks/hooks.json:stop:0:0"]\ntrusted_hash = "sha256:x"\n'
      )
    ).toBeNull();
    expect(findEnabledCodexPlugin('')).toBeNull();
  });

  it("counts the trust stamps under the key Codex gives the plugin's hooks", () => {
    const config = [
      '[plugins."harbor@harbor"]',
      'enabled = true',
      '',
      '[hooks.state."harbor@harbor:hooks/hooks.json:stop:0:0"]',
      'trusted_hash = "sha256:a"',
      '',
      '[hooks.state."harbor@harbor:hooks/hooks.json:stop:1:0"]',
      'trusted_hash = "sha256:b"',
      '',
      '[hooks.state."other@harbor:hooks/hooks.json:stop:0:0"]',
      'trusted_hash = "sha256:c"',
      '',
    ].join('\n');
    expect(codex.countHookTrustStamps(config, codexPluginTrustPrefix('harbor@harbor'))).toBe(2);
  });
});
