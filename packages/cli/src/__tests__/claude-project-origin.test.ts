import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ORIGIN_HEADER,
  installProjectOrigin,
  mergeMcpServer,
  mergeProjectMcpServer,
  projectEntryIsCurrent,
  removeMcpServer,
} from '../providers/claude.js';

const REPO = '/Users/dev/acme-api';
const ORIGIN = 'https://github.com/acme/acme-api';

const parse = (s: string): Record<string, unknown> =>
  JSON.parse(s) as Record<string, unknown>;

const projectEntry = (out: Record<string, unknown>, path = REPO) =>
  (
    (
      (out.projects as Record<string, Record<string, unknown>>)[path]
        .mcpServers as Record<string, unknown>
    ).harbor as { headers: Record<string, string>; url: string }
  );

describe('mergeProjectMcpServer', () => {
  it('files the repo under its own project key, with the origin header', () => {
    const out = parse(
      mergeProjectMcpServer('', {
        repoPath: REPO,
        mcpUrl: 'http://mcp',
        token: 'tok',
        originUrl: ORIGIN,
      })
    );

    expect(projectEntry(out)).toEqual({
      type: 'http',
      url: 'http://mcp',
      headers: { Authorization: 'Bearer tok', [ORIGIN_HEADER]: ORIGIN },
    });
  });

  it('merges into the project Claude Code already keeps, deleting nothing', () => {
    const existing = JSON.stringify({
      projects: {
        [REPO]: {
          allowedTools: ['Bash(ls)'],
          history: [{ display: 'a prompt' }],
        },
        '/Users/dev/other': { allowedTools: [] },
      },
    });

    const out = parse(
      mergeProjectMcpServer(existing, {
        repoPath: REPO,
        mcpUrl: 'http://mcp',
        token: 'tok',
        originUrl: ORIGIN,
      })
    );

    const projects = out.projects as Record<string, Record<string, unknown>>;
    expect(projects[REPO].allowedTools).toEqual(['Bash(ls)']);
    expect(projects[REPO].history).toEqual([{ display: 'a prompt' }]);
    expect(projects['/Users/dev/other']).toEqual({ allowedTools: [] });
    expect(projectEntry(out).headers[ORIGIN_HEADER]).toBe(ORIGIN);
  });

  it('leaves a foreign MCP server in the same project alone', () => {
    const existing = JSON.stringify({
      projects: { [REPO]: { mcpServers: { linear: { type: 'http', url: 'http://linear' } } } },
    });

    const out = parse(
      mergeProjectMcpServer(existing, {
        repoPath: REPO,
        mcpUrl: 'http://mcp',
        token: 'tok',
        originUrl: ORIGIN,
      })
    );

    const servers = (out.projects as Record<string, Record<string, unknown>>)[REPO]
      .mcpServers as Record<string, unknown>;
    expect(servers.linear).toEqual({ type: 'http', url: 'http://linear' });
    expect(servers.harbor).toBeDefined();
  });

  it('is idempotent: a re-run replaces rather than accumulates', () => {
    const once = mergeProjectMcpServer('', {
      repoPath: REPO,
      mcpUrl: 'http://mcp',
      token: 'tok',
      originUrl: ORIGIN,
    });
    expect(
      mergeProjectMcpServer(once, {
        repoPath: REPO,
        mcpUrl: 'http://mcp',
        token: 'tok',
        originUrl: ORIGIN,
      })
    ).toBe(once);
  });
});

describe('the rotation sweep', () => {
  it('re-stamps the bearer on every project entry', () => {
    const installed = mergeProjectMcpServer(
      mergeMcpServer('', 'http://mcp', 'old'),
      { repoPath: REPO, mcpUrl: 'http://mcp', token: 'old', originUrl: ORIGIN }
    );

    const out = parse(mergeMcpServer(installed, 'http://mcp', 'fresh'));

    expect(
      ((out.mcpServers as Record<string, { headers: Record<string, string> }>).harbor)
        .headers.Authorization
    ).toBe('Bearer fresh');
    expect(projectEntry(out).headers.Authorization).toBe('Bearer fresh');
  });

  it('leaves every project entry its own origin', () => {
    let config = mergeMcpServer('', 'http://mcp', 'old');
    config = mergeProjectMcpServer(config, {
      repoPath: REPO,
      mcpUrl: 'http://mcp',
      token: 'old',
      originUrl: ORIGIN,
    });
    config = mergeProjectMcpServer(config, {
      repoPath: '/Users/dev/acme-site',
      mcpUrl: 'http://mcp',
      token: 'old',
      originUrl: 'https://github.com/acme/acme-site',
    });

    const out = parse(mergeMcpServer(config, 'http://mcp', 'fresh'));

    expect(projectEntry(out).headers[ORIGIN_HEADER]).toBe(ORIGIN);
    expect(
      projectEntry(out, '/Users/dev/acme-site').headers[ORIGIN_HEADER]
    ).toBe('https://github.com/acme/acme-site');
  });
});

describe('removeMcpServer', () => {
  /** A user-scope-only removal would leave every repo still wired to us. */
  it('clears the project entries too', () => {
    const installed = mergeProjectMcpServer(
      mergeMcpServer('', 'http://mcp', 'tok'),
      { repoPath: REPO, mcpUrl: 'http://mcp', token: 'tok', originUrl: ORIGIN }
    );

    const out = parse(removeMcpServer(installed));

    expect(out.mcpServers).toEqual({});
    expect((out.projects as Record<string, unknown>)[REPO]).toBeUndefined();
  });

  it('empties, and keeps, a project entry Claude Code wrote', () => {
    const existing = JSON.stringify({ projects: { [REPO]: { allowedTools: ['Bash(ls)'] } } });
    const installed = mergeProjectMcpServer(mergeMcpServer(existing, 'http://mcp', 'tok'), {
      repoPath: REPO,
      mcpUrl: 'http://mcp',
      token: 'tok',
      originUrl: ORIGIN,
    });

    const out = parse(removeMcpServer(installed));

    expect((out.projects as Record<string, unknown>)[REPO]).toEqual({
      allowedTools: ['Bash(ls)'],
      mcpServers: {},
    });
  });

  it('leaves a foreign project-scoped server behind', () => {
    const existing = JSON.stringify({
      mcpServers: { harbor: { type: 'http', url: 'http://mcp', headers: {} } },
      projects: {
        [REPO]: {
          allowedTools: ['Bash(ls)'],
          mcpServers: {
            harbor: { type: 'http', url: 'http://mcp', headers: {} },
            linear: { type: 'http', url: 'http://linear' },
          },
        },
      },
    });

    const out = parse(removeMcpServer(existing));

    const project = (out.projects as Record<string, Record<string, unknown>>)[REPO];
    expect(project.mcpServers).toEqual({ linear: { type: 'http', url: 'http://linear' } });
    expect(project.allowedTools).toEqual(['Bash(ls)']);
  });
});

describe('projectEntryIsCurrent', () => {
  const opts = { mcpUrl: 'http://mcp', token: 'tok', originUrl: ORIGIN };

  it('is false when the project has no entry of ours at all', () => {
    expect(projectEntryIsCurrent('{}', REPO, opts)).toBe(false);
    expect(projectEntryIsCurrent('', REPO, opts)).toBe(false);
  });

  it('is false when the entry carries a different origin', () => {
    const existing = mergeProjectMcpServer('', {
      repoPath: REPO,
      mcpUrl: 'http://mcp',
      token: 'tok',
      originUrl: 'https://github.com/acme/other',
    });

    expect(projectEntryIsCurrent(existing, REPO, opts)).toBe(false);
  });

  it('is false when the origin matches but the bearer has rotated', () => {
    const existing = mergeProjectMcpServer('', {
      repoPath: REPO,
      mcpUrl: 'http://mcp',
      token: 'stale',
      originUrl: ORIGIN,
    });

    expect(projectEntryIsCurrent(existing, REPO, opts)).toBe(false);
  });

  it('is true only for the exact entry we would write', () => {
    const existing = mergeProjectMcpServer('', {
      repoPath: REPO,
      ...opts,
    });

    expect(projectEntryIsCurrent(existing, REPO, opts)).toBe(true);
  });

  it('answers about THIS repo, not any repo carrying an entry', () => {
    const existing = mergeProjectMcpServer('', {
      repoPath: '/Users/dev/elsewhere',
      ...opts,
    });

    expect(projectEntryIsCurrent(existing, REPO, opts)).toBe(false);
  });

  it('survives a `.claude.json` that is not JSON', () => {
    expect(projectEntryIsCurrent('{ half written', REPO, opts)).toBe(false);
  });
});

describe('installProjectOrigin', () => {
  let home: string;
  const configPath = (): string => join(home, '.claude.json');
  const seed = (body: unknown): Promise<void> =>
    writeFile(configPath(), `${JSON.stringify(body, null, 2)}\n`, 'utf8');

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'harbor-project-origin-'));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const userScope = {
    mcpServers: {
      harbor: { type: 'http', url: 'http://mcp', headers: { Authorization: 'Bearer tok' } },
    },
  };

  it('gives an already-installed machine this repo’s origin', async () => {
    await seed(userScope);

    await installProjectOrigin({ repoPath: REPO, originUrl: ORIGIN, home });

    const out = parse(await readFile(configPath(), 'utf8'));
    expect(projectEntry(out).headers[ORIGIN_HEADER]).toBe(ORIGIN);
  });

  it('does not touch the file when the entry is already current', async () => {
    await seed(userScope);
    await installProjectOrigin({ repoPath: REPO, originUrl: ORIGIN, home });
    const written = `${await readFile(configPath(), 'utf8')}\n// sentinel`;
    await writeFile(configPath(), written, 'utf8');

    await installProjectOrigin({ repoPath: REPO, originUrl: ORIGIN, home });

    expect(await readFile(configPath(), 'utf8')).toBe(written);
  });

  it('no-ops when the machine has no user-scope entry to read a token from', async () => {
    await seed({ projects: {} });

    expect(await installProjectOrigin({ repoPath: REPO, originUrl: ORIGIN, home })).toBeNull();
    expect(parse(await readFile(configPath(), 'utf8')).projects).toEqual({});
  });

  it('no-ops on a repo with no origin', async () => {
    await seed(userScope);

    expect(await installProjectOrigin({ repoPath: REPO, originUrl: '', home })).toBeNull();
  });
});
