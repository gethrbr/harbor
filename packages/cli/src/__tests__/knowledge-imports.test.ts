// CLAUDE.md `@` imports that leave the repo, read the way Claude Code reads them:
// only once the person said yes in that project, to four hops, each file once,
// by Claude Code alone, and listed once under the repo the file is in.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { estimateTokens } from '../context-budget.js';
import type { ContextCost } from '../knowledge/contract.js';
import { contextCosts } from '../knowledge/cost.js';
import {
  CLAUDE_IMPORT_HOPS,
  externalImportsApproved,
  machineSources,
  repoSources,
  settleImports,
  type SourceFile,
} from '../knowledge/sources.js';

let home: string;

const put = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-imports-')));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const repo = (name: string): { id: string; path: string } => ({ id: name, path: join(home, name) });

describe('repoSources: imports outside the repo', () => {
  it('reads an import outside the repo at its real path, loaded by Claude Code only', async () => {
    put(join(home, 'harbor', 'CLAUDE.md'), '- Money is stored in cents\n');
    put(join(home, 'milestone', 'CLAUDE.md'), '# milestone\n@~/harbor/CLAUDE.md\n@../notes/style.md\n- Ship on Sunday\n');
    put(join(home, 'notes', 'style.md'), '- Short sentences\n');
    const { files } = await repoSources(repo('milestone'), home, [], true);
    const own = files.find((file) => file.path === join(home, 'milestone', 'CLAUDE.md'));
    // Cursor reads the CLAUDE.md itself, so the warning in the app stays true: not its imports.
    expect(own?.loaders).toContain('cursor');
    const imported = files.filter((file) => file.imported === true);
    expect(imported.map((file) => file.path).sort()).toEqual(
      [join(home, 'harbor', 'CLAUDE.md'), join(home, 'notes', 'style.md')].sort()
    );
    for (const file of imported) {
      expect(file.repoId).toBe('milestone');
      expect(file.loaders).toEqual(['claude']);
      expect(file.kind).toBe('claude-md');
    }
  });

  it('reads nothing outside the repo until the person said yes to it in Claude Code', async () => {
    put(join(home, 'harbor', 'CLAUDE.md'), '- Money is stored in cents\n');
    put(join(home, 'milestone', 'CLAUDE.md'), '@~/harbor/CLAUDE.md\n');
    const { files, skipped } = await repoSources(repo('milestone'), home, [], false);
    expect(files.map((file) => file.path)).toEqual([join(home, 'milestone', 'CLAUDE.md')]);
    expect(skipped).toEqual([{ path: join(home, 'harbor', 'CLAUDE.md'), reason: 'points outside the repo' }]);
  });

  it('passes over a missing file quietly', async () => {
    put(join(home, 'milestone', 'CLAUDE.md'), '@~/gone/CLAUDE.md\n@./gone.md\n- Ship on Sunday\n');
    const { files, skipped } = await repoSources(repo('milestone'), home, [], true);
    expect(files).toHaveLength(1);
    expect(skipped).toEqual([]);
  });

  it('ends an import cycle, reading each file once', async () => {
    put(join(home, 'milestone', 'CLAUDE.md'), '@~/shared/a.md\n');
    put(join(home, 'shared', 'a.md'), '- From a\n@b.md\n');
    put(join(home, 'shared', 'b.md'), '- From b\n@a.md\n@~/milestone/CLAUDE.md\n');
    const { files } = await repoSources(repo('milestone'), home, [], true);
    expect(files.map((file) => file.path)).toEqual([
      join(home, 'milestone', 'CLAUDE.md'),
      join(home, 'shared', 'a.md'),
      join(home, 'shared', 'b.md'),
    ]);
  });

  it(`follows imports in imported files to ${CLAUDE_IMPORT_HOPS} hops, as Claude Code does, and no further`, async () => {
    put(join(home, 'milestone', 'CLAUDE.md'), '@~/chain/1.md\n');
    for (let hop = 1; hop <= CLAUDE_IMPORT_HOPS + 1; hop++) {
      put(join(home, 'chain', `${hop}.md`), `- Hop ${hop}\n@${hop + 1}.md\n`);
    }
    const { files } = await repoSources(repo('milestone'), home, [], true);
    const hops = files.filter((file) => file.imported === true).map((file) => file.path);
    expect(hops).toEqual(Array.from({ length: CLAUDE_IMPORT_HOPS }, (_, at) => join(home, 'chain', `${at + 1}.md`)));
  });

  it('follows imports inside the repo past the first file too, and skips one in a code block', async () => {
    put(join(home, 'milestone', 'CLAUDE.md'), '@docs/a.md\n```\n@docs/never.md\n```\n');
    put(join(home, 'milestone', 'docs', 'a.md'), '- From a\n@b.md\n');
    put(join(home, 'milestone', 'docs', 'b.md'), '- From b\n');
    put(join(home, 'milestone', 'docs', 'never.md'), '- Never\n');
    const { files } = await repoSources(repo('milestone'), home, [], false);
    expect(files.map((file) => file.path)).toEqual([
      join(home, 'milestone', 'CLAUDE.md'),
      join(home, 'milestone', 'docs', 'a.md'),
      join(home, 'milestone', 'docs', 'b.md'),
    ]);
  });

  it('never reads a credentials folder or a file that is not markdown, even with a yes', async () => {
    put(join(home, 'milestone', 'CLAUDE.md'), '@~/.ssh/notes.md\n@~/notes/key.txt\n');
    put(join(home, '.ssh', 'notes.md'), '- secret\n');
    put(join(home, 'notes', 'key.txt'), 'secret\n');
    const { files, skipped } = await repoSources(repo('milestone'), home, [], true);
    expect(files).toHaveLength(1);
    expect(skipped).toEqual([
      { path: join(home, '.ssh', 'notes.md'), reason: 'points into a folder that holds credentials' },
    ]);
  });
});

describe('settleImports', () => {
  const file = (path: string, repoId: string | null, extra: Partial<SourceFile> = {}): SourceFile => ({
    kind: 'claude-md',
    path,
    repoId,
    loaders: ['claude', 'cursor'],
    content: '- Money is stored in cents\n',
    writtenAt: null,
    ...extra,
  });

  it("keeps a file another repo imports as its own repo's, once, with the importer in importedBy", () => {
    const harbor = file('/h/harbor/CLAUDE.md', 'harbor');
    const read = [
      file('/h/milestone/CLAUDE.md', 'milestone'),
      file('/h/harbor/CLAUDE.md', 'milestone', { imported: true, loaders: ['claude'] }),
      harbor,
    ];
    const settled = settleImports(read);
    expect(settled.map((f) => [f.path, f.repoId])).toEqual([
      ['/h/milestone/CLAUDE.md', 'milestone'],
      ['/h/harbor/CLAUDE.md', 'harbor'],
    ]);
    const kept = settled.find((f) => f.path === '/h/harbor/CLAUDE.md');
    expect(kept?.importedBy).toEqual(['milestone']);
    // Its own readers in harbor, untouched: no agent is added for the import.
    expect(kept?.loaders).toEqual(['claude', 'cursor']);
  });

  it('gives a file no repo holds to the first repo that imports it, the others in importedBy', () => {
    const settled = settleImports([
      file('/h/notes/style.md', 'api', { imported: true, loaders: ['claude'] }),
      file('/h/notes/style.md', 'web', { imported: true, loaders: ['claude'] }),
      file('/h/notes/style.md', 'web', { imported: true, loaders: ['claude'] }),
    ]);
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ repoId: 'api', loaders: ['claude'], importedBy: ['web'] });
    expect(settled[0]?.imported).toBeUndefined();
  });

  it('drops an import of a machine-wide file: it is listed once, as that file', () => {
    const settled = settleImports([
      file('/h/.claude/CLAUDE.md', null, { kind: 'global-claude-md' }),
      file('/h/.claude/CLAUDE.md', 'api', { imported: true, loaders: ['claude'] }),
    ]);
    expect(settled).toEqual([file('/h/.claude/CLAUDE.md', null, { kind: 'global-claude-md' })]);
  });
});

describe('externalImportsApproved', () => {
  it("lists the projects where Claude Code was told yes, and nothing for a missing or broken file", async () => {
    const config = join(home, 'claude-config.json');
    put(
      config,
      JSON.stringify({
        projects: {
          '/w/milestone': { hasClaudeMdExternalIncludesApproved: true },
          '/w/harbor': { hasClaudeMdExternalIncludesApproved: false },
          '/w/odd': null,
        },
      })
    );
    expect([...(await externalImportsApproved({ path: config, root: home }))]).toEqual(['/w/milestone']);
    expect((await externalImportsApproved({ path: join(home, 'none.json'), root: home })).size).toBe(0);
    put(config, '{ not json');
    expect((await externalImportsApproved({ path: config, root: home })).size).toBe(0);
  });
});

describe('contextCosts: what Claude loads through imports before every message', () => {
  const HARBOR = '- Money is stored in cents\n- Never force push\n';
  const STYLE = '- Short sentences\n';

  beforeEach(() => {
    put(join(home, 'harbor', 'CLAUDE.md'), HARBOR);
    put(join(home, 'milestone', 'docs', 'style.md'), STYLE);
    // Both top files import style.md: it is counted once.
    put(join(home, 'milestone', 'CLAUDE.md'), '- Ship on Sunday\n@~/harbor/CLAUDE.md\n@docs/style.md\n');
    put(join(home, 'milestone', 'CLAUDE.local.md'), '@docs/style.md\n');
  });

  const costs = (approved: boolean): Promise<ContextCost[]> =>
    contextCosts(
      ['claude', 'cursor'],
      [{ id: 'milestone', name: 'milestone', path: join(home, 'milestone') }],
      { home, claudeDir: join(home, 'agent-claude'), codexDir: join(home, 'agent-codex'), cursorDir: join(home, 'agent-cursor') },
      () => 'milestone',
      undefined,
      () => approved
    );
  const importedParts = (all: readonly ContextCost[], agent: string): ContextCost['parts'] =>
    (all.find((cost) => cost.agent === agent)?.parts ?? []).filter((part) => part.label.startsWith('Imported: '));

  it('counts each imported file once in the project that imports it, for Claude only', async () => {
    const all = await costs(true);
    expect(importedParts(all, 'claude')).toEqual([
      { label: 'Imported: ~/harbor/CLAUDE.md', path: join(home, 'harbor', 'CLAUDE.md'), tokens: estimateTokens(HARBOR), measured: true },
      { label: 'Imported: docs/style.md', path: join(home, 'milestone', 'docs', 'style.md'), tokens: estimateTokens(STYLE), measured: true },
    ]);
    // Cursor reads the CLAUDE.md itself but follows no import.
    expect(importedParts(all, 'cursor')).toEqual([]);
  });

  it('counts an import from outside the project only where the person said yes in Claude Code', async () => {
    expect(importedParts(await costs(false), 'claude').map((part) => part.label)).toEqual(['Imported: docs/style.md']);
  });
});

describe("the global CLAUDE.md's own imports", () => {
  const PERSONAL = '- Answer in plain words\n@more.md\n@~/.ssh/notes.md\n';
  const MORE = '- Never em dashes\n@personal.md\n';

  beforeEach(() => {
    // The person's own file: Claude Code loads its imports in every project, asking no project.
    put(join(home, 'agent-claude', 'CLAUDE.md'), '- Be brief\n@~/dotfiles/personal.md\n');
    put(join(home, 'dotfiles', 'personal.md'), PERSONAL);
    // Imports personal.md back: the cycle ends.
    put(join(home, 'dotfiles', 'more.md'), MORE);
    put(join(home, '.ssh', 'notes.md'), '- secret\n');
  });

  const paths = () => ({
    home,
    claudeDir: join(home, 'agent-claude'),
    codexDir: join(home, 'agent-codex'),
    cursorDir: join(home, 'agent-cursor'),
  });

  it('lists what it imports, and what those import, as global files Claude reads everywhere', async () => {
    const { files, skipped } = await machineSources(paths(), () => null);
    const global = files.filter((file) => file.kind === 'global-claude-md');
    expect(global.map((file) => file.path)).toEqual([
      join(home, 'agent-claude', 'CLAUDE.md'),
      join(home, 'dotfiles', 'personal.md'),
      join(home, 'dotfiles', 'more.md'),
    ]);
    for (const file of global) {
      expect(file.repoId).toBeNull();
      // OpenCode reads the global CLAUDE.md itself when it has no global AGENTS.md, never its imports.
      expect(file.loaders).toEqual(file === global[0] ? ['claude', 'opencode'] : ['claude']);
    }
    expect(skipped).toEqual([
      { path: join(home, '.ssh', 'notes.md'), reason: 'points into a folder that holds credentials' },
    ]);
  });

  it('counts them before every message in every project, for Claude only, once even when a project imports one too', async () => {
    put(join(home, 'web', 'CLAUDE.md'), '@~/dotfiles/more.md\n');
    put(join(home, 'api', 'CLAUDE.md'), '- Run the api tests\n');
    const all = await contextCosts(
      ['claude', 'cursor'],
      [
        { id: 'web', name: 'web', path: join(home, 'web') },
        { id: 'api', name: 'api', path: join(home, 'api') },
      ],
      paths(),
      (repo) => repo.id,
      undefined,
      () => true
    );
    const imported = (repoId: string, agent: string): string[] =>
      (all.find((cost) => cost.repoId === repoId && cost.agent === agent)?.parts ?? [])
        .filter((part) => part.label.startsWith('Imported: '))
        .map((part) => part.label);
    expect(imported('api', 'claude')).toEqual(['Imported: ~/dotfiles/personal.md', 'Imported: ~/dotfiles/more.md']);
    expect(imported('web', 'claude')).toEqual(['Imported: ~/dotfiles/more.md', 'Imported: ~/dotfiles/personal.md']);
    expect(imported('api', 'cursor')).toEqual([]);
    const personal = all
      .find((cost) => cost.repoId === 'api' && cost.agent === 'claude')
      ?.parts.find((part) => part.label === 'Imported: ~/dotfiles/personal.md');
    expect(personal?.tokens).toBe(estimateTokens(PERSONAL));
  });
});
