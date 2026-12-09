// `harbor skills`, `harbor instructions` and `harbor memory`: each list in the
// app's groups, and each write through the app's three steps (the route
// decides, this Mac writes after the diff and the question, `/applied` hears
// it), against a fake app. The files are real, in a scratch repo; HOME and
// HARBOR_HOME are scratch.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '../console-api.js';
import type { Change } from '../knowledge/apply/changes.js';
import { setScannedRepos } from '../knowledge/apply/skill-settings.js';
import type { ItemRelocateBody, KnowledgeItemView, SkillView } from '../knowledge/contract.js';

/** The fake Harbor app: its lists, the answer each write route gives, and every call. */
const app = vi.hoisted(() => ({
  items: [] as unknown[],
  skills: [] as unknown[],
  calls: [] as { route: string; body?: unknown }[],
  /** The file changes the next write answers; none means Harbor's side only. */
  changes: [] as unknown[],
  /** `/items/relocate` asks first, once, with this. */
  widen: null as { folders: string[]; message: string } | null,
  skillText: '',
}));

vi.mock('../knowledge/items-api.js', () => {
  const write = (route: string) => async (_s: Session, ...args: unknown[]) => {
    app.calls.push({ route, body: args.length === 1 ? args[0] : args });
    const changes = app.changes as Change[];
    return changes.length === 0
      ? { changes: [], historyId: 'hist00hrbr01', editId: null }
      : { changes, historyId: null, editId: 'edit-1' };
  };
  return {
    listItems: vi.fn(async () => app.items),
    listSkills: vi.fn(async () => app.skills),
    summary: vi.fn(async () => ({
      takenAt: '2026-12-07T10:00:00.000Z',
      agents: ['claude', 'codex'],
      repos: [{ id: 'shop', name: 'shop' }],
    })),
    skillFile: vi.fn(async (_s: Session, path: string) => ({ path, text: app.skillText })),
    createItem: vi.fn(write('POST /items')),
    editItem: vi.fn(write('PATCH /items/:id')),
    deleteItem: vi.fn(write('DELETE /items/:id')),
    bulkItems: vi.fn(write('POST /items/bulk')),
    setSkill: vi.fn(write('POST /skills/setting')),
    editSkill: vi.fn(write('PATCH /skills/file')),
    createSkill: vi.fn(write('POST /skills')),
    removeSkill: vi.fn(write('POST /skills/remove')),
    moveSkill: vi.fn(write('POST /skills/move')),
    relocateItems: vi.fn(async (_s: Session, body: ItemRelocateBody) => {
      app.calls.push({ route: 'POST /items/relocate', body });
      if (app.widen !== null && body.widen !== true) {
        return { changes: [], historyId: null, editId: null, placed: [], summary: 'Gave 1 rule to every agent', widen: app.widen };
      }
      const changes = app.changes as Change[];
      return {
        changes,
        historyId: changes.length === 0 ? 'hist00hrbr01' : null,
        editId: changes.length === 0 ? null : 'edit-1',
        placed: [{ kind: 'harbor', repoId: 'shop' }],
        summary: 'Gave 1 rule to every agent',
        widen: null,
      };
    }),
    reportEdit: vi.fn(async (_s: Session, editId: string, body: { ok: boolean; error?: string }) => {
      app.calls.push({ route: `applied ${editId}`, body });
      return { historyId: body.ok ? 'hist00files1' : null };
    }),
  };
});

const { runSkills, renderSkills, skillsExitCode } = await import('../commands/skills.js');
const { takeWords } = await import('../commands/words.js');
const { runInstructions, renderInstructions } = await import('../commands/instructions.js');

const ENDPOINTS = { apiUrl: 'http://localhost:4240/v1', mcpUrl: 'http://localhost:4240/mcp', webUrl: 'http://localhost:4240' };
const SESSION: Session = { apiUrl: ENDPOINTS.apiUrl, token: 't', workspaceId: 'w', webUrl: ENDPOINTS.webUrl };

let scratch: string;
let repo: string;
let home: string;
let claudeMd: string;
let agentsMd: string;
let shown: string[];

const CLAUDE_BEFORE = '# Rules\n\n- Use pnpm.\n- Write tests first.\n';
const AGENTS_BEFORE = '# Rules\n\n- Use pnpm.\n';

function deps(scanned?: ReadonlySet<string>) {
  return {
    session: async () => SESSION,
    scan: vi.fn(async () => ({ files: scanned ?? new Set([claudeMd, agentsMd]) })),
    home,
    show: (text: string) => shown.push(text),
    cwd: repo,
    readText: async (path: string) => readFileSync(path, 'utf8'),
  };
}

/** A terminal that answers `answer` to the one question. */
function terminal(answer: string) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  setTimeout(() => input.write(`${answer}\n`), 5);
  return { input, output, terminal: false };
}

const item = (id: string, text: string, path: string, line: number, loadedBy: KnowledgeItemView['loadedBy'], over: Partial<KnowledgeItemView> = {}): KnowledgeItemView => ({
  id,
  text,
  source: { kind: path.endsWith('CLAUDE.md') ? 'claude-md' : 'agents-md', path, line },
  repoId: 'shop',
  loadedBy,
  heading: null,
  writtenAt: null,
  topic: 'Tooling',
  usedCount: null,
  brokenCount: 0,
  ...over,
});

const skill = (over: Partial<SkillView>): SkillView => ({
  agent: 'claude',
  name: 'cook',
  source: 'user',
  path: '/home/.claude/skills/cook/SKILL.md',
  plugin: null,
  repoId: null,
  tokens: 40,
  uses30: 3,
  override: null,
  description: 'Long visual builds.',
  readOnly: null,
  folderLocked: null,
  ...over,
});

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-items-')));
  home = join(scratch, 'home');
  mkdirSync(home);
  process.env['HARBOR_HOME'] = join(scratch, 'harbor-home');
  repo = join(scratch, 'shop');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  claudeMd = join(repo, 'CLAUDE.md');
  agentsMd = join(repo, 'AGENTS.md');
  writeFileSync(claudeMd, CLAUDE_BEFORE);
  writeFileSync(agentsMd, AGENTS_BEFORE);
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'add', '.'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'r'], { cwd: repo });
  app.items = [
    item('aaaa0000pnpm01', 'Use pnpm.', claudeMd, 3, ['claude']),
    item('bbbb0000pnpm02', 'Use pnpm.', agentsMd, 3, ['codex']),
    item('cccc0000tests3', 'Write tests first.', claudeMd, 4, ['claude']),
    item('dddd0000note04', 'Flaky checkout test', '/home/.claude/projects/x/memory/a.md', 1, ['claude'], {
      source: { kind: 'claude-memory', path: '/home/.claude/projects/x/memory/a.md', line: 1 },
    }),
  ];
  app.skills = [
    skill({}),
    skill({ agent: 'codex', uses30: null, override: undefined }),
    skill({ name: 'release-notes', source: 'project', repoId: 'shop', path: `${repo}/.claude/skills/release-notes/SKILL.md`, override: 'off', uses30: 0 }),
    skill({ name: 'posthog:query', source: 'plugin', plugin: 'posthog@market', path: '/home/.claude/plugins/p/query/SKILL.md' }),
    skill({ name: 'posthog:flags', source: 'plugin', plugin: 'posthog@market', path: '/home/.claude/plugins/p/flags/SKILL.md' }),
    skill({ name: 'review', source: 'built-in', path: 'built-in:review', description: null }),
  ];
  app.calls = [];
  app.changes = [];
  app.widen = null;
  app.skillText = '---\nname: cook\ndescription: Long visual builds.\n---\nIterate.\n';
  shown = [];
});

afterEach(() => {
  delete process.env['HARBOR_HOME'];
  rmSync(scratch, { recursive: true, force: true });
});

const base = { endpoints: ENDPOINTS, interactive: false, yes: false };

describe('harbor skills', () => {
  it('lists each skill once, by where it applies, with plugins and built-in ones folded', async () => {
    const result = await runSkills({ ...base, action: 'list', args: [], deps: deps() });
    const text = renderSkills(result);
    expect(text).toContain('2 skills you installed · 1 plugin (2 skills inside) · 1 built in');
    expect(text).toMatch(/All projects\n {2}cook +Claude Code, Codex {2}3 uses/);
    expect(text).toMatch(/shop\n {2}release-notes +Claude Code {2}unused {2}off/);
    expect(text).toContain('From plugins\n  posthog (2 skills)');
    expect(text).toContain('Built into the agent\n  1 skill that ship with Claude Code');
  });

  it('--agent keeps one agent, --project keeps that project and the shared ones', async () => {
    const codex = await runSkills({ ...base, action: 'list', args: ['codex'], deps: deps() });
    expect(codex.action === 'list' && codex.counts.installed).toBe(1);
    await expect(runSkills({ ...base, action: 'list', args: [], project: 'nowhere', deps: deps() })).rejects.toThrow(
      /no project "nowhere"\. It has: shop/
    );
  });

  it('shows one skill with its SKILL.md', async () => {
    const text = renderSkills(await runSkills({ ...base, action: 'show', args: ['cook'], deps: deps() }));
    expect(text).toContain('Where:  All projects');
    expect(text).toContain('Used by: Claude Code, Codex');
    expect(text).toContain('----- SKILL.md -----\n---\nname: cook');
  });

  it('off with --yes: one POST /skills/setting, written and reported, with its Undo', async () => {
    const result = await runSkills({ ...base, action: 'off', args: ['cook'], yes: true, deps: deps() });
    expect(app.calls[0]).toEqual({ route: 'POST /skills/setting', body: { path: '/home/.claude/skills/cook/SKILL.md', on: false } });
    expect(renderSkills(result)).toBe('Turned cook off: Claude Code no longer lists it. Undo it: harbor history undo hrbr01');
  });

  it('a skill already off says so and writes nothing', async () => {
    const result = await runSkills({ ...base, action: 'off', args: ['release-notes'], yes: true, deps: deps() });
    expect(renderSkills(result)).toBe('release-notes is already off.');
    expect(app.calls).toEqual([]);
  });

  it('with no terminal and no --yes, refuses before Harbor decides anything', async () => {
    await expect(runSkills({ ...base, action: 'rm', args: ['cook'], deps: deps() })).rejects.toThrow(
      /no terminal to ask in\. To go ahead: harbor skills rm cook --yes/
    );
    expect(app.calls).toEqual([]);
  });

  it('edit writes the new SKILL.md through the applier after the diff, and the app hears it', async () => {
    const path = join(repo, '.claude', 'skills', 'release-notes', 'SKILL.md');
    mkdirSync(join(repo, '.claude', 'skills', 'release-notes'), { recursive: true });
    writeFileSync(path, 'old\n');
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'add', '.'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 's'], { cwd: repo });
    const next = join(scratch, 'next.md');
    writeFileSync(next, 'new\n');
    app.changes = [{ type: 'file-edit', path, before: 'old\n', after: 'new\n' }];
    // What a scan of this Mac hands the applier: the projects whose skills it may change.
    setScannedRepos([repo]);
    const result = await runSkills({ ...base, action: 'edit', args: ['release-notes', 'from', next], yes: true, deps: deps(new Set([path])) });
    expect(readFileSync(path, 'utf8')).toBe('new\n');
    expect(app.calls.map((c) => c.route)).toEqual(['PATCH /skills/file', 'applied edit-1']);
    expect(app.calls[1]?.body).toEqual({ ok: true });
    expect(skillsExitCode(result)).toBe(0);
    expect(renderSkills(result)).toContain("Saved release-notes's SKILL.md. Undo it: harbor history undo files1");
  });

  it('edit of a linked skill names it by its path, as the page does; the server writes the file it links to', async () => {
    const link = join(home, 'skills-link', 'shared', 'SKILL.md');
    app.skills = [skill({ name: 'shared', path: link, realPath: join(scratch, 'agents-skills', 'shared', 'SKILL.md') })];
    const next = join(scratch, 'shared-next.md');
    writeFileSync(next, 'new\n');
    await runSkills({ ...base, action: 'edit', args: ['shared', 'from', next], yes: true, deps: deps() });
    expect(app.calls[0]).toEqual({ route: 'PATCH /skills/file', body: { path: link, text: 'new\n' } });
  });

  it('new takes its description from the file, and the place from --project', async () => {
    const file = join(scratch, 'skill.md');
    writeFileSync(file, '---\ndescription: "Write the release notes."\n---\nRead the merged PRs.\n');
    await runSkills({ ...base, action: 'new', args: ['notes', 'from', file], project: 'shop', yes: true, deps: deps() });
    expect(app.calls[0]).toEqual({
      route: 'POST /skills',
      body: { name: 'notes', description: 'Write the release notes.', body: 'Read the merged PRs.\n', repoId: 'shop' },
    });
  });

  it('new refuses a name Claude Code cannot use', async () => {
    await expect(runSkills({ ...base, action: 'new', args: ['Release Notes'], yes: true, deps: deps() })).rejects.toThrow(
      /not a skill name/
    );
  });

  it('two skills of one name: asks which, by --project or path', async () => {
    app.skills = [...(app.skills as SkillView[]), skill({ source: 'project', repoId: 'shop', path: `${repo}/.claude/skills/cook/SKILL.md` })];
    await expect(runSkills({ ...base, action: 'rm', args: ['cook'], yes: true, deps: deps() })).rejects.toThrow(/2 skills named "cook"/);
    await runSkills({ ...base, action: 'move', args: ['cook', 'to', 'everywhere'], project: 'shop', yes: true, deps: deps() });
    expect(app.calls[0]).toEqual({ route: 'POST /skills/move', body: { path: `${repo}/.claude/skills/cook/SKILL.md`, repoId: null } });
  });
});

describe('harbor instructions and harbor memory', () => {
  it('lists a rule written in two files once, read by everyone who reads either', async () => {
    const text = renderInstructions(await runInstructions({ ...base, kind: 'instructions', action: 'list', args: [], deps: deps() }));
    expect(text).toContain('2 rules.');
    expect(text).toMatch(/pnpm01 {2}Use pnpm\.\n +\S*CLAUDE\.md:3 and 1 more place · read by Claude Code, Codex/);
    expect(text).not.toContain('Flaky checkout test');
  });

  it('a rule given to every agent stays on the rules list, read by every agent, and is not a Harbor-only rule', async () => {
    const tests = (app.items as KnowledgeItemView[]).find((i) => i.id === 'cccc0000tests3')!;
    app.items = [
      ...(app.items as KnowledgeItemView[]),
      item('9999hrbrcopy', tests.text, 'harbor:rule-1', 0, ['claude', 'codex'], {
        source: { kind: 'harbor', path: 'harbor:rule-1', line: null },
      }),
    ];
    const files = renderInstructions(await runInstructions({ ...base, kind: 'instructions', action: 'list', args: [], deps: deps() }));
    expect(files).toContain('2 rules.');
    // The file line leads (its id), with Harbor's copy as one more place.
    expect(files).toMatch(/tests3 {2}\S.*\n +\S*CLAUDE\.md:\d+ and 1 more place · read by every agent/);
    const harborOnly = await runInstructions({ ...base, kind: 'instructions', action: 'list', args: ['harbor'], deps: deps() });
    expect(renderInstructions(harborOnly)).not.toContain(tests.text);
  });

  // `--project` is the app's picker: a project's own rules, and a rule another
  // project's CLAUDE.md imports into it, typed back by name or by folder.
  it('list --project keeps that project, by name or folder, with the rules imported into it', async () => {
    app.items = [
      ...(app.items as KnowledgeItemView[]),
      item('eeee0000docs05', 'Docs use sentence case.', '/elsewhere/docs/CLAUDE.md', 2, ['claude'], {
        repoId: 'docs',
        importedBy: ['shop'],
      }),
      item('ffff0000docs06', 'Only in docs.', '/elsewhere/docs/CLAUDE.md', 3, ['claude'], { repoId: 'docs' }),
    ];
    const ids = (r: Awaited<ReturnType<typeof runInstructions>>): string[] =>
      r.action === 'list' ? r.groups.flatMap((g) => g.rules.map((rule) => rule.id)).sort() : [];
    const byName = await runInstructions({ ...base, kind: 'instructions', action: 'list', args: [], project: 'shop', deps: deps() });
    expect(ids(byName)).toEqual(['aaaa0000pnpm01', 'cccc0000tests3', 'eeee0000docs05']);
    const byFolder = await runInstructions({ ...base, kind: 'instructions', action: 'list', args: [], project: '.', deps: deps() });
    expect(ids(byFolder)).toEqual(ids(byName));
    await expect(
      runInstructions({ ...base, kind: 'instructions', action: 'list', args: [], project: 'nowhere', deps: deps() })
    ).rejects.toThrow(/no project "nowhere"\. It has: shop/);
    // Without --project, nothing changes: every rule.
    const all = await runInstructions({ ...base, kind: 'instructions', action: 'list', args: [], deps: deps() });
    expect(all.action === 'list' && all.total).toBe(4);
  });

  it('memory lists the notes only, and search needs every word', async () => {
    const notes = await runInstructions({ ...base, kind: 'memory', action: 'list', args: [], deps: deps() });
    expect(notes.action === 'list' && notes.total).toBe(1);
    const found = await runInstructions({ ...base, kind: 'instructions', action: 'search', args: ['tests', 'write'], deps: deps() });
    expect(found.action === 'search' && found.total).toBe(1);
  });

  it('rm removes every place the rule is written, in one write through the applier', async () => {
    app.changes = [
      { type: 'file-edit', path: claudeMd, before: CLAUDE_BEFORE, after: '# Rules\n\n- Write tests first.\n' },
      { type: 'file-edit', path: agentsMd, before: AGENTS_BEFORE, after: '# Rules\n\n' },
    ];
    const result = await runInstructions({ ...base, kind: 'instructions', action: 'rm', args: ['pnpm01'], yes: true, deps: deps() });
    expect(app.calls[0]).toEqual({ route: 'POST /items/bulk', body: { ids: ['aaaa0000pnpm01', 'bbbb0000pnpm02'], action: 'delete' } });
    expect(readFileSync(claudeMd, 'utf8')).not.toContain('pnpm');
    expect(readFileSync(agentsMd, 'utf8')).not.toContain('pnpm');
    expect(renderInstructions(result)).toContain('Removed "Use pnpm.". Undo it: harbor history undo files1');
  });

  it('rm and rm older remove a rule from its files only, keeping a Harbor rule of the same words', async () => {
    const harborCopy = item('eeee0000harb05', 'Use pnpm.', 'Harbor', 0, ['claude', 'codex'], {
      source: { kind: 'harbor', path: 'Harbor', line: null },
      writtenAt: new Date().toISOString(),
    });
    const old = new Date(Date.now() - 100 * 24 * 3600 * 1000).toISOString();
    app.items = [
      item('aaaa0000pnpm01', 'Use pnpm.', claudeMd, 3, ['claude'], { writtenAt: old }),
      item('bbbb0000pnpm02', 'Use pnpm.', agentsMd, 3, ['codex'], { writtenAt: old }),
      harborCopy,
    ];
    app.changes = [
      { type: 'file-edit', path: claudeMd, before: CLAUDE_BEFORE, after: '# Rules\n\n- Write tests first.\n' },
      { type: 'file-edit', path: agentsMd, before: AGENTS_BEFORE, after: '# Rules\n\n' },
    ];
    await runInstructions({ ...base, kind: 'instructions', action: 'rm', args: ['pnpm01'], yes: true, deps: deps() });
    expect(app.calls[0]).toEqual({ route: 'POST /items/bulk', body: { ids: ['aaaa0000pnpm01', 'bbbb0000pnpm02'], action: 'delete' } });

    app.calls = [];
    writeFileSync(claudeMd, CLAUDE_BEFORE);
    writeFileSync(agentsMd, AGENTS_BEFORE);
    await runInstructions({ ...base, kind: 'instructions', action: 'rm', args: ['older', '90d'], yes: true, deps: deps() });
    expect(app.calls[0]).toEqual({ route: 'POST /items/bulk', body: { ids: ['aaaa0000pnpm01', 'bbbb0000pnpm02'], action: 'delete' } });

    // A rule Harbor alone keeps is removed, as before.
    app.calls = [];
    app.items = [harborCopy];
    app.changes = [];
    await runInstructions({ ...base, kind: 'instructions', action: 'rm', args: ['harb05'], yes: true, deps: deps() });
    expect(app.calls[0]).toEqual({ route: 'DELETE /items/:id', body: 'eeee0000harb05' });
  });

  it('a no at the diff writes nothing, and the app hears it so it takes its side back', async () => {
    app.changes = [{ type: 'file-edit', path: claudeMd, before: CLAUDE_BEFORE, after: '# Rules\n\n- Use pnpm.\n' }];
    const result = await runInstructions({ ...base, kind: 'instructions', action: 'rm', args: ['tests3'], interactive: true, io: terminal('n'), deps: deps() });
    expect(readFileSync(claudeMd, 'utf8')).toBe(CLAUDE_BEFORE);
    expect(app.calls[1]).toMatchObject({ route: 'applied edit-1', body: { ok: false } });
    expect(result.action === 'rm' && result.outcome).toBe('cancelled');
  });

  it('give --agent sends the ids and the agent; the server picks the file', async () => {
    await runInstructions({ ...base, kind: 'instructions', action: 'give', args: ['tests3', 'to', 'codex'], yes: true, deps: deps() });
    expect(app.calls[0]).toEqual({ route: 'POST /items/relocate', body: { ids: ['cccc0000tests3'], to: { kind: 'agent', agent: 'codex' } } });
  });

  it('a folder rule asks before it reaches the whole project; no keeps it', async () => {
    app.widen = { folders: ['api'], message: 'This rule was only for api. Every agent will now read it for the whole project.' };
    const result = await runInstructions({
      ...base,
      kind: 'instructions',
      action: 'give',
      args: ['tests3', 'to', 'every', 'agent'],
      interactive: true,
      io: terminal('n'),
      deps: deps(),
    });
    expect(shown).toContain('This rule was only for api. Every agent will now read it for the whole project.');
    expect(app.calls).toHaveLength(1);
    expect(renderInstructions(result)).toBe('Nothing was changed: the rules stay in their folders.');
  });

  it('with --yes the widening is confirmed and the same body goes again', async () => {
    app.widen = { folders: ['api'], message: 'Only for api.' };
    await runInstructions({ ...base, kind: 'instructions', action: 'move', args: ['tests3', 'to', 'harbor'], yes: true, deps: deps() });
    expect(app.calls.map((c) => c.body)).toEqual([
      { ids: ['cccc0000tests3'], to: { kind: 'own-project' } },
      { ids: ['cccc0000tests3'], to: { kind: 'own-project' }, widen: true },
    ]);
  });

  it('edit changes every place the rule is written in one change, the others as alsoIds, as the page saves it', async () => {
    await runInstructions({ ...base, kind: 'instructions', action: 'edit', args: ['pnpm02', 'Use', 'pnpm', 'only.'], yes: true, deps: deps() });
    expect(app.calls).toEqual([{ route: 'PATCH /items/:id', body: ['aaaa0000pnpm01', 'Use pnpm only.', ['bbbb0000pnpm02']] }]);
  });

  it('add to a rules file by its path from here, under a section', async () => {
    await runInstructions({ ...base, kind: 'instructions', action: 'add', args: ['Run lint.', 'to', 'CLAUDE.md', 'under', 'Checks'], yes: true, deps: deps() });
    expect(app.calls[0]).toEqual({
      route: 'POST /items',
      body: { text: 'Run lint.', target: { kind: 'file', path: claudeMd, section: 'Checks' } },
    });
  });

  it('a Harbor rule needs no terminal: Harbor writes it, and it is in History', async () => {
    const result = await runInstructions({ ...base, kind: 'instructions', action: 'add', args: ['Ask first.'], project: 'shop', deps: deps() });
    expect(app.calls[0]?.body).toEqual({ text: 'Ask first.', target: { kind: 'harbor', repoId: 'shop' } });
    expect(renderInstructions(result)).toBe('Added it to Harbor, for shop. Undo it: harbor history undo hrbr01');
  });

  it('memory cannot add or move a note, but copies one into the files an agent or every agent reads', async () => {
    await expect(runInstructions({ ...base, kind: 'memory', action: 'add', args: ['x'], deps: deps() })).rejects.toThrow(/Notes are what agents save/);
    await expect(runInstructions({ ...base, kind: 'memory', action: 'move', args: ['note04', 'to', 'harbor'], yes: true, deps: deps() })).rejects.toThrow(
      /A note stays where its agent wrote it/
    );
    await runInstructions({ ...base, kind: 'memory', action: 'give', args: ['note04', 'to', 'codex'], yes: true, deps: deps() });
    expect(app.calls[0]?.body).toEqual({ ids: ['dddd0000note04'], to: { kind: 'agent', agent: 'codex' } });
    // "Make this a rule for every agent" writes the files they read, so it asks first.
    await expect(
      runInstructions({ ...base, kind: 'memory', action: 'give', args: ['note04', 'to', 'everyone'], deps: deps() })
    ).rejects.toThrow(/there is no terminal to ask in/);
    await runInstructions({ ...base, kind: 'memory', action: 'give', args: ['note04', 'to', 'everyone'], yes: true, deps: deps() });
    expect(app.calls[1]?.body).toEqual({ ids: ['dddd0000note04'], to: { kind: 'every-agent' } });
  });

  it('give to everyone keeps a file rule in its file, asks before it writes the others, and says so', async () => {
    await expect(
      runInstructions({ ...base, kind: 'instructions', action: 'give', args: ['tests3', 'to', 'everyone'], deps: deps() })
    ).rejects.toThrow(/there is no terminal to ask in/);
    expect(app.calls).toEqual([]);
    const result = await runInstructions({ ...base, kind: 'instructions', action: 'give', args: ['tests3', 'to', 'everyone'], yes: true, deps: deps() });
    expect(app.calls[0]).toEqual({ route: 'POST /items/relocate', body: { ids: ['cccc0000tests3'], to: { kind: 'every-agent' } } });
    expect(renderInstructions(result)).toBe('Gave 1 rule to every agent. It stays where it is written too. Undo it: harbor history undo hrbr01');
  });

  it('move to harbor still takes the rule out of its file (own-project)', async () => {
    await runInstructions({ ...base, kind: 'instructions', action: 'move', args: ['tests3', 'to', 'harbor'], yes: true, deps: deps() });
    expect(app.calls[0]?.body).toEqual({ ids: ['cccc0000tests3'], to: { kind: 'own-project' } });
  });
});

describe("the page's lenses in words: age, order and kind", () => {
  const DAY = 86_400_000;
  const NOTES = '/notes/memory';
  const note = (id: string, text: string, days: number, over: Partial<KnowledgeItemView> = {}): KnowledgeItemView =>
    item(id, text, `${NOTES}/${id}.md`, 1, ['claude'], {
      source: { kind: 'claude-memory', path: `${NOTES}/${id}.md`, line: 1 },
      writtenAt: new Date(Date.now() - days * DAY).toISOString(),
      ...over,
    });

  beforeEach(() => {
    app.items = [
      note('old0000note01', 'Deploys are paused', 200, { memoryType: 'project' }),
      note('old0000note02', 'Never git stash', 120, { memoryType: 'feedback' }),
      note('new0000note03', 'PR 12 is open', 3, { memoryType: 'project' }),
      note('new0000note04', 'A note with no kind', 10),
    ];
  });

  it('lists what has not changed in 90 days, oldest first, with how long ago it changed', async () => {
    const result = await runInstructions({ ...base, kind: 'memory', action: 'list', args: ['older', '90d'], deps: deps() });
    expect(result.action === 'list' && result.groups.flatMap((g) => g.rules.map((r) => r.id))).toEqual(['old0000note01', 'old0000note02']);
    const oldest = await runInstructions({ ...base, kind: 'memory', action: 'list', args: ['oldest'], deps: deps() });
    expect(oldest.action === 'list' && oldest.groups[0]?.rules[0]?.id).toBe('old0000note01');
    expect(renderInstructions(oldest)).toContain('read by Claude Code · changed 6 months ago');
  });

  it('lists one kind, and Other for notes without one', async () => {
    const corrections = await runInstructions({ ...base, kind: 'memory', action: 'list', args: ['corrections'], deps: deps() });
    expect(corrections.action === 'list' && corrections.total).toBe(1);
    const other = await runInstructions({ ...base, kind: 'memory', action: 'list', args: ['other'], deps: deps() });
    expect(other.action === 'list' && other.groups[0]?.rules[0]?.id).toBe('new0000note04');
  });

  it('rm older 90d shows the notes it deletes, asks, and deletes them in one write', async () => {
    app.changes = [{ type: 'file-delete', path: `${NOTES}/old0000note01.md`, before: 'x' }];
    await expect(runInstructions({ ...base, kind: 'memory', action: 'rm', args: ['older', '90d'], deps: deps() })).rejects.toThrow(
      /no terminal to ask in/
    );
    expect(app.calls).toEqual([]);
    expect(shown.join('\n')).toContain('2 notes not changed in 90 days:');
    app.changes = [];
    const result = await runInstructions({ ...base, kind: 'memory', action: 'rm', args: ['older', '90d', 'project'], yes: true, deps: deps() });
    expect(app.calls).toEqual([{ route: 'DELETE /items/:id', body: 'old0000note01' }]);
    expect(renderInstructions(result)).toContain('Deleted "Deploys are paused".');
  });

  // E2E proof, 2026-12-07: 520 old notes in one project and one kind could not be deleted from
  // the CLI ("narrow it" had nothing to narrow), while the page sends them in parts of 500.
  it('rm older 90d over 500 notes deletes them in parts of 500, one History entry each, as the page does', async () => {
    app.items = Array.from({ length: 1001 }, (_, n) => note(`old${String(n).padStart(9, '0')}`, `Old fact ${n}`, 200));
    app.changes = [];
    const result = await runInstructions({ ...base, kind: 'memory', action: 'rm', args: ['older', '90d'], yes: true, deps: deps() });
    const sent = app.calls.map((c) => [c.route, (c.body as { ids: string[] }).ids.length]);
    expect(sent).toEqual([
      ['POST /items/bulk', 500],
      ['POST /items/bulk', 500],
      ['POST /items/bulk', 1],
    ]);
    expect(renderInstructions(result)).toBe(
      'Deleted 1,001 notes. It took 3 changes of at most 500. Undo them: harbor history undo hrbr01, then harbor history undo hrbr01, then harbor history undo hrbr01'
    );
  });

  it('a bulk rm of many says Undo once', async () => {
    app.changes = [];
    const result = await runInstructions({ ...base, kind: 'memory', action: 'rm', args: ['older', '90d'], yes: true, deps: deps() });
    expect(renderInstructions(result)).toBe('Deleted 2 notes. Undo it: harbor history undo hrbr01');
  });

  it('says when nothing is that old, and writes nothing', async () => {
    const result = await runInstructions({ ...base, kind: 'memory', action: 'rm', args: ['older', '365d'], yes: true, deps: deps() });
    expect(renderInstructions(result)).toBe('No note is older than 365 days.');
    expect(app.calls).toEqual([]);
  });
});

describe('places said in words, not flags', () => {
  it('splits at the first keyword after the first word, and joins each value', () => {
    const { rest, said } = takeWords(['Run lint.', 'to', 'CLAUDE.md', 'under', 'Code', 'checks'], ['to', 'under']);
    expect(rest).toEqual(['Run lint.']);
    expect(Object.fromEntries(said)).toEqual({ to: 'CLAUDE.md', under: 'Code checks' });
  });

  it('never takes the first word as a keyword, and leaves words with none alone', () => {
    expect(takeWords(['to', 'do', 'it'], ['to']).rest).toEqual(['to', 'do', 'it']);
    expect(takeWords(['a1b2', 'c3d4'], ['to']).said.size).toBe(0);
    expect(takeWords(['a1b2', 'TO'], ['to']).said.get('to')).toBe('');
  });

  it('list takes an agent as a word, and refuses a word that is not one', async () => {
    const codex = await runInstructions({ ...base, kind: 'instructions', action: 'list', args: ['codex'], deps: deps() });
    expect(codex.action === 'list' && codex.total).toBe(1);
    await expect(runInstructions({ ...base, kind: 'instructions', action: 'list', args: ['windsurf'], deps: deps() })).rejects.toThrow(
      /There is no agent "windsurf"/
    );
  });

  it('move and give with no place say how to name one, before Harbor decides anything', async () => {
    await expect(runInstructions({ ...base, kind: 'instructions', action: 'move', args: ['tests3'], yes: true, deps: deps() })).rejects.toThrow(
      /to harbor\|everywhere\|<file>/
    );
    await expect(runInstructions({ ...base, kind: 'instructions', action: 'give', args: ['tests3', 'to'], yes: true, deps: deps() })).rejects.toThrow(
      /to <agent>, or to everyone/
    );
    await expect(runSkills({ ...base, action: 'edit', args: ['cook'], yes: true, deps: deps() })).rejects.toThrow(/from <path>/);
    expect(app.calls).toEqual([]);
  });

  it('a new skill with no description: line in its file is refused', async () => {
    const file = join(scratch, 'bare.md');
    writeFileSync(file, 'Just a body.\n');
    await expect(runSkills({ ...base, action: 'new', args: ['notes', 'from', file], yes: true, deps: deps() })).rejects.toThrow(
      /description: line/
    );
  });
});
