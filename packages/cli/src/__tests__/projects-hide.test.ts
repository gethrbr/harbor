// `harbor projects`: hiding a project takes it out of the whole scan, never out of
// the disk, and `show` brings it back. On the made-up Mac of `knowledge-scan.test.ts`,
// with a scratch HARBOR_HOME, so the real `~/.harbor` is never read or written.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { renderProjects, runProjects, type ProjectsOptions } from '../commands/projects.js';
import { claudeProjectSlug } from '../knowledge/discover.js';
import {
  hiddenProjectsFile,
  hideProject,
  isHidden,
  parseHiddenProjects,
  readHiddenProjects,
  showProject,
} from '../knowledge/hidden-projects.js';
import { scanKnowledge } from '../knowledge/scan.js';
import { parseArgs } from '../index.js';
import { SCAN_AT, buildKnowledgeHome, type KnowledgeHome } from './helpers/knowledge-home.js';

const ALL = { claude: true, codex: true, cursor: true, copilot: true, gemini: false, opencode: false, antigravity: false } as const;

let fixture: KnowledgeHome;
let savedHarborHome: string | undefined;

beforeEach(() => {
  fixture = buildKnowledgeHome();
  savedHarborHome = process.env['HARBOR_HOME'];
  process.env['HARBOR_HOME'] = join(fixture.home, '.harbor');
  mkdirSync(join(fixture.home, '.harbor'), { recursive: true });
});

afterEach(() => {
  if (savedHarborHome === undefined) delete process.env['HARBOR_HOME'];
  else process.env['HARBOR_HOME'] = savedHarborHome;
  rmSync(fixture.home, { recursive: true, force: true });
});

const scan = () => scanKnowledge({ home: fixture.home, env: {}, now: SCAN_AT, agents: ALL, skipUnder: [] });

const projects = (action: ProjectsOptions['action'], args: string[] = [], more: Partial<ProjectsOptions> = {}) =>
  runProjects({
    action,
    args,
    cwd: fixture.home,
    yes: false,
    interactive: false,
    home: fixture.home,
    env: {},
    skipUnder: [],
    ...more,
  });

describe('the hidden projects file', () => {
  it('is in the scratch Harbor folder, never the real one', () => {
    expect(hiddenProjectsFile()).toBe(join(fixture.home, '.harbor', 'hidden-projects.json'));
  });

  it('keeps a project by its folder and its remote, and takes it off by its folder', async () => {
    await hideProject({ name: 'stocks', path: '/code/stocks', origin: 'https://github.com/me/stocks', hiddenAt: 'x' });
    await hideProject({ name: 'notes', path: '/code/notes', origin: null, hiddenAt: 'y' });
    expect((await readHiddenProjects()).map((entry) => entry.name)).toEqual(['stocks', 'notes']);
    await showProject('/code/stocks');
    expect((await readHiddenProjects()).map((entry) => entry.name)).toEqual(['notes']);
  });

  it('hides a repo by its folder, or by its remote once it moved', () => {
    const hidden = parseHiddenProjects(
      JSON.stringify({ version: 1, projects: [{ name: 'stocks', path: '/code/stocks', origin: 'git@github.com:me/stocks.git' }] })
    );
    expect(isHidden({ path: '/code/stocks', origin: null }, hidden)).toBe(true);
    expect(isHidden({ path: '/moved/stocks', origin: 'https://github.com/me/stocks' }, hidden)).toBe(true);
    expect(isHidden({ path: '/code/other', origin: 'https://github.com/me/other' }, hidden)).toBe(false);
    expect(isHidden({ path: '/code/other', origin: null }, hidden)).toBe(false);
  });

  it('hides nothing when the file is broken, so no project goes missing by accident', () => {
    expect(parseHiddenProjects('{not json')).toEqual([]);
    expect(parseHiddenProjects(JSON.stringify({ projects: [{ path: 'relative/x' }, { name: 'x' }] }))).toEqual([]);
  });
});

describe('the scan, with a project hidden', () => {
  it('leaves the repo out of everything: repos, rules, memory and session counts', async () => {
    const before = await scan();
    expect(before.repos.map((repo) => repo.name)).toContain('shop-web');
    const memoryDir = join(fixture.home, '.claude', 'projects', claudeProjectSlug(fixture.shopWeb));
    expect(before.items.some((item) => item.source.path.startsWith(memoryDir))).toBe(true);

    await hideProject({ name: 'shop-web', path: fixture.shopWeb, origin: null, hiddenAt: '2026-12-07T00:00:00.000Z' });
    const after = await scan();
    expect(after.repos.map((repo) => repo.name)).not.toContain('shop-web');
    expect(after.repos.map((repo) => repo.name)).toContain('shop-api');
    expect(after.items.some((item) => item.source.path.startsWith(fixture.shopWeb))).toBe(false);
    expect(after.items.some((item) => item.source.path.startsWith(memoryDir))).toBe(false);
    expect(after.items.some((item) => item.repoId === 'shop-web')).toBe(false);
    expect(Object.keys(after.sessions.byRepo ?? {})).not.toContain('shop-web');
    // Nothing on disk changed.
    expect(existsSync(join(fixture.shopWeb, 'CLAUDE.md')) || existsSync(join(fixture.shopWeb, 'AGENTS.md'))).toBe(true);
  });

  it('leaves a moved repo out by its remote', async () => {
    await hideProject({ name: 'shop-web', path: '/somewhere/else', origin: 'https://github.com/example/shop-web', hiddenAt: '' });
    expect((await scan()).repos.map((repo) => repo.name)).not.toContain('shop-web');
  });
});

describe('harbor projects', () => {
  it('lists each project the scan lists, Harbor on or Harbor off', async () => {
    writeFileSync(
      join(fixture.home, '.harbor', 'repos.json'),
      JSON.stringify({
        version: 1,
        repos: [{ originUrl: 'https://github.com/example/shop-web', path: fixture.shopWeb, addedAt: '2026-11-01T00:00:00.000Z' }],
      })
    );
    const result = await projects('list');
    const byName = new Map(result.projects.map((row) => [row.name, row]));
    expect(byName.get('shop-web')).toMatchObject({ id: 'shop-web', connected: true, hidden: false, path: fixture.shopWeb });
    expect(byName.get('shop-api')).toMatchObject({ connected: false, hidden: false });
    const text = renderProjects(result, fixture.home);
    expect(text).toMatch(/shop-web\s+Harbor on\s+~\/code\/shop-web|shop-web\s+Harbor on\s+~/);
    expect(text).not.toContain('Hidden');
  });

  it('hides a project by name with --yes, says how to bring it back, and the scan drops it', async () => {
    const result = await projects('hide', ['shop-api'], { yes: true });
    expect(result.done).toContain('Harbor no longer shows shop-api. Nothing in the folder changed.');
    expect(result.done).toContain('harbor projects show shop-api');
    expect((await readHiddenProjects()).map((entry) => entry.path)).toEqual([fixture.shopApi]);
    expect((await scan()).repos.map((repo) => repo.name)).not.toContain('shop-api');

    const listed = await projects('list');
    expect(listed.projects.find((row) => row.name === 'shop-api')).toMatchObject({ hidden: true, id: null });
    expect(renderProjects(listed, fixture.home)).toContain('Hidden (1)');

    const shown = await projects('show', ['shop-api']);
    expect(shown.done).toContain('Harbor shows shop-api again.');
    expect(await readHiddenProjects()).toEqual([]);
    expect((await scan()).repos.map((repo) => repo.name)).toContain('shop-api');
  });

  it('hides a project by its folder, or any folder inside it', async () => {
    mkdirSync(join(fixture.shopWeb, 'src'), { recursive: true });
    await projects('hide', [join(fixture.shopWeb, 'src')], { yes: true });
    expect((await readHiddenProjects()).map((entry) => entry.path)).toEqual([fixture.shopWeb]);
    // The remote is kept with it, so a move does not bring it back.
    expect((await readHiddenProjects())[0]?.origin).toBe('https://github.com/example/shop-web');
  });

  it('never hides without a yes when there is no terminal to ask in', async () => {
    await expect(projects('hide', ['shop-api'])).rejects.toThrow(/needs a yes.*harbor projects hide shop-api --yes/);
    expect(existsSync(hiddenProjectsFile())).toBe(false);
  });

  it('asks y/N in a terminal, and a no changes nothing', async () => {
    const { PassThrough } = await import('node:stream');
    const input = new PassThrough();
    const output = new PassThrough();
    let said = '';
    output.on('data', (chunk: Buffer) => (said += chunk.toString()));
    const pending = projects('hide', ['shop-api'], { interactive: true, io: { input, output } });
    input.write('n\n');
    const result = await pending;
    expect(said).toContain('Harbor stops showing shop-api. Nothing in the folder is deleted, and your agents still read its files.');
    expect(said).toContain('Remove shop-api from Harbor? [y/N]');
    expect(result.done).toBe('Nothing changed.');
    expect(existsSync(hiddenProjectsFile())).toBe(false);
  });

  it('says Harbor stays on where it was on, so recall still works', async () => {
    writeFileSync(
      join(fixture.home, '.harbor', 'repos.json'),
      JSON.stringify({
        version: 1,
        repos: [{ originUrl: 'https://github.com/example/shop-web', path: fixture.shopWeb, addedAt: '2026-11-01T00:00:00.000Z' }],
      })
    );
    const { PassThrough } = await import('node:stream');
    const input = new PassThrough();
    const output = new PassThrough();
    let said = '';
    output.on('data', (chunk: Buffer) => (said += chunk.toString()));
    const pending = projects('hide', ['shop-web'], { interactive: true, io: { input, output } });
    input.write('y\n');
    await pending;
    expect(said).toContain('Harbor stays on there, so recall still works.');
    // Hiding never unbinds: the registry is as it was.
    expect(readFileSync(join(fixture.home, '.harbor', 'repos.json'), 'utf8')).toContain(fixture.shopWeb);
    expect((await readHiddenProjects()).map((entry) => entry.name)).toEqual(['shop-web']);
  });

  it('says what to type when a name is unknown, or already hidden', async () => {
    await expect(projects('hide', ['nope'], { yes: true })).rejects.toThrow('Harbor lists no project called nope');
    await expect(projects('show', ['shop-api'])).rejects.toThrow('No hidden project is called shop-api');
    await projects('hide', ['shop-api'], { yes: true });
    expect((await projects('hide', ['shop-api'], { yes: true })).done).toContain('Harbor already hides shop-api');
  });

  it('reads the words the way the CLI does', () => {
    expect(parseArgs(['projects'])).toMatchObject({ verb: 'projects', rest: [] });
    expect(parseArgs(['projects', 'hide', 'stocks', '--yes'])).toMatchObject({
      verb: 'projects',
      rest: ['hide', 'stocks'],
      flags: { yes: true },
    });
    expect(parseArgs(['projects', '--json'])).toMatchObject({ verb: 'projects', flags: { json: true } });
  });
});
