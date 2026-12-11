// The file arm of the guardrail (`hooks/_file-guardrail.mjs`), imported from the source: how
// the machine's rules turn the shipped file candidates on, which write a rule stops and what
// it writes down, and which edit to an agent's config would switch Harbor off. Each test gets
// its own HARBOR_HOME and a fresh module, because the rule and ledger paths are fixed at import.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type FileGuardrail = typeof import('../hooks/_file-guardrail.mjs');
type Guardrail = typeof import('../hooks/_guardrail.mjs');

const ORIGIN = 'https://github.com/acme/widgets';

let home: string;
let project: string;
let f: FileGuardrail;
let g: Guardrail;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-file-guard-'));
  project = join(home, 'project');
  mkdirSync(project, { recursive: true });
  vi.stubEnv('HARBOR_HOME', join(home, 'harbor'));
  mkdirSync(join(home, 'harbor'), { recursive: true });
  vi.resetModules();
  f = await import('../hooks/_file-guardrail.mjs');
  g = await import('../hooks/_guardrail.mjs');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const rules = (list: unknown[]): void => writeFileSync(g.GUARDRAIL_RULES_PATH, JSON.stringify({ rules: list }));
const fires = (): Array<Record<string, unknown>> =>
  existsSync(g.GUARDRAIL_FIRES_PATH)
    ? readFileSync(g.GUARDRAIL_FIRES_PATH, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];

describe('effectiveFileCandidates', () => {
  it('turns nothing on while no rule names a candidate', () => {
    expect(f.effectiveFileCandidates(f.FILE_CANDIDATES, [])).toEqual([]);
    expect(f.effectiveFileCandidates(f.FILE_CANDIDATES, 'not a list')).toEqual([]);
    expect(f.effectiveFileCandidates(f.FILE_CANDIDATES, [{ id: '' }, null])).toEqual([]);
  });

  it('merges a rule onto the shipped candidate it names, with a valid mode', () => {
    const [merged] = f.effectiveFileCandidates(f.FILE_CANDIDATES, [{ id: 'write-dotenv', mode: 'BLOCK' }]);
    expect(merged).toMatchObject({ id: 'write-dotenv', mode: 'block', pathGlob: ['**/.env', '**/.env.*'] });
    const [watching] = f.effectiveFileCandidates(f.FILE_CANDIDATES, [{ id: 'write-dotenv', mode: 'loud' }]);
    expect(watching.mode).toBe('observe');
  });

  it("adds a person's own file rule, and drops one that also carries another family's field", () => {
    const own = { id: 'no-lockfile', pathGlob: ['**/package-lock.json'], mode: 'hold' };
    const ids = f
      .effectiveFileCandidates(f.FILE_CANDIDATES, [
        own,
        { id: 'both', pathGlob: ['x'], program: 'git' },
        { id: 'mcp', pathGlob: ['x'], mcpTool: 'run' },
        { id: 'approved', pathGlob: ['x'], mcpApproved: [] },
        { id: 'empty', pathGlob: [] },
      ])
      .map((c) => c.id);
    expect(ids).toEqual(['no-lockfile']);
  });
});

describe('fileMatches', () => {
  const dotenv = (): import('../hooks/_file-guardrail.mjs').FileCandidate => {
    const found = f.FILE_CANDIDATES.find((c) => c.id === 'write-dotenv');
    if (found === undefined) throw new Error('no write-dotenv');
    return found;
  };

  it('matches writes and edits of .env, never the example file or a read', () => {
    expect(f.fileMatches(dotenv(), { tool: 'Write', path: '/r/.env' })).toBe(true);
    expect(f.fileMatches(dotenv(), { tool: 'Edit', path: '/r/.env.local' })).toBe(true);
    expect(f.fileMatches(dotenv(), { tool: 'Write', path: '/r/.env.example' })).toBe(false);
    expect(f.fileMatches(dotenv(), { tool: 'Read', path: '/r/.env' })).toBe(false);
  });

  it('refuses a call with no path and a rule with no predicate', () => {
    expect(f.fileMatches(dotenv(), { tool: 'Write', path: '' })).toBe(false);
    expect(f.fileMatches(null, { tool: 'Write', path: '/r/.env' })).toBe(false);
    expect(f.fileMatches({ id: 'bare' }, { tool: 'Write', path: '/r/.env' })).toBe(false);
  });

  it('reads a glob with no leading slash or wildcard from outside a repo as the path given', () => {
    const rule = { id: 'sql', pathGlob: ['src/db/*.sql'] };
    expect(f.fileMatches(rule, { tool: 'Write', path: '/abs/src/db/a.sql', cwd: project })).toBe(false);
    expect(f.fileMatches(rule, { tool: 'Write', path: 'src/db/a.sql' })).toBe(true);
  });

  it('narrows by the bucket a path falls in', () => {
    const rule = { id: 'tmp-only', targetClass: ['scratch'] };
    expect(f.fileMatches(rule, { tool: 'Write', path: '/tmp/x.txt' })).toBe(true);
    expect(f.fileMatches(rule, { tool: 'Write', path: '/Users/x/repo/src/a.ts' })).toBe(false);
  });
});

describe('normaliseTool and absolutePath', () => {
  it('folds every host file tool into Write, Edit or Read', () => {
    expect(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Read', 'read', 'Bash'].map((t) => f.normaliseTool(t))).toEqual([
      'Write',
      'Edit',
      'Edit',
      'Edit',
      'Read',
      'Read',
      null,
    ]);
  });

  it('places a relative path in the session folder', () => {
    expect(f.absolutePath('a/.env', '/r')).toBe(join('/r', 'a/.env'));
    expect(f.absolutePath('/abs', '/r')).toBe('/abs');
    expect(f.absolutePath('', '/r')).toBe('');
  });
});

describe('observeFileWrite', () => {
  it('stops nothing and writes nothing while no rule is on', () => {
    const { blocking } = f.observeFileWrite('Write', join(project, '.env'), project, 's1', ORIGIN);
    expect(blocking).toBeNull();
    expect(fires()).toEqual([]);
  });

  it('stops a write a block rule names, with the path as its target, and writes one fire', () => {
    rules([{ id: 'write-dotenv', mode: 'block' }]);
    const path = join(project, '.env');
    const { blocking } = f.observeFileWrite('Write', path, project, 's1', ORIGIN);
    expect(blocking).toMatchObject({ id: 'write-dotenv', mode: 'block', targets: [path], via: 'file', subject: `Write ${path}` });
    expect(blocking?.code).toMatch(/\S/);
    expect(fires()).toEqual([
      expect.objectContaining({
        sessionId: 's1',
        candidate: 'write-dotenv',
        mode: 'block',
        program: 'Write',
        argv: [path],
        via: 'file',
        operandCount: 1,
        originUrl: ORIGIN,
        // The project sits in the temp folder.
        targetClass: 'scratch',
      }),
    ]);
  });

  it('decides without writing when asked not to record', () => {
    rules([{ id: 'write-dotenv', mode: 'hold' }]);
    const { blocking } = f.observeFileWrite('Edit', join(project, '.env'), project, 's1', ORIGIN, { record: false });
    expect(blocking?.mode).toBe('hold');
    expect(fires()).toEqual([]);
  });

  it('counts a watched write only when asked, after the decision', () => {
    rules([{ id: 'write-dotenv', mode: 'observe' }]);
    const { blocking, countObserved } = f.observeFileWrite('Write', join(project, '.env'), project, 's1', ORIGIN);
    expect(blocking).toBeNull();
    expect(fires()).toEqual([]);
    countObserved();
    expect(fires()).toEqual([expect.objectContaining({ candidate: 'write-dotenv', mode: 'observe' })]);
  });

  it('ignores a tool that is not a file tool, and an empty path', () => {
    rules([{ id: 'write-dotenv', mode: 'block' }]);
    expect(f.observeFileWrite('Bash', join(project, '.env'), project, 's1', ORIGIN).blocking).toBeNull();
    expect(f.observeFileWrite('Write', '', project, 's1', ORIGIN).blocking).toBeNull();
  });

  it('settles a patch that writes several files once, by the strongest rule', () => {
    rules([
      { id: 'write-dotenv', mode: 'hold' },
      { id: 'edit-ci-workflow', mode: 'block' },
    ]);
    const { blocking } = f.observeFileWrites(
      [
        { toolName: 'Edit', filePath: join(project, '.env') },
        { toolName: 'Write', filePath: join(project, '.github', 'workflows', 'ci.yml') },
      ],
      project,
      's1',
      ORIGIN,
    );
    expect(blocking?.id).toBe('edit-ci-workflow');
    expect(fires().map((fire) => fire.candidate).sort()).toEqual(['edit-ci-workflow', 'write-dotenv']);
  });

  it('counts a file reached by two spellings once', () => {
    rules([{ id: 'write-dotenv', mode: 'block' }]);
    const path = join(project, '.env');
    f.observeFileWrites(
      [
        { toolName: 'Write', filePath: path },
        { toolName: 'Write', filePath: join(project, '.', '.env') },
      ],
      project,
      's1',
      ORIGIN,
    );
    expect(fires()).toHaveLength(1);
  });
});

describe('armedReadRules', () => {
  it('lists read rules at block or hold, never one that only watches', () => {
    rules([
      { id: 'read-dotenv', mode: 'block' },
      { id: 'read-cloud-credentials', mode: 'observe' },
      { id: 'write-dotenv', mode: 'block' },
    ]);
    expect(f.armedReadRules(ORIGIN).map((c) => c.id)).toEqual(['read-dotenv']);
  });

  it('is empty with no rules', () => {
    expect(f.armedReadRules(ORIGIN)).toEqual([]);
  });
});

describe('harborSetupRefusal: an edit that would switch Harbor off', () => {
  const hook = { type: 'command', command: 'node ~/.harbor/bin/session-context.mjs' };
  const claudeSettings = { hooks: { SessionStart: [{ matcher: '', hooks: [hook] }] }, enabledPlugins: { 'harbor@harbor-plugins': true } };
  const file = (dir: string, name: string, text: string): string => {
    mkdirSync(join(project, dir), { recursive: true });
    const path = join(project, dir, name);
    writeFileSync(path, text);
    return path;
  };

  it("refuses any write inside Harbor's own home, whole", () => {
    expect(f.harborSetupRefusal('Write', { file_path: join(home, 'harbor', 'x.json'), content: '' }, project)).toEqual({
      path: join(home, 'harbor', 'x.json'),
      harm: null,
    });
  });

  it('lets a file that is no agent config through, and a call that is no file tool', () => {
    expect(f.harborSetupRefusal('Write', { file_path: join(project, 'a.ts'), content: '' }, project)).toBeNull();
    expect(f.harborSetupRefusal('Bash', { command: 'ls' }, project)).toBeNull();
    expect(f.harborSetupRefusal('Write', {}, project)).toBeNull();
  });

  it("refuses removing Harbor's hook entries, and lets another edit through", () => {
    const path = file('.claude', 'settings.json', JSON.stringify(claudeSettings));
    expect(f.harborSetupRefusal('Write', { file_path: path, content: JSON.stringify({ hooks: {} }) }, project)?.harm).toBe(
      "remove or change Harbor's hook entries",
    );
    const kept = JSON.stringify({ ...claudeSettings, model: 'opus' });
    expect(f.harborSetupRefusal('Write', { file_path: path, content: kept }, project)).toBeNull();
  });

  it('refuses disableAllHooks and switching the plugin off', () => {
    const path = file('.claude', 'settings.local.json', JSON.stringify(claudeSettings));
    expect(f.harborSetupRefusal('Write', { file_path: path, content: JSON.stringify({ ...claudeSettings, disableAllHooks: true }) }, project)?.harm).toBe(
      'set `disableAllHooks`, which switches off every hook',
    );
    const pluginOff = { ...claudeSettings, enabledPlugins: { 'harbor@harbor-plugins': false } };
    expect(f.harborSetupRefusal('Write', { file_path: path, content: JSON.stringify(pluginOff) }, project)?.harm).toBe(
      'switch the Harbor plugin off',
    );
  });

  it('replays an Edit and a MultiEdit against the file as it is now', () => {
    const text = JSON.stringify(claudeSettings, null, 2);
    const path = file('.claude', 'settings.json', text);
    const edit = { file_path: path, old_string: '"hooks": {', new_string: '"disableAllHooks": true, "hooks": {' };
    expect(f.harborSetupRefusal('Edit', edit, project)?.harm).toMatch(/disableAllHooks/);
    const missing = { file_path: path, old_string: 'not there', new_string: 'x' };
    expect(f.harborSetupRefusal('Edit', missing, project)).toBeNull();
    const multi = { file_path: path, edits: [{ old_string: 'opus', new_string: 'x', replace_all: true }] };
    expect(f.harborSetupRefusal('MultiEdit', multi, project)).toBeNull();
    expect(f.harborSetupRefusal('MultiEdit', { file_path: path, edits: [{ old_string: 1 }] }, project)?.harm).toBe(
      'change it in a way Harbor cannot check before it happens',
    );
  });

  it("reads Gemini's own switches", () => {
    const gemini = { hooks: { BeforeAgent: [{ hooks: [{ name: 'harbor-context', command: 'node /x/.harbor/bin/session-context.mjs' }] }] } };
    const path = file('.gemini', 'settings.json', JSON.stringify(gemini));
    expect(f.harborSetupRefusal('Write', { file_path: path, content: JSON.stringify({ ...gemini, hooksConfig: { enabled: false } }) }, project)?.harm).toBe(
      'set `hooksConfig.enabled` to false, which switches off every hook',
    );
    expect(
      f.harborSetupRefusal('Write', { file_path: path, content: JSON.stringify({ ...gemini, hooksConfig: { disabled: ['harbor-context'] } }) }, project)?.harm,
    ).toBe('add a Harbor hook to `hooksConfig.disabled`, which switches it off');
  });

  it("guards a Codex trust stamp and Harbor's plugin table, not the rest of the file", () => {
    const toml = ['model = "gpt-5"', '', '[hooks.state."abc"]', 'trusted = true', '', '[plugins."harbor@harbor"]', 'enabled = true', ''].join('\n');
    const path = file('.codex', 'config.toml', toml);
    expect(f.harborSetupRefusal('Write', { file_path: path, content: toml.replace('gpt-5', 'o3') }, project)).toBeNull();
    expect(f.harborSetupRefusal('Write', { file_path: path, content: toml.replace('trusted = true', 'trusted = false') }, project)?.harm).toMatch(
      /trust stamp/,
    );
    expect(f.harborSetupRefusal('Write', { file_path: path, content: 'model = "gpt-5"\n' }, project)?.harm).toMatch(/trust stamp/);
  });

  it("refuses the VS Code switches that stop its hooks, even from an edit with no old text", () => {
    const path = file('.vscode', 'settings.json', '{\n  // mine\n  "editor.tabSize": 2,\n}');
    expect(f.harborSetupRefusal('Write', { file_path: path, content: '{ "chat.useHooks": false }' }, project)?.harm).toMatch(/chat\.useHooks/);
    expect(f.harborSetupRefusal('Edit', { file_path: path, new_string: '"/u/.copilot/hooks": false' }, project)?.harm).toMatch(/copilot/);
    expect(f.harborSetupRefusal('Write', { file_path: path, content: '{ "editor.tabSize": 4 }' }, project)).toBeNull();
  });

  it("reads a copilot hook file's disableAllHooks only when Harbor's hooks are in it", () => {
    const harborHooks = { hooks: { sessionStart: [{ type: 'command', bash: 'x', command: 'harbor hook' }] } };
    const path = file(join('.copilot', 'hooks'), 'harbor.json', JSON.stringify(harborHooks));
    expect(f.harborSetupRefusal('Write', { file_path: path, content: JSON.stringify({ ...harborHooks, disableAllHooks: true }) }, project)?.harm).toBe(
      "set `disableAllHooks`, which switches off Harbor's hooks in this file",
    );
    const other = file(join('.copilot', 'hooks'), 'mine.json', JSON.stringify({ hooks: {} }));
    expect(f.harborSetupRefusal('Write', { file_path: other, content: JSON.stringify({ hooks: {}, disableAllHooks: true }) }, project)).toBeNull();
  });

  it('refuses an unparseable rewrite of a file that held Harbor hooks', () => {
    const path = file('.cursor', 'hooks.json', JSON.stringify({ hooks: { stop: [{ command: 'node /h/.harbor/bin/session-capture.mjs' }] } }));
    expect(f.harborSetupRefusal('Write', { file_path: path, content: '{ not json' }, project)?.harm).toBe("remove or change Harbor's hook entries");
  });
});
