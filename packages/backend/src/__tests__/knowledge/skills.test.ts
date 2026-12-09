/**
 * The Skills screen's read (`GET /skills`) and its one write: a Claude Code
 * skill turned on or off through the item write path, into History, with an
 * undo that puts the setting back.
 */
import type { KnowledgeSnapshot, SkillUse } from '@/knowledge/contract';
import { KnowledgeService } from '@/knowledge/knowledge.service';
import { skillViews, versionOf } from '@/knowledge/skills';

import { fakeHarbor, fixtureSnapshot, scratchHome } from './helpers';

const HOME = '/Users/dev/.claude';
const WEB = '/Users/dev/code/shop-web';

const skill = (
  name: string,
  uses30: number | null,
  extra: Partial<SkillUse> = {}
): SkillUse => ({
  agent: 'claude',
  name,
  source: 'user',
  path: `${HOME}/skills/${name}/SKILL.md`,
  plugin: null,
  repoId: null,
  tokens: 60,
  uses30,
  ...extra,
});

const SKILLS: SkillUse[] = [
  skill('release-notes', 3),
  skill('old-thing', 0),
  skill('web-deploy', 0, {
    source: 'project',
    repoId: 'shop-web',
    path: `${WEB}/.claude/skills/web-deploy/SKILL.md`,
  }),
  skill('suite-skill', 0, {
    source: 'plugin',
    plugin: 'suite@market',
    path: `${HOME}/plugins/cache/market/suite/skills/suite-skill/SKILL.md`,
  }),
  skill('init', null, { source: 'built-in', path: 'built-in:init' }),
];

function snapshot(): KnowledgeSnapshot {
  return { ...fixtureSnapshot('multi'), skills: SKILLS.map((s) => ({ ...s })) };
}

describe('skills', () => {
  let restore: () => void;
  let service: KnowledgeService;

  beforeEach(async () => {
    ({ restore } = scratchHome());
    service = new KnowledgeService(fakeHarbor());
    await service.postSnapshot('user-1', snapshot());
  });
  afterEach(() => restore());

  it('lists every skill with its description from the scan', async () => {
    const skills = await service.skills('user-1');
    expect(skills.map((s) => s.name)).toEqual(SKILLS.map((s) => s.name));
    // The fixture scans release-notes' SKILL.md as "release-notes: write ...".
    expect(skills[0]?.description).toBe(
      'write release notes from the PRs merged since the last tag'
    );
    expect(skills.find((s) => s.name === 'init')?.description).toBeNull();
  });

  it('turns a skill off through the app, records it, and undo turns it on again', async () => {
    const path = `${HOME}/skills/old-thing/SKILL.md`;
    const write = await service.setSkill('user-1', { path, on: false });
    expect(write.historyId).toBeNull();
    expect(write.changes).toEqual([
      {
        type: 'skill-setting',
        path: `${HOME}/settings.json`,
        skill: 'old-thing',
        value: 'off',
        before: null,
      },
    ]);
    // A second change to the same skill waits for the first.
    await expect(
      service.setSkill('user-1', { path, on: false })
    ).rejects.toMatchObject({ statusCode: 409 });

    const { historyId } = await service.editApplied('user-1', write.editId!, {
      ok: true,
    });
    expect(historyId).not.toBeNull();
    const off = await service.skills('user-1');
    expect(off.find((s) => s.name === 'old-thing')?.override).toBe('off');
    const entry = (await service.history('user-1')).find(
      (h) => h.id === historyId
    );
    expect(entry?.summary).toBe('Turned off the skill "old-thing"');

    const undone = await service.undo('user-1', historyId!);
    expect(undone.changes).toEqual([
      {
        type: 'skill-setting',
        path: `${HOME}/settings.json`,
        skill: 'old-thing',
        value: null,
        before: 'off',
      },
    ]);
    const back = await service.skills('user-1');
    expect(back.find((s) => s.name === 'old-thing')?.override).toBeNull();
  });

  it("writes a project skill's setting in that project's own settings file", async () => {
    const write = await service.setSkill('user-1', {
      path: `${WEB}/.claude/skills/web-deploy/SKILL.md`,
      on: false,
    });
    expect(write.changes[0]).toMatchObject({
      path: `${WEB}/.claude/settings.local.json`,
    });
  });

  it('a write the app could not make leaves the skill as it was', async () => {
    const path = `${HOME}/skills/old-thing/SKILL.md`;
    const write = await service.setSkill('user-1', { path, on: false });
    await service.editApplied('user-1', write.editId!, {
      ok: false,
      error: 'said no',
    });
    const skills = await service.skills('user-1');
    expect(
      skills.find((s) => s.name === 'old-thing')?.override
    ).toBeUndefined();
  });

  it('refuses built-in and plugin skills, and a switch already where it is asked to go', async () => {
    await expect(
      service.setSkill('user-1', { path: 'built-in:init', on: false })
    ).rejects.toThrow('built into the agent');
    await expect(
      service.setSkill('user-1', {
        path: `${HOME}/plugins/cache/market/suite/skills/suite-skill/SKILL.md`,
        on: false,
      })
    ).rejects.toThrow('with the plugin');
    await expect(
      service.setSkill('user-1', {
        path: `${HOME}/skills/release-notes/SKILL.md`,
        on: true,
      })
    ).rejects.toThrow('already on');
    await expect(
      service.setSkill('user-1', { path: '/nowhere/SKILL.md', on: false })
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('the skills card turning skills off shows them off', async () => {
    const card = (await service.findings('user-1', undefined, 'open')).find(
      (f) => f.kind === 'cost' && f.short.includes('not used')
    )!;
    const decided = await service.decide('user-1', card.id, 'off');
    expect(decided.changes.map((c) => c.type)).toEqual([
      'skill-setting',
      'skill-setting',
    ]);
    await service.applied('user-1', card.id, { ok: true });
    const skills = await service.skills('user-1');
    expect(
      skills
        .filter((s) => s.override === 'off')
        .map((s) => s.name)
        .sort()
    ).toEqual(['old-thing', 'web-deploy']);
  });

  it('the skills card turns off only the skills picked, and refuses one not on it', async () => {
    const card = (await service.findings('user-1', undefined, 'open')).find(
      (f) => f.kind === 'cost' && f.short.includes('not used')
    )!;
    const deploy = `${WEB}/.claude/skills/web-deploy/SKILL.md`;
    await expect(
      service.decide('user-1', card.id, 'off', ['/nowhere/SKILL.md'])
    ).rejects.toThrow('not in this card');
    const decided = await service.decide('user-1', card.id, 'off', [deploy]);
    expect(decided.changes).toEqual([
      expect.objectContaining({ skill: 'web-deploy', value: 'off' }),
    ]);
    const { historyId } = await service.applied('user-1', card.id, {
      ok: true,
    });
    const skills = await service.skills('user-1');
    expect(
      skills.filter((s) => s.override === 'off').map((s) => s.name)
    ).toEqual(['web-deploy']);
    const entry = (await service.history('user-1')).find(
      (h) => h.id === historyId
    );
    expect(entry?.summary).toMatch(/^Turn them off, 1 of 2 skills: /);
  });
});

describe('a plugin turned on or off from harbor plugins', () => {
  let restore: () => void;
  let service: KnowledgeService;

  beforeEach(async () => {
    ({ restore } = scratchHome());
    service = new KnowledgeService(fakeHarbor());
    await service.postSnapshot('user-1', snapshot());
  });
  afterEach(() => restore());

  const body = {
    path: `${HOME}/settings.json`,
    plugin: 'suite@market',
    value: false,
    before: null,
  };

  it('answers the one setting to write, and its report puts it in History with an undo', async () => {
    const write = await service.setPlugin('user-1', body);
    expect(write.historyId).toBeNull();
    expect(write.changes).toEqual([{ type: 'plugin-setting', ...body }]);
    // A second change to the same plugin waits for the first.
    await expect(service.setPlugin('user-1', body)).rejects.toMatchObject({
      statusCode: 409,
    });

    const { historyId } = await service.editApplied('user-1', write.editId!, {
      ok: true,
    });
    const entry = (await service.history('user-1')).find(
      (h) => h.id === historyId
    );
    expect(entry?.summary).toBe('Turned off the plugin "suite"');
    expect(entry?.undo).toEqual([
      { type: 'plugin-setting', ...body, value: null, before: false },
    ]);
  });

  it('refuses a setting that is already so', async () => {
    await expect(
      service.setPlugin('user-1', { ...body, value: null })
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('a skill copied into several places', () => {
  it('carries a version, the same for the same SKILL.md text and different otherwise', () => {
    const at = (repo: string): string =>
      `/code/${repo}/.claude/skills/apple-design/SKILL.md`;
    const row = (repo: string): SkillUse => ({
      agent: 'claude',
      name: 'apple-design',
      source: 'project',
      path: at(repo),
      plugin: null,
      repoId: repo,
      tokens: 40,
      uses30: 0,
    });
    const one = '---\nname: apple-design\n---\nOne.\n';
    const views = skillViews({
      ...fixtureSnapshot('multi'),
      skills: [row('a'), row('b'), row('c')],
      skillFiles: [
        { path: at('a'), text: one },
        { path: at('b'), text: one },
        { path: at('c'), text: '---\nname: apple-design\n---\nTwo.\n' },
      ],
    });
    expect(views[0]?.version).toBe(versionOf(one));
    expect(views[1]?.version).toBe(views[0]?.version);
    expect(views[2]?.version).not.toBe(views[0]?.version);
  });
});
