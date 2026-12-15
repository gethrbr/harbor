import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { renderContext } from '../commands/context.js';
import {
  collapseCopies,
  estimateTokens,
  indexCost,
  measureContext,
  readFrontmatter,
  type SkillEntry,
} from '../context-budget.js';
import { MANIFEST_FILE } from '../documents/manifest.js';

let home: string;

/** Only Claude, so the fixture is not at the mercy of what the laptop has. */
const CLAUDE_ONLY = { claude: true, codex: false, cursor: false, copilot: false, gemini: false, opencode: false, antigravity: false } as const;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-context-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const skillDir = async (
  root: string,
  name: string,
  frontmatter: string | null
): Promise<void> => {
  await mkdir(join(root, name), { recursive: true });
  await writeFile(
    join(root, name, 'SKILL.md'),
    frontmatter === null ? `# ${name}\n\nBody.\n` : `${frontmatter}\n\n# ${name}\n`,
    'utf8'
  );
};

describe('readFrontmatter', () => {
  it('reads the two keys the index is built from', () => {
    const { name, description } = readFrontmatter(
      '---\nname: pr-review\ndescription: "Use when reviewing a diff."\n---\n\n# Body\n'
    );
    expect(name).toBe('pr-review');
    expect(description).toBe('Use when reviewing a diff.');
  });

  it('returns empty strings for a file that opens with a heading', () => {
    expect(readFrontmatter('## Add a REST endpoint\n1. Do the thing.\n')).toEqual({
      name: '',
      description: '',
    });
  });
});

describe('indexCost', () => {
  it('prices the frontmatter, and nothing else', () => {
    const short = indexCost('a', 'b');
    const long = indexCost('a', 'b'.repeat(400));
    expect(long).toBeGreaterThan(short);
    expect(short).toBe(estimateTokens('a') + estimateTokens('b') + 6);
  });
});

describe('measureContext', () => {
  it('renders what it cannot measure as null, never zero', async () => {
    const budget = await measureContext({
      home,
      repoPath: null,
      agents: CLAUDE_ONLY,
    });

    const mcp = budget.lines.find((line) => line.id === 'mcp');
    const injected = budget.lines.find((line) => line.id === 'injected');
    expect(mcp?.tokens).toBeNull();
    expect(injected?.tokens).toBeNull();
    expect(mcp?.unmeasured).toBeTruthy();
    expect(injected?.unmeasured).toBeTruthy();
  });

  it('reports the measured sum as a floor whenever a line is unmeasured', async () => {
    const budget = await measureContext({
      home,
      repoPath: null,
      agents: CLAUDE_ONLY,
    });

    expect(budget.unmeasuredLines).toBeGreaterThan(0);
    // The floor is exactly the measured lines and nothing imputed for the rest.
    const measured = budget.lines
      .map((line) => line.tokens)
      .filter((tokens): tokens is number => tokens !== null)
      .reduce((sum, tokens) => sum + tokens, 0);
    expect(budget.measuredTokens).toBe(measured);
  });

  it('attributes by manifest and by plugin directory, and never by name', async () => {
    const skills = join(home, '.claude', 'skills');
    await skillDir(skills, 'ours', '---\nname: ours\ndescription: Ours.\n---');
    await skillDir(skills, 'theirs', '---\nname: theirs\ndescription: Theirs.\n---');
    // A name that looks like a vendor's is still `nobody` without evidence.
    await skillDir(skills, 'posthog-helper', '---\nname: posthog-helper\ndescription: Nope.\n---');
    await writeFile(
      join(skills, MANIFEST_FILE),
      '# managed\nours/SKILL.md\n',
      'utf8'
    );

    const plugin = join(home, '.claude', 'plugins', 'somebody', 'skills');
    await skillDir(plugin, 'installed', '---\nname: installed\ndescription: From a plugin.\n---');

    const budget = await measureContext({
      home,
      repoPath: null,
      agents: CLAUDE_ONLY,
    });

    expect(budget.ownership).toEqual({
      harbor: 1,
      'other-tool': 1,
      nobody: 2,
    });
    expect(
      budget.skills.find((skill) => skill.name === 'posthog-helper')?.owner
    ).toBe('nobody');
  });

  it('counts a description-less skill apart, and refuses to price it', async () => {
    const skills = join(home, '.claude', 'skills');
    await skillDir(skills, 'good', '---\nname: good\ndescription: Use when good.\n---');
    await skillDir(skills, 'dark', null);
    // The flat pre-standard dialect, which is what most of them actually are.
    await mkdir(skills, { recursive: true });
    await writeFile(join(skills, 'flat.md'), '## Flat\n\nSteps.\n', 'utf8');

    const budget = await measureContext({
      home,
      repoPath: null,
      agents: CLAUDE_ONLY,
    });

    expect(budget.undiscoverable).toBe(2);
    const index = budget.lines.find((line) => line.id === 'skills');
    const dark = budget.lines.find((line) => line.id === 'skills-dark');
    // Only the one with a description is counted and priced.
    expect(index?.count).toBe(1);
    expect(index?.tokens).toBeGreaterThan(0);
    expect(dark?.count).toBe(2);
    expect(dark?.tokens).toBeNull();
  });

  it('sees the flat dialect as well as the standard directory', async () => {
    const skills = join(home, '.claude', 'skills');
    await skillDir(skills, 'standard', '---\nname: standard\ndescription: One.\n---');
    await writeFile(
      join(skills, 'flat.md'),
      '---\nname: flat\ndescription: Two.\n---\n\n# Flat\n',
      'utf8'
    );

    const budget = await measureContext({
      home,
      repoPath: null,
      agents: CLAUDE_ONLY,
    });

    expect(budget.skills.map((skill) => skill.name).sort()).toEqual([
      'flat',
      'standard',
    ]);
  });

  it('prices the repository lane beside the home lane', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'harbor-context-repo-'));
    try {
      await skillDir(
        join(home, '.claude', 'skills'),
        'at-home',
        '---\nname: at-home\ndescription: Home.\n---'
      );
      await skillDir(
        join(repo, '.claude', 'skills'),
        'in-repo',
        '---\nname: in-repo\ndescription: Repo.\n---'
      );
      await writeFile(join(repo, 'CLAUDE.md'), '# Repo rules\n', 'utf8');

      const budget = await measureContext({
        home,
        repoPath: repo,
        agents: CLAUDE_ONLY,
      });

      expect(budget.skills.map((skill) => skill.name).sort()).toEqual([
        'at-home',
        'in-repo',
      ]);
      expect(budget.lines.find((line) => line.id === 'agent-files')?.count).toBe(1);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('measures a machine with nothing installed without throwing', async () => {
    const budget = await measureContext({
      home,
      repoPath: null,
      agents: CLAUDE_ONLY,
    });

    expect(budget.skills).toHaveLength(0);
    expect(budget.measuredTokens).toBe(0);
    expect(budget.ownership).toEqual({ harbor: 0, 'other-tool': 0, nobody: 0 });
  });
});

describe('renderContext', () => {
  const result = async (repoPath: string | null = null) => {
    const budget = await measureContext({ home, repoPath, agents: CLAUDE_ONLY });
    return { ...budget, repoPath, verbose: false };
  };

  it("says 'at least' while any line is a dash, and prints the dash", async () => {
    const text = renderContext(await result());

    expect(text).toContain('at least');
    expect(text).toContain(' '.repeat(8) + '-');
    expect(text).not.toMatch(/MCP tools \(\d+\)\s+~?0\b/);
  });

  it('says when the repository lane was not measured', async () => {
    expect(renderContext(await result())).toContain('home only');
  });

  it('names the undiscoverable files rather than burying them in a total', async () => {
    const skills = join(home, '.claude', 'skills');
    await skillDir(skills, 'dark', null);

    expect(renderContext(await result())).toContain('no description');
  });
});

describe('collapseCopies', () => {
  const copy = (over: Partial<SkillEntry> = {}): SkillEntry => ({
    name: 'debate-council',
    path: '/home/u/.claude/skills/debate-council/SKILL.md',
    owner: 'harbor',
    tokens: 40,
    undiscoverable: false,
    copies: 1,
    ...over,
  });

  it('folds six roots into one entry that says it is in six', () => {
    const folded = collapseCopies([
      copy(),
      copy({ path: '/home/u/.codex/skills/debate-council/SKILL.md' }),
      copy({ path: '/home/u/.cursor/skills/debate-council/SKILL.md' }),
      copy({ path: '/repo/.claude/skills/debate-council/SKILL.md' }),
      copy({ path: '/repo/.codex/skills/debate-council/SKILL.md' }),
      copy({ path: '/repo/.cursor/skills/debate-council/SKILL.md' }),
    ]);

    expect(folded).toHaveLength(1);
    expect(folded[0]?.copies).toBe(6);
  });

  it('prices the dearest copy, never their sum', () => {
    const folded = collapseCopies([
      copy({ tokens: 40 }),
      copy({ tokens: 95, path: '/repo/.claude/skills/debate-council/SKILL.md' }),
    ]);

    expect(folded[0]?.tokens).toBe(95);
  });

  it('keeps one name under two owners apart', () => {
    const folded = collapseCopies([
      copy({ owner: 'harbor' }),
      copy({ owner: 'nobody', path: '/repo/.claude/skills/debate-council/SKILL.md' }),
    ]);

    expect(folded).toHaveLength(2);
    expect(folded.map((s) => s.owner).sort()).toEqual(['harbor', 'nobody']);
    expect(folded.every((s) => s.copies === 1)).toBe(true);
  });

  it('stops calling a skill dark once any copy carries a description', () => {
    const folded = collapseCopies([
      copy({ undiscoverable: true }),
      copy({
        undiscoverable: false,
        path: '/repo/.claude/skills/debate-council/SKILL.md',
      }),
    ]);

    expect(folded[0]?.undiscoverable).toBe(false);
    expect(folded[0]?.copies).toBe(2);
  });

  it('counts a skill written into two agent roots once', async () => {
    await skillDir(
      join(home, '.claude', 'skills'),
      'shared',
      '---\nname: shared\ndescription: In both roots.\n---'
    );
    await skillDir(
      join(home, '.cursor', 'skills'),
      'shared',
      '---\nname: shared\ndescription: In both roots.\n---'
    );

    const budget = await measureContext({
      home,
      repoPath: null,
      agents: { claude: true, codex: false, cursor: true, copilot: false, gemini: false, opencode: false, antigravity: false },
    });

    expect(budget.skills).toHaveLength(1);
    expect(budget.skills[0]?.copies).toBe(2);
    expect(budget.ownership).toEqual({ harbor: 0, 'other-tool': 0, nobody: 1 });
  });
});
