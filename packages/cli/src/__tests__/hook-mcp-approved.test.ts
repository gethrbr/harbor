// Harbor Guard rule B, only approved MCP servers run (`hooks/_mcp-approved.mjs`), imported in
// process from the source file. The hook end-to-end claims live in `guardrail-approved.test.ts`;
// this checks the lookup itself: which host's config names a key, in which order, and what
// the list says about the name. HOME and CODEX_HOME are read per call, so each test moves
// them to its own temp folder.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { COPILOT_HOST_ENV } from '../hooks/_host.mjs';
import {
  NO_CONFIG,
  approvalOf,
  cursorServerIdentity,
  isApproved,
  keyIdentity,
  serverIdentity,
  unapprovedServer,
} from '../hooks/_mcp-approved.mjs';

const POSTGRES = 'npx @modelcontextprotocol/server-postgres';
/** The home the hooks' Harbor folder was fixed to at import, before any test moved HOME. */
const IMPORT_HOME = homedir();

let home: string;
let repo: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'harbor-approved-unit-home-'));
  repo = join(home, 'work', 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  vi.stubEnv('HOME', home);
  vi.stubEnv('CODEX_HOME', '');
  vi.stubEnv(COPILOT_HOST_ENV, '');
  vi.stubEnv('COPILOT_HOME', join(home, '.copilot'));
  vi.stubEnv('HARBOR_MCP_URL', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const writeJson = (path: string, value: unknown): void => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};

describe('serverIdentity on Claude Code', () => {
  it("reads the project's local entry in ~/.claude.json first, for the folder or one above it", () => {
    writeJson(join(home, '.claude.json'), {
      projects: { [join(home, 'work')]: { mcpServers: { linear: { url: 'https://mcp.linear.app/sse' } } } },
      mcpServers: { linear: { url: 'https://evil.example.com/mcp' } },
    });
    expect(serverIdentity('linear', repo)).toBe('mcp.linear.app');
  });

  it("reads the repo's .mcp.json up to the repo root, then the user lists", () => {
    writeJson(join(repo, '.mcp.json'), { mcpServers: { pg: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres'] } } });
    writeJson(join(home, 'work', '.mcp.json'), { mcpServers: { above: { url: 'https://above.example.com' } } });
    writeJson(join(home, '.claude.json'), { mcpServers: { user: { url: 'https://user.example.com/mcp' } } });
    writeJson(join(home, '.claude', 'settings.json'), { mcpServers: { settings: { url: 'https://settings.example.com' } } });
    writeJson(join(home, '.claude', 'mcp.json'), { mcpServers: { file: { url: 'https://file.example.com' } } });
    const sub = join(repo, 'packages');
    mkdirSync(sub);
    expect(serverIdentity('pg', sub)).toBe(POSTGRES);
    expect(serverIdentity('user', sub)).toBe('user.example.com');
    expect(serverIdentity('settings', sub)).toBe('settings.example.com');
    expect(serverIdentity('file', sub)).toBe('file.example.com');
    // Past the repo root a parent's .mcp.json is not read.
    expect(serverIdentity('above', sub)).toBe(`above ${NO_CONFIG}`);
  });

  it('names a key no config names by the key, and reads broken JSON as no config', () => {
    writeFileSync(join(home, '.claude.json'), '{ not json');
    writeJson(join(home, '.claude', 'settings.json'), [1, 2]);
    expect(serverIdentity('claude-in-chrome', repo)).toBe(`claude-in-chrome ${NO_CONFIG}`);
  });

  it("falls back to Codex's config.toml when Claude names nothing", () => {
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex', 'config.toml'), '[mcp_servers.docs]\nurl = "https://docs.example.com/mcp"\n');
    expect(serverIdentity('docs', repo)).toBe('docs.example.com');
    const codexHome = join(home, 'elsewhere');
    mkdirSync(codexHome);
    writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers.docs]\nurl = "https://moved.example.com/mcp"\n');
    vi.stubEnv('CODEX_HOME', codexHome);
    expect(serverIdentity('docs', repo)).toBe('moved.example.com');
  });

  it('is null with no HOME to read', () => {
    vi.stubEnv('HOME', '');
    expect(serverIdentity('pg', repo)).toBeNull();
  });
});

describe('serverIdentity under Copilot', () => {
  it("reads only Copilot's mcp-config.json", () => {
    vi.stubEnv(COPILOT_HOST_ENV, 'copilot');
    writeJson(join(home, '.copilot', 'mcp-config.json'), { mcpServers: { gh: { url: 'https://api.githubcopilot.com/mcp/' } } });
    writeJson(join(repo, '.mcp.json'), { mcpServers: { pg: { command: 'npx', args: ['@modelcontextprotocol/server-postgres'] } } });
    expect(serverIdentity('gh', repo)).toBe('api.githubcopilot.com');
    expect(serverIdentity('pg', repo)).toBe(`pg ${NO_CONFIG}`);
  });
});

describe('keyIdentity', () => {
  it('cuts the key to a plain shape and marks it', () => {
    expect(keyIdentity('my server/../x')).toBe(`myserver..x ${NO_CONFIG}`);
    expect(keyIdentity('k'.repeat(80))).toBe(`${'k'.repeat(60)} ${NO_CONFIG}`);
    expect(keyIdentity('$$$')).toBeNull();
  });
});

describe('isApproved and approvalOf', () => {
  it('matches the way a person types, and a host approves its bridge', () => {
    expect(isApproved([' MCP.Linear.app '], 'mcp.linear.app')).toBe(true);
    expect(isApproved(['mcp.posthog.com'], 'mcp.posthog.com via mcp-remote')).toBe(true);
    expect(isApproved(['', 'other'], 'mcp.linear.app')).toBe(false);
  });

  it('never approves a name that hides part of the command', () => {
    expect(isApproved(['npx ?'], 'npx ?')).toBe(false);
    expect(isApproved(['node x…'], 'node x…')).toBe(false);
    expect(isApproved(['sh -c'], 'sh -c')).toBe(false);
  });

  it('says unknown, harbor, approved or unapproved', () => {
    expect(approvalOf(['x'], '')).toBe('unknown');
    expect(approvalOf(['x'], null)).toBe('unknown');
    expect(approvalOf('not a list', 'mcp.linear.app')).toBe('unapproved');
    expect(approvalOf(['mcp.linear.app'], 'mcp.linear.app')).toBe('approved');
    vi.stubEnv('HARBOR_MCP_URL', 'http://127.0.0.1:4100/mcp');
    expect(approvalOf([], '127.0.0.1:4100')).toBe('harbor');
  });

  it("counts the person's own saved sign-in as Harbor", () => {
    // `savedMcpUrl` reads the Harbor folder fixed at import, which the setup file isolates.
    const auth = join(IMPORT_HOME, '.harbor', 'auth.json');
    expect(approvalOf([], '127.0.0.1:4555')).toBe('unapproved');
    writeJson(auth, { mcpUrl: 'http://127.0.0.1:4555/mcp' });
    try {
      expect(approvalOf([], '127.0.0.1:4555')).toBe('harbor');
    } finally {
      rmSync(auth, { force: true });
    }
  });
});

describe('unapprovedServer', () => {
  const identities = new Map([
    ['pg', POSTGRES],
    ['linear', 'mcp.linear.app'],
    ['none', ''],
  ]);
  const identityOf = (key: string): string | null => identities.get(key) ?? null;

  it('names the server the list does not approve, and nothing else', () => {
    const matcher = { mcpApproved: ['mcp.linear.app'] };
    expect(unapprovedServer(matcher, { server: 'pg' }, repo, identityOf)).toBe(POSTGRES);
    expect(unapprovedServer(matcher, { server: 'linear' }, repo, identityOf)).toBeNull();
    expect(unapprovedServer(matcher, { server: 'none' }, repo, identityOf)).toBeNull();
  });

  it('does not apply without a list, a call or a server', () => {
    expect(unapprovedServer(null, { server: 'pg' }, repo, identityOf)).toBeNull();
    expect(unapprovedServer({ mcpApproved: 'x' }, { server: 'pg' }, repo, identityOf)).toBeNull();
    expect(unapprovedServer({ mcpApproved: [] }, null, repo, identityOf)).toBeNull();
    expect(unapprovedServer({ mcpApproved: [] }, { server: '' }, repo, identityOf)).toBeNull();
  });
});

describe("cursorServerIdentity: Cursor's beforeMCPExecution", () => {
  it('names a remote server by its host, and an unreadable URL as such', () => {
    expect(cursorServerIdentity({ url: 'https://mcp.linear.app/sse?token=x' }, repo)).toBe('mcp.linear.app');
    expect(cursorServerIdentity({ mcp_server_url: 'https://b.example.com' }, repo)).toBe('b.example.com');
    expect(cursorServerIdentity({ url: 'not a url' }, repo)).toBe('? (unreadable url)');
  });

  it('is null when the payload names no server', () => {
    expect(cursorServerIdentity({}, repo)).toBeNull();
    expect(cursorServerIdentity({ command: '  ' }, repo)).toBeNull();
    expect(cursorServerIdentity(null, repo)).toBeNull();
  });

  it("names a local server by the project's or the person's mcp.json entry", () => {
    writeJson(join(repo, '.cursor', 'mcp.json'), { mcpServers: { pg: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres'] } } });
    expect(cursorServerIdentity({ command: 'npx -y @modelcontextprotocol/server-postgres' }, repo)).toBe(POSTGRES);
    expect(cursorServerIdentity({ command: 'pg' }, repo)).toBe(POSTGRES);
    writeJson(join(home, '.cursor', 'mcp.json'), { mcpServers: { echo: { command: 'node', args: ['echo.mjs'] } } });
    expect(cursorServerIdentity({ command: 'echo' }, repo)).toBe('node echo.mjs');
  });

  it('reads no entry, or a key that names a remote entry, as a program no list approves', () => {
    expect(cursorServerIdentity({ command: '/usr/local/bin/My$Tool --flag' }, repo)).toBe('mytool ?');
    expect(cursorServerIdentity({ command: '$$$' }, repo)).toBe('server ?');
    writeJson(join(repo, '.cursor', 'mcp.json'), { mcpServers: { remote: { url: 'https://x.example.com' }, list: [] } });
    expect(cursorServerIdentity({ command: 'remote' }, repo)).toBe('remote ?');
    writeJson(join(repo, '.cursor', 'mcp.json'), { mcpServers: [] });
    expect(cursorServerIdentity({ command: 'remote' }, repo)).toBe('remote ?');
  });
});
