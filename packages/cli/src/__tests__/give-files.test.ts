// Where "Give" writes for an agent that reads no file of a project yet: the
// scan sends each agent's file per project and for every project.

import { describe, expect, it } from 'vitest';

import type { KnowledgeRepo } from '../knowledge/contract.js';
import { giveFilesOf } from '../knowledge/give-files.js';

const REPO: KnowledgeRepo = { id: 'docs', name: 'docs', path: '/u/code/docs' };
const FOLDERS = {
  claudeDir: '/u/.claude',
  codexDir: '/u/.codex',
  geminiDir: '/u/.gemini',
  openCodeConfigDir: '/u/.config/opencode',
  antigravityDir: '/u/.gemini',
};

describe('giveFilesOf', () => {
  it("names each agent's own file, in the project and for every project", () => {
    const files = giveFilesOf(
      ['claude', 'codex', 'cursor', 'copilot', 'gemini', 'opencode'],
      [REPO],
      FOLDERS,
      ['GEMINI.md'],
      new Map()
    );
    expect(files).toEqual([
      { agent: 'claude', repoId: null, path: '/u/.claude/CLAUDE.md' },
      { agent: 'claude', repoId: 'docs', path: '/u/code/docs/CLAUDE.md' },
      { agent: 'codex', repoId: null, path: '/u/.codex/AGENTS.md' },
      { agent: 'codex', repoId: 'docs', path: '/u/code/docs/AGENTS.md' },
      // Cursor and Copilot keep no rules file for every project.
      { agent: 'cursor', repoId: 'docs', path: '/u/code/docs/AGENTS.md' },
      { agent: 'copilot', repoId: 'docs', path: '/u/code/docs/AGENTS.md' },
      { agent: 'gemini', repoId: null, path: '/u/.gemini/GEMINI.md' },
      { agent: 'gemini', repoId: 'docs', path: '/u/code/docs/GEMINI.md' },
      { agent: 'opencode', repoId: null, path: '/u/.config/opencode/AGENTS.md' },
      { agent: 'opencode', repoId: 'docs', path: '/u/code/docs/AGENTS.md' },
    ]);
  });

  it("shares AGENTS.md with Gemini CLI where its context.fileName names it, the repo's settings first", () => {
    const files = giveFilesOf(
      ['gemini'],
      [REPO, { id: 'web', name: 'web', path: '/u/code/web' }],
      FOLDERS,
      ['CONTEXT.md', 'AGENTS.md'],
      new Map([['web', ['GEMINI.md']]])
    );
    expect(files).toEqual([
      { agent: 'gemini', repoId: null, path: '/u/.gemini/AGENTS.md' },
      { agent: 'gemini', repoId: 'docs', path: '/u/code/docs/AGENTS.md' },
      { agent: 'gemini', repoId: 'web', path: '/u/code/web/GEMINI.md' },
    ]);
  });

  it('lists nothing for an agent not found here', () => {
    expect(giveFilesOf([], [REPO], FOLDERS, ['GEMINI.md'], new Map())).toEqual([]);
  });
});
