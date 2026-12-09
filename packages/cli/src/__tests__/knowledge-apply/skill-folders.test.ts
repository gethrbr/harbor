import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyFileChanges, asFileChanges, findRecordFor, undoRecord, type Confirm } from '../../knowledge/apply/apply.js';
import type { Change } from '../../knowledge/apply/changes.js';
import { confirmQuestion, describeWrites } from '../../knowledge/apply/diff-text.js';
import type { PlannedFolder } from '../../knowledge/apply/skill-folders.js';
import { setScannedRepos } from '../../knowledge/apply/skill-settings.js';

// Every test runs in a scratch HOME and HARBOR_HOME: the real ~/.claude is never read or written.
let scratch: string;
let home: string;
let repo: string;
let userSkills: string;
let repoSkills: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-skill-folders-')));
  home = join(scratch, 'home');
  repo = join(scratch, 'repo');
  userSkills = join(home, '.claude', 'skills');
  repoSkills = join(repo, '.claude', 'skills');
  mkdirSync(userSkills, { recursive: true });
  mkdirSync(repo, { recursive: true });
  process.env['HARBOR_HOME'] = join(scratch, 'harbor-home');
  setScannedRepos([repo]);
});

afterEach(() => {
  delete process.env['HARBOR_HOME'];
  setScannedRepos([]);
  rmSync(scratch, { recursive: true, force: true });
});

const yes: Confirm = async () => true;

/** A skill folder with its SKILL.md and one more file. */
function skill(base: string, name: string, text = `---\nname: ${name}\ndescription: Test\n---\nBody\n`): string {
  mkdirSync(join(base, name, 'scripts'), { recursive: true });
  writeFileSync(join(base, name, 'SKILL.md'), text);
  writeFileSync(join(base, name, 'scripts', 'run.sh'), 'echo hi\n');
  return join(base, name, 'SKILL.md');
}

async function undoLast(changes: Change[]): Promise<{ ok: boolean; error?: string }> {
  const record = await findRecordFor(changes);
  expect(record).not.toBeNull();
  return undoRecord(record!, home);
}

describe('a new skill', () => {
  it('makes the folder and its SKILL.md after a yes, and undo takes it away again', async () => {
    const path = join(userSkills, 'triage', 'SKILL.md');
    const text = '---\nname: triage\ndescription: Sort issues\n---\n\nRead each issue.\n';
    let asked: readonly PlannedFolder[] = [];
    const change: Change = { type: 'skill-create', path, text };
    const result = await applyFileChanges([change], async (_plan, _settings, folders) => {
      asked = folders;
      return true;
    }, home);
    expect(result).toEqual({ ok: true });
    expect(asked.map((f) => [f.change.type, f.name])).toEqual([['skill-create', 'triage']]);
    expect(readFileSync(path, 'utf8')).toBe(text);

    expect(await undoLast([change])).toEqual({ ok: true });
    expect(existsSync(join(userSkills, 'triage'))).toBe(false);
  });

  it('makes a project skills folder that is not there yet', async () => {
    const path = join(repoSkills, 'ship', 'SKILL.md');
    expect(await applyFileChanges([{ type: 'skill-create', path, text: 'x\n' }], yes, home)).toEqual({ ok: true });
    expect(readFileSync(path, 'utf8')).toBe('x\n');
  });

  it('undo refuses once the new skill was edited or gained files', async () => {
    const path = join(userSkills, 'triage', 'SKILL.md');
    const change: Change = { type: 'skill-create', path, text: 'first\n' };
    await applyFileChanges([change], yes, home);
    writeFileSync(path, 'edited\n');
    const undone = await undoLast([change]);
    expect(undone.ok).toBe(false);
    expect(undone.error).toContain('changed after Harbor made it');
    expect(readFileSync(path, 'utf8')).toBe('edited\n');
  });

  it('refuses a folder already there, a bad name, and a place the scan did not read', async () => {
    skill(userSkills, 'taken');
    const refused = async (path: string): Promise<string | undefined> =>
      (await applyFileChanges([{ type: 'skill-create', path, text: 'x' }], yes, home)).error;
    expect(await refused(join(userSkills, 'taken', 'SKILL.md'))).toContain('already a folder');
    expect(await refused(join(userSkills, 'Bad Name', 'SKILL.md'))).toContain('not a skill name');
    expect(await refused(join(scratch, 'elsewhere', '.claude', 'skills', 'x', 'SKILL.md'))).toContain("last scan");
    expect(await refused(join(home, '.claude', 'other', 'x', 'SKILL.md'))).toContain('not a skill in a .claude/skills folder');
    expect(await refused(join(userSkills, 'x', 'README.md'))).toContain('not a skill in a .claude/skills folder');
  });

  it('Cancel writes nothing', async () => {
    const path = join(userSkills, 'triage', 'SKILL.md');
    const result = await applyFileChanges([{ type: 'skill-create', path, text: 'x' }], async () => false, home);
    expect(result).toEqual({ ok: false, cancelled: true, error: 'Nothing was changed: you chose Cancel.' });
    expect(existsSync(join(userSkills, 'triage'))).toBe(false);
  });
});

describe('removing a skill', () => {
  it('takes the whole folder away, keeps it, and undo puts every file back', async () => {
    const path = skill(userSkills, 'old-thing');
    const change: Change = { type: 'skill-remove', path };
    let asked: readonly PlannedFolder[] = [];
    const result = await applyFileChanges([change], async (_p, _s, folders) => {
      asked = folders;
      return true;
    }, home);
    expect(result).toEqual({ ok: true });
    expect(asked[0]?.files).toBe(2);
    expect(existsSync(join(userSkills, 'old-thing'))).toBe(false);

    expect(await undoLast([change])).toEqual({ ok: true });
    expect(readFileSync(path, 'utf8')).toContain('name: old-thing');
    expect(readFileSync(join(userSkills, 'old-thing', 'scripts', 'run.sh'), 'utf8')).toBe('echo hi\n');
  });

  it('undo refuses when a folder of that name was made since', async () => {
    const path = skill(userSkills, 'old-thing');
    const change: Change = { type: 'skill-remove', path };
    await applyFileChanges([change], yes, home);
    skill(userSkills, 'old-thing', 'new one\n');
    const undone = await undoLast([change]);
    expect(undone.ok).toBe(false);
    expect(undone.error).toContain('again');
    expect(readFileSync(path, 'utf8')).toBe('new one\n');
  });

  it('refuses a folder that is a link, or not there', async () => {
    const target = join(scratch, 'real-skill');
    skill(scratch, 'real-skill');
    symlinkSync(target, join(userSkills, 'linked'));
    const linked = await applyFileChanges([{ type: 'skill-remove', path: join(userSkills, 'linked', 'SKILL.md') }], yes, home);
    expect(linked.error).toContain('is a link to a skill other agents can read too');
    expect(existsSync(join(target, 'SKILL.md'))).toBe(true);
    const gone = await applyFileChanges([{ type: 'skill-remove', path: join(userSkills, 'none', 'SKILL.md') }], yes, home);
    expect(gone).toMatchObject({ ok: false, stale: true });
  });
});

describe('moving a skill', () => {
  it('moves the whole folder into a project, and undo moves it back', async () => {
    const path = skill(userSkills, 'deploy');
    const to = join(repoSkills, 'deploy', 'SKILL.md');
    const change: Change = { type: 'skill-move', path, to };
    expect(await applyFileChanges([change], yes, home)).toEqual({ ok: true });
    expect(existsSync(join(userSkills, 'deploy'))).toBe(false);
    expect(readFileSync(join(repoSkills, 'deploy', 'scripts', 'run.sh'), 'utf8')).toBe('echo hi\n');

    expect(await undoLast([change])).toEqual({ ok: true });
    expect(existsSync(path)).toBe(true);
    expect(existsSync(join(repoSkills, 'deploy'))).toBe(false);
  });

  it('refuses a place that already has the name, or a new name', async () => {
    const path = skill(userSkills, 'deploy');
    skill(repoSkills, 'deploy');
    const taken = await applyFileChanges([{ type: 'skill-move', path, to: join(repoSkills, 'deploy', 'SKILL.md') }], yes, home);
    expect(taken.error).toContain('already a folder');
    const renamed = await applyFileChanges([{ type: 'skill-move', path, to: join(repoSkills, 'other', 'SKILL.md') }], yes, home);
    expect(renamed.error).toContain('keeps its name');
    expect(existsSync(path)).toBe(true);
  });
});

describe("a skill's SKILL.md", () => {
  it('is edited outside git, with a copy kept for undo', async () => {
    const path = skill(userSkills, 'notes', 'old\n');
    const change: Change = { type: 'file-edit', path, before: 'old\n', after: 'new\n' };
    expect(await applyFileChanges([change], yes, home)).toEqual({ ok: true });
    expect(readFileSync(path, 'utf8')).toBe('new\n');
    expect(await undoLast([change])).toEqual({ ok: true });
    expect(readFileSync(path, 'utf8')).toBe('old\n');
  });

  it("is edited in a project that git does not track it in, but not another file in the skill's folder", async () => {
    const path = skill(repoSkills, 'ship', 'old\n');
    expect(await applyFileChanges([{ type: 'file-edit', path, before: 'old\n', after: 'new\n' }], yes, home)).toEqual({ ok: true });
    const script = join(repoSkills, 'ship', 'scripts', 'run.sh');
    const refused = await applyFileChanges([{ type: 'file-edit', path: script, before: 'echo hi\n', after: 'rm -rf /\n' }], yes, home);
    expect(refused.ok).toBe(false);
    expect(readFileSync(script, 'utf8')).toBe('echo hi\n');
  });
});

// `npx skills` links `.claude/skills/<name>` to `../../.agents/skills/<name>`.
describe('a skill reached through a link', () => {
  function linkedSkill(base: string, name: string, text: string): { link: string; real: string } {
    const real = skill(join(base, '.agents', 'skills'), name, text);
    mkdirSync(join(base, '.claude', 'skills'), { recursive: true });
    symlinkSync(join('..', '..', '.agents', 'skills', name), join(base, '.claude', 'skills', name));
    return { link: join(base, '.claude', 'skills', name, 'SKILL.md'), real };
  }

  it('has its SKILL.md edited at the shared file, and undo puts the old text back', async () => {
    const { link, real } = linkedSkill(home, 'cook', 'old\n');
    const change: Change = { type: 'file-edit', path: real, before: 'old\n', after: 'new\n' };
    expect(await applyFileChanges([change], yes, home)).toEqual({ ok: true });
    expect(readFileSync(link, 'utf8')).toBe('new\n');
    expect(await undoLast([change])).toEqual({ ok: true });
    expect(readFileSync(real, 'utf8')).toBe('old\n');
  });

  it('is edited in a scanned project too', async () => {
    const { real } = linkedSkill(repo, 'ab-testing', 'old\n');
    expect(await applyFileChanges([{ type: 'file-edit', path: real, before: 'old\n', after: 'new\n' }], yes, home)).toEqual({ ok: true });
    expect(readFileSync(real, 'utf8')).toBe('new\n');
  });

  it('refuses an edit named by the link path, which points somewhere else', async () => {
    const { link, real } = linkedSkill(home, 'cook', 'old\n');
    const result = await applyFileChanges([{ type: 'file-edit', path: link, before: 'old\n', after: 'new\n' }], yes, home);
    expect(result.error).toContain('points somewhere else');
    expect(readFileSync(real, 'utf8')).toBe('old\n');
  });

  it('refuses a SKILL.md no skills folder links to', async () => {
    const lone = skill(join(home, '.agents', 'skills'), 'lone', 'old\n');
    const result = await applyFileChanges([{ type: 'file-edit', path: lone, before: 'old\n', after: 'new\n' }], yes, home);
    expect(result.ok).toBe(false);
    expect(readFileSync(lone, 'utf8')).toBe('old\n');
  });

  it('refuses a link that leaves the folder it was found in', async () => {
    const outside = skill(join(scratch, 'elsewhere'), 'far', 'old\n');
    symlinkSync(join(scratch, 'elsewhere', 'far'), join(userSkills, 'far'));
    const result = await applyFileChanges([{ type: 'file-edit', path: outside, before: 'old\n', after: 'new\n' }], yes, home);
    expect(result.ok).toBe(false);
    expect(readFileSync(outside, 'utf8')).toBe('old\n');
  });

  it('is never moved or removed, and the shared folder stays whole', async () => {
    const { link, real } = linkedSkill(home, 'cook', 'old\n');
    const removed = await applyFileChanges([{ type: 'skill-remove', path: link }], yes, home);
    expect(removed.error).toContain('will not move or remove it');
    const moved = await applyFileChanges([{ type: 'skill-move', path: link, to: join(repoSkills, 'cook', 'SKILL.md') }], yes, home);
    expect(moved.error).toContain('will not move or remove it');
    expect(readFileSync(link, 'utf8')).toBe('old\n');
    expect(existsSync(join(home, '.agents', 'skills', 'cook', 'scripts', 'run.sh'))).toBe(true);
    expect(readFileSync(real, 'utf8')).toBe('old\n');
  });
});

describe('the page and the sheet', () => {
  it('reads skill folder changes from the page, and refuses malformed ones', () => {
    const create = { type: 'skill-create', path: '/a/.claude/skills/x/SKILL.md', text: 'x' };
    const remove = { type: 'skill-remove', path: '/a/.claude/skills/x/SKILL.md' };
    const move = { type: 'skill-move', path: '/a/.claude/skills/x/SKILL.md', to: '/b/.claude/skills/x/SKILL.md' };
    expect(asFileChanges([create, remove, move])).toEqual([create, remove, move]);
    expect(asFileChanges([{ type: 'skill-create', path: '/a' }])).toBeNull();
    expect(asFileChanges([{ type: 'skill-move', path: '/a' }])).toBeNull();
    expect(asFileChanges([{ type: 'skill-remove' }])).toBeNull();
  });

  it('says each folder change in plain words, and shows a new SKILL.md whole', async () => {
    const path = skill(userSkills, 'deploy');
    const folders: PlannedFolder[] = [];
    const capture: Confirm = async (_p, _s, planned) => {
      folders.push(...planned);
      return false;
    };
    await applyFileChanges([{ type: 'skill-remove', path }], capture, home);
    await applyFileChanges([{ type: 'skill-move', path, to: join(repoSkills, 'deploy', 'SKILL.md') }], capture, home);
    await applyFileChanges([{ type: 'skill-create', path: join(userSkills, 'new-one', 'SKILL.md'), text: 'line one\n' }], capture, home);
    const [remove, move, create] = folders;

    expect(confirmQuestion([], [], [remove!])).toBe('Remove this skill?');
    expect(confirmQuestion([], [], [move!])).toBe('Move this skill?');
    expect(confirmQuestion([], [], [create!])).toBe('Add this skill?');
    expect(confirmQuestion([], [], [remove!, create!])).toBe('Make these 2 changes?');

    expect(describeWrites([], home, [], [remove!]).detail).toBe(
      "Remove the skill 'deploy' and its folder (2 files)\n    ~/.claude/skills/deploy\n    Harbor keeps the folder so you can undo."
    );
    expect(describeWrites([], home, [], [move!]).detail).toBe(
      `Move the skill 'deploy' with its folder (2 files)\n    from ~/.claude/skills/deploy\n    to ${repoSkills}/deploy`
    );
    const created = describeWrites([], home, [], [create!]).detail;
    expect(created).toContain("Add the skill 'new-one'\n    in ~/.claude/skills/new-one/SKILL.md");
    expect(created).toContain('+line one');
  });
});
