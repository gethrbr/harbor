import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { cleanupLines } from '../commands/knowledge.js';
import { lineDiff, renderPlugins, runPlugins, type PluginsOptions } from '../commands/plugins.js';
import type { KnowledgeSnapshot, SkillSourceCost } from '../knowledge/contract.js';
import { pluginKeyProblem, pluginLabel, shareSaid, worthCleaningUp } from '../knowledge/plugin-setting.js';

// Every test runs in a scratch home passed in by hand, with an empty env: the real
// ~/.claude is never read or written.
let scratch: string;
let home: string;
let settings: string;

const PLUGIN = 'posthog@claude-plugins-official';
const ORIGINAL = '{\n    "model": "opus",\n    "enabledPlugins": {\n        "a@m": true,\n        "posthog@claude-plugins-official": true\n    }\n}\n';

function installed(keys: readonly string[]): void {
  const plugins = Object.fromEntries(keys.map((key) => [key, [{ scope: 'user', installPath: join(home, '.claude', 'plugins', 'cache', key) }]]));
  writeFileSync(join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }));
}

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-plugins-cmd-')));
  home = join(scratch, 'home');
  mkdirSync(join(home, '.claude', 'plugins'), { recursive: true });
  settings = join(home, '.claude', 'settings.json');
  installed([PLUGIN, 'a@m']);
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** A terminal that answers `answer` to the one question. */
function terminal(answer: string): NonNullable<PluginsOptions['io']> {
  const input = new PassThrough();
  const output = new PassThrough();
  setImmediate(() => input.write(`${answer}\n`));
  return { input, output, terminal: false };
}

const run = (opts: Partial<PluginsOptions> & Pick<PluginsOptions, 'action'>): ReturnType<typeof runPlugins> =>
  runPlugins({ yes: false, interactive: true, env: {}, home, show: () => undefined, ...opts });

describe('the plugin key', () => {
  it('takes exactly name@marketplace in plain characters, 100 a side', () => {
    expect(pluginKeyProblem(PLUGIN)).toBeNull();
    expect(pluginKeyProblem('a.b_c-1@m.x')).toBeNull();
    for (const bad of ['posthog', 'a@b@c', '@m', 'n@', 'a b@m', 'a@m/x', 'é@m', `${'a'.repeat(101)}@m`, '', 7]) {
      expect(pluginKeyProblem(bad)).not.toBeNull();
    }
  });

  it('is named whole, marketplace and all', () => {
    expect(pluginLabel(PLUGIN)).toBe("'posthog' from claude-plugins-official (posthog@claude-plugins-official)");
  });
});

describe('harbor plugins', () => {
  it('lists the installed plugins with their setting', async () => {
    writeFileSync(settings, ORIGINAL.replace('"a@m": true', '"a@m": false'));
    const result = await run({ action: 'list' });
    expect(result).toEqual({
      kind: 'list',
      path: settings,
      plugins: [
        { plugin: 'a@m', setting: false },
        { plugin: PLUGIN, setting: true },
      ],
    });
    expect(renderPlugins(result)).toContain('harbor plugins off <name@marketplace>');
  });

  it('shows the diff, asks, writes only the one key, and prints the line that puts it back', async () => {
    writeFileSync(settings, ORIGINAL);
    let shown = '';
    const result = await run({ action: 'off', plugin: PLUGIN, io: terminal('y'), show: (text) => (shown = text) });
    expect(shown).toContain("Claude Code: turn off the plugin 'posthog' from claude-plugins-official (posthog@claude-plugins-official)");
    expect(shown).toContain('-         "posthog@claude-plugins-official": true');
    expect(shown).toContain('+         "posthog@claude-plugins-official": false');
    expect(readFileSync(settings, 'utf8')).toBe(ORIGINAL.replace(`"${PLUGIN}": true`, `"${PLUGIN}": false`));
    expect(result).toMatchObject({ kind: 'changed', before: true, value: false, undo: `harbor plugins on ${PLUGIN}` });

    // The printed undo line puts the file back byte for byte.
    expect(await run({ action: 'on', plugin: PLUGIN, yes: true })).toMatchObject({ kind: 'changed' });
    expect(readFileSync(settings, 'utf8')).toBe(ORIGINAL);
  });

  it('undo of a plugin that had no setting removes the key again', async () => {
    writeFileSync(settings, '{\n  "model": "opus"\n}\n');
    const off = await run({ action: 'off', plugin: 'a@m', yes: true });
    expect(off).toMatchObject({ kind: 'changed', before: null, undo: 'harbor plugins default a@m' });
    expect(await run({ action: 'default', plugin: 'a@m', yes: true })).toMatchObject({ kind: 'changed' });
    expect(readFileSync(settings, 'utf8')).toBe('{\n  "model": "opus"\n}\n');
  });

  it('with a Harbor signed in, the change lands in its History with an Undo, as the app switch does', async () => {
    writeFileSync(settings, ORIGINAL);
    const calls: unknown[] = [];
    const history = {
      open: async (plan: unknown) => {
        calls.push(['open', plan]);
        return { editId: 'edit-1' };
      },
      report: async (editId: string, outcome: { ok: boolean }) => {
        calls.push(['report', editId, outcome]);
        return 'hist0000abc123';
      },
    };
    const result = await run({ action: 'off', plugin: PLUGIN, yes: true, history });
    expect(calls).toEqual([
      ['open', expect.objectContaining({ path: settings, plugin: PLUGIN, value: false, before: true })],
      ['report', 'edit-1', { ok: true }],
    ]);
    // The file is written the same way, and the old line to put it back stays.
    expect(readFileSync(settings, 'utf8')).toBe(ORIGINAL.replace(`"${PLUGIN}": true`, `"${PLUGIN}": false`));
    expect(renderPlugins(result)).toContain(`To put it back: harbor plugins on ${PLUGIN}, or: harbor history undo abc123`);
  });

  it('a Harbor that cannot record it still lets the change be written, and says so', async () => {
    writeFileSync(settings, ORIGINAL);
    const history = {
      open: async () => {
        throw new Error('Harbor is busy');
      },
      report: async () => null,
    };
    const result = await run({ action: 'off', plugin: PLUGIN, yes: true, history });
    expect(result.kind).toBe('changed');
    expect(renderPlugins(result)).toContain("Not in Harbor's History: Harbor is busy");
  });

  it('a declined change never asks Harbor to hold anything', async () => {
    writeFileSync(settings, ORIGINAL);
    let opened = false;
    const history = {
      open: async () => {
        opened = true;
        return null;
      },
      report: async () => null,
    };
    await run({ action: 'off', plugin: PLUGIN, io: terminal('n'), history });
    expect(opened).toBe(false);
  });

  it('writes nothing when the answer is no', async () => {
    writeFileSync(settings, ORIGINAL);
    expect(await run({ action: 'off', plugin: PLUGIN, io: terminal('n') })).toMatchObject({ kind: 'declined' });
    expect(readFileSync(settings, 'utf8')).toBe(ORIGINAL);
  });

  it('writes nothing with no terminal and no --yes, and says the line to run', async () => {
    writeFileSync(settings, ORIGINAL);
    const result = await run({ action: 'off', plugin: PLUGIN, interactive: false });
    expect(result.kind).toBe('refused');
    expect(renderPlugins(result)).toContain(`harbor plugins off ${PLUGIN} --yes`);
    expect(readFileSync(settings, 'utf8')).toBe(ORIGINAL);
  });

  it('refuses a malformed key and a plugin that is not installed, in plain words', async () => {
    writeFileSync(settings, ORIGINAL);
    const malformed = await run({ action: 'off', plugin: 'posthog', yes: true });
    expect(renderPlugins(malformed)).toContain('name@marketplace');
    const ghost = await run({ action: 'off', plugin: 'posthog@other-market', yes: true });
    expect(renderPlugins(ghost)).toContain("Claude Code has no plugin 'posthog' from other-market");
    expect(readFileSync(settings, 'utf8')).toBe(ORIGINAL);
  });

  it('says nothing changes when the plugin is already off', async () => {
    writeFileSync(settings, ORIGINAL.replace(`"${PLUGIN}": true`, `"${PLUGIN}": false`));
    expect(await run({ action: 'off', plugin: PLUGIN, yes: true })).toMatchObject({ kind: 'unchanged' });
  });

  it('refuses a settings file that is not JSON, and leaves it alone', async () => {
    writeFileSync(settings, '{ "model": ');
    const result = await run({ action: 'off', plugin: PLUGIN, yes: true });
    expect(renderPlugins(result)).toContain('is not valid JSON');
    expect(readFileSync(settings, 'utf8')).toBe('{ "model": ');
  });

  it('follows CLAUDE_CONFIG_DIR, as the scan does', async () => {
    const other = join(scratch, 'other');
    mkdirSync(join(other, 'plugins'), { recursive: true });
    writeFileSync(join(other, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'x@m': [{ installPath: other }] } }));
    expect(await run({ action: 'off', plugin: 'x@m', yes: true, env: { CLAUDE_CONFIG_DIR: other } })).toMatchObject({ kind: 'changed' });
    expect(JSON.parse(readFileSync(join(other, 'settings.json'), 'utf8'))).toEqual({ enabledPlugins: { 'x@m': false } });
  });
});

describe('lineDiff', () => {
  it('shows the changed lines with one line of context', () => {
    expect(lineDiff('{\n  "a": 1,\n  "b": 2\n}\n', '{\n  "a": 1,\n  "b": 3\n}\n')).toBe('    "a": 1,\n-   "b": 2\n+   "b": 3\n  }');
  });
});

describe('worth cleaning up', () => {
  const source = (over: Partial<SkillSourceCost>): SkillSourceCost => ({
    source: 'plugin',
    plugin: PLUGIN,
    repoId: null,
    skills: 2,
    uses30: 1,
    tokensPerTurn: 3600,
    turns30: 1000,
    costPerUse: 3_600_000,
    ...over,
  });
  const snapshot = (sources: SkillSourceCost[]): KnowledgeSnapshot =>
    ({
      agents: ['claude'],
      repos: [],
      sessions: { count: 100, days: 30, byAgent: { claude: 100 } },
      skillSources: sources,
    }) as unknown as KnowledgeSnapshot;

  it('lists costly, hardly used plugins, costliest first, with cost per use and the line to run', () => {
    const snap = snapshot([
      source({ plugin: 'small@m', tokensPerTurn: 600, uses30: 0, costPerUse: null }),
      source({}),
      source({ plugin: 'cheap@m', tokensPerTurn: 100, uses30: 0 }),
      source({ plugin: 'used@m', uses30: 50 }),
      source({ source: 'user', plugin: null, uses30: 0 }),
    ]);
    expect(worthCleaningUp(snap).map((each) => each.source.plugin)).toEqual([PLUGIN, 'small@m']);
    const lines = cleanupLines(snap).join('\n');
    expect(lines).toContain(`${PLUGIN}: 2 skills, ~3,600 tokens added to every message, used once in 30 days`);
    expect(lines).toContain(`harbor plugins off ${PLUGIN}`);
    expect(lines).toContain('small@m: 2 skills, ~600 tokens added to every message, not used in 30 days');
    // No cost per use: never a number in the millions.
    expect(lines).not.toContain('per use');
    expect(lines).not.toMatch(/\d{1,3}(,\d{3}){2,}/);
    expect(lines).not.toContain(String.fromCharCode(0x2014));
  });

  it("says its share of what Claude reads, and judges on the person's own chats", () => {
    const shared = snapshot([source({ readTokens: 25_000 })]);
    expect(cleanupLines(shared).join('\n')).toContain(
      '~3,600 tokens added to every message (about 1 in 7 of what Claude reads before you type)'
    );
    // 5 uses are rare against 100 sessions, but not against the 30 chats the person had.
    expect(worthCleaningUp(snapshot([source({ uses30: 5, chats30: 30 })]))).toEqual([]);
    expect(shareSaid(500, 1000)).toBe('about half');
    expect(shareSaid(1, 1000)).toBe('under 1%');
  });

  it('says nothing with too few chats to judge', () => {
    const snap = snapshot([source({ uses30: 0 })]);
    (snap.sessions.byAgent as Record<string, number>)['claude'] = 5;
    expect(cleanupLines(snap)).toEqual([]);
  });
});
