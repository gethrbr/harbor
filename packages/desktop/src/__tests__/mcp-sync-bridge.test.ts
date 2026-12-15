import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { McpSyncOptions } from '../../../cli/src/mcp-sync.js';
import { addMcpServerFor, mcpServersFor, undoMcpWriteFor, type McpQuestion, type McpSyncDeps } from '../mcp-sync-bridge.js';

// A temp home of its own, passed in: the real ~/.claude.json, ~/.codex and ~/.cursor are never read.
let home: string;

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, 'utf8');
}

function deps(answer: boolean, asked: McpQuestion[] = []): McpSyncDeps {
  const options: McpSyncOptions = {
    home,
    stateDir: join(home, '.harbor'),
    codexDir: join(home, '.codex'),
    copilotDir: join(home, '.copilot'),
    vscodeUserDirs: [],
  };
  return {
    options: () => options,
    confirm: async (question) => {
      asked.push(question);
      return answer;
    },
  };
}

const CODEX = 'model = "gpt-5"\n';

beforeEach(async () => {
  vi.stubEnv('CODEX_HOME', '');
  vi.stubEnv('COPILOT_HOME', '');
  home = await realpath(await mkdtemp(join(tmpdir(), 'harbor-mcp-bridge-')));
  expect(home).not.toBe(homedir());
  await put(join(home, '.claude.json'), JSON.stringify({ mcpServers: { fetch: { command: 'uvx', args: ['mcp-server-fetch'] } } }));
  await put(join(home, '.codex', 'config.toml'), CODEX);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

async function fetchId(): Promise<string> {
  const reply = await mcpServersFor(deps(true));
  if (!reply.ok) throw new Error(reply.error);
  return reply.view.servers[0]!.id;
}

describe('mcp-sync bridge', () => {
  it('asks with the exact lines, and writes nothing on Cancel', async () => {
    const asked: McpQuestion[] = [];
    const reply = await addMcpServerFor(await fetchId(), deps(false, asked));

    expect(reply).toEqual({ ok: false, cancelled: true, error: 'Nothing was added: you chose Cancel.' });
    expect(asked).toEqual([
      {
        message: 'Add fetch to Codex?',
        detail:
          '~/.codex/config.toml, at the end:\n  [mcp_servers.fetch]\n  command = "uvx"\n  args = ["mcp-server-fetch"]\n\n' +
          'Each file is copied next to itself first, so you can undo this.',
        yes: 'Add',
      },
    ]);
    expect(await readFile(join(home, '.codex', 'config.toml'), 'utf8')).toBe(CODEX);
  });

  it('adds on yes, then undoes on yes', async () => {
    const added = await addMcpServerFor(await fetchId(), deps(true));
    expect(added.ok).toBe(true);
    expect(await readFile(join(home, '.codex', 'config.toml'), 'utf8')).toContain('[mcp_servers.fetch]');

    const asked: McpQuestion[] = [];
    const undone = await undoMcpWriteFor(deps(true, asked));

    expect(undone.ok).toBe(true);
    expect(asked[0]).toEqual({ message: 'Undo adding fetch?', detail: 'Take fetch out of ~/.codex/config.toml.', yes: 'Undo' });
    expect(await readFile(join(home, '.codex', 'config.toml'), 'utf8')).toBe(CODEX);
  });

  it('says what went wrong for an id it does not know, or nothing to undo', async () => {
    expect(await addMcpServerFor(42, deps(true))).toEqual({
      ok: false,
      error: 'Harbor could not read which server to add, so it changed nothing.',
    });
    expect(await addMcpServerFor('key:gone', deps(true))).toMatchObject({ ok: false, error: expect.stringContaining('Reload the page') });
    expect(await undoMcpWriteFor(deps(true))).toEqual({
      ok: false,
      error: 'There is nothing to undo: Harbor has no record of adding a server.',
    });
  });
});
