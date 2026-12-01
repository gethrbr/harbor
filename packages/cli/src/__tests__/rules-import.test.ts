// Which of a repo's files `harbor init` sends to review, and what it takes out
// first. Only files the repo committed (an untracked or ignored `CLAUDE.md` is a
// person's own), as committed, never Harbor's own lines, never a vendored copy,
// never a document dressed as a rules file. Each case runs a real `git init`,
// because git is what decides.

import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AGENTS_MD_LINE } from '../legacy-repo-files.js';
import { POINTER_LINE } from '../retire-sync.js';
import {
  findRulesFiles,
  isRulesPath,
  MAX_RULES_FILE_BYTES,
  MAX_RULES_FILES,
  OVER_CAP,
  SENT_BEFORE,
  withoutHarborLines,
} from '../rules-import.js';

let repo: string;

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), content);
}

/** A symlink at `path` whose text is `target`, as `ln -s target path` makes it. */
async function link(path: string, target: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await symlink(target, join(repo, path));
}

const sent = (root: string): string[] => findRulesFiles(root).files.map((f) => f.path);

function stage(...paths: string[]): void {
  execFileSync('git', ['add', '-f', '--', ...paths], { cwd: repo });
}

function commit(...paths: string[]): void {
  stage(...paths);
  execFileSync(
    'git',
    [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
      'commit', '-q', '-m', 'rules',
    ],
    { cwd: repo }
  );
}

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'harbor-rules-import-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

describe('which files are sent', () => {
  it('sends the committed CLAUDE.md and AGENTS.md, root first', async () => {
    await put('packages/api/CLAUDE.md', '# API\n\n- Validate every body with zod.\n');
    await put('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    await put('AGENTS.md', '# Agents\n\n- Run the tests before a commit.\n');
    commit('CLAUDE.md', 'AGENTS.md', 'packages/api/CLAUDE.md');

    const found = findRulesFiles(repo);

    expect(found.files.map((f) => f.path)).toEqual([
      'AGENTS.md',
      'CLAUDE.md',
      'packages/api/CLAUDE.md',
    ]);
    expect(found.files[1]!.content).toBe('# Rules\n\n- Use pnpm.');
    expect(found.skipped).toEqual([]);
  });

  it('sends the file as committed, never an uncommitted edit', async () => {
    await put('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    commit('CLAUDE.md');
    await put('CLAUDE.md', '# Rules\n\n- Use pnpm.\n- Staging is db.internal.acme, pw hunter2.\n');

    expect(findRulesFiles(repo).files).toEqual([
      { path: 'CLAUDE.md', content: '# Rules\n\n- Use pnpm.' },
    ]);
  });

  it('leaves a staged but never committed file behind and says why', async () => {
    await put('AGENTS.md', '# Agents\n\n- Run the tests.\n');
    commit('AGENTS.md');
    await put('CLAUDE.md', '# Draft\n\n- Not agreed yet.\n');
    stage('CLAUDE.md');

    const found = findRulesFiles(repo);

    expect(found.files.map((f) => f.path)).toEqual(['AGENTS.md']);
    expect(found.skipped).toEqual([{ path: 'CLAUDE.md', reason: 'not committed yet' }]);
  });

  it('sends nothing from a repo with no commit yet', async () => {
    await put('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    stage('CLAUDE.md');

    expect(findRulesFiles(repo)).toEqual({
      files: [],
      skipped: [{ path: 'CLAUDE.md', reason: 'not committed yet' }],
    });
  });

  it('never sends an untracked or ignored rules file', async () => {
    await put('CLAUDE.md', '# Mine\n\n- Something only I want.\n');
    await put('.gitignore', 'AGENTS.md\n');
    await put('AGENTS.md', '# Ignored\n\n- Also mine.\n');
    commit('.gitignore');

    expect(findRulesFiles(repo).files).toEqual([]);
  });

  it('never sends a vendored copy or a plain document', async () => {
    await put('node_modules/pkg/CLAUDE.md', '# Vendored\n\n- Not ours.\n');
    await put('docs/README.md', '# Docs\n\n- Not a rules file.\n');
    commit('node_modules/pkg/CLAUDE.md', 'docs/README.md');

    expect(findRulesFiles(repo).files).toEqual([]);
  });

  it('sends the other agents rules files the connector reads', async () => {
    await put('.cursor/rules/style.mdc', '- Prefer named exports.\n');
    await put('.github/copilot-instructions.md', '- Keep functions small.\n');
    await put('.cursorrules', '- No default exports.\n');
    commit('.cursor/rules/style.mdc', '.github/copilot-instructions.md', '.cursorrules');

    expect(findRulesFiles(repo).files.map((f) => f.path).sort()).toEqual([
      '.cursor/rules/style.mdc',
      '.cursorrules',
      '.github/copilot-instructions.md',
    ]);
  });

  it('leaves a file past the size cap behind and says why', async () => {
    await put('CLAUDE.md', `# Big\n\n${'- rule\n'.repeat(MAX_RULES_FILE_BYTES / 6)}`);
    commit('CLAUDE.md');

    const found = findRulesFiles(repo);

    expect(found.files).toEqual([]);
    expect(found.skipped).toEqual([
      { path: 'CLAUDE.md', reason: `larger than ${MAX_RULES_FILE_BYTES / 1024} KB` },
    ]);
  });

  it(`sends at most ${MAX_RULES_FILES} files`, async () => {
    const paths = Array.from({ length: MAX_RULES_FILES + 2 }, (_, i) => `pkg${i}/AGENTS.md`);
    for (const path of paths) await put(path, `- Rule ${path}.\n`);
    commit(...paths);

    const found = findRulesFiles(repo);

    expect(found.files).toHaveLength(MAX_RULES_FILES);
    expect(found.skipped).toHaveLength(2);
  });

  it('finds nothing outside a git repo, and does not throw', async () => {
    const plain = await mkdtemp(join(tmpdir(), 'harbor-rules-import-plain-'));
    await writeFile(join(plain, 'CLAUDE.md'), '- Use pnpm.\n');
    try {
      expect(findRulesFiles(plain)).toEqual({ files: [], skipped: [] });
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });
});

describe("Harbor's own lines are not the repo's rules", () => {
  it('takes out the documents pointer and the tool line', () => {
    const text = [
      '# Rules',
      '',
      '- Use pnpm.',
      '',
      POINTER_LINE,
      `- ${AGENTS_MD_LINE}`,
    ].join('\n');

    expect(withoutHarborLines(text)).toBe('# Rules\n\n- Use pnpm.');
  });

  it('skips a file that held nothing but what Harbor wrote', async () => {
    await put('AGENTS.md', `# Agent instructions\n\n${POINTER_LINE}\n`);
    commit('AGENTS.md');

    const found = findRulesFiles(repo);

    expect(found.files).toEqual([]);
    expect(found.skipped).toEqual([{ path: 'AGENTS.md', reason: 'nothing but Harbor lines' }]);
  });
});

describe('the path rule is the backend rule', () => {
  // The server checks every path again (`isAgentRulesPath`), so drift here can
  // only send less, but a file the CLI never offers is a file the
  // review never sees. Read off the backend's source: the CLI does not depend
  // on the backend package.
  const BACKEND_REPO_DOC = join(
    dirname(fileURLToPath(import.meta.url)),
    '../../../backend/src/services/sources/distill/repo-doc.ts'
  );
  const CLI_RULES_IMPORT = join(dirname(fileURLToPath(import.meta.url)), '../rules-import.ts');

  function rawPatterns(source: string, name: string): string[] {
    const start = source.indexOf(`const ${name} = new RegExp(`);
    const end = source.indexOf(');', start);
    return [...source.slice(start, end).matchAll(/String\.raw`([^`]+)`/g)].map((m) => m[1]!);
  }

  function excludedLiteral(source: string, name: string): string {
    const at = source.indexOf(`const ${name} =`);
    return source.slice(at).split('\n')[1]!.trim();
  }

  it('lists the same agent-rules filenames', async () => {
    const backend = await readFile(BACKEND_REPO_DOC, 'utf8');
    const cli = await readFile(CLI_RULES_IMPORT, 'utf8');

    const theirs = rawPatterns(backend, 'AGENT_RULES_PATH');
    expect(theirs.length).toBeGreaterThan(0);
    expect(rawPatterns(cli, 'AGENT_RULES_PATH')).toEqual(theirs);
  });

  it('excludes the same vendored trees', async () => {
    const backend = await readFile(BACKEND_REPO_DOC, 'utf8');
    const cli = await readFile(CLI_RULES_IMPORT, 'utf8');

    const theirs = excludedLiteral(backend, 'EXCLUDED_DOC_PATH');
    // A positive control: two empty reads would agree too.
    expect(theirs).toMatch(/node_modules/);
    expect(excludedLiteral(cli, 'EXCLUDED_PATH')).toBe(theirs);
  });

  it.each([
    ['CLAUDE.md', true],
    ['packages/web/AGENTS.md', true],
    ['.cursor/rules/x.mdc', true],
    ['.github/copilot-instructions.md', true],
    ['README.md', false],
    ['vendor/CLAUDE.md', false],
    ['CLAUDE.local.md', false],
    // Agents read these by exact name; `docs/agents.md` is a page about agents.
    ['docs/agents.md', false],
    ['claude.md', false],
    ['Agents.md', false],
  ])('%s → %s', (path, expected) => {
    expect(isRulesPath(path)).toBe(expected);
  });
});

// On 40 public repos, 38 of the 214 files sent were a link or an `@AGENTS.md`
// line, 25 were bytes already sent, 3 were a vendored skill, and 7 were
// `docs/agents.md` pages. Each took one of the repo's ten slots.
describe('each file the agent reads is sent once', () => {
  it('reads a symlink to a file already going as that file, and says so', async () => {
    await put('AGENTS.md', '# Agents\n\n- Run the tests.\n');
    await link('CLAUDE.md', 'AGENTS.md');
    commit('AGENTS.md', 'CLAUDE.md');

    const found = findRulesFiles(repo);

    expect(found.files).toEqual([{ path: 'AGENTS.md', content: '# Agents\n\n- Run the tests.' }]);
    expect(found.skipped).toEqual([{ path: 'CLAUDE.md', reason: 'same file as AGENTS.md' }]);
  });

  it('sends the file a link names under the real path, not the link', async () => {
    // posthog: `AGENTS.md -> .agents/AGENTS.md`. The link sorts first.
    await put('.agents/AGENTS.md', '# Agents\n\n- Use uv.\n');
    await link('AGENTS.md', '.agents/AGENTS.md');
    commit('.agents/AGENTS.md', 'AGENTS.md');

    const found = findRulesFiles(repo);

    expect(found.files.map((f) => f.path)).toEqual(['.agents/AGENTS.md']);
    expect(found.skipped).toEqual([{ path: 'AGENTS.md', reason: 'same file as .agents/AGENTS.md' }]);
  });

  it('sends what a link names when that file is not a rules file, under the link', async () => {
    await put('docs/ai-rules.md', '# Rules\n\n- Prefer named exports.\n');
    await link('CLAUDE.md', 'docs/ai-rules.md');
    commit('docs/ai-rules.md', 'CLAUDE.md');

    expect(findRulesFiles(repo).files).toEqual([
      { path: 'CLAUDE.md', content: '# Rules\n\n- Prefer named exports.' },
    ]);
  });

  it('follows a link from its own folder', async () => {
    await put('pkg/AGENTS.md', '# Pkg\n\n- Keep it pure.\n');
    await link('pkg/CLAUDE.md', 'AGENTS.md');
    commit('pkg/AGENTS.md', 'pkg/CLAUDE.md');

    expect(findRulesFiles(repo).skipped).toEqual([
      { path: 'pkg/CLAUDE.md', reason: 'same file as pkg/AGENTS.md' },
    ]);
  });

  it.each([
    ['../outside.md', 'links outside the repo'],
    ['/etc/hosts', 'links outside the repo'],
    ['missing.md', 'links to missing.md, which is not a committed file'],
  ])('leaves a link to %s behind: %s', async (target, reason) => {
    await link('CLAUDE.md', target);
    commit('CLAUDE.md');

    expect(findRulesFiles(repo)).toEqual({ files: [], skipped: [{ path: 'CLAUDE.md', reason }] });
  });

  it('leaves links in a loop behind', async () => {
    await link('CLAUDE.md', 'AGENTS.md');
    await link('AGENTS.md', 'CLAUDE.md');
    commit('CLAUDE.md', 'AGENTS.md');

    const found = findRulesFiles(repo);

    expect(found.files).toEqual([]);
    expect(found.skipped.map((s) => s.reason)).toEqual(['links in a loop', 'links in a loop']);
  });

  it('leaves out a file that only imports a file already going', async () => {
    // getsentry/sentry: `CLAUDE.md`, `src/CLAUDE.md`, `static/CLAUDE.md` are each `@AGENTS.md`.
    await put('AGENTS.md', '# Agents\n\n- Run the tests.\n');
    await put('CLAUDE.md', '@AGENTS.md\n');
    await put('src/AGENTS.md', '# Src\n\n- No print.\n');
    await put('src/CLAUDE.md', '# Claude\n\n@AGENTS.md\n');
    commit('AGENTS.md', 'CLAUDE.md', 'src/AGENTS.md', 'src/CLAUDE.md');

    const found = findRulesFiles(repo);

    expect(found.files.map((f) => f.path)).toEqual(['AGENTS.md', 'src/AGENTS.md']);
    expect(found.skipped).toEqual([
      { path: 'CLAUDE.md', reason: 'points to AGENTS.md' },
      { path: 'src/CLAUDE.md', reason: 'points to src/AGENTS.md' },
    ]);
  });

  it('sends a file of imports as it is when what it imports is not going', async () => {
    await put('docs/conventions.md', '- Use pnpm.\n');
    await put('CLAUDE.md', '@docs/conventions.md\n');
    commit('docs/conventions.md', 'CLAUDE.md');

    expect(sent(repo)).toEqual(['CLAUDE.md']);
  });

  it('sends a file that imports and also says something of its own', async () => {
    await put('AGENTS.md', '# Agents\n\n- Run the tests.\n');
    await put('CLAUDE.md', '@AGENTS.md\n\n- Never push to main.\n');
    commit('AGENTS.md', 'CLAUDE.md');

    expect(sent(repo)).toEqual(['AGENTS.md', 'CLAUDE.md']);
  });

  it('sends the same bytes at two paths once', async () => {
    const text = '# Best practices\n\n- Memoize expensive lists.\n';
    await put('apps/web/AGENTS.md', text);
    await put('apps/docs/AGENTS.md', text);
    commit('apps/web/AGENTS.md', 'apps/docs/AGENTS.md');

    const found = findRulesFiles(repo);

    expect(found.files.map((f) => f.path)).toEqual(['apps/docs/AGENTS.md']);
    expect(found.skipped).toEqual([
      { path: 'apps/web/AGENTS.md', reason: 'same file as apps/docs/AGENTS.md' },
    ]);
  });

  it("leaves out a skill's AGENTS.md", async () => {
    await put('.opencode/skill/react-best-practices/SKILL.md', '---\nname: react\n---\n');
    await put('.opencode/skill/react-best-practices/AGENTS.md', '# React\n\n- Use memo.\n');
    await put('AGENTS.md', '# Agents\n\n- Run the tests.\n');
    commit(
      '.opencode/skill/react-best-practices/SKILL.md',
      '.opencode/skill/react-best-practices/AGENTS.md',
      'AGENTS.md'
    );

    const found = findRulesFiles(repo);

    expect(found.files.map((f) => f.path)).toEqual(['AGENTS.md']);
    expect(found.skipped).toEqual([
      {
        path: '.opencode/skill/react-best-practices/AGENTS.md',
        reason: 'part of a skill, not the repo rules',
      },
    ]);
  });

  it('never sends docs/agents.md, a page about agents', async () => {
    await put('docs/agents.md', '# Agents\n\nAn Agent is configured with instructions.\n');
    commit('docs/agents.md');

    expect(findRulesFiles(repo)).toEqual({ files: [], skipped: [] });
  });

  it('leaves out links and pointers before the cap, so they take no slot', async () => {
    const real = Array.from({ length: MAX_RULES_FILES }, (_, i) => `pkg${i}/AGENTS.md`);
    for (const path of real) await put(path, `- Rule ${path}.\n`);
    // Root files sort first, so before this they took three of the ten slots.
    await put('AGENTS.md', '- Root rule.\n');
    await link('CLAUDE.md', 'AGENTS.md');
    await put('.cursorrules', '@AGENTS.md\n');
    commit(...real, 'AGENTS.md', 'CLAUDE.md', '.cursorrules');

    const found = findRulesFiles(repo);

    expect(found.files).toHaveLength(MAX_RULES_FILES);
    expect(found.files.map((f) => f.path)).toEqual(['AGENTS.md', ...real.slice(0, MAX_RULES_FILES - 1)]);
    expect(found.skipped.filter((s) => s.reason === OVER_CAP).map((s) => s.path)).toEqual([
      real[MAX_RULES_FILES - 1],
    ]);
  });
});

describe('a file sent on an earlier run', () => {
  it('is left out before the cap, so the next run reaches the next files', async () => {
    const paths = Array.from({ length: MAX_RULES_FILES + 2 }, (_, i) => `pkg${String(i).padStart(2, '0')}/AGENTS.md`);
    for (const path of paths) await put(path, `- Rule ${path}.\n`);
    commit(...paths);

    const found = findRulesFiles(repo, { sentBefore: new Set(paths.slice(0, MAX_RULES_FILES)) });

    expect(found.files.map((f) => f.path)).toEqual(paths.slice(MAX_RULES_FILES));
    expect(found.skipped.filter((s) => s.reason === SENT_BEFORE)).toHaveLength(MAX_RULES_FILES);
    expect(found.skipped.filter((s) => s.reason === OVER_CAP)).toEqual([]);
  });

  it('still counts as going for a file that only imports it', async () => {
    await put('AGENTS.md', '# Agents\n\n- Run the tests.\n');
    await put('CLAUDE.md', '@AGENTS.md\n');
    commit('AGENTS.md', 'CLAUDE.md');

    const found = findRulesFiles(repo, { sentBefore: new Set(['AGENTS.md']) });

    expect(found.files).toEqual([]);
    expect(found.skipped).toEqual([
      { path: 'AGENTS.md', reason: SENT_BEFORE },
      { path: 'CLAUDE.md', reason: 'points to AGENTS.md' },
    ]);
  });
});
