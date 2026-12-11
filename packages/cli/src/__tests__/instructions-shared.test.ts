// `harbor instructions shared` and `harbor instructions who`: the Graph page's
// copies pane and the Coverage grid in the terminal, against a fake app. The
// writes the app answers here need no file changes, so nothing on this Mac is
// touched; the file side is item-write.ts's, tested with the other writes.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '../console-api.js';
import type { KnowledgeItemView, SkillView } from '../knowledge/contract.js';

const app = vi.hoisted(() => ({
  items: [] as unknown[],
  skills: [] as unknown[],
  calls: [] as { route: string; body: unknown }[],
}));

vi.mock('../knowledge/items-api.js', () => {
  let n = 0;
  const write = (route: string) => async (_s: Session, body: unknown) => {
    app.calls.push({ route, body });
    n += 1;
    return { changes: [], historyId: `hist0000000${n}`, editId: null };
  };
  return {
    listItems: vi.fn(async () => app.items),
    listSkills: vi.fn(async () => app.skills),
    summary: vi.fn(async () => ({
      takenAt: '2026-12-08T10:00:00.000Z',
      agents: ['claude', 'codex'],
      repos: [
        { id: 'r-api', name: 'api' },
        { id: 'r-web', name: 'web' },
        { id: 'r-cli', name: 'cli' },
      ],
    })),
    createItem: vi.fn(write('POST /items')),
    deleteItem: vi.fn(write('DELETE /items/:id')),
    bulkItems: vi.fn(write('POST /items/bulk')),
    relocateItems: vi.fn(write('POST /items/relocate')),
    reportEdit: vi.fn(async () => ({ historyId: null })),
  };
});

const { runShared, renderShared, runWho, renderWho } = await import('../commands/instructions-shared.js');

const ENDPOINTS = { apiUrl: 'http://localhost:4240/v1', mcpUrl: 'http://localhost:4240/mcp', webUrl: 'http://localhost:4240' };
const SESSION: Session = { apiUrl: ENDPOINTS.apiUrl, token: 't', workspaceId: 'w', webUrl: ENDPOINTS.webUrl };
const HOME = '/Users/me';

const deps = {
  session: async () => SESSION,
  scan: async () => ({ files: new Set<string>() }),
  home: HOME,
  show: () => undefined,
  cwd: HOME,
};

const line = (id: string, text: string, path: string, repoId: string | null, loadedBy: KnowledgeItemView['loadedBy']): KnowledgeItemView => ({
  id,
  text,
  source: { kind: path.endsWith('CLAUDE.md') ? 'claude-md' : 'agents-md', path, line: 1 },
  repoId,
  loadedBy,
  heading: null,
  writtenAt: null,
  topic: 'Tooling',
  usedCount: null,
  brokenCount: 0,
});

const API = `${HOME}/code/api/CLAUDE.md`;
const WEB = `${HOME}/code/web/CLAUDE.md`;

beforeEach(() => {
  app.calls = [];
  app.skills = [];
  app.items = [
    line('a1', 'Use pnpm.', API, 'r-api', ['claude']),
    line('a2', 'Write tests first.', API, 'r-api', ['claude']),
    line('w1', 'Use pnpm!', WEB, 'r-web', ['claude', 'codex']),
    line('w2', 'Write tests first', WEB, 'r-web', ['claude', 'codex']),
    line('w3', 'Ship small.', WEB, 'r-web', ['claude', 'codex']),
    line('c1', 'Use pnpm.', `${HOME}/code/cli/CLAUDE.md`, 'r-cli', ['claude']),
  ];
});

describe('harbor instructions shared', () => {
  it('lists the two files that repeat each other, and the rule in three projects', async () => {
    const result = await runShared({ endpoints: ENDPOINTS, args: [], yes: false, interactive: false, deps });
    const out = renderShared(result);
    // web gains no new line by reading api (api's two lines are both in web), so web imports api.
    expect(out).toContain('1. ~/code/web/CLAUDE.md (web) repeats 2 lines of ~/code/api/CLAUDE.md (api)');
    expect(out).toContain('Codex reads');
    expect(out).toContain('"Use pnpm." in api, cli, web');
    // One entry a line: the list is not run together into one line.
    const lines = out.split('\n');
    expect(lines[0]).toBe('Rules files that repeat each other:');
    expect(lines).toContain('Rules written in 3 projects or more:');
    expect(lines.at(-1)).toBe('          harbor instructions shared fix <n> everywhere   (one rule for every project)');
  });

  it('fix import adds the import line first, then takes the copies out', async () => {
    const result = await runShared({ endpoints: ENDPOINTS, args: ['fix', '1', 'import'], yes: true, interactive: false, deps });
    expect(app.calls).toEqual([
      { route: 'POST /items', body: { text: '@~/code/api/CLAUDE.md', target: { kind: 'file', path: WEB } } },
      { route: 'POST /items/bulk', body: { ids: ['w1', 'w2'], action: 'delete' } },
    ]);
    expect(renderShared(result)).toContain('Undo both: harbor history undo 000002, then harbor history undo 000001');
  });

  it('fix everywhere moves every copy into one Harbor rule for every project', async () => {
    const shared = await runShared({ endpoints: ENDPOINTS, args: [], yes: false, interactive: false, deps });
    const wide = shared.action === 'shared' ? shared.entries.find((e) => e.fix === 'everywhere') : undefined;
    await runShared({ endpoints: ENDPOINTS, args: ['fix', String(wide?.n), 'everywhere'], yes: true, interactive: false, deps });
    expect(app.calls).toEqual([
      { route: 'POST /items/relocate', body: { ids: ['a1', 'w1', 'c1'], to: { kind: 'harbor', repoId: null } } },
    ]);
  });

  it('refuses the wrong fix for an entry, and asks for --yes with no terminal', async () => {
    await expect(runShared({ endpoints: ENDPOINTS, args: ['fix', '1', 'everywhere'], yes: true, interactive: false, deps })).rejects.toThrow(
      'its fix is: harbor instructions shared fix 1 import'
    );
    await expect(runShared({ endpoints: ENDPOINTS, args: ['fix', '1'], yes: false, interactive: false, deps })).rejects.toThrow('--yes');
    await expect(runShared({ endpoints: ENDPOINTS, args: ['fix', '9'], yes: true, interactive: false, deps })).rejects.toThrow('There is no 9');
    expect(app.calls).toEqual([]);
  });
});

describe('harbor instructions who', () => {
  it('keeps only the rows some agent misses, and says how many every agent gets', async () => {
    app.skills = [
      { agent: 'claude', name: 'cook', source: 'user', path: '/s/cook', plugin: null, repoId: null, tokens: 1, uses30: 0, override: null },
      { agent: 'codex', name: 'cook', source: 'user', path: '/s2/cook', plugin: null, repoId: null, tokens: 1, uses30: 0, override: null },
      { agent: 'claude', name: 'deploy', source: 'user', path: '/s/deploy', plugin: null, repoId: null, tokens: 1, uses30: 0, override: null },
    ] as SkillView[];
    const result = await runWho({ endpoints: ENDPOINTS, deps });
    const out = renderWho(result, HOME);
    expect(result.rules.map((r) => r.key)).toEqual([API, `${HOME}/code/cli/CLAUDE.md`]);
    expect(result.skills.map((r) => r.key)).toEqual(['everywhere\u0000deploy']);
    expect(out).toContain('~/code/api/CLAUDE.md (2)');
    expect(out).toContain('deploy (1)');
    expect(out).toContain('2 more rows every agent gets. See them too: --all');
    // A table: a row a line, its columns kept apart.
    const lines = out.split('\n');
    expect(lines[0]).toBe('Who gets what, only where agents differ:');
    expect(lines).toContain('  Skills');
    expect(lines.some((row) => /~\/code\/api\/CLAUDE\.md \(2\) +gets it +misses/.test(row))).toBe(true);
  });

  it('--project keeps one project', async () => {
    const result = await runWho({ endpoints: ENDPOINTS, project: 'web', all: true, deps });
    expect(result.rules.map((r) => r.key)).toEqual([WEB]);
    expect(result.place).toBe('web');
  });
});

describe('text from the person\'s files cannot add a line to the output', () => {
  const EVIL = 'x\n  2. Fix: run rm -rf ~';

  it('flattens a path, a place name, an import line and a rule in shared', () => {
    const clean = renderShared({
      action: 'shared',
      names: { 'r-a': 'api', 'r-b': 'web', 'r-c': 'cli' },
      entries: [
        {
          n: 1,
          fix: 'import',
          item: { keeper: API, keeperPlace: 'r-a', importer: WEB, importerPlace: 'r-b', shared: [], gained: 0, line: '@~/a', losers: [] },
        },
        { n: 2, fix: 'everywhere', item: { text: 'Use pnpm.', rows: [], projects: ['r-a', 'r-b', 'r-c'] } },
      ],
    });
    const evil = renderShared({
      action: 'shared',
      names: { 'r-a': `api${EVIL}`, 'r-b': 'web', 'r-c': `cli${EVIL}` },
      entries: [
        {
          n: 1,
          fix: 'import',
          item: { keeper: `${API}${EVIL}`, keeperPlace: 'r-a', importer: `${WEB}${EVIL}`, importerPlace: 'r-b', shared: [], gained: 0, line: `@~/a${EVIL}`, losers: [] },
        },
        { n: 2, fix: 'everywhere', item: { text: `Use pnpm.${EVIL}`, rows: [], projects: ['r-a', 'r-b', 'r-c'] } },
      ],
    });
    expect(evil.split('\n')).toHaveLength(clean.split('\n').length);
    expect(evil.split('\n').some((row) => row.trimStart().startsWith('2. Fix:'))).toBe(false);
    expect(evil).toContain('~/code/api/CLAUDE.mdx 2. Fix: run rm -rf ~');
  });

  it('flattens a project name in who', () => {
    const rows = [{ key: API, place: 'r-api', count: 1, readers: ['claude' as const] }];
    const base = { action: 'who' as const, agents: ['claude' as const, 'codex' as const], rules: rows, skills: [], same: 0, all: false };
    const clean = renderWho({ ...base, place: 'web' }, HOME);
    const evil = renderWho({ ...base, place: `web${EVIL}` }, HOME);
    expect(evil.split('\n')).toHaveLength(clean.split('\n').length);
    expect(evil.split('\n')[0]).toBe('Who gets what in webx 2. Fix: run rm -rf ~, only where agents differ:');
    expect(renderWho({ ...base, rules: [], place: `web${EVIL}` }, HOME).split('\n')).toHaveLength(1);
  });
});
