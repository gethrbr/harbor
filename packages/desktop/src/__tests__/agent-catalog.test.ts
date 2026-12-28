// The agent catalog, against fake agents on a scratch PATH and configs in a scratch
// HOME: never the real binaries or the person's own config files.

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CHANNELS, mainCapabilities } from '../bridge.js';
import { isModelName } from '../thread-runs.js';
import {
  AgentCatalogReader,
  CLAUDE_MODELS,
  readClaudeEffort,
  readCodexDefault,
  readCodexEffort,
  readCodexModels,
  readCopilotModels,
  readCursorModels,
  readGeminiModels,
  readOpenCodeModels,
  readVersion,
  usableDefault,
} from '../agent-catalog.js';

const ESC = '\u001b';

/** A fake agent: prints `version` for --version, and `listing` for the listing words. */
function fake(version: string, listing: Record<string, string>): string {
  return `
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2).join(' ');
if (process.env.CALL_LOG) appendFileSync(process.env.CALL_LOG, require('node:path').basename(process.argv[1]) + ' ' + args + ' cwd=' + process.cwd() + ' color=' + process.env.NO_COLOR + '\\n');
const listing = ${JSON.stringify(listing)};
if (args === '--version') process.stdout.write(${JSON.stringify(version)});
else if (args in listing) process.stdout.write(listing[args]);
else process.exit(2);
`;
}

/** The catalog this Codex ships with (`codex debug models --bundled`). */
const CODEX_BUNDLED = JSON.stringify({
  models: [
    { slug: 'gpt-b', display_name: 'GPT-B', description: 'Second.', visibility: 'list', priority: 2 },
    { slug: 'gpt-a', display_name: 'GPT-A old', description: 'Old.', visibility: 'list', priority: 1 },
    { slug: 'gpt-old', display_name: 'GPT-Old', description: 'Retired since.', visibility: 'list', priority: 5 },
    { slug: 'bad id', display_name: 'Bad', visibility: 'list', priority: 3 },
  ],
});

/** The catalog Codex fetched for the account (`codex debug models`): only some models, laid over the bundled one. */
const CODEX_FETCHED = JSON.stringify({
  models: [
    { slug: 'gpt-hidden', display_name: 'Hidden', description: 'Not shown.', visibility: 'hide', priority: 0 },
    { slug: 'gpt-a', display_name: 'GPT-A', description: 'First.', visibility: 'list', priority: 1 },
    { slug: 'gpt-old', display_name: 'GPT-Old', description: 'Retired.', visibility: 'hide', priority: 5 },
    { slug: 'gpt-new', display_name: 'GPT-New', description: 'Third.', visibility: 'list', priority: 3 },
  ],
});

const CURSOR_LIST =
  `${ESC}[2K${ESC}[GLoading models…\n${ESC}[2K${ESC}[1A${ESC}[2K${ESC}[G${ESC}[2mAvailable models${ESC}[22m\n\n` +
  `${ESC}[32mauto${ESC}[39m ${ESC}[2m- Auto${ESC}[22m ${ESC}[2m(current, default)${ESC}[22m\n` +
  `${ESC}[36mgpt-5${ESC}[39m ${ESC}[2m- GPT-5${ESC}[22m\n` +
  `${ESC}[36msonnet-4-thinking${ESC}[39m ${ESC}[2m- Sonnet 4 Thinking${ESC}[22m\n\n` +
  `${ESC}[2mTip: use ${ESC}[36m--model <id>${ESC}[39m (or /model <id> in interactive mode) to switch.${ESC}[22m\n`;

const COPILOT_HELP = `Configuration Settings:

  \`logLevel\`: log level.
    - "none"
    - "error"

  \`model\`: AI model to use for Copilot CLI; can be changed with /model command or --model flag option.
    - "claude-sonnet-5.5"
    - "gpt-6.1-sol"

  \`contextTier\`: context window tier.
`;

const GEMINI_LIST = JSON.stringify([
  { modelId: 'auto', id: 'auto', displayName: 'Auto', description: 'Let Gemini CLI decide.' },
  { modelId: 'gemini-3.8-flash', id: 'gemini-3.8-flash', displayName: 'gemini-3.8-flash', description: '' },
]);

/** `agy models` (1.5.31): `<id>\t<name>` per line; its spinner goes to stderr. */
const AGY_LIST = 'gemini-4-neon-medium\tGemini 4 Neon (Medium)\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\nnot-a-line\n';

let root = '';
let bin = '';
let home = '';
let log = '';

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-agent-catalog-')));
  bin = join(root, 'bin');
  home = join(root, 'home');
  log = join(root, 'calls.log');
  mkdirSync(bin);
  for (const dir of ['.claude', '.codex', '.cursor', '.copilot', '.gemini', join('.gemini', 'antigravity-cli'), join('.config', 'opencode')]) {
    mkdirSync(join(home, dir), { recursive: true });
  }
  const agents: Array<[string, string]> = [
    ['claude', fake('2.1.337 (Claude Code)\n', {})],
    ['codex', fake('codex-cli 0.172.0\n', { 'debug models --bundled': CODEX_BUNDLED, 'debug models': CODEX_FETCHED })],
    ['cursor-agent', fake('2026.04.16-2d20146\n', { models: CURSOR_LIST })],
    ['copilot', fake("GitHub Copilot CLI 1.0.107.\nRun 'copilot update' to check for updates.\n", { 'help config': COPILOT_HELP })],
    ['gemini', fake(`\n  ${'9'.repeat(80)}\n`, { 'models -o json': GEMINI_LIST })],
    ['opencode', fake('1.2.3\n', { models: 'anthropic/claude-sonnet-5\nopenai/gpt-6.2-sol\nnot a model line\n' })],
    ['agy', fake('1.5.31\n', { models: AGY_LIST })],
  ];
  for (const [name, source] of agents) {
    const script = join(bin, name);
    writeFileSync(script, `#!${process.execPath}\n${source}`);
    chmodSync(script, 0o755);
  }
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus', permissions: {}, effortLevel: 'xhigh', modelSettings: { 'claude-opus-5-5': { effortLevel: 'medium' } } }));
  writeFileSync(join(home, '.codex', 'config.toml'), 'approval_policy = "never"\nmodel = "gpt-6.2-sol" # mine\nmodel_reasoning_effort = "medium"\n\n[profiles.fast]\nmodel = "gpt-a"\n');
  writeFileSync(join(home, '.cursor', 'cli-config.json'), JSON.stringify({ model: { modelId: 'default', displayModelId: 'auto' } }));
  writeFileSync(join(home, '.copilot', 'settings.json'), '// User settings.\n{\n  "model": "gpt-6.1-sol"\n}\n');
  writeFileSync(join(home, '.gemini', 'settings.json'), JSON.stringify({ model: { name: 'gemini-3.8-flash' } }));
  writeFileSync(join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({ model: 'rm -rf /' }));
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ model: 'Gemini 4 Neon (Medium)', trustedWorkspaces: [] }));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The env the app runs agents with: a relative PATH entry first, which is never looked in. */
const env = (): NodeJS.ProcessEnv => ({ PATH: `relative/bin:${bin}`, HOME: home, CALL_LOG: log });

const calls = (): string[] => {
  try {
    return readFileSync(log, 'utf8').split('\n').filter((line) => line !== '');
  } catch {
    return [];
  }
};

describe('the agent catalog', () => {
  it('lists the seven agents with their versions, the models their CLIs list and the defaults in their configs', async () => {
    writeFileSync(log, '');
    const catalog = await new AgentCatalogReader({ env: env() }).read();
    expect(catalog).toEqual({
      agents: [
        {
          vendor: 'claude',
          name: 'Claude Code',
          installed: true,
          version: '2.1.337 (Claude Code)',
          models: [...CLAUDE_MODELS],
          defaultModel: 'opus',
          effort: { level: 'xhigh', byModel: { 'claude-opus-5-5': 'medium' } },
        },
        {
          vendor: 'codex',
          name: 'Codex',
          installed: true,
          version: 'codex-cli 0.172.0',
          models: [
            { id: 'gpt-a', label: 'GPT-A', note: 'First.' },
            { id: 'gpt-new', label: 'GPT-New', note: 'Third.' },
            // Only in the catalog Codex ships with: the account's plan cannot use it.
            { id: 'gpt-b', label: 'GPT-B', note: 'Second.', onAccount: false },
          ],
          defaultModel: 'gpt-6.2-sol',
          effort: { level: 'medium', byModel: {} },
        },
        {
          vendor: 'cursor',
          name: 'Cursor',
          installed: true,
          version: '2026.04.16-2d20146',
          models: [
            { id: 'auto', label: 'Auto' },
            { id: 'gpt-5', label: 'GPT-5' },
            { id: 'sonnet-4-thinking', label: 'Sonnet 4 Thinking' },
          ],
          defaultModel: 'auto',
          effort: { level: null, byModel: {} },
        },
        {
          vendor: 'copilot',
          name: 'Copilot',
          installed: true,
          version: 'GitHub Copilot CLI 1.0.107.',
          models: [
            { id: 'auto', label: 'Auto', note: 'Copilot picks' },
            { id: 'claude-sonnet-5.5', label: 'claude-sonnet-5.5' },
            { id: 'gpt-6.1-sol', label: 'gpt-6.1-sol' },
          ],
          defaultModel: 'gpt-6.1-sol',
          effort: { level: null, byModel: {} },
        },
        {
          vendor: 'gemini',
          name: 'Gemini CLI',
          installed: true,
          version: '9'.repeat(60),
          models: [
            { id: 'auto', label: 'Auto', note: 'Let Gemini CLI decide.' },
            { id: 'gemini-3.8-flash', label: 'gemini-3.8-flash' },
          ],
          defaultModel: 'gemini-3.8-flash',
          effort: { level: null, byModel: {} },
        },
        {
          vendor: 'antigravity',
          name: 'Antigravity',
          installed: true,
          version: '1.5.31',
          models: [
            { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
            { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
            { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
          ],
          // Its settings.json keeps the model's name; the page gets its id.
          defaultModel: 'gemini-4-neon-medium',
          effort: { level: null, byModel: {} },
        },
        {
          vendor: 'opencode',
          name: 'OpenCode',
          installed: true,
          version: '1.2.3',
          models: [
            { id: 'anthropic/claude-sonnet-5', label: 'claude-sonnet-5', note: 'anthropic' },
            { id: 'openai/gpt-6.2-sol', label: 'gpt-6.2-sol', note: 'openai' },
          ],
          // "rm -rf /" is not a model name Harbor would pass on.
          defaultModel: null,
          effort: { level: null, byModel: {} },
        },
      ],
    });
    // Only --version and the listing words ran, in the home folder, with colours off.
    const seen = calls();
    expect(seen.map((line) => line.replace(/ cwd=.*$/, '')).sort()).toEqual(
      [
        'claude --version',
        'codex --version',
        'codex debug models --bundled',
        'codex debug models',
        'copilot --version',
        'copilot help config',
        'cursor-agent --version',
        'cursor-agent models',
        'gemini --version',
        'gemini models -o json',
        'agy --version',
        'agy models',
        'opencode --version',
        'opencode models',
      ].sort()
    );
    expect(seen.every((line) => line.endsWith(` cwd=${home} color=1`))).toBe(true);
  });

  it('says an agent is not installed when no absolute PATH folder has it, and runs nothing', async () => {
    writeFileSync(log, '');
    const catalog = await new AgentCatalogReader({ env: { PATH: `.:relative:${home}`, HOME: home, CALL_LOG: log } }).read();
    expect(catalog.agents.map((agent) => [agent.vendor, agent.installed, agent.version, agent.models])).toEqual([
      ['claude', false, null, []],
      ['codex', false, null, []],
      ['cursor', false, null, []],
      ['copilot', false, null, []],
      ['gemini', false, null, []],
      ['antigravity', false, null, []],
      ['opencode', false, null, []],
    ]);
    // The configs still say the person's default.
    expect(catalog.agents.find((agent) => agent.vendor === 'claude')?.defaultModel).toBe('opus');
    expect(calls()).toEqual([]);
  });

  it('keeps what the agents said for 10 minutes, then asks again', async () => {
    writeFileSync(log, '');
    let now = 1_000_000;
    const reader = new AgentCatalogReader({ env: env(), now: () => now });
    const first = await Promise.all([reader.read(), reader.read()]);
    expect(first[0]).toEqual(first[1]);
    expect(calls()).toHaveLength(14);
    now += 10 * 60_000 - 1;
    await reader.read();
    expect(calls()).toHaveLength(14);
    now += 1;
    await reader.read();
    expect(calls()).toHaveLength(28);
  });

  it('reads the default fresh each time, even while the list is kept', async () => {
    const reader = new AgentCatalogReader({ env: env() });
    expect((await reader.read()).agents[0]?.defaultModel).toBe('opus');
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'sonnet' }));
    try {
      expect((await reader.read()).agents[0]?.defaultModel).toBe('sonnet');
    } finally {
      writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus' }));
    }
  });

  it('gives up on an agent that hangs, and on one that fails, with null and no models', async () => {
    const slow = join(root, 'slow');
    mkdirSync(slow, { recursive: true });
    for (const name of ['codex', 'gemini']) {
      const script = join(slow, name);
      writeFileSync(script, `#!${process.execPath}\nsetInterval(() => undefined, 1000);\n`);
      chmodSync(script, 0o755);
    }
    const failing = join(slow, 'copilot');
    writeFileSync(failing, `#!${process.execPath}\nprocess.stdout.write('1.0.0\\n'); process.exit(1);\n`);
    chmodSync(failing, 0o755);
    const started = Date.now();
    const catalog = await new AgentCatalogReader({
      env: { PATH: slow, HOME: home },
      versionTimeoutMs: 200,
      listTimeoutMs: 300,
    }).read();
    expect(Date.now() - started).toBeLessThan(3_000);
    const byVendor = Object.fromEntries(catalog.agents.map((agent) => [agent.vendor, agent]));
    expect(byVendor['codex']).toMatchObject({ installed: true, version: null, models: [], defaultModel: 'gpt-6.2-sol' });
    expect(byVendor['gemini']).toMatchObject({ installed: true, version: null, models: [] });
    expect(byVendor['copilot']).toMatchObject({ installed: true, version: null, models: [] });
  });

  it('does not cache an empty model list, so a cold-start timeout recovers on the next read', async () => {
    let agyRuns = 0;
    const reader = new AgentCatalogReader({
      env: env(),
      run: async (file, args) => {
        if (args[0] === '--version') return '1.6.4';
        if (file.endsWith('agy')) {
          agyRuns += 1;
          return agyRuns === 1 ? null : 'gemini-4-neon-high\tGemini Neon (High)\n';
        }
        return null;
      },
    });
    const first = (await reader.read()).agents.find((a) => a.vendor === 'antigravity');
    expect(first?.models).toEqual([]);
    const second = (await reader.read()).agents.find((a) => a.vendor === 'antigravity');
    expect(second?.models.map((m) => m.id)).toEqual(['gemini-4-neon-high']);
  });

  it('is answered on its own channel, which main lists', () => {
    expect(CHANNELS.agentCatalog).toBe('harbor:agent-catalog');
    expect(mainCapabilities()).toContain('agentCatalog');
  });
});

describe('reading what the agents print', () => {
  it('takes the first line of a version, at most 60 characters', () => {
    expect(readVersion(null)).toBeNull();
    expect(readVersion('\n\n')).toBeNull();
    expect(readVersion(`${ESC}[1m0.72.1${ESC}[0m\nmore`)).toBe('0.72.1');
  });

  it('reads Codex models in its own order, without hidden ones or ids Harbor cannot pass on', () => {
    // The account's models first; one only the bundled catalog has goes last, marked.
    expect(readCodexModels(CODEX_BUNDLED, CODEX_FETCHED).map((each) => [each.id, each.onAccount])).toEqual([
      ['gpt-a', undefined],
      ['gpt-new', undefined],
      ['gpt-b', false],
    ]);
    // Either catalog alone still lists what it has, none marked: with no account list, Harbor cannot tell.
    expect(readCodexModels(CODEX_BUNDLED, null).map((each) => [each.id, each.onAccount])).toEqual([
      ['gpt-a', undefined],
      ['gpt-b', undefined],
      ['gpt-old', undefined],
    ]);
    expect(readCodexModels('not json', CODEX_FETCHED).map((each) => each.id)).toEqual(['gpt-a', 'gpt-new']);
    expect(readCodexModels(null, '{"models":"x"}')).toEqual([]);
  });

  it('reads Cursor models, and none when signed out', () => {
    expect(readCursorModels(CURSOR_LIST).map((each) => each.id)).toEqual(['auto', 'gpt-5', 'sonnet-4-thinking']);
    expect(readCursorModels(`${ESC}[2K${ESC}[GLoading models…\n${ESC}[2K${ESC}[1A${ESC}[2K${ESC}[GNo models available for this account.\n`)).toEqual([]);
  });

  it('reads Copilot models from its config help only, and none when the section is gone', () => {
    expect(readCopilotModels(COPILOT_HELP).map((each) => each.id)).toEqual(['auto', 'claude-sonnet-5.5', 'gpt-6.1-sol']);
    expect(readCopilotModels('Configuration Settings:\n  `logLevel`: x\n    - "none"\n')).toEqual([]);
  });

  it('reads Gemini and OpenCode models', () => {
    expect(readGeminiModels(GEMINI_LIST).map((each) => each.id)).toEqual(['auto', 'gemini-3.8-flash']);
    expect(readGeminiModels('{}')).toEqual([]);
    expect(readOpenCodeModels('a/b\n/x\ny/\nno-slash\na/b\n')).toEqual([{ id: 'a/b', label: 'b', note: 'a' }]);
  });

  it('starts on the first model the account lists when the setting is not on the account, and says so', () => {
    const models = readCodexModels(CODEX_BUNDLED, CODEX_FETCHED);
    expect(usableDefault('gpt-b', models)).toEqual({ defaultModel: 'gpt-a', settingNotOnAccount: 'gpt-b' });
    // On the account, unknown to the list, or none set: the setting stands.
    expect(usableDefault('gpt-new', models)).toEqual({ defaultModel: 'gpt-new' });
    expect(usableDefault('gpt-6.2-sol', models)).toEqual({ defaultModel: 'gpt-6.2-sol' });
    expect(usableDefault(null, models)).toEqual({ defaultModel: null });
    // No account list: nothing is marked, so nothing changes.
    expect(usableDefault('gpt-b', readCodexModels(CODEX_BUNDLED, null))).toEqual({ defaultModel: 'gpt-b' });
    // Every listed model off the account: no better one to start on.
    expect(usableDefault('x', [{ id: 'x', label: 'X', onAccount: false }])).toEqual({ defaultModel: 'x' });
  });

  it("gives Codex's default as the account's first model when its config names one the plan cannot use", async () => {
    const own = join(root, 'home-off-plan');
    mkdirSync(join(own, '.codex'), { recursive: true });
    writeFileSync(join(own, '.codex', 'config.toml'), 'model = "gpt-b"\n');
    const catalog = await new AgentCatalogReader({ env: { ...env(), HOME: own } }).read();
    const codex = catalog.agents.find((agent) => agent.vendor === 'codex');
    expect(codex?.defaultModel).toBe('gpt-a');
    expect(codex?.settingNotOnAccount).toBe('gpt-b');
    // The others keep theirs as set, with nothing said.
    expect(catalog.agents.every((agent) => agent.vendor === 'codex' || agent.settingNotOnAccount === undefined)).toBe(true);
  });

  it("reads Codex's own top-level model, not a profile's", () => {
    expect(readCodexDefault('model = "gpt-6.2-sol"\n')).toBe('gpt-6.2-sol');
    expect(readCodexDefault("model='o3'\n")).toBe('o3');
    expect(readCodexDefault('model_reasoning_effort = "high"\n[profiles.x]\nmodel = "gpt-a"\n')).toBeNull();
    expect(readCodexDefault('model = "--flag"\n')).toBeNull();
  });
});

describe('an agent effort setting', () => {
  it("reads Claude Code's level and each model's own", () => {
    const settings = { effortLevel: 'xhigh', modelSettings: { 'claude-opus-5-5': { effortLevel: 'medium' }, bad: { effortLevel: 'turbo' } } };
    expect(readClaudeEffort(settings, {})).toEqual({ level: 'xhigh', byModel: { 'claude-opus-5-5': 'medium' } });
  });

  it('lets CLAUDE_CODE_EFFORT_LEVEL win over the settings file', () => {
    expect(readClaudeEffort({ effortLevel: 'xhigh' }, { CLAUDE_CODE_EFFORT_LEVEL: 'low' })).toEqual({ level: 'low', byModel: {} });
  });

  it("reads Codex's top-level model_reasoning_effort only", () => {
    expect(readCodexEffort('model = "gpt"\nmodel_reasoning_effort = "medium"\n')).toEqual({ level: 'medium', byModel: {} });
    expect(readCodexEffort('[profiles.x]\nmodel_reasoning_effort = "high"\n').level).toBeNull();
    expect(readCodexEffort('model_reasoning_effort = "minimal"\n').level).toBeNull();
  });
});

describe("Claude Code's models", () => {
  it('lists the aliases first, then every model Anthropic serves by its full name, each once', () => {
    const ids = CLAUDE_MODELS.map((each) => each.id);
    expect(ids.slice(0, 4)).toEqual(['fable', 'opus', 'sonnet', 'haiku']);
    expect(ids).toContain('claude-opus-4-8');
    expect(ids).toContain('claude-fable-5-2');
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => isModelName(id))).toBe(true);
  });
});
