/**
 * Rules that sound alike but mean opposite things are never copies: they are
 * one "They disagree" card. And a double card names its copies so a person
 * can tell them apart, keeps the copy that reaches the most, and is shown
 * only when it can change something.
 */
import { asksSomething, buildFindings } from '@/knowledge/build';
import { saysOpposite } from '@/knowledge/checks';
import {
  FINDING_KINDS,
  type Finding,
  type KnowledgeItem,
  type KnowledgeSnapshot,
  type SourceKind,
} from '@/knowledge/contract';
import { KnowledgeService } from '@/knowledge/knowledge.service';
import type { Embed } from '@/knowledge/similarity';
import { editLines, locateRule } from '@/knowledge/text';

import { fakeHarbor, fixtureSnapshot, scratchHome, withFiles } from './helpers';

const ROOT = '/Users/dev/code/shop-api';

interface Rule {
  text: string;
  path: string;
  line: number;
  kind: SourceKind;
  loadedBy: KnowledgeItem['loadedBy'];
  repoId?: string | null;
}

const itemOf = (rule: Rule, index: number): KnowledgeItem => ({
  id: `rule-${index}`,
  text: rule.text,
  source: { kind: rule.kind, path: rule.path, line: rule.line },
  repoId: rule.repoId === undefined ? 'shop-api' : rule.repoId,
  loadedBy: rule.loadedBy,
  heading: null,
  writtenAt: null,
});

/** Each file's text, with every rule as a bullet on its line. */
function filesOf(rules: readonly Rule[]): Record<string, string> {
  const files: Record<string, string[]> = {};
  for (const rule of rules) {
    const lines = files[rule.path] ?? [];
    while (lines.length < rule.line) lines.push('');
    lines[rule.line - 1] = `- ${rule.text}`;
    files[rule.path] = lines;
  }
  return Object.fromEntries(
    Object.entries(files).map(([path, lines]) => [
      path,
      `${lines.join('\n')}\n`,
    ])
  );
}

/** A model that calls every text the same thing: the worst case for telling copies from opposites. */
const allAlike: Embed = async (texts) =>
  texts.map(() => {
    const v = new Array<number>(64).fill(0);
    v[0] = 1;
    return v;
  });

function snapshotOf(rules: readonly Rule[]): KnowledgeSnapshot {
  return withFiles(
    { ...fixtureSnapshot('multi'), items: rules.map(itemOf) },
    filesOf(rules)
  );
}

async function build(rules: readonly Rule[]): Promise<Finding[]> {
  const { findings } = await buildFindings(snapshotOf(rules), {
    embed: allAlike,
    judge: null,
    usage: new Map(),
    kinds: FINDING_KINDS,
  });
  return findings;
}

const ofKind = (findings: Finding[], kind: Finding['kind']): Finding[] =>
  findings.filter((f) => f.kind === kind);

/** The four rules of the end-to-end run, exactly as written there. */
const TABS: Rule[] = [
  {
    text: 'Indent with tabs in every file.',
    path: `${ROOT}/.cursor/rules/style.mdc`,
    line: 7,
    kind: 'cursor-rule',
    loadedBy: ['cursor'],
  },
  {
    text: 'Never use tabs; indent with two spaces.',
    path: `${ROOT}/.github/copilot-instructions.md`,
    line: 4,
    kind: 'copilot-instructions',
    loadedBy: ['copilot'],
  },
  {
    text: 'Indent with tabs.',
    path: `${ROOT}/AGENTS.md`,
    line: 4,
    kind: 'agents-md',
    loadedBy: ['codex', 'cursor'],
  },
  {
    text: 'Indent with two spaces, never tabs.',
    path: `${ROOT}/CLAUDE.md`,
    line: 12,
    kind: 'claude-md',
    loadedBy: ['claude'],
  },
];

describe('rules that say opposite things', () => {
  it('the four tab rules make no double card and one conflict card', async () => {
    const findings = await build(TABS);
    expect(ofKind(findings, 'double')).toEqual([]);
    const conflicts = ofKind(findings, 'conflict');
    expect(conflicts).toHaveLength(1);
    const card = conflicts[0]!;
    expect(card.evidence.map((e) => e.text).sort()).toEqual(
      TABS.map((r) => r.text).sort()
    );
    expect(card.question).toMatch(
      /^Your agents disagree on indentation: (tabs or two spaces|two spaces or tabs)\?$/
    );
    const useTabs = card.options.find((o) => o.label === 'Use tabs');
    const useSpaces = card.options.find((o) => o.label === 'Use two spaces');
    expect(useTabs).toBeDefined();
    expect(useSpaces).toBeDefined();
    // Keeping one side changes every file on the other side, and no file on its own.
    const paths = (o: typeof useTabs): string[] =>
      (o?.changes ?? [])
        .flatMap((c) => (c.type === 'file-edit' ? [c.path] : []))
        .sort();
    expect(paths(useTabs)).toEqual([TABS[1]!.path, TABS[3]!.path].sort());
    expect(paths(useSpaces)).toEqual([TABS[0]!.path, TABS[2]!.path].sort());
    const edit = useTabs!.changes.find(
      (c) => c.type === 'file-edit' && c.path === TABS[3]!.path
    );
    expect(edit?.type === 'file-edit' && edit.after).not.toMatch(/two spaces/);
    expect(card.options.map((o) => o.id)).toContain('both');
    expect(card.options.filter((o) => o.suggested)).toHaveLength(1);
  });

  it('a ban on something else is no disagreement', async () => {
    const findings = await build([
      { ...TABS[2]!, text: 'Use pnpm. Never run npm install in this repo.' },
      { ...TABS[3]!, text: 'Always use pnpm for installs.' },
    ]);
    expect(ofKind(findings, 'conflict')).toEqual([]);
  });

  it('two rules that ban the same thing agree', async () => {
    const findings = await build([
      {
        ...TABS[1]!,
        loadedBy: ['claude'],
        path: `${ROOT}/CLAUDE.md`,
        kind: 'claude-md',
        line: 2,
      },
      TABS[3]!,
    ]);
    expect(ofKind(findings, 'conflict')).toEqual([]);
    expect(ofKind(findings, 'double')).toHaveLength(1);
  });
});

/**
 * Pairs that sit close in meaning but do not disagree, rewritten in made-up
 * words from the 82 closest real pairs on a real Mac (2026-12-06): each keeps
 * the real pair's shape (its ban words, what each side names, the words the
 * two share), not its text. Not one may be called opposite.
 */
const AGREEING_PAIRS: readonly (readonly [string, string])[] = [
  [
    'After any correction from the reviewer: add the pattern to `notes/learned.md`',
    '**Keep Notes**: Update `notes/learned.md` after corrections',
  ],
  [
    'Read the major version of the `vite` package in `package.json`.',
    'Prefer official Vite plugins over community ones, and check the plugin list before adding dependencies. Docs: https://vite.dev/plugins/',
  ],
  [
    'Use review mode for checking steps, not just writing',
    '**Check Plan**: Agree on it before starting the work',
  ],
  [
    'Run tests, read logs, show it works',
    'Point at logs, errors, failing tests, then fix them',
  ],
  [
    'Read the major version of the `vite` package in `package.json`.',
    'For anything else, fetch https://vite.dev/llms.txt, an index of every Vite page. Follow its links to the page you need.',
  ],
  [
    'Read the major version of the `vite` package in `package.json`.',
    'Fetch the docs for that version: `https://v<major>.vite.dev/`',
  ],
  [
    'Always add a migration file for each table change: `npx drizzle-kit generate --name short_name`',
    'Never use `drizzle-kit push` in development for table changes (skips migrations)',
  ],
  [
    'The preview app only has its bundled native parts. After adding a library with native code, rebuild the app: `npm run build:native` locally',
    'Prefer official Vite plugins over community ones, and check the plugin list before adding dependencies. Docs: https://vite.dev/plugins/',
  ],
  [
    'Vite ships breaking changes every major release. APIs you remember may be renamed, moved, or removed. Before writing code that touches the config, check the docs.',
    'Read the major version of the `vite` package in `package.json`.',
  ],
  [
    'Before finishing: `npm run verify`.',
    'Run tests if there are any: `npm test`',
  ],
  [
    'Enter review mode for ANY non-trivial task (3 or more steps or design choices)',
    'Use review mode for checking steps, not just writing',
  ],
  [
    'Use the cloud runner to build, sign and ship the app (`ship build`, `ship send`) and to push updates, no local toolchain needed',
    'The preview app only has its bundled native parts. After adding a library with native code, rebuild the app: `npm run build:native` locally',
  ],
  [
    "When given a bug report: just fix it. Don't ask for step-by-step help",
    'When fixing bugs, explain what caused the issue',
  ],
  [
    'Fetch the docs for that version: `https://v<major>.vite.dev/`',
    'For anything else, fetch https://vite.dev/llms.txt, an index of every Vite page. Follow its links to the page you need.',
  ],
  [
    '**Keep It Simple**: Make each change as small as it can be. Touch little code.',
    '**Small Footprint**: Changes touch only what they must. Avoid adding bugs.',
  ],
  [
    '**Plan First**: Write the plan to `notes/todo.md` with check boxes',
    '**Record Results**: Add a review section to `notes/todo.md`',
  ],
  [
    'Vite ships breaking changes every major release. APIs you remember may be renamed, moved, or removed. Before writing code that touches the config, check the docs.',
    'The preview app only has its bundled native parts. After adding a library with native code, rebuild the app: `npm run build:native` locally',
  ],
  [
    'Import `Link`, `useNavigate` and `useParams` from `react-router`.',
    'Docs: https://reactrouter.com/start/overview',
  ],
  [
    '**Explain Changes**: A short summary at each step',
    'Explain big changes briefly',
  ],
  [
    'Read the major version of the `vite` package in `package.json`.',
    'Docs: https://reactrouter.com/start/overview',
  ],
  [
    'The preview app only has its bundled native parts. After adding a library with native code, rebuild the app: `npm run build:native` locally',
    'Read ROADMAP.md (product plan) and docs/STYLE.md (design tokens) before building features. AGENTS.md has the Vite rules: check the versioned docs first.',
  ],
  ['Give clear error messages', 'Never swallow errors silently'],
  [
    'Read the major version of the `vite` package in `package.json`.',
    'Read ROADMAP.md (product plan) and docs/STYLE.md (design tokens) before building features. AGENTS.md has the Vite rules: check the versioned docs first.',
  ],
  [
    'NEVER run `drizzle-kit drop` - it wipes every table',
    'Never use `drizzle-kit push` in development for table changes (skips migrations)',
  ],
  [
    'Vite ships breaking changes every major release. APIs you remember may be renamed, moved, or removed. Before writing code that touches the config, check the docs.',
    'Use the cloud runner to build, sign and ship the app (`ship build`, `ship send`) and to push updates, no local toolchain needed',
  ],
  [
    'Vite ships breaking changes every major release. APIs you remember may be renamed, moved, or removed. Before writing code that touches the config, check the docs.',
    'Read ROADMAP.md (product plan) and docs/STYLE.md (design tokens) before building features. AGENTS.md has the Vite rules: check the versioned docs first.',
  ],
  [
    'For anything else, fetch https://vite.dev/llms.txt, an index of every Vite page. Follow its links to the page you need.',
    'Prefer official Vite plugins over community ones, and check the plugin list before adding dependencies. Docs: https://vite.dev/plugins/',
  ],
  [
    'Prefer official Vite plugins over community ones, and check the plugin list before adding dependencies. Docs: https://vite.dev/plugins/',
    'Read ROADMAP.md (product plan) and docs/STYLE.md (design tokens) before building features. AGENTS.md has the Vite rules: check the versioned docs first.',
  ],
  [
    'Fetch the docs for that version: `https://v<major>.vite.dev/`',
    'Prefer official Vite plugins over community ones, and check the plugin list before adding dependencies. Docs: https://vite.dev/plugins/',
  ],
  [
    'Vite ships breaking changes every major release. APIs you remember may be renamed, moved, or removed. Before writing code that touches the config, check the docs.',
    'Fetch the docs for that version: `https://v<major>.vite.dev/`',
  ],
  [
    'Read the major version of the `vite` package in `package.json`.',
    'The preview app only has its bundled native parts. After adding a library with native code, rebuild the app: `npm run build:native` locally',
  ],
  [
    'Never mark a task done without proving it works',
    '**Track Progress**: Mark items done as you go',
  ],
  [
    'Create interfaces for complex objects rather than inline types',
    'Prefer `interface` for object shapes, `type` for unions',
  ],
  [
    'Hand research, search and parallel reading to subagents',
    'For hard problems, use more compute through subagents',
  ],
  [
    'Compare behaviour between main and your branch when it matters',
    'Explain big changes briefly',
  ],
  [
    'For anything else, fetch https://vite.dev/llms.txt, an index of every Vite page. Follow its links to the page you need.',
    'Docs: https://reactrouter.com/start/overview',
  ],
  [
    '**Keep Notes**: Update `notes/learned.md` after corrections',
    '`notes/` is old for new work, not deleted: it holds many files and `learned.md` / `todo.md` are live. Do not move them.',
  ],
  [
    'Vite ships breaking changes every major release. APIs you remember may be renamed, moved, or removed. Before writing code that touches the config, check the docs.',
    'Prefer official Vite plugins over community ones, and check the plugin list before adding dependencies. Docs: https://vite.dev/plugins/',
  ],
  [
    'Use the cloud runner to build, sign and ship the app (`ship build`, `ship send`) and to push updates, no local toolchain needed',
    'Read ROADMAP.md (product plan) and docs/STYLE.md (design tokens) before building features. AGENTS.md has the Vite rules: check the versioned docs first.',
  ],
  [
    'Before finishing: `npm run verify`.',
    'Run the linter: `npm run lint` (fix every error and warning)',
  ],
  [
    'Use custom error types for errors of one area',
    'Give clear error messages',
  ],
  [
    'Read the major version of the `vite` package in `package.json`.',
    'Import `Link`, `useNavigate` and `useParams` from `react-router`.',
  ],
  [
    'Vite ships breaking changes every major release. APIs you remember may be renamed, moved, or removed. Before writing code that touches the config, check the docs.',
    'For anything else, fetch https://vite.dev/llms.txt, an index of every Vite page. Follow its links to the page you need.',
  ],
  [
    'Use the cloud runner to build, sign and ship the app (`ship build`, `ship send`) and to push updates, no local toolchain needed',
    'Prefer official Vite plugins over community ones, and check the plugin list before adding dependencies. Docs: https://vite.dev/plugins/',
  ],
  [
    'For anything else, fetch https://vite.dev/llms.txt, an index of every Vite page. Follow its links to the page you need.',
    'Read ROADMAP.md (product plan) and docs/STYLE.md (design tokens) before building features. AGENTS.md has the Vite rules: check the versioned docs first.',
  ],
  [
    '**Plan First**: Write the plan to `notes/todo.md` with check boxes',
    '**Check Plan**: Agree on it before starting the work',
  ],
  [
    'Every UI, layout, colour, type and copy change follows the design notes in `design/notes/`. They are copied from a shared notes repo.',
    'Before building or changing UI, load the notes that apply: `better-ui` (corners, shadows, icons), `better-layout`, `better-type`',
  ],
  [
    'If a fix feels hacky: "Knowing all I know now, write the clean fix"',
    "Skip this for simple, obvious fixes, don't over-build",
  ],
  [
    'After any correction from the reviewer: add the pattern to `notes/learned.md`',
    '`notes/` is old for new work, not deleted: it holds many files and `learned.md` / `todo.md` are live. Do not move them.',
  ],
  [
    'Hand research, search and parallel reading to subagents',
    'One task per subagent for focused work',
  ],
  [
    'Fetch the docs for that version: `https://v<major>.vite.dev/`',
    'Read ROADMAP.md (product plan) and docs/STYLE.md (design tokens) before building features. AGENTS.md has the Vite rules: check the versioned docs first.',
  ],
  [
    'Docs: https://reactrouter.com/start/overview',
    'Read ROADMAP.md (product plan) and docs/STYLE.md (design tokens) before building features. AGENTS.md has the Vite rules: check the versioned docs first.',
  ],
  [
    'Fetch the docs for that version: `https://v<major>.vite.dev/`',
    'Use the cloud runner to build, sign and ship the app (`ship build`, `ship send`) and to push updates, no local toolchain needed',
  ],
  [
    'If a fix feels hacky: "Knowing all I know now, write the clean fix"',
    '**Keep It Simple**: Make each change as small as it can be. Touch little code.',
  ],
  [
    'Always add a migration file for each table change: `npx drizzle-kit generate --name short_name`',
    'Use clear migration names (e.g., `add_user_photo`, `create_orders_table`)',
  ],
  [
    'Read the major version of the `vite` package in `package.json`.',
    'Use the cloud runner to build, sign and ship the app (`ship build`, `ship send`) and to push updates, no local toolchain needed',
  ],
  [
    'Docs: https://reactrouter.com/start/overview',
    'Prefer official Vite plugins over community ones, and check the plugin list before adding dependencies. Docs: https://vite.dev/plugins/',
  ],
  [
    '**No Shortcuts**: Find root causes. No quick patches. Senior standards.',
    'When fixing bugs, explain what caused the issue',
  ],
  [
    'Use **React Router** for all navigation. Routes live in `src/routes/`, every file there is a screen. Keep other code (components, hooks) elsewhere.',
    'Import `Link`, `useNavigate` and `useParams` from `react-router`.',
  ],
  [
    'For non-trivial changes: stop and ask "is there a cleaner way?"',
    'If a fix feels hacky: "Knowing all I know now, write the clean fix"',
  ],
  [
    'Prefer `interface` for object shapes, `type` for unions',
    'Use union types (`string | number`) for known types',
  ],
  [
    'Use **React Router** for all navigation. Routes live in `src/routes/`, every file there is a screen. Keep other code (components, hooks) elsewhere.',
    'Docs: https://reactrouter.com/start/overview',
  ],
  [
    'After any correction from the reviewer: add the pattern to `notes/learned.md`',
    '**Plan First**: Write the plan to `notes/todo.md` with check boxes',
  ],
  [
    'For hard problems, use more compute through subagents',
    'One task per subagent for focused work',
  ],
  [
    'Check bundle size before adding new dependencies',
    'Keep dependencies up to date',
  ],
  [
    'Every UI, layout, colour, type and copy change follows the design notes in `design/notes/`. They are copied from a shared notes repo.',
    'All notes from both folders are copied in, including the `motion` notes (use them with `better-type` for depth and springs)',
  ],
];

describe('close rules that agree are never called opposite', () => {
  it.each(AGREEING_PAIRS)('"%s" and "%s"', (a, b) => {
    const [x, y] = [a, b].map((text, n) => itemOf({ ...TABS[3]!, text }, n));
    expect(saysOpposite(x!, y!)).toBe(false);
    expect(saysOpposite(y!, x!)).toBe(false);
  });

  it('the one real pair a looser rule called opposite stays apart: a migration rule and a push ban', async () => {
    const findings = await build([
      { ...TABS[3]!, text: AGREEING_PAIRS[6]![0], line: 3 },
      { ...TABS[3]!, text: AGREEING_PAIRS[6]![1], line: 5 },
    ]);
    expect(ofKind(findings, 'conflict')).toEqual([]);
  });
});

describe('one rule bans a command the other says to use', () => {
  // Real data: a main CLAUDE.md line and a note Claude wrote itself. They were
  // shown as "the same rule written twice", with "keep one copy" suggested.
  const never =
    'Never use `prisma db push` in development for schema changes (skips migrations)';
  const use =
    'Prisma migration drift can block `prisma migrate dev` — use `prisma db push` + manual migration file as workaround';

  it('are opposite, whichever way round, however long the other one is', () => {
    const [x, y] = [never, use].map((text, n) =>
      itemOf({ ...TABS[3]!, text }, n)
    );
    expect(saysOpposite(x!, y!)).toBe(true);
    expect(saysOpposite(y!, x!)).toBe(true);
  });

  it('are never a double card', async () => {
    const findings = await build([
      {
        text: never,
        path: '/Users/dev/.claude/CLAUDE.md',
        line: 5,
        kind: 'global-claude-md',
        loadedBy: ['claude'],
        repoId: null,
      },
      {
        text: use,
        path: '/Users/dev/.claude/projects/-Users-dev-code-shop-api/memory/prisma.md',
        line: 3,
        kind: 'claude-memory',
        loadedBy: ['claude'],
        repoId: null,
      },
    ]);
    expect(ofKind(findings, 'double')).toEqual([]);
  });
});

describe('double cards', () => {
  const rule = 'Run npm test before every commit.';

  it('names the copies so they can be told apart, by the project', async () => {
    const [card] = ofKind(
      await build([
        {
          text: rule,
          path: `${ROOT}/CLAUDE.md`,
          line: 3,
          kind: 'claude-md',
          loadedBy: ['claude'],
        },
        {
          text: rule,
          path: `${ROOT}/.claude/CLAUDE.md`,
          line: 2,
          kind: 'claude-md',
          loadedBy: ['claude'],
        },
      ]),
      'double'
    );
    expect(card?.question).toBe(
      'The same rule is written twice in shop-api: in CLAUDE.md and in .claude/CLAUDE.md. Keep one copy?'
    );
    expect(card?.options[0]?.label).toBe('Keep the copy in CLAUDE.md');
  });

  it('keeps the copy in your main CLAUDE.md, which reaches every project, and removes the project one', async () => {
    const main = '/Users/dev/.claude/CLAUDE.md';
    const [card] = ofKind(
      await build([
        {
          text: rule,
          path: `${ROOT}/CLAUDE.md`,
          line: 3,
          kind: 'claude-md',
          loadedBy: ['claude'],
        },
        {
          text: rule,
          path: main,
          line: 5,
          kind: 'global-claude-md',
          loadedBy: ['claude'],
          repoId: null,
        },
      ]),
      'double'
    );
    const keep = card?.options.find((o) => o.id === 'keep-one');
    expect(keep?.label).toBe('Keep the copy in your main CLAUDE.md');
    expect(keep?.changes.map((c) => c.type === 'file-edit' && c.path)).toEqual([
      `${ROOT}/CLAUDE.md`,
    ]);
  });

  it('a rule written twice in one file keeps the first copy and removes the later one', async () => {
    const [card] = ofKind(
      await build([
        {
          text: rule,
          path: `${ROOT}/CLAUDE.md`,
          line: 2,
          kind: 'claude-md',
          loadedBy: ['claude'],
        },
        {
          text: rule,
          path: `${ROOT}/CLAUDE.md`,
          line: 5,
          kind: 'claude-md',
          loadedBy: ['claude'],
        },
      ]),
      'double'
    );
    expect(card?.question).toBe(
      'The same rule is written twice in shop-api, both times in CLAUDE.md. Keep one copy?'
    );
    const keep = card?.options.find((o) => o.id === 'keep-one');
    expect(keep?.label).toBe('Keep the first copy in CLAUDE.md');
    expect(keep?.detail).toMatch(/^Removes the later copy from CLAUDE\.md\./);
    const edit = keep?.changes[0];
    expect(edit?.type === 'file-edit' && edit.after.split('\n')).toEqual([
      '',
      `- ${rule}`,
      '',
      '',
      '',
    ]);
  });
});

describe('a card that can only change nothing', () => {
  let home: ReturnType<typeof scratchHome>;

  beforeEach(() => {
    process.env.HARBOR_KNOWLEDGE_ALL_KINDS = '1';
    home = scratchHome();
  });

  afterEach(() => {
    delete process.env.HARBOR_KNOWLEDGE_ALL_KINDS;
    home.restore();
  });

  it('is not shown and not counted in Needs you', async () => {
    // AGENTS.md and CLAUDE.md copies: each is some agent's only copy, so the only choice is to leave them.
    const rules: Rule[] = [
      {
        text: 'Run npm test before every commit.',
        path: `${ROOT}/AGENTS.md`,
        line: 3,
        kind: 'agents-md',
        loadedBy: ['codex', 'cursor', 'claude'],
      },
      {
        text: 'Run npm test before every commit.',
        path: `${ROOT}/CLAUDE.md`,
        line: 8,
        kind: 'claude-md',
        loadedBy: ['claude', 'copilot'],
      },
    ];
    const built = await build(rules);
    const leaveOnly = ofKind(built, 'double');
    expect(leaveOnly).toHaveLength(1);
    expect(asksSomething(leaveOnly[0]!)).toBe(false);

    const service = new KnowledgeService(fakeHarbor());
    await service.postSnapshot('user-1', snapshotOf(rules));
    const open = await service.findings('user-1', undefined, 'open');
    expect(open.some((f) => f.id === leaveOnly[0]!.id)).toBe(false);
    expect(open.every(asksSomething)).toBe(true);
    expect((await service.summary('user-1')).findingsOpen).toBe(open.length);
  });
});

describe('rules that wrap onto more lines', () => {
  const text =
    '# Rules\n- Use pnpm for every install,\n  never npm or yarn.\n- Tabs.\n';
  const wrapped: KnowledgeItem = {
    ...itemOf(TABS[3]!, 0),
    text: 'Use pnpm for every install, never npm or yarn.',
    source: {
      kind: 'claude-md',
      path: `${ROOT}/CLAUDE.md`,
      line: 2,
      endLine: 3,
    },
  };

  it('removes the whole bullet by the line range the scanner sent', () => {
    expect(editLines(text, [{ item: wrapped, replace: null }])).toBe(
      '# Rules\n- Tabs.\n'
    );
  });

  it('refuses when the range no longer holds the rule', () => {
    const moved = {
      ...wrapped,
      source: { ...wrapped.source, line: 3, endLine: 4 },
    };
    expect(editLines(text, [{ item: moved, replace: null }])).toBeNull();
  });

  it("edits a memory note's description line and leaves its frontmatter fences alone", () => {
    const note =
      '---\nname: stripe\ndescription: the payments service is Stripe\n---\nBody.\n';
    const at = (line: number): KnowledgeItem => ({
      ...wrapped,
      text: 'the payments service is Stripe',
      source: { kind: 'claude-memory', path: `${ROOT}/stripe.md`, line },
    });
    // Placed on its own line, only that line changes.
    expect(
      editLines(note, [{ item: at(3), replace: 'payments go through Stripe' }])
    ).toBe(
      '---\nname: stripe\ndescription: payments go through Stripe\n---\nBody.\n'
    );
    // Placed on the `---` (an older scan): refused, never folded onto one line.
    expect(
      editLines(note, [{ item: at(1), replace: 'payments go through Stripe' }])
    ).toBeNull();
  });

  it('finds a wrapped rule again after the file changed', () => {
    const lines = `# Top\n\n${text}`.split('\n');
    expect(locateRule(lines, wrapped.text, 2)).toEqual({ first: 4, last: 5 });
  });
});
