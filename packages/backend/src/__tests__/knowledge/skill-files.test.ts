/**
 * Managing a skill from the Skills screen: open its SKILL.md, edit it, add a
 * new skill, remove one and move one between Everywhere and a project. Every
 * write goes to the desktop app with an edit id, lands in History once the
 * app reports it, and its undo is the change that takes it back.
 */
import type { Server } from 'node:http';

import express from 'express';
import request from 'supertest';

import type { KnowledgeSnapshot, SkillUse } from '@/knowledge/contract';
import { KnowledgeService } from '@/knowledge/knowledge.service';
import { frontmatterOf, skillText } from '@/knowledge/skills';
import { createKnowledgeRouter } from '@/routes/knowledge.routes';

import { fakeHarbor, fixtureSnapshot, scratchHome } from './helpers';

const HOME = '/Users/dev';
const WEB = '/Users/dev/code/shop-web';
const NOTES = `${HOME}/.claude/skills/release-notes/SKILL.md`;
const NOTES_TEXT =
  '---\nname: release-notes\ndescription: write release notes from the PRs merged since the last tag\n---\n\nRead the merged PRs.\n';
const PLUGIN = `${HOME}/.claude/plugins/cache/market/suite/skills/suite-skill/SKILL.md`;

const skill = (name: string, extra: Partial<SkillUse> = {}): SkillUse => ({
  agent: 'claude',
  name,
  source: 'user',
  path: `${HOME}/.claude/skills/${name}/SKILL.md`,
  plugin: null,
  repoId: null,
  tokens: 60,
  uses30: 2,
  ...extra,
});

function snapshot(): KnowledgeSnapshot {
  return {
    ...fixtureSnapshot('multi'),
    skills: [
      skill('release-notes'),
      skill('web-deploy', {
        source: 'project',
        repoId: 'shop-web',
        path: `${WEB}/.claude/skills/web-deploy/SKILL.md`,
      }),
      skill('suite-skill', {
        source: 'plugin',
        plugin: 'suite@market',
        path: PLUGIN,
      }),
      skill('init', { source: 'built-in', path: 'built-in:init' }),
      skill('codex-thing', {
        agent: 'codex',
        path: `${HOME}/.codex/skills/codex-thing/SKILL.md`,
      }),
    ],
    skillFiles: [
      { path: NOTES, text: NOTES_TEXT },
      { path: PLUGIN, text: '---\nname: suite-skill\n---\nPlugin text.\n' },
    ],
  };
}

describe('skill files', () => {
  let restore: () => void;
  let service: KnowledgeService;

  beforeEach(async () => {
    ({ restore } = scratchHome());
    service = new KnowledgeService(fakeHarbor());
    await service.postSnapshot('user-1', snapshot());
  });
  afterEach(() => restore());

  const viewOf = async (name: string) =>
    (await service.skills('user-1')).find((s) => s.name === name);

  it('says which skills Harbor can change, and why not for the rest', async () => {
    expect((await viewOf('release-notes'))?.readOnly).toBeNull();
    expect((await viewOf('web-deploy'))?.readOnly).toBeNull();
    expect((await viewOf('suite-skill'))?.readOnly).toContain('plugin');
    expect((await viewOf('init'))?.readOnly).toContain('built into');
    expect((await viewOf('codex-thing'))?.readOnly).toContain(
      'Claude Code skills only'
    );
  });

  it("opens a skill's whole SKILL.md, and a plugin's too", async () => {
    expect(await service.skillFile('user-1', NOTES)).toEqual({
      path: NOTES,
      text: NOTES_TEXT,
    });
    expect((await service.skillFile('user-1', PLUGIN)).text).toContain(
      'Plugin text.'
    );
    await expect(
      service.skillFile('user-1', `${HOME}/.claude/skills/none/SKILL.md`)
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('edits a SKILL.md through the app, into History, and undo puts the old text back', async () => {
    const after = NOTES_TEXT.replace(
      'write release notes from the PRs merged since the last tag',
      'write the release notes'
    );
    const write = await service.editSkill('user-1', {
      path: NOTES,
      text: after,
    });
    expect(write.historyId).toBeNull();
    expect(write.changes).toEqual([
      { type: 'file-edit', path: NOTES, before: NOTES_TEXT, after },
    ]);
    // A second change to the same skill waits for the first.
    await expect(
      service.removeSkill('user-1', { path: NOTES })
    ).rejects.toMatchObject({ statusCode: 409 });

    const { historyId } = await service.editApplied('user-1', write.editId!, {
      ok: true,
    });
    expect((await service.skillFile('user-1', NOTES)).text).toBe(after);
    expect((await viewOf('release-notes'))?.description).toBe(
      'write the release notes'
    );
    const entry = (await service.history('user-1')).find(
      (h) => h.id === historyId
    );
    expect(entry?.summary).toBe('Edited the skill "release-notes"');

    const undone = await service.undo('user-1', historyId!);
    expect(undone.changes).toEqual([
      { type: 'file-edit', path: NOTES, before: after, after: NOTES_TEXT },
    ]);
    expect((await service.skillFile('user-1', NOTES)).text).toBe(NOTES_TEXT);
  });

  it('refuses an edit with no change, of a read-only skill, or with no text from the scan', async () => {
    await expect(
      service.editSkill('user-1', { path: NOTES, text: NOTES_TEXT })
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      service.editSkill('user-1', { path: PLUGIN, text: 'new' })
    ).rejects.toThrow('plugin');
    await expect(
      service.editSkill('user-1', {
        path: `${WEB}/.claude/skills/web-deploy/SKILL.md`,
        text: 'new',
      })
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it('adds a skill everywhere, and undo takes its folder away', async () => {
    const write = await service.createSkill('user-1', {
      name: 'triage',
      description: 'Sort new issues: label them and find an owner',
      body: 'Read each new issue.',
      repoId: null,
    });
    const path = `${HOME}/.claude/skills/triage/SKILL.md`;
    expect(write.changes).toEqual([
      {
        type: 'skill-create',
        path,
        text: "---\nname: triage\ndescription: 'Sort new issues: label them and find an owner'\n---\n\nRead each new issue.\n",
      },
    ]);
    const { historyId } = await service.editApplied('user-1', write.editId!, {
      ok: true,
    });
    const made = await viewOf('triage');
    expect(made).toMatchObject({
      source: 'user',
      path,
      repoId: null,
      readOnly: null,
      description: 'Sort new issues: label them and find an owner',
    });
    const entry = (await service.history('user-1')).find(
      (h) => h.id === historyId
    );
    expect(entry?.summary).toBe('Added the skill "triage" everywhere');
    expect(entry?.undo).toEqual([{ type: 'skill-remove', path }]);

    await service.undo('user-1', historyId!);
    expect(await viewOf('triage')).toBeUndefined();
  });

  it('adds a skill in a project, and refuses a name already there', async () => {
    const write = await service.createSkill('user-1', {
      name: 'ship',
      description: 'Ship it',
      body: '',
      repoId: 'shop-web',
    });
    expect(write.changes[0]).toMatchObject({
      type: 'skill-create',
      path: `${WEB}/.claude/skills/ship/SKILL.md`,
      text: '---\nname: ship\ndescription: Ship it\n---\n',
    });
    await expect(
      service.createSkill('user-1', {
        name: 'web-deploy',
        description: 'Again',
        body: '',
        repoId: 'shop-web',
      })
    ).rejects.toThrow('already a skill called "web-deploy" in shop-web');
    await expect(
      service.createSkill('user-1', {
        name: 'x',
        description: 'y',
        body: '',
        repoId: 'no-such-project',
      })
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it('removes a skill folder, and its undo brings the SKILL.md back', async () => {
    const write = await service.removeSkill('user-1', { path: NOTES });
    expect(write.changes).toEqual([{ type: 'skill-remove', path: NOTES }]);
    const { historyId } = await service.editApplied('user-1', write.editId!, {
      ok: true,
    });
    expect(await viewOf('release-notes')).toBeUndefined();
    const entry = (await service.history('user-1')).find(
      (h) => h.id === historyId
    );
    expect(entry?.summary).toBe('Removed the skill "release-notes"');
    expect(entry?.undo).toEqual([
      { type: 'skill-create', path: NOTES, text: NOTES_TEXT },
    ]);

    await service.undo('user-1', historyId!);
    expect((await viewOf('release-notes'))?.path).toBe(NOTES);
    expect((await service.skillFile('user-1', NOTES)).text).toBe(NOTES_TEXT);
  });

  it('a remove the app could not make leaves the skill where it was', async () => {
    const write = await service.removeSkill('user-1', { path: NOTES });
    await service.editApplied('user-1', write.editId!, {
      ok: false,
      error: 'Nothing was changed: you chose Cancel.',
    });
    expect((await viewOf('release-notes'))?.path).toBe(NOTES);
    expect(await service.history('user-1')).toEqual([]);
  });

  it('moves a skill into a project and back, with undo', async () => {
    const write = await service.moveSkill('user-1', {
      path: NOTES,
      repoId: 'shop-web',
    });
    const to = `${WEB}/.claude/skills/release-notes/SKILL.md`;
    expect(write.changes).toEqual([{ type: 'skill-move', path: NOTES, to }]);
    const { historyId } = await service.editApplied('user-1', write.editId!, {
      ok: true,
    });
    expect(await viewOf('release-notes')).toMatchObject({
      path: to,
      source: 'project',
      repoId: 'shop-web',
    });
    expect((await service.skillFile('user-1', to)).text).toBe(NOTES_TEXT);
    const entry = (await service.history('user-1')).find(
      (h) => h.id === historyId
    );
    expect(entry?.summary).toBe('Moved the skill "release-notes" to shop-web');

    const undone = await service.undo('user-1', historyId!);
    expect(undone.changes).toEqual([
      { type: 'skill-move', path: to, to: NOTES },
    ]);
    expect(await viewOf('release-notes')).toMatchObject({
      path: NOTES,
      source: 'user',
      repoId: null,
    });
  });

  it('refuses a move to where the skill already is, and of a read-only skill', async () => {
    await expect(
      service.moveSkill('user-1', { path: NOTES, repoId: null })
    ).rejects.toThrow('already everywhere');
    await expect(
      service.moveSkill('user-1', { path: PLUGIN, repoId: null })
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      service.removeSkill('user-1', { path: 'built-in:init' })
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      service.removeSkill('user-1', { path: '/nowhere/SKILL.md' })
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});

// `npx skills` links `.claude/skills/<name>` to `.agents/skills/<name>`; the scan
// gives such a row the SKILL.md's real path.
describe('a skill reached through a link', () => {
  const COOK = `${HOME}/.claude/skills/cook/SKILL.md`;
  const COOK_REAL = `${HOME}/.agents/skills/cook/SKILL.md`;
  const COOK_TEXT = '---\nname: cook\ndescription: Cook the build\n---\nBody\n';
  const CODEX_COOK = `${HOME}/.codex/skills/cook/SKILL.md`;
  const FOLDED = `${HOME}/.claude/plugins/cache/market/suite/skills/folded/SKILL.md`;
  let restore: () => void;
  let service: KnowledgeService;

  beforeEach(async () => {
    ({ restore } = scratchHome());
    service = new KnowledgeService(fakeHarbor());
    const base = snapshot();
    await service.postSnapshot('user-1', {
      ...base,
      // The scan made no item for any of these: the description comes from the SKILL.md.
      skills: [
        ...(base.skills ?? []),
        skill('cook', { path: COOK, realPath: COOK_REAL }),
        skill('cook', {
          agent: 'codex',
          path: CODEX_COOK,
          realPath: COOK_REAL,
        }),
        skill('suite:folded', {
          source: 'plugin',
          plugin: 'suite@market',
          path: FOLDED,
        }),
      ],
      skillFiles: [
        ...(base.skillFiles ?? []),
        { path: COOK, text: COOK_TEXT },
        { path: CODEX_COOK, text: COOK_TEXT },
        {
          path: FOLDED,
          text: '---\nname: folded\ndescription: >\n  Fold this\n  into one line\n---\n',
        },
      ],
    });
  });
  afterEach(() => restore());

  const viewOf = async (agent: string, path: string) =>
    (await service.skills('user-1')).find(
      (s) => s.agent === agent && s.path === path
    );

  it('has the description from its SKILL.md when the scan made no item for it, a plugin skill too', async () => {
    expect((await viewOf('claude', COOK))?.description).toBe('Cook the build');
    expect((await viewOf('claude', FOLDED))?.description).toBe(
      'Fold this into one line'
    );
    // A file with no description in its frontmatter has none.
    expect((await viewOf('claude', PLUGIN))?.description).toBeNull();
  });

  it('can be edited, at the shared file, but not moved or removed', async () => {
    const view = await viewOf('claude', COOK);
    expect(view?.readOnly).toBeNull();
    expect(view?.folderLocked).toContain(
      `a link to ${HOME}/.agents/skills/cook`
    );
    expect((await viewOf('claude', NOTES))?.folderLocked).toBeNull();
    expect((await viewOf('claude', PLUGIN))?.folderLocked).toContain('plugin');
    await expect(
      service.removeSkill('user-1', { path: COOK })
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      service.moveSkill('user-1', { path: COOK, repoId: 'shop-web' })
    ).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it('edits the shared file, and every row that reads it shows the new text, with undo', async () => {
    const after = COOK_TEXT.replace('Cook the build', 'Cook it');
    const write = await service.editSkill('user-1', {
      path: COOK,
      text: after,
    });
    expect(write.changes).toEqual([
      { type: 'file-edit', path: COOK_REAL, before: COOK_TEXT, after },
    ]);
    const { historyId } = await service.editApplied('user-1', write.editId!, {
      ok: true,
    });
    expect((await service.skillFile('user-1', COOK)).text).toBe(after);
    expect((await service.skillFile('user-1', CODEX_COOK)).text).toBe(after);
    expect((await viewOf('claude', COOK))?.description).toBe('Cook it');
    // No Claude row was made for the shared file itself.
    expect(
      (await service.skills('user-1')).filter((s) => s.path === COOK_REAL)
    ).toEqual([]);

    const undone = await service.undo('user-1', historyId!);
    expect(undone.changes).toEqual([
      { type: 'file-edit', path: COOK_REAL, before: after, after: COOK_TEXT },
    ]);
    expect((await service.skillFile('user-1', COOK)).text).toBe(COOK_TEXT);
  });
});

describe('skill text', () => {
  it('writes frontmatter the scanner reads back', () => {
    for (const description of [
      'Plain words',
      'Has: a colon',
      '"quoted" start',
      'ends with a colon:',
      'a # hash',
    ]) {
      const text = skillText('a-skill', description, 'Body');
      expect(frontmatterOf(text)).toEqual({ name: 'a-skill', description });
    }
  });
});

describe('skill routes', () => {
  let restore: () => void;
  // Its own server on 127.0.0.1: supertest's own listener on "::" can be answered
  // by another process holding 127.0.0.1 on the same port under load.
  let app: Server;

  beforeEach(async () => {
    ({ restore } = scratchHome());
    const service = new KnowledgeService(fakeHarbor());
    await service.postSnapshot('user-1', snapshot());
    const routes = express();
    routes.use(express.json());
    routes.use((req, _res, next) => {
      (req as unknown as { user: { id: string } }).user = { id: 'user-1' };
      next();
    });
    routes.use(createKnowledgeRouter(service));
    app = await new Promise<Server>((ready) => {
      const server = routes.listen(0, '127.0.0.1', () => ready(server));
    });
  });
  afterEach(async () => {
    await new Promise<void>((done) => app.close(() => done()));
    restore();
  });

  it('answers each skill route', async () => {
    const file = await request(app).get('/skills/file').query({ path: NOTES });
    expect(file.status).toBe(200);
    expect(file.body).toEqual({ path: NOTES, text: NOTES_TEXT });

    const edit = await request(app)
      .patch('/skills/file')
      .send({ path: NOTES, text: 'new text' });
    expect(edit.status).toBe(200);
    expect(edit.body.changes[0].type).toBe('file-edit');

    const created = await request(app).post('/skills').send({
      name: 'triage',
      description: 'Sort issues',
      body: '',
      repoId: null,
    });
    expect(created.status).toBe(200);
    expect(created.body.changes[0].type).toBe('skill-create');

    const moved = await request(app)
      .post('/skills/move')
      .send({
        path: `${WEB}/.claude/skills/web-deploy/SKILL.md`,
        repoId: null,
      });
    expect(moved.status).toBe(200);
    expect(moved.body.changes[0].type).toBe('skill-move');
  });

  it('refuses a bad name and a missing path before the service runs', async () => {
    const bad = await request(app).post('/skills').send({
      name: 'Not A Name',
      description: 'x',
      body: '',
      repoId: null,
    });
    expect(bad.status).toBe(400);
    const none = await request(app).post('/skills/remove').send({});
    expect(none.status).toBe(400);
  });
});
