/**
 * `POST /items/relocate`: giving a rule to one agent or to every agent, and
 * moving rules, decided on the server so the app and the CLI write the same
 * thing. A file the agent reads first, else the file it would read, made
 * (never a copy kept in Harbor); a rule written twice lands once; a
 * folder's rule asks before it reaches the whole project; and the whole
 * move is one History entry.
 */
import type {
  AgentId,
  KnowledgeItem,
  KnowledgeSnapshot,
} from '@/knowledge/contract';
import { KnowledgeService } from '@/knowledge/knowledge.service';
import { type GiveWhere, planRelocate } from '@/knowledge/relocate';
import { fileItemId } from '@/knowledge/writes';

import { fakeHarbor, fixtureSnapshot, scratchHome } from './helpers';

const ROOT = '/Users/dev/code/docs';
const CLAUDE = `${ROOT}/CLAUDE.md`;
const AGENTS = `${ROOT}/AGENTS.md`;
const GEMINI = `${ROOT}/GEMINI.md`;
const NESTED = `${ROOT}/api/AGENTS.md`;
const NOTE = '/Users/dev/.claude/projects/-Users-dev-code-docs/memory/a.md';
const HOME_CLAUDE = '/Users/dev/.claude/CLAUDE.md';
const HOME_CODEX = '/Users/dev/.codex/AGENTS.md';
const HOME_GEMINI = '/Users/dev/.gemini/GEMINI.md';
const HOME_OPENCODE = '/Users/dev/.config/opencode/AGENTS.md';
const ALL: AgentId[] = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'gemini',
  'opencode',
];

const FILES: Record<string, string> = {
  [CLAUDE]: '# Docs\n- Use pnpm.\n- Write tests first.\n',
  [AGENTS]: '# Docs\n- Keep PRs small.\n- Use pnpm.\n',
  [NESTED]: '# API\n- Return JSON errors.\n',
  [NOTE]: 'Flaky checkout test\n',
};

const rule = (
  path: string,
  text: string,
  line: number,
  loadedBy: KnowledgeItem['loadedBy'],
  kind: KnowledgeItem['source']['kind'] = path.endsWith('CLAUDE.md')
    ? 'claude-md'
    : 'agents-md'
): KnowledgeItem => ({
  id: fileItemId(path, text),
  text,
  source: { kind, path, line },
  repoId: 'docs',
  loadedBy,
  heading: null,
  writtenAt: null,
});

const ITEMS = {
  pnpmClaude: rule(CLAUDE, 'Use pnpm.', 2, ['claude']),
  tests: rule(CLAUDE, 'Write tests first.', 3, ['claude']),
  small: rule(AGENTS, 'Keep PRs small.', 2, ['codex', 'cursor']),
  pnpmAgents: rule(AGENTS, 'Use pnpm.', 3, ['codex', 'cursor']),
  json: rule(NESTED, 'Return JSON errors.', 2, ['codex', 'cursor']),
  note: rule(NOTE, 'Flaky checkout test', 1, ['claude'], 'claude-memory'),
};

function snapshot(): KnowledgeSnapshot {
  const base = fixtureSnapshot('multi');
  return {
    ...base,
    items: [
      ...base.items.filter((i) => i.repoId !== 'docs'),
      ...Object.values(ITEMS),
    ],
    files: [
      ...(base.files ?? []).filter((f) => !f.path.startsWith(ROOT)),
      ...Object.entries(FILES).map(([path, text]) => ({ path, text })),
    ],
  };
}

/** Every agent on this Mac, with the file each reads in docs and in every project. */
function where(): GiveWhere {
  const inDocs = (agent: AgentId): string =>
    agent === 'claude' ? CLAUDE : agent === 'gemini' ? GEMINI : AGENTS;
  return {
    agents: ALL,
    repos: snapshot().repos,
    giveFiles: [
      ...ALL.map((agent) => ({ agent, repoId: 'docs', path: inDocs(agent) })),
      { agent: 'claude', repoId: null, path: HOME_CLAUDE },
      { agent: 'codex', repoId: null, path: HOME_CODEX },
      { agent: 'gemini', repoId: null, path: HOME_GEMINI },
      { agent: 'opencode', repoId: null, path: HOME_OPENCODE },
    ],
  };
}

/** A rule in the global CLAUDE.md: Claude Code reads it in every project. */
const everywhere: KnowledgeItem = {
  ...rule(HOME_CLAUDE, 'Answer in English.', 1, ['claude'], 'global-claude-md'),
  repoId: null,
};

describe('planRelocate: what giving and moving write', () => {
  const items = snapshot().items;

  it('gives a rule to an agent through a whole-project file it reads, not a folder one', () => {
    const plan = planRelocate(items, [ITEMS.tests.id], {
      kind: 'agent',
      agent: 'codex',
    });
    expect(plan.ops).toEqual([
      {
        kind: 'create',
        text: 'Write tests first.',
        to: { kind: 'file', path: AGENTS },
      },
    ]);
    expect(plan.placed).toEqual([{ kind: 'file', path: AGENTS }]);
    expect(plan.widen).toBeNull();
    expect(plan.summary).toBe(
      'Gave "Write tests first." to Codex: added to AGENTS.md'
    );
  });

  // Decided 2026-12-08: giving a rule to an agent means writing it into a
  // rules file that agent reads, made (for example AGENTS.md) when missing.
  it('makes the file an agent reads when it reads none in the project, and keeps the line', () => {
    const plan = planRelocate(
      items,
      [ITEMS.tests.id],
      { kind: 'agent', agent: 'gemini' },
      [],
      where()
    );
    expect(plan.ops).toEqual([
      {
        kind: 'create',
        text: 'Write tests first.',
        to: { kind: 'file', path: GEMINI },
      },
    ]);
    expect(plan.placed).toEqual([{ kind: 'file', path: GEMINI }]);
    expect(plan.summary).toBe(
      'Gave "Write tests first." to Gemini CLI: added to GEMINI.md'
    );
    expect(plan.ops.some((op) => op.kind !== 'create')).toBe(false);
  });

  it('never keeps a copy in Harbor for an agent with no file to write', () => {
    // No `giveFiles` and no project to make one in: nowhere to write.
    expect(() =>
      planRelocate(
        [...items, everywhere],
        [everywhere.id],
        { kind: 'agent', agent: 'cursor' },
        [],
        where()
      )
    ).toThrow(
      'Cursor keeps no rules file for every project, so Harbor has nowhere to write "Answer in English." for it. Give it in a project instead.'
    );
  });

  it("gives a rule for every project to Codex in Codex's own AGENTS.md", () => {
    const plan = planRelocate(
      [...items, everywhere],
      [everywhere.id],
      { kind: 'agent', agent: 'codex' },
      [],
      where()
    );
    expect(plan.ops).toEqual([
      {
        kind: 'create',
        text: 'Answer in English.',
        to: { kind: 'file', path: HOME_CODEX },
      },
    ]);
  });

  describe('Give to every agent (every-agent)', () => {
    it('keeps the rule in its file and writes it into one file per agent that misses it', () => {
      const plan = planRelocate(
        items,
        [ITEMS.tests.id],
        { kind: 'every-agent' },
        [],
        where()
      );
      // AGENTS.md reaches Codex, Cursor, Copilot and OpenCode at once.
      expect(plan.ops).toEqual([
        {
          kind: 'create',
          text: 'Write tests first.',
          to: { kind: 'file', path: AGENTS },
        },
        {
          kind: 'create',
          text: 'Write tests first.',
          to: { kind: 'file', path: GEMINI },
        },
      ]);
      expect(plan.placed).toEqual([
        { kind: 'file', path: AGENTS },
        { kind: 'file', path: GEMINI },
      ]);
      expect(plan.summary).toBe(
        'Gave "Write tests first." to every agent: added to AGENTS.md and GEMINI.md'
      );
    });

    it('a rule written in two files keeps both lines and goes only where it is missing', () => {
      const plan = planRelocate(
        items,
        [ITEMS.pnpmClaude.id, ITEMS.pnpmAgents.id],
        { kind: 'every-agent' },
        [],
        where()
      );
      expect(plan.ops).toEqual([
        {
          kind: 'create',
          text: 'Use pnpm.',
          to: { kind: 'file', path: GEMINI },
        },
      ]);
    });

    it('writes one file once when no scan says who reads it', () => {
      // An older CLI sends no `giveFiles`: Copilot's AGENTS.md is the one
      // Codex already gets the line in.
      const plan = planRelocate(
        items,
        [ITEMS.tests.id],
        { kind: 'every-agent' },
        [],
        {
          agents: ['claude', 'codex', 'cursor', 'copilot'],
          repos: snapshot().repos,
        }
      );
      expect(plan.ops).toEqual([
        {
          kind: 'create',
          text: 'Write tests first.',
          to: { kind: 'file', path: AGENTS },
        },
      ]);
    });

    it('refuses a rule every agent already reads', () => {
      const copy: KnowledgeItem = {
        ...ITEMS.tests,
        id: 'harbor-tests',
        source: { kind: 'harbor', path: 'harbor:rule-1', line: null },
        loadedBy: ['claude', 'codex', 'cursor'],
      };
      expect(() =>
        planRelocate([...items, copy], [ITEMS.tests.id], {
          kind: 'every-agent',
        })
      ).toThrow('Every agent already reads that rule.');
    });

    it('still asks before a folder rule reaches the whole project, and gives it to its own agents there too', () => {
      const plan = planRelocate(
        items,
        [ITEMS.json.id],
        { kind: 'every-agent' },
        [],
        where()
      );
      expect(plan.widen?.folders).toEqual(['api']);
      expect(plan.ops.map((op) => op.kind === 'create' && op.to)).toEqual([
        { kind: 'file', path: CLAUDE },
        { kind: 'file', path: AGENTS },
        { kind: 'file', path: GEMINI },
      ]);
    });

    it('copies what a note says into the files and leaves the note', () => {
      expect(
        planRelocate(
          items,
          [ITEMS.note.id],
          { kind: 'every-agent' },
          [],
          where()
        ).ops
      ).toEqual([
        {
          kind: 'create',
          text: 'Flaky checkout test',
          to: { kind: 'file', path: AGENTS },
        },
        {
          kind: 'create',
          text: 'Flaky checkout test',
          to: { kind: 'file', path: GEMINI },
        },
      ]);
    });

    it('says which agents keep no rules file for every project', () => {
      const plan = planRelocate(
        [...items, everywhere],
        [everywhere.id],
        { kind: 'every-agent' },
        [],
        where()
      );
      expect(plan.ops.map((op) => op.kind === 'create' && op.to)).toEqual([
        { kind: 'file', path: HOME_CODEX },
        { kind: 'file', path: HOME_GEMINI },
        { kind: 'file', path: HOME_OPENCODE },
      ]);
      expect(plan.summary).toBe(
        'Gave "Answer in English." to every agent: added to AGENTS.md and GEMINI.md. Cursor and Copilot keep no rules file for every project'
      );
    });
  });
  it('a rule written twice moves one copy and removes the other', () => {
    const plan = planRelocate(items, [ITEMS.pnpmAgents.id], {
      kind: 'own-project',
    });
    expect(plan.ops).toEqual([
      {
        kind: 'move',
        item: ITEMS.pnpmClaude,
        to: { kind: 'harbor', repoId: 'docs' },
      },
      { kind: 'delete', item: ITEMS.pnpmAgents },
    ]);
    expect(plan.summary).toBe('Gave "Use pnpm." to every agent');
  });

  it('a copy already where it is going stays; the others go', () => {
    const plan = planRelocate(items, [ITEMS.pnpmClaude.id], {
      kind: 'file',
      path: CLAUDE,
    });
    expect(plan.ops).toEqual([{ kind: 'delete', item: ITEMS.pnpmAgents }]);
  });

  it('two ids of one rule are one rule', () => {
    const plan = planRelocate(
      items,
      [ITEMS.pnpmClaude.id, ITEMS.pnpmAgents.id],
      { kind: 'own-project' }
    );
    expect(plan.ops.filter((op) => op.kind === 'move')).toHaveLength(1);
  });

  it('gives picks from two projects to every agent, each in its own project', () => {
    const other: KnowledgeItem = {
      ...rule('/Users/dev/code/shop-api/CLAUDE.md', 'Log as JSON.', 2, [
        'claude',
      ]),
      repoId: 'shop-api',
    };
    const plan = planRelocate([...items, other], [ITEMS.tests.id, other.id], {
      kind: 'own-project',
    });
    expect(plan.placed).toEqual([
      { kind: 'harbor', repoId: 'docs' },
      { kind: 'harbor', repoId: 'shop-api' },
    ]);
    expect(plan.summary).toBe('Gave 2 rules to every agent');
  });

  it('asks before a folder rule reaches the whole project', () => {
    const plan = planRelocate(items, [ITEMS.json.id], { kind: 'own-project' });
    expect(plan.widen).toEqual({
      folders: ['api'],
      message:
        'This rule was only for api. Every agent will now read it for the whole project.',
    });
  });

  it('refuses an agent that already reads every rule picked', () => {
    expect(() =>
      planRelocate(items, [ITEMS.pnpmClaude.id], {
        kind: 'agent',
        agent: 'codex',
      })
    ).toThrow('Codex already reads that rule.');
  });

  it('moves no note an agent wrote itself, but copies one into a file an agent reads', () => {
    // "Move to Learnings": a copy in Harbor for its project; the note stays.
    expect(
      planRelocate(items, [ITEMS.note.id], { kind: 'own-project' }).ops
    ).toEqual([
      {
        kind: 'create',
        text: 'Flaky checkout test',
        to: { kind: 'harbor', repoId: 'docs' },
      },
    ]);
    expect(() =>
      planRelocate(items, [ITEMS.note.id], { kind: 'harbor', repoId: null })
    ).toThrow(/a note an agent wrote itself/);
    expect(
      planRelocate(items, [ITEMS.note.id], { kind: 'agent', agent: 'codex' })
        .ops
    ).toEqual([
      {
        kind: 'create',
        text: 'Flaky checkout test',
        to: { kind: 'file', path: AGENTS },
      },
    ]);
    // No file Gemini CLI reads here yet: Harbor makes its GEMINI.md.
    expect(
      planRelocate(
        items,
        [ITEMS.note.id],
        { kind: 'agent', agent: 'gemini' },
        [],
        where()
      ).ops
    ).toEqual([
      {
        kind: 'create',
        text: 'Flaky checkout test',
        to: { kind: 'file', path: GEMINI },
      },
    ]);
  });
  it('gives a note no second copy once Harbor keeps its words', () => {
    const kept: KnowledgeItem = {
      ...ITEMS.note,
      id: 'harbor-copy',
      text: 'Flaky  checkout test',
      source: { kind: 'harbor', path: 'harbor:r1', line: null },
      loadedBy: [],
    };
    const withCopy = [...items, kept];
    expect(() =>
      planRelocate(withCopy, [ITEMS.note.id], { kind: 'own-project' })
    ).toThrow(/already there/);
    expect(() =>
      planRelocate(withCopy, [ITEMS.note.id], {
        kind: 'agent',
        agent: 'copilot',
      })
    ).toThrow(/already reads/);
  });

  it('refuses a move to where the rule already is', () => {
    expect(() =>
      planRelocate(items, [ITEMS.small.id], { kind: 'file', path: AGENTS })
    ).toThrow('That rule is already there.');
  });

  // E2E proof, 2026-12-07: "Make this a rule for every agent" on a note whose
  // title is its `description:` gave every agent "When deploys go out".
  it('gives what a note says, not its title, and knows a copy made from its title', () => {
    const path =
      '/Users/dev/.claude/projects/-Users-dev-code-docs/memory/deploys.md';
    const note = rule(
      path,
      'When deploys go out',
      1,
      ['claude'],
      'claude-memory'
    );
    const files = [
      {
        path,
        text: '---\nname: deploys\ndescription: When deploys go out\n---\n\n# Deploys\n\nDeploys go out on Tuesdays,\nafter the standup.\n',
      },
    ];
    const withNote = [...items, note];
    const said = 'Deploys go out on Tuesdays, after the standup.';
    expect(
      planRelocate(withNote, [note.id], { kind: 'own-project' }, files).ops
    ).toEqual([
      { kind: 'create', text: said, to: { kind: 'harbor', repoId: 'docs' } },
    ]);
    expect(
      planRelocate(
        withNote,
        [note.id],
        { kind: 'agent', agent: 'codex' },
        files
      ).ops
    ).toEqual([
      { kind: 'create', text: said, to: { kind: 'file', path: AGENTS } },
    ]);
    const oldCopy: KnowledgeItem = {
      ...note,
      id: 'harbor-old',
      source: { kind: 'harbor', path: 'harbor:r2', line: null },
      loadedBy: [],
    };
    expect(() =>
      planRelocate(
        [...withNote, oldCopy],
        [note.id],
        { kind: 'own-project' },
        files
      )
    ).toThrow(/already there/);
  });
});

describe('KnowledgeService.relocateItems', () => {
  let home: ReturnType<typeof scratchHome>;

  beforeEach(() => {
    home = scratchHome();
  });

  afterEach(() => {
    home.restore();
  });

  const scanned = async (): Promise<{
    service: KnowledgeService;
    harbor: ReturnType<typeof fakeHarbor>;
  }> => {
    const harbor = fakeHarbor();
    const service = new KnowledgeService(harbor);
    await service.postSnapshot('user-1', snapshot());
    return { service, harbor };
  };

  it('gives a rule to every agent as one History entry', async () => {
    const { service, harbor } = await scanned();
    const answer = await service.relocateItems('user-1', {
      ids: [ITEMS.pnpmClaude.id],
      to: { kind: 'own-project' },
    });
    expect(answer.widen).toBeNull();
    expect(answer.placed).toEqual([{ kind: 'harbor', repoId: 'docs' }]);
    expect(harbor.rules.map((r) => [r.text, r.repo])).toEqual([
      ['Use pnpm.', 'docs'],
    ]);
    expect(answer.changes.map((c) => c.type === 'file-edit' && c.path)).toEqual(
      [CLAUDE, AGENTS]
    );
    const before = (await service.history('user-1')).length;
    const { historyId } = await service.editApplied('user-1', answer.editId!, {
      ok: true,
    });
    expect(historyId).not.toBeNull();
    const history = await service.history('user-1');
    expect(history).toHaveLength(before + 1);
    expect(history[0]!.summary).toBe('Gave "Use pnpm." to every agent');
  });

  it('writes nothing until a widening is confirmed', async () => {
    const { service, harbor } = await scanned();
    const asked = await service.relocateItems('user-1', {
      ids: [ITEMS.json.id],
      to: { kind: 'own-project' },
    });
    expect(asked.widen?.folders).toEqual(['api']);
    expect(asked).toMatchObject({ changes: [], historyId: null, editId: null });
    expect(harbor.rules).toEqual([]);

    const done = await service.relocateItems('user-1', {
      ids: [ITEMS.json.id],
      to: { kind: 'own-project' },
      widen: true,
    });
    expect(done.widen).toBeNull();
    expect(done.editId).not.toBeNull();
    expect(harbor.rules.map((r) => r.text)).toEqual(['Return JSON errors.']);
  });

  it('gives a file rule to every agent by writing their file, with no Harbor copy, and Undo takes the line back out', async () => {
    const { service, harbor } = await scanned();
    const answer = await service.relocateItems('user-1', {
      ids: [ITEMS.tests.id],
      to: { kind: 'every-agent' },
    });
    expect(harbor.rules).toEqual([]);
    expect(answer.widen).toBeNull();
    expect(answer.changes).toEqual([
      {
        type: 'file-edit',
        path: AGENTS,
        before: FILES[AGENTS],
        after: '# Docs\n- Keep PRs small.\n- Use pnpm.\n- Write tests first.\n',
      },
    ]);
    await service.editApplied('user-1', answer.editId!, { ok: true });
    const listed = (await service.items('user-1', undefined)).filter(
      (i) => i.text === 'Write tests first.'
    );
    expect(listed.map((i) => i.source.path).sort()).toEqual([AGENTS, CLAUDE]);
    const [entry] = await service.history('user-1');
    expect(entry!.summary).toBe(
      'Gave "Write tests first." to every agent: added to AGENTS.md'
    );

    const undone = await service.undo('user-1', entry!.id);
    expect(undone.changes).toEqual([
      {
        type: 'file-edit',
        path: AGENTS,
        before:
          '# Docs\n- Keep PRs small.\n- Use pnpm.\n- Write tests first.\n',
        after: FILES[AGENTS],
      },
    ]);
  });

  it('makes the file an agent reads when it is not there, and Undo takes the made file away', async () => {
    const harbor = fakeHarbor();
    const service = new KnowledgeService(harbor);
    await service.postSnapshot('user-1', {
      ...snapshot(),
      agents: ALL,
      giveFiles: where().giveFiles,
    });
    const answer = await service.relocateItems('user-1', {
      ids: [ITEMS.tests.id],
      to: { kind: 'agent', agent: 'gemini' },
    });
    expect(harbor.rules).toEqual([]);
    expect(answer.changes).toEqual([
      { type: 'file-create', path: GEMINI, text: '- Write tests first.\n' },
    ]);
    await service.editApplied('user-1', answer.editId!, { ok: true });
    const made = (await service.items('user-1', undefined)).find(
      (i) => i.source.path === GEMINI
    );
    expect(made).toMatchObject({
      text: 'Write tests first.',
      source: { kind: 'gemini-md', path: GEMINI, line: 1 },
      repoId: 'docs',
      loadedBy: ['gemini'],
    });

    // A second give writes into the file Harbor made, as into any other.
    const again = await service.relocateItems('user-1', {
      ids: [ITEMS.small.id],
      to: { kind: 'agent', agent: 'gemini' },
    });
    expect(again.changes).toEqual([
      {
        type: 'file-edit',
        path: GEMINI,
        before: '- Write tests first.\n',
        after: '- Write tests first.\n- Keep PRs small.\n',
      },
    ]);
    await service.editApplied('user-1', again.editId!, { ok: true });

    // Undo, newest first: the line comes out, then the made file goes.
    const [second, first] = await service.history('user-1');
    expect(first!.summary).toBe(
      'Gave "Write tests first." to Gemini CLI: added to GEMINI.md'
    );
    expect((await service.undo('user-1', second!.id)).changes).toEqual([
      {
        type: 'file-edit',
        path: GEMINI,
        before: '- Write tests first.\n- Keep PRs small.\n',
        after: '- Write tests first.\n',
      },
    ]);
    expect((await service.undo('user-1', first!.id)).changes).toEqual([
      { type: 'file-delete', path: GEMINI },
    ]);
  });
  it('a give into a file goes to the app as one file-edit', async () => {
    const { service, harbor } = await scanned();
    const answer = await service.relocateItems('user-1', {
      ids: [ITEMS.tests.id],
      to: { kind: 'agent', agent: 'codex' },
    });
    expect(harbor.rules).toEqual([]);
    expect(answer.changes).toEqual([
      {
        type: 'file-edit',
        path: AGENTS,
        before: FILES[AGENTS],
        after: '# Docs\n- Keep PRs small.\n- Use pnpm.\n- Write tests first.\n',
      },
    ]);
  });
});
