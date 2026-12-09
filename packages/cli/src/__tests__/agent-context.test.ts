// `harbor context --agent <id>`: the Tools page's count, read from the scan the
// page itself is built from (`snapshot.context`, which `costView` passes on part
// by part). A fake scan stands in, so nothing on this Mac is read.

import { describe, expect, it } from 'vitest';

import { renderAgentContext, runAgentContext } from '../commands/context.js';
import type { ContextCost, KnowledgeRepo } from '../knowledge/contract.js';

const REPOS: KnowledgeRepo[] = [
  { id: 'r-api', name: 'api', path: '/nowhere/api' },
  { id: 'r-web', name: 'web', path: '/nowhere/web' },
];

const CONTEXT: ContextCost[] = [
  {
    agent: 'claude',
    repoId: 'r-api',
    parts: [
      { label: 'CLAUDE.md', path: '/nowhere/api/CLAUDE.md', tokens: 1200, measured: true },
      { label: 'Skills', path: null, tokens: 340, measured: false },
      { label: 'MCP tools', path: null, tokens: null, measured: false },
    ],
  },
  {
    agent: 'claude',
    repoId: 'r-web',
    parts: [{ label: 'CLAUDE.md', path: '/nowhere/web/CLAUDE.md', tokens: 90, measured: true }],
  },
  { agent: 'codex', repoId: 'r-api', parts: [{ label: 'AGENTS.md', path: '/nowhere/api/AGENTS.md', tokens: 50, measured: true }] },
];

const scan = async (): Promise<{ repos: KnowledgeRepo[]; context: ContextCost[] }> => ({ repos: REPOS, context: CONTEXT });

describe('harbor context --agent', () => {
  it("shows the page's parts for the first project measured, and says when a part is not measured", async () => {
    const result = await runAgentContext({ cwd: '/elsewhere', agent: 'Claude', scan });
    expect(result.repo.name).toBe('api');
    expect(result.parts).toEqual(CONTEXT[0]!.parts);
    expect(result.tokens).toBe(1540);
    const out = renderAgentContext(result);
    expect(out).toContain('What claude reads at the start of every chat in api, as the Tools page counts it:');
    expect(out).toMatch(/CLAUDE\.md +1,200 +\/nowhere\/api\/CLAUDE\.md/);
    expect(out).toMatch(/Skills +~340\n/);
    expect(out).toMatch(/MCP tools +-\n/);
    expect(out).toContain('At least 1,540 tokens every chat.');
  });

  it('--project picks a project by name', async () => {
    const result = await runAgentContext({ cwd: '/elsewhere', agent: 'claude', project: 'web', scan });
    expect(result.tokens).toBe(90);
    expect(renderAgentContext(result)).toContain('90 tokens every chat.');
  });

  it('refuses an agent that is not one, or one not on this computer, and a project with no count', async () => {
    await expect(runAgentContext({ cwd: '/', agent: 'vim', scan })).rejects.toThrow('There is no agent "vim"');
    await expect(runAgentContext({ cwd: '/', agent: 'cursor', scan })).rejects.toThrow('did not find cursor');
    await expect(runAgentContext({ cwd: '/', agent: 'codex', project: 'web', scan })).rejects.toThrow('no count for codex in web');
    await expect(runAgentContext({ cwd: '/', agent: 'codex', project: 'nope', scan })).rejects.toThrow('no project "nope"');
  });
});
