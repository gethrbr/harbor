import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  applyFileChanges,
  asFileChanges,
  findRecordFor,
  isClaudeMemoryNote,
  readRecords,
  undoDir,
  undoRecord,
  type PlannedWrite,
} from '../../knowledge/apply/apply.js';
import type { Change } from '../../knowledge/apply/changes.js';
import { describeWrites } from '../../knowledge/apply/diff-text.js';

let scratch: string;
let repo: string;
let home: string;

const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd: repo,
    encoding: 'utf8',
  });

const yes = async (): Promise<boolean> => true;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-apply-')));
  home = join(scratch, 'home');
  mkdirSync(home);
  process.env['HARBOR_HOME'] = join(scratch, 'harbor-home');
  repo = join(scratch, 'repo');
  mkdirSync(repo);
  git('init', '-q');
  writeFileSync(join(repo, 'CLAUDE.md'), '# Rules\n\n- Use npm.\n- Never push to main.\n');
  writeFileSync(join(repo, 'AGENTS.md'), '# Agents\n\n- Use npm.\n');
  git('add', '.');
  git('commit', '-q', '-m', 'rules');
});

afterEach(() => {
  delete process.env['HARBOR_HOME'];
  for (const dir of [join(repo, 'locked')]) if (existsSync(dir)) chmodSync(dir, 0o755);
  rmSync(scratch, { recursive: true, force: true });
});

const edit = (path: string, after: string): Change => ({
  type: 'file-edit',
  path,
  before: readFileSync(path, 'utf8'),
  after,
});

describe('applyFileChanges', () => {
  it('writes a tracked file after a yes, keeps undo data in the Harbor data dir, never commits, and undo restores it', async () => {
    const path = join(repo, 'CLAUDE.md');
    const original = readFileSync(path, 'utf8');
    const change = edit(path, '# Rules\n\n- Use pnpm.\n- Never push to main.\n');
    let shown: readonly PlannedWrite[] = [];

    const result = await applyFileChanges([change], async (plan) => {
      shown = plan;
      return true;
    }, home);

    expect(result).toEqual({ ok: true });
    expect(shown.map((write) => write.path)).toEqual([path]);
    expect(readFileSync(path, 'utf8')).toContain('Use pnpm');
    expect(git('rev-list', '--count', 'HEAD').trim()).toBe('1');
    expect(git('status', '--porcelain')).toBe(' M CLAUDE.md\n');
    expect(undoDir().startsWith(scratch)).toBe(true);
    expect(readdirSync(undoDir())).toHaveLength(1);

    const record = await findRecordFor([change, { type: 'harbor-rule', text: 'x', repoId: null }]);
    expect(record).not.toBeNull();
    expect(await undoRecord(record!)).toEqual({ ok: true });
    expect(readFileSync(path, 'utf8')).toBe(original);
    expect(git('status', '--porcelain')).toBe('');
    // Undone once: it is not found again, and a second undo is refused.
    expect(await findRecordFor([change])).toBeNull();
    const [saved] = await readRecords();
    expect(await undoRecord(saved!)).toEqual({ ok: false, error: 'This change was already undone.' });
  });

  it('writes nothing when the person cancels', async () => {
    const path = join(repo, 'CLAUDE.md');
    const before = readFileSync(path, 'utf8');
    const result = await applyFileChanges([edit(path, 'changed')], async () => false, home);
    expect(result).toEqual({ ok: false, cancelled: true, error: 'Nothing was changed: you chose Cancel.' });
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(await readRecords()).toEqual([]);
  });

  it('refuses a file git does not track', async () => {
    const path = join(repo, 'NOTES.md');
    writeFileSync(path, 'mine\n');
    const result = await applyFileChanges([edit(path, 'changed')], yes, home);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not tracked by git, so Harbor will not change it/);
    expect(readFileSync(path, 'utf8')).toBe('mine\n');
  });

  it('refuses a read-only file, though a rename over it would work, and leaves it as it was', async () => {
    const path = join(repo, 'CLAUDE.md');
    const before = readFileSync(path, 'utf8');
    chmodSync(path, 0o444);
    try {
      const result = await applyFileChanges([edit(path, 'changed')], yes, home);
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/is read-only, so Harbor will not change it/);
      expect(readFileSync(path, 'utf8')).toBe(before);
      expect(statSync(path).mode & 0o777).toBe(0o444);
      expect(await readRecords()).toEqual([]);
    } finally {
      chmodSync(path, 0o644);
    }
  });

  it('refuses a file outside any repository', async () => {
    const path = join(scratch, 'loose.md');
    writeFileSync(path, 'loose\n');
    const result = await applyFileChanges([edit(path, 'changed')], yes, home);
    expect(result.error).toMatch(/not in a git repository/);
  });

  it("refuses git's own files", async () => {
    const path = join(repo, '.git', 'config');
    const result = await applyFileChanges([edit(path, 'changed')], yes, home);
    expect(result.ok).toBe(false);
    expect(readFileSync(path, 'utf8')).not.toBe('changed');
  });

  it('refuses a tracked symlink that leads out of the repository, before any dialog', async () => {
    const outside = join(scratch, 'outside.md');
    writeFileSync(outside, 'outside\n');
    const link = join(repo, 'LINK.md');
    symlinkSync(outside, link);
    git('add', 'LINK.md');
    git('commit', '-q', '-m', 'link');
    let asked = false;
    const result = await applyFileChanges([edit(link, 'changed')], async () => (asked = true), home);
    expect(result).toEqual({ ok: false, error: `${link} points somewhere else on this computer, so Harbor left it alone.` });
    expect(asked).toBe(false);
    expect(readFileSync(outside, 'utf8')).toBe('outside\n');
  });

  it('refuses a tracked symlink to another file inside the repository', async () => {
    const link = join(repo, 'RULES.md');
    symlinkSync(join(repo, 'AGENTS.md'), link);
    git('add', 'RULES.md');
    git('commit', '-q', '-m', 'inner link');
    const target = readFileSync(join(repo, 'AGENTS.md'), 'utf8');
    const result = await applyFileChanges([edit(link, 'changed')], yes, home);
    expect(result.error).toBe(`${link} points somewhere else on this computer, so Harbor left it alone.`);
    expect(readFileSync(join(repo, 'AGENTS.md'), 'utf8')).toBe(target);
  });

  it('refuses a file reached through a symlinked folder', async () => {
    const alias = join(scratch, 'alias');
    symlinkSync(repo, alias);
    const result = await applyFileChanges([edit(join(alias, 'CLAUDE.md'), 'changed')], yes, home);
    expect(result.error).toMatch(/points somewhere else on this computer, so Harbor left it alone\.$/);
    expect(readFileSync(join(repo, 'CLAUDE.md'), 'utf8')).not.toBe('changed');
  });

  it('writes nothing when the file no longer matches the scan, and asks for a new scan', async () => {
    const path = join(repo, 'CLAUDE.md');
    const now = readFileSync(path, 'utf8');
    let asked = false;
    // One character off is still a different file: the compare is exact.
    const result = await applyFileChanges(
      [{ type: 'file-edit', path, before: `${now} `, after: 'from Harbor' }],
      async () => {
        asked = true;
        return true;
      },
      home
    );
    expect(result).toEqual({
      ok: false,
      error: `${path} changed since Harbor read it. Harbor scans again; try once more.`,
      stale: true,
    });
    expect(asked).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(now);
    expect(await readRecords()).toEqual([]);
  });

  it('reads the files again after the dialog closes', async () => {
    const path = join(repo, 'CLAUDE.md');
    const change = edit(path, 'from Harbor');
    const result = await applyFileChanges([change], async () => {
      writeFileSync(path, 'typed while the dialog was open');
      return true;
    }, home);
    expect(result.error).toMatch(/changed since Harbor read it\. Harbor scans again; try once more\./);
    expect(result.stale).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('typed while the dialog was open');
  });

  it('refuses a relative or unnormalized path', async () => {
    expect((await applyFileChanges([{ type: 'file-delete', path: 'CLAUDE.md' }], yes, home)).ok).toBe(false);
    const sneaky = `${repo}/sub/../CLAUDE.md`;
    expect((await applyFileChanges([{ type: 'file-delete', path: sneaky }], yes, home)).ok).toBe(false);
  });

  it('puts back the files already written when a later one fails', async () => {
    mkdirSync(join(repo, 'locked'));
    writeFileSync(join(repo, 'locked', 'AGENTS.md'), 'locked\n');
    git('add', '.');
    git('commit', '-q', '-m', 'locked');
    const first = join(repo, 'CLAUDE.md');
    const original = readFileSync(first, 'utf8');
    const changes = [edit(first, 'first'), edit(join(repo, 'locked', 'AGENTS.md'), 'second')];
    chmodSync(join(repo, 'locked'), 0o555);

    const result = await applyFileChanges(changes, yes, home);

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Could not write .*locked\/AGENTS\.md.*were put back/);
    expect(readFileSync(first, 'utf8')).toBe(original);
    expect(await readRecords()).toEqual([]);
  });

  it('deletes a Claude memory note, which no repo tracks, and undo brings it back', async () => {
    const memory = join(home, '.claude', 'projects', '-scratch-repo', 'memory');
    mkdirSync(memory, { recursive: true });
    const note = join(memory, 'old-node-version.md');
    writeFileSync(note, 'The repo uses Node 18.\n');
    // Written 200 days ago. Undo gives the time back too, so the note put back still reads as
    // "not changed in 90 days" (E2E proof, 2026-12-07: it read as changed today).
    const old = new Date(Date.now() - 200 * 86_400_000);
    utimesSync(note, old, old);

    expect(await applyFileChanges([{ type: 'file-delete', path: note }], yes, home)).toEqual({ ok: true });
    expect(existsSync(note)).toBe(false);

    const record = await findRecordFor([{ type: 'file-delete', path: note }]);
    expect(await undoRecord(record!)).toEqual({ ok: true });
    expect(readFileSync(note, 'utf8')).toBe('The repo uses Node 18.\n');
    expect(Math.round(statSync(note).mtimeMs / 1000)).toBe(Math.round(old.getTime() / 1000));
  });

  it('refuses to delete a memory note that is already gone, and asks for a new scan', async () => {
    const note = join(home, '.claude', 'projects', '-scratch-repo', 'memory', 'gone.md');
    const result = await applyFileChanges([{ type: 'file-delete', path: note }], yes, home);
    expect(result).toEqual({ ok: false, error: `${note} is not there any more. Harbor scans again; try once more.`, stale: true });
  });

  it('deletes nothing but memory notes, not even a tracked file', async () => {
    const other = join(home, '.claude', 'CLAUDE.md');
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(other, 'global\n');
    const untracked = await applyFileChanges([{ type: 'file-delete', path: other }], yes, home);
    expect(untracked.error).toMatch(/not a Claude memory note, and Harbor deletes nothing else/);
    expect(existsSync(other)).toBe(true);

    const tracked = join(repo, 'AGENTS.md');
    const result = await applyFileChanges([{ type: 'file-delete', path: tracked }], yes, home);
    expect(result.error).toMatch(/not a Claude memory note/);
    expect(existsSync(tracked)).toBe(true);
  });

  it('skips Harbor-side changes, which the server already applied', async () => {
    const result = await applyFileChanges(
      [{ type: 'harbor-rule', text: 'x', repoId: null }, { type: 'none' }],
      async () => {
        throw new Error('no dialog for no files');
      },
      home
    );
    expect(result).toEqual({ ok: true });
  });
});

describe('files on this Mac outside git', () => {
  const machineEdit = async (path: string): Promise<void> => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '- Use pnpm.\n- Use tabs.\n');
    let sheet: readonly PlannedWrite[] = [];
    const change = edit(path, '- Use pnpm.\n');
    const result = await applyFileChanges([change], async (plan) => {
      sheet = plan;
      return true;
    }, home);
    expect(result).toEqual({ ok: true });
    expect(sheet.map((write) => write.inGit)).toEqual([false]);
    expect(readFileSync(path, 'utf8')).toBe('- Use pnpm.\n');
    // The undo record holds the whole file, and undo puts it back from there.
    const record = await findRecordFor([change]);
    expect(Buffer.from(record!.restore[0]!.bytes!, 'base64').toString('utf8')).toBe('- Use pnpm.\n- Use tabs.\n');
    expect(await undoRecord(record!, home)).toEqual({ ok: true });
    expect(readFileSync(path, 'utf8')).toBe('- Use pnpm.\n- Use tabs.\n');
  };

  it('edits the global CLAUDE.md, Codex AGENTS files and memory, with a copy for undo', async () => {
    delete process.env['CODEX_HOME'];
    await machineEdit(join(home, '.claude', 'CLAUDE.md'));
    await machineEdit(join(home, '.codex', 'AGENTS.md'));
    await machineEdit(join(home, '.codex', 'AGENTS.override.md'));
    await machineEdit(join(home, '.codex', 'memories', 'MEMORY.md'));
    await machineEdit(join(home, '.claude', 'projects', 'p', 'memory', 'notes.md'));
  });

  it('refuses every other file outside git', async () => {
    for (const path of [join(home, '.claude', 'settings.md'), join(home, 'notes', 'CLAUDE.md'), join(home, '.codex', 'config.md')]) {
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, 'x\n');
      const result = await applyFileChanges([edit(path, 'y\n')], yes, home);
      expect(result.ok).toBe(false);
      expect(readFileSync(path, 'utf8')).toBe('x\n');
    }
  });

  it('says on the sheet that Harbor keeps a copy', () => {
    const at = (path: string, inGit: boolean): PlannedWrite => ({
      change: { type: 'file-edit', path, before: 'a\n', after: 'b\n' },
      path,
      current: 'a\n',
      mode: 0o644,
      inGit,
    });
    expect(describeWrites([at('/u/me/.claude/CLAUDE.md', false)], '/u/me').detail).toContain(
      '\n\nThis file is not in git. Harbor keeps a copy so you can undo.'
    );
    expect(describeWrites([at('/u/me/.claude/CLAUDE.md', false), at('/u/me/repo/CLAUDE.md', true)], '/u/me').detail).toContain(
      'Not in git: ~/.claude/CLAUDE.md. Harbor keeps a copy of each so you can undo.'
    );
    expect(describeWrites([at('/u/me/repo/CLAUDE.md', true)], '/u/me').detail).not.toContain('not in git');
  });
});

describe('the same change made twice', () => {
  it('undoes it after the file was put back by hand and the change made again', async () => {
    const path = join(repo, 'CLAUDE.md');
    const before = readFileSync(path, 'utf8');
    const change = edit(path, `${before}- again\n`);
    expect((await applyFileChanges([change], yes, home)).ok).toBe(true);
    writeFileSync(path, before); // put back by hand, outside Harbor
    await new Promise((done) => setTimeout(done, 5));
    expect((await applyFileChanges([change], yes, home)).ok).toBe(true);
    const record = await findRecordFor([change]);
    expect(await undoRecord(record!, home)).toEqual({ ok: true });
    expect(readFileSync(path, 'utf8')).toBe(before);
  });
});

describe('undoRecord', () => {
  it('finishes an undo that stopped part way, once the file it could not write can be written', async () => {
    mkdirSync(join(repo, 'locked'));
    writeFileSync(join(repo, 'locked', 'AGENTS.md'), 'locked\n');
    git('add', '.');
    git('commit', '-q', '-m', 'locked');
    const first = join(repo, 'locked', 'AGENTS.md');
    const second = join(repo, 'CLAUDE.md');
    const originals = [readFileSync(first, 'utf8'), readFileSync(second, 'utf8')];
    expect((await applyFileChanges([edit(first, 'first\n'), edit(second, 'second\n')], yes, home)).ok).toBe(true);

    // Undo puts the newest write back first: CLAUDE.md goes back, then locked/AGENTS.md cannot.
    chmodSync(join(repo, 'locked'), 0o555);
    const [record] = await readRecords();
    const stopped = await undoRecord(record!, home);
    expect(stopped.ok).toBe(false);
    expect(stopped.error).toMatch(/Could not put back .*locked\/AGENTS\.md/);
    expect(readFileSync(second, 'utf8')).toBe(originals[1]);

    // CLAUDE.md is already back: it is not "edited since", and the undo can be finished.
    chmodSync(join(repo, 'locked'), 0o755);
    expect(await undoRecord(record!, home)).toEqual({ ok: true });
    expect([readFileSync(first, 'utf8'), readFileSync(second, 'utf8')]).toEqual(originals);
  });

  it('undoes a change whose made file was already deleted by hand', async () => {
    rmSync(join(repo, 'AGENTS.md'));
    git('add', '-A');
    git('commit', '-q', '-m', 'no agents');
    const made = join(repo, 'GEMINI.md');
    const path = join(repo, 'CLAUDE.md');
    const original = readFileSync(path, 'utf8');
    const changes: Change[] = [edit(path, 'from Harbor\n'), { type: 'file-create', path: made, text: '# Gemini\n' }];
    expect(await applyFileChanges(changes, yes, home)).toEqual({ ok: true });
    rmSync(made);
    const [record] = await readRecords();
    expect(await undoRecord(record!, home)).toEqual({ ok: true });
    expect(readFileSync(path, 'utf8')).toBe(original);
    expect(existsSync(made)).toBe(false);
  });

  it('refuses when the file was edited after Harbor wrote it', async () => {
    const path = join(repo, 'CLAUDE.md');
    await applyFileChanges([edit(path, 'from Harbor\n')], yes, home);
    writeFileSync(path, 'from Harbor\nand then the person\n');
    const [record] = await readRecords();
    const result = await undoRecord(record!);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/edited after Harbor changed it/);
    expect(readFileSync(path, 'utf8')).toBe('from Harbor\nand then the person\n');
  });
});

describe('the IPC boundary', () => {
  it('keeps the file changes, skips Harbor-side ones and refuses malformed input', () => {
    expect(
      asFileChanges([
        { type: 'file-edit', path: '/a', before: '', after: 'x', extra: 1 },
        { type: 'file-delete', path: '/b' },
        { type: 'guardrail', pattern: 'x', message: 'y', repoId: null, mode: 'block' },
      ])
    ).toEqual([
      { type: 'file-edit', path: '/a', before: '', after: 'x' },
      { type: 'file-delete', path: '/b' },
    ]);
    expect(asFileChanges('nope')).toBeNull();
    expect(asFileChanges([{ type: 'file-edit', path: '/a' }])).toBeNull();
    expect(asFileChanges([{ type: 'shell', command: 'rm -rf /' }])).toBeNull();
  });

  it('knows a Claude memory note by its place', () => {
    expect(isClaudeMemoryNote('/h/.claude/projects/p/memory/a.md', '/h')).toBe(true);
    expect(isClaudeMemoryNote('/h/.claude/projects/p/memory/deeper/a.md', '/h')).toBe(false);
    expect(isClaudeMemoryNote('/h/.claude/projects/p/notes/a.md', '/h')).toBe(false);
    expect(isClaudeMemoryNote('/h/.claude/projects/p/memory/a.txt', '/h')).toBe(false);
    expect(isClaudeMemoryNote('/elsewhere/.claude/projects/p/memory/a.md', '/h')).toBe(false);
  });
});
