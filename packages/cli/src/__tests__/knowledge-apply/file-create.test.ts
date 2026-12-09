// The files Harbor makes: a CLAUDE.md that brings in the AGENTS.md beside it, and
// the rules file an agent reads when Give finds none (a CLAUDE.md, AGENTS.md or
// GEMINI.md at a repo's top, or an agent's own file for every project). Never over
// a file, nowhere else, and its undo takes it away again only while it still holds
// what Harbor wrote.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyFileChanges, asFileChanges, findRecordFor, undoRecord, type PlannedWrite } from '../../knowledge/apply/apply.js';
import type { Change } from '../../knowledge/apply/changes.js';
import { confirmQuestion, describeWrites } from '../../knowledge/apply/diff-text.js';

let scratch: string;
let repo: string;
let home: string;

const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd: repo,
    encoding: 'utf8',
  });

const yes = async (): Promise<boolean> => true;
const create = (path: string, text = '@AGENTS.md\n'): Change => ({ type: 'file-create', path, text });

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-create-')));
  home = join(scratch, 'home');
  mkdirSync(home);
  process.env['HARBOR_HOME'] = join(scratch, 'harbor-home');
  repo = join(scratch, 'repo');
  mkdirSync(repo);
  git('init', '-q');
  writeFileSync(join(repo, 'AGENTS.md'), '# Agents\n\n- Use npm.\n');
  git('add', '.');
  git('commit', '-q', '-m', 'rules');
});

afterEach(() => {
  delete process.env['HARBOR_HOME'];
  rmSync(scratch, { recursive: true, force: true });
});

describe('file-create', () => {
  it('makes CLAUDE.md after a yes, shows it whole, and undo takes it away', async () => {
    const path = join(repo, 'CLAUDE.md');
    const change = create(path);
    let shown: readonly PlannedWrite[] = [];
    const result = await applyFileChanges(
      [change],
      async (plan) => {
        shown = plan;
        return true;
      },
      home
    );
    expect(result).toEqual({ ok: true });
    expect(readFileSync(path, 'utf8')).toBe('@AGENTS.md\n');
    expect(confirmQuestion(shown)).toBe('Make this file?');
    const sheet = describeWrites(shown, home).detail;
    expect(sheet).toContain('Will make:');
    expect(sheet).toContain('+@AGENTS.md');
    // Nothing is committed.
    expect(git('status', '--porcelain')).toBe('?? CLAUDE.md\n');

    const record = await findRecordFor([change]);
    expect(record).not.toBeNull();
    expect(await undoRecord(record!)).toEqual({ ok: true });
    expect(existsSync(path)).toBe(false);
    expect(git('status', '--porcelain')).toBe('');
  });

  it('never writes over a file that is there now', async () => {
    const path = join(repo, 'CLAUDE.md');
    writeFileSync(path, '# Mine\n');
    const result = await applyFileChanges([create(path)], yes, home);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/is there now/);
    expect(readFileSync(path, 'utf8')).toBe('# Mine\n');
  });

  it('makes only a file an agent reads rules from', async () => {
    const result = await applyFileChanges([create(join(repo, 'NOTES.md'))], yes, home);
    expect(result).toEqual({
      ok: false,
      error: `Harbor only makes CLAUDE.md, AGENTS.md, GEMINI.md, not ${join(repo, 'NOTES.md')}.`,
    });
    expect(existsSync(join(repo, 'NOTES.md'))).toBe(false);
  });

  // Decided 2026-12-08: Give writes the rule into a file the agent reads, made when missing.
  it("makes a GEMINI.md at a repo's top, edits it untracked, and undo puts each step back", async () => {
    const path = join(repo, 'GEMINI.md');
    const made = create(path, '- Write tests first.\n');
    let shown: readonly PlannedWrite[] = [];
    const result = await applyFileChanges(
      [made],
      async (plan) => {
        shown = plan;
        return true;
      },
      home
    );
    expect(result).toEqual({ ok: true });
    expect(readFileSync(path, 'utf8')).toBe('- Write tests first.\n');
    // Not in git yet: the sheet says Harbor's own copy is the way back.
    expect(describeWrites(shown, home).detail).toContain('not in git');

    const edit: Change = {
      type: 'file-edit',
      path,
      before: '- Write tests first.\n',
      after: '- Write tests first.\n- Keep PRs small.\n',
    };
    expect(await applyFileChanges([edit], yes, home)).toEqual({ ok: true });
    expect(readFileSync(path, 'utf8')).toBe('- Write tests first.\n- Keep PRs small.\n');

    expect(await undoRecord((await findRecordFor([edit]))!)).toEqual({ ok: true });
    expect(readFileSync(path, 'utf8')).toBe('- Write tests first.\n');
    expect(await undoRecord((await findRecordFor([made]))!)).toEqual({ ok: true });
    expect(existsSync(path)).toBe(false);
  });

  it("makes an agent's own file for every project, and nothing else in the home folder", async () => {
    mkdirSync(join(home, '.gemini'));
    mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
    mkdirSync(join(home, 'notes'));
    const gemini = join(home, '.gemini', 'GEMINI.md');
    const openCode = join(home, '.config', 'opencode', 'AGENTS.md');
    expect(await applyFileChanges([create(gemini, '- Answer in English.\n')], yes, home)).toEqual({ ok: true });
    expect(await applyFileChanges([create(openCode, '- Answer in English.\n')], yes, home)).toEqual({ ok: true });
    expect(readFileSync(gemini, 'utf8')).toBe('- Answer in English.\n');
    expect(readFileSync(openCode, 'utf8')).toBe('- Answer in English.\n');

    const stray = join(home, 'notes', 'AGENTS.md');
    const refused = await applyFileChanges([create(stray)], yes, home);
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/is not where an agent reads rules/);
    expect(existsSync(stray)).toBe(false);
  });

  it("makes no AGENTS.md below a repo's top, and edits no untracked file there", async () => {
    mkdirSync(join(repo, 'api'));
    const deep = join(repo, 'api', 'AGENTS.md');
    const refused = await applyFileChanges([create(deep)], yes, home);
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/is not where an agent reads rules/);
    expect(existsSync(deep)).toBe(false);

    writeFileSync(deep, '- Mine\n');
    const edit = await applyFileChanges(
      [{ type: 'file-edit', path: deep, before: '- Mine\n', after: '- Mine\n- More\n' }],
      yes,
      home
    );
    expect(edit.ok).toBe(false);
    expect(edit.error).toMatch(/not tracked by git/);
    expect(readFileSync(deep, 'utf8')).toBe('- Mine\n');
  });

  it('needs an AGENTS.md git tracks beside it', async () => {
    const loose = join(repo, 'loose');
    mkdirSync(loose);
    writeFileSync(join(loose, 'AGENTS.md'), '- Untracked\n');
    const result = await applyFileChanges([create(join(loose, 'CLAUDE.md'))], yes, home);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not tracked by git/);
    expect(existsSync(join(loose, 'CLAUDE.md'))).toBe(false);

    const bare = join(repo, 'bare');
    mkdirSync(bare);
    const none = await applyFileChanges([create(join(bare, 'CLAUDE.md'))], yes, home);
    expect(none.ok).toBe(false);
    expect(existsSync(join(bare, 'CLAUDE.md'))).toBe(false);
  });

  it('refuses a folder reached through a link', async () => {
    const linked = join(scratch, 'linked');
    symlinkSync(repo, linked);
    const result = await applyFileChanges([create(join(linked, 'CLAUDE.md'))], yes, home);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/points somewhere else/);
    expect(existsSync(join(repo, 'CLAUDE.md'))).toBe(false);
  });

  it('a Cancel makes nothing', async () => {
    const path = join(repo, 'CLAUDE.md');
    const result = await applyFileChanges([create(path)], async () => false, home);
    expect(result.ok).toBe(false);
    expect(result.cancelled).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  it('undo leaves a CLAUDE.md edited since, and says so', async () => {
    const path = join(repo, 'CLAUDE.md');
    const change = create(path);
    expect(await applyFileChanges([change], yes, home)).toEqual({ ok: true });
    writeFileSync(path, '@AGENTS.md\n- My own line\n');
    const record = await findRecordFor([change]);
    const undone = await undoRecord(record!);
    expect(undone.ok).toBe(false);
    expect(undone.error).toMatch(/was edited after Harbor changed it/);
    expect(readFileSync(path, 'utf8')).toBe('@AGENTS.md\n- My own line\n');
  });

  it('crosses the IPC boundary only whole', () => {
    expect(asFileChanges([{ type: 'file-create', path: '/a/CLAUDE.md', text: '@AGENTS.md\n' }])).toEqual([
      { type: 'file-create', path: '/a/CLAUDE.md', text: '@AGENTS.md\n' },
    ]);
    expect(asFileChanges([{ type: 'file-create', path: '/a/CLAUDE.md' }])).toBeNull();
  });
});
