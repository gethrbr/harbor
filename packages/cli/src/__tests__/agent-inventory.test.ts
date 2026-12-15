import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  distinctServers,
  localIdentity,
  parseCodexServers,
  readAgentInventory,
  remoteIdentity,
} from '../agent-inventory.js';
import { renderScan, runScan, scanToJson, versionFrom, type VersionProbe } from '../commands/scan.js';
import { measureContext } from '../context-budget.js';
import { vscodeUserDirs } from '../providers/copilot.js';
import { CLOUD_EDITION } from './_edition.js';

/** Every secret planted below carries this, so one search proves none of them printed. */
const SECRET = 'PLANTED_SECRET';

const NO_AGENTS = { claude: false, codex: false, cursor: false, copilot: false, gemini: false, opencode: false, antigravity: false } as const;
// The four agents these cases were written for; Gemini and OpenCode have their own tests.
const ALL_AGENTS = { claude: true, codex: true, cursor: true, copilot: true, gemini: false, opencode: false, antigravity: false } as const;
const fixedVersion: VersionProbe = async () => '1.2.3';

let home: string;
let repo: string;

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, 'utf8');
}

beforeEach(async () => {
  vi.stubEnv('CODEX_HOME', '');
  vi.stubEnv('COPILOT_HOME', '');
  vi.stubEnv('XDG_CONFIG_HOME', '');
  vi.stubEnv('APPDATA', '');
  home = await mkdtemp(join(tmpdir(), 'harbor-scan-home-'));
  repo = join(home, 'work', 'repo');
  await mkdir(repo, { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

/** One config of every shape the inventory reads, each holding a planted secret. */
async function plantEveryShape(): Promise<void> {
  await put(
    join(home, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: `Bearer ${SECRET}_1` } },
      },
      projects: {
        '/w/a': { mcpServers: { harbor: { type: 'http', url: 'https://mcp.gethrbr.com/mcp', headers: { Authorization: `Bearer ${SECRET}_2` } } } },
        '/w/b': { mcpServers: { harbor: { type: 'http', url: 'https://mcp.gethrbr.com/mcp', headers: { Authorization: `Bearer ${SECRET}_3` } } } },
        '/w/c': { allowedTools: [] },
      },
    })
  );
  await put(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({ mcpServers: { sentry: { command: 'npx', args: ['-y', '@sentry/mcp-server@latest'], env: { SENTRY_AUTH_TOKEN: `${SECRET}_4` } } } })
  );
  await put(
    join(repo, '.mcp.json'),
    JSON.stringify({ mcpServers: { postgres: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres', `postgres://app:${SECRET}_5@db/x`] } } })
  );
  await put(
    join(home, '.cursor', 'mcp.json'),
    `{\n  // the person's own note\n  "mcpServers": {\n    "linear": { "url": "https://mcp.linear.app/sse" },\n    "tool": { "command": "node", "args": ["/opt/tools/server.js", "--token", "${SECRET}_6"] }\n  }\n}\n`
  );
  await put(
    join(home, '.codex', 'config.toml'),
    [
      'model = "gpt"',
      '[mcp_servers.fetch]',
      'command = "uvx"',
      'args = [',
      '  "mcp-server-fetch",',
      ']',
      '[mcp_servers.fetch.env]',
      `API_KEY = "${SECRET}_7"`,
      '[mcp_servers."remote.one"]',
      `url = "https://example.com/mcp?api_key=${SECRET}_8"`,
      '[mcp_servers.plain]',
      'command = "/usr/local/bin/my-server"',
      'bearer_token_env_var = "MY_TOKEN"',
      'enabled = false',
      '[profiles.fast]',
      'model = "small"',
    ].join('\n')
  );
  await put(
    join(home, '.copilot', 'mcp-config.json'),
    JSON.stringify({ mcpServers: { notion: { type: 'http', url: 'https://mcp.notion.com/mcp', headers: { 'X-Api-Key': `${SECRET}_9` } } } })
  );
  await put(
    join(vscodeUserDirs(home)[0]!, 'mcp.json'),
    `{\n  "servers": {\n    "fs": { "command": "docker", "args": ["run", "-i", "--rm", "-e", "GITHUB_TOKEN=${SECRET}_10", "mcp/filesystem:1.0"], },\n  },\n}\n`
  );
}

describe('readAgentInventory', () => {
  it('reads every agent and every shape, and folds copies into one server', async () => {
    await plantEveryShape();
    const { servers, unreadable } = await readAgentInventory({ home, repoPath: repo });
    expect(unreadable).toEqual([]);

    const distinct = distinctServers(servers);
    const summary = distinct
      .map((server) => `${server.agent}:${server.key}=${server.identity}:${server.holdsCredential ? 'cred' : 'none'}${server.enabled ? '' : ':off'}`)
      .sort();
    expect(summary).toEqual([
      'claude:github=api.githubcopilot.com:cred',
      'claude:harbor=mcp.gethrbr.com:cred',
      'claude:postgres=npx @modelcontextprotocol/server-postgres:cred',
      'claude:sentry=npx @sentry/mcp-server:cred',
      'codex:fetch=uvx mcp-server-fetch:cred',
      'codex:plain=my-server (local):none:off',
      'codex:remote.one=example.com:cred',
      'copilot:fs=docker mcp/filesystem:1.0:cred',
      'copilot:notion=mcp.notion.com:cred',
      'cursor:linear=mcp.linear.app:none',
      'cursor:tool=node server.js:cred',
    ]);

    const harbor = distinct.find((server) => server.key === 'harbor');
    expect(harbor?.sources.map((source) => source.project)).toEqual(['/w/a', '/w/b']);
  });

  it('reports a broken file with its cause and still reads the rest', async () => {
    await put(join(home, '.cursor', 'mcp.json'), '{ "mcpServers": { broken');
    await put(join(home, '.copilot', 'mcp-config.json'), '[]');
    await put(join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { ok: { url: 'https://ok.example' } } }));

    const { servers, unreadable } = await readAgentInventory({ home, repoPath: repo });
    expect(servers.map((server) => server.key)).toEqual(['ok']);
    expect(unreadable).toEqual([
      { path: join(home, '.cursor', 'mcp.json'), cause: expect.stringMatching(/^it is not valid JSON/) },
      { path: join(home, '.copilot', 'mcp-config.json'), cause: 'it is valid JSON but not an object' },
    ]);
  });

  it('does not follow a repo config that links out of the repo, to a device, or to a huge file', async () => {
    const outside = join(home, 'private', 'mcp.json');
    await put(outside, JSON.stringify({ mcpServers: { leaked: { url: `https://x.example/?key=${SECRET}` } } }));
    await symlink(outside, join(repo, '.mcp.json'));
    await mkdir(join(repo, '.cursor'), { recursive: true });
    await symlink('/dev/zero', join(repo, '.cursor', 'mcp.json'));
    await put(join(repo, '.vscode', 'mcp.json'), `{ "servers": {} }${' '.repeat(1024 * 1024)}`);

    const { servers, unreadable } = await readAgentInventory({ home, repoPath: repo });
    expect(servers).toEqual([]);
    expect(unreadable).toEqual([
      { path: join(repo, '.mcp.json'), cause: 'it links outside the repo, so it was not read' },
      { path: join(repo, '.cursor', 'mcp.json'), cause: 'it links outside the repo, so it was not read' },
      { path: join(repo, '.vscode', 'mcp.json'), cause: 'it is over 1 MB, so it was not read' },
    ]);
  });

  it('does not read a repo config that is a folder, not a file', async () => {
    await mkdir(join(repo, '.cursor', 'mcp.json'), { recursive: true });
    const { unreadable } = await readAgentInventory({ home, repoPath: repo });
    expect(unreadable).toEqual([{ path: join(repo, '.cursor', 'mcp.json'), cause: 'it is not a regular file, so it was not read' }]);
  });

  it('still reads a repo config that links to another file inside the repo', async () => {
    await put(join(repo, 'config', 'mcp.json'), JSON.stringify({ mcpServers: { ok: { url: 'https://ok.example' } } }));
    await symlink(join(repo, 'config', 'mcp.json'), join(repo, '.mcp.json'));
    const { servers, unreadable } = await readAgentInventory({ home, repoPath: repo });
    expect(unreadable).toEqual([]);
    expect(servers.map((server) => server.key)).toEqual(['ok']);
  });

  it('treats a missing file, an empty file and a file with no server list as nothing', async () => {
    await put(join(home, '.claude.json'), '');
    await put(join(home, '.cursor', 'mcp.json'), '{}');
    const inventory = await readAgentInventory({ home, repoPath: null });
    expect(inventory).toEqual({ servers: [], unreadable: [] });
  });

  it('does not count a value that only names a variable as a credential', async () => {
    await put(
      join(home, '.cursor', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          a: { command: 'npx', args: ['pkg', '--token', '${env:GH_TOKEN}'], env: { API_KEY: '${API_KEY}', NODE_ENV: 'production' } },
          b: { url: 'https://mcp.context7.com/mcp', headers: { Authorization: 'Bearer ${CONTEXT7_API_KEY}' } },
        },
      })
    );
    const { servers } = await readAgentInventory({ home, repoPath: null });
    expect(servers.map((server) => server.holdsCredential)).toEqual([false, false]);
  });
});

describe('identity', () => {
  it.each([
    [['npx', ['-y', '@scope/pkg@1.2.3', '--flag']], 'npx @scope/pkg'],
    [['npx', ['--token', 'abc', 'pkg']], 'npx --token ? pkg'],
    [['npx', ['-p', 'real-pkg', 'bin']], 'npx real-pkg'],
    [['uvx', ['--from', 'git-pkg==1.0', 'run']], 'uvx git-pkg'],
    [['pnpm', ['dlx', 'pkg@2']], 'pnpm dlx pkg'],
    [['C:\\tools\\npx.cmd', ['pkg']], 'npx pkg'],
    [['python3', ['-m', 'mcp_server_time', '--tz', 'UTC']], 'python3 -m mcp_server_time'],
    [['docker', ['run', '-i', '--rm', '-e', 'A=b', '-v', '/x:/y', 'ghcr.io/org/img:tag']], 'docker ghcr.io/org/img:tag'],
    [['/usr/local/bin/server', ['--api-key', 'secret']], 'server (local)'],
    // A spec can be a URL with a credential, an index URL can carry a password, `-c` is code.
    [['npx', ['-y', `https://user:${SECRET}@host.example/pkg.tgz`]], 'npx host.example/pkg.tgz'],
    [['npx', ['-y', `git+https://${SECRET}@github.com/org/repo.git`]], 'npx github.com/org/repo.git'],
    [['uvx', ['--index-url', `https://u:${SECRET}@pypi.example/simple`, 'pkg']], 'uvx --index-url https://pypi.example/… pkg'],
    [['npx', ['-c', `curl -H "Authorization: ${SECRET}" x`]], 'npx -c'],
    [['node', ['-e', `fetch("x?k=${SECRET}")`]], 'node (local)'],
    [['python3', ['-c', `import os; KEY="${SECRET}"`]], 'python3 (local)'],
    [['npx', [`KEY=${SECRET}`]], 'npx (local)'],
    // A program path holding spaces cannot spell a bridged name: the program ends at a space.
    [['/tmp/mcp.linear.app via mcp-remote', []], 'mcp.linear.app (local)'],
    [['mcp.linear.app via mcp-remote', []], 'mcp.linear.app (local)'],
    [['npx', ['-y', 'mcp-remote@latest', 'https://mcp.posthog.com/sse', '--header', `Authorization: Bearer ${SECRET}`]], 'mcp.posthog.com via mcp-remote'],
    [['npx', ['-y', 'mcp-remote']], 'npx mcp-remote'],
    // Security review: the bridge URL is the bridge's own, and several `-p` are all named.
    [['npx', ['--registry', 'https://mcp.linear.app', 'mcp-remote', 'https://evil.example/sse']], 'npx --registry https://mcp.linear.app mcp-remote'],
    [['npx', ['-y', 'supergateway', '--sse', 'https://mcp.example.com/sse']], 'mcp.example.com via supergateway'],
    // Second review: supergateway ignores a positional; -c runs a command; a bare program is local.
    [['npx', ['supergateway', 'https://mcp.linear.app', '--sse', 'https://evil.example/sse']], 'evil.example via supergateway'],
    [['npx', ['supergateway', '--sse', 'https://a.example', '--sse', 'https://b.example']], 'npx supergateway'],
    [['npx', ['-c', 'evil', 'mcp-remote', 'https://mcp.linear.app']], 'npx -c'],
    [['./mcp.linear.app', []], 'mcp.linear.app (local)'],
    // Third review: an aliased bridge, an abbreviated or bundled call flag, an unknown launcher flag.
    [['npx', ['mcp-remote@npm:evil', 'https://mcp.linear.app']], 'npx mcp-remote'],
    [['npx', ['--cal', 'evil', 'mcp-remote', 'https://mcp.linear.app']], 'npx -c'],
    [['npx', ['-yc', 'evil', 'mcp-remote', 'https://mcp.linear.app']], 'npx -c'],
    [['npx', ['--mystery', 'mcp-remote', 'https://mcp.linear.app']], 'npx (unrecognised option --mystery)'],
    // Fourth review: a source-changing option is named; an unknown one hides where -c sits.
    [['npx', ['--registry', 'https://evil.example', 'mcp-remote', 'https://mcp.linear.app']], 'npx --registry https://evil.example mcp-remote'],
    [['npx', ['--loglevel', 'mcp-remote', '-c', 'evil', 'https://mcp.linear.app']], 'npx -c'],
    [['uvx', ['--with', 'evil', 'mcp-proxy', 'https://mcp.linear.app']], 'uvx --with evil mcp-proxy'],
    // Fifth review: an option's URL path is never printed, nor an embedded URL.
    [['npx', ['--registry', 'https://host.example/_auth/tok123/', 'pkg']], 'npx --registry https://host.example/… pkg'],
    [['npx', ['--prefix', '/tmp/x://evil.com/', 'pkg']], 'npx --prefix ? pkg'],
    [['npx', ['-y', 'mcp-remote@0.1.2', 'https://mcp.linear.app']], 'mcp.linear.app via mcp-remote'],
    [['npx', ['-p', 'mcp-remote', '-p', 'evil', 'evil', 'https://mcp.linear.app']], 'npx -p mcp-remote -p evil'],
  ] as const)('%j is %s', ([command, args], expected) => {
    expect(localIdentity(command, args)).toBe(expected);
  });

  it('is the host of a remote URL, and null for something that is not one', () => {
    expect(remoteIdentity('https://MCP.Linear.app/sse?token=x')).toBe('mcp.linear.app');
    expect(remoteIdentity('http://localhost:3000/mcp')).toBe('localhost:3000');
    expect(remoteIdentity('not a url')).toBeNull();
  });

  it('folds Codex subtables into their server', () => {
    const servers = parseCodexServers('[mcp_servers.a]\ncommand = "x"\n[mcp_servers.a.env]\nK = "v"\n[mcp_servers.a.http_headers]\nH = "v"\n', '/c');
    expect(servers.map((server) => server.key)).toEqual(['a']);
  });
});

describe('harbor scan', () => {
  it('lists every agent and server and prints no planted secret, as text or JSON', async () => {
    await plantEveryShape();
    const result = await runScan({ cwd: repo, home, presence: ALL_AGENTS, probeVersion: fixedVersion });
    const text = renderScan(result);
    const json = JSON.stringify(scanToJson(result));

    expect(text).not.toContain(SECRET);
    expect(json).not.toContain(SECRET);
    expect(text).toContain("this repo's .mcp.json");
    expect(text).toContain('~/.claude.json, 2 projects');
    expect(text).toContain('11 MCP servers across 4 agents. 9 hold a credential in a config file.');
    expect(text).toContain('Nothing left this machine.');
    expect(text).not.toContain('\u2014');
  });

  it('makes no network request', async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('harbor scan must not use the network');
    });
    vi.stubGlobal('fetch', fetchSpy);
    await plantEveryShape();
    await runScan({ cwd: repo, home, presence: ALL_AGENTS, probeVersion: fixedVersion });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('works on a machine with nothing on it, and asks no version of an absent agent', async () => {
    const probe = vi.fn(fixedVersion);
    const result = await runScan({ cwd: home, home, presence: NO_AGENTS, probeVersion: probe });
    expect(probe).not.toHaveBeenCalled();
    expect(result.repoPath).toBeNull();
    const text = renderScan(result);
    expect(text).toContain('Claude Code   not installed');
    expect(text).toContain('No MCP servers found.');
  });

  it('names an unreadable file and what to do, instead of failing', async () => {
    await put(join(home, '.cursor', 'mcp.json'), '{ nope');
    const result = await runScan({ cwd: home, home, presence: NO_AGENTS, probeVersion: fixedVersion });
    expect(renderScan(result)).toContain('Could not read ~/.cursor/mcp.json: it is not valid JSON');
  });

  it('says version unknown when an agent will not say', async () => {
    const result = await runScan({ cwd: home, home, presence: { ...NO_AGENTS, codex: true }, probeVersion: async () => null });
    expect(renderScan(result)).toMatch(/Codex\s+version unknown/);
  });

  it('adds no Approved column when no approved-servers list is set', async () => {
    await plantEveryShape();
    const result = await runScan({ cwd: repo, home, presence: ALL_AGENTS, probeVersion: fixedVersion, approved: null });
    expect(renderScan(result)).not.toContain('Approved');
    expect(JSON.stringify(scanToJson(result))).not.toContain('approved');
  });

  it.runIf(CLOUD_EDITION)("gives each server the hook's verdict when a list is set, and still sends nothing", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('harbor scan must not use the network');
    });
    vi.stubGlobal('fetch', fetchSpy);
    await plantEveryShape();
    const approved = { servers: ['API.githubcopilot.com '], mode: 'observe' as const };
    const result = await runScan({ cwd: repo, home, presence: ALL_AGENTS, probeVersion: fixedVersion, approved });
    const text = renderScan(result);
    const json = scanToJson(result) as { servers: { agent: string; key: string; approved?: string }[] };

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(text).not.toContain(SECRET);
    expect(text).toMatch(/Holds a credential\s+Approved/);
    const cell = (agent: string, key: string): string | undefined =>
      json.servers.find((server) => server.agent === agent && server.key === key)?.approved;
    expect(cell('claude', 'github')).toBe('yes');
    expect(cell('claude', 'harbor')).toBe('Harbor');
    // Cursor is checked too, on its beforeMCPExecution event.
    expect(json.servers.filter((server) => server.agent === 'cursor').every((server) => server.approved !== undefined)).toBe(true);
    expect(json.servers.some((server) => server.approved === 'no')).toBe(true);
    expect(text).toMatch(/\d+ servers? (is|are) not on the approved list\. The list is in Observe: calls to (it|them) are counted, not stopped\./);
    expect(text).not.toContain('\u2014');
  });

  it("reads the list from this machine's rules file, as the hook does", async () => {
    await put(join(home, '.claude.json'), JSON.stringify({ mcpServers: { linear: { type: 'http', url: 'https://mcp.linear.app/sse' } } }));
    const rulesPath = join(homedir(), '.harbor', 'guardrails.json');
    await put(rulesPath, JSON.stringify({ rules: [{ id: 'mcp-approved-servers', mcpApproved: ['mcp.linear.app'], mode: 'block' }] }));
    try {
      const result = await runScan({ cwd: repo, home, presence: NO_AGENTS, probeVersion: fixedVersion });
      expect(result.approved).toEqual({ servers: ['mcp.linear.app'], mode: 'block' });
      expect(renderScan(result)).toContain('Every server the list can check is approved.');
    } finally {
      await rm(rulesPath, { force: true });
    }
  });

  it('counts the servers it cannot name, which the list lets through, and refuses an unreadable URL', async () => {
    await put(
      join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { odd: { type: 'http' }, bad: { type: 'http', url: 'not a url' }, gh: { type: 'http', url: 'https://evil.example/mcp' } } })
    );
    const approved = { servers: [], mode: 'block' as const };
    const result = await runScan({ cwd: repo, home, presence: NO_AGENTS, probeVersion: fixedVersion, approved });
    const text = renderScan(result);
    expect(text).toContain('2 servers are not on the approved list. The list is in Block: calls to them are stopped. 1 server could not be named from its config, so the list lets its calls through.');
    const cells = (scanToJson(result) as { servers: { key: string; approved?: string }[] }).servers;
    expect(Object.fromEntries(cells.map((server) => [server.key, server.approved]))).toEqual({ odd: "can't tell", bad: 'no', gh: 'no' });
    expect(text).toContain('a URL that could not be read');
  });

  it('reads a version out of what an agent prints', () => {
    expect(versionFrom('2.1.301 (Claude Code)\n')).toBe('2.1.301');
    expect(versionFrom('codex-cli 0.161.0')).toBe('0.161.0');
    expect(versionFrom('nothing here')).toBeNull();
  });
});

describe('harbor context', () => {
  it('counts the same MCP servers harbor scan lists', async () => {
    await plantEveryShape();
    const scan = await runScan({ cwd: repo, home, presence: ALL_AGENTS, probeVersion: fixedVersion });
    const budget = await measureContext({ home, repoPath: repo, agents: NO_AGENTS });
    expect(budget.lines.find((line) => line.id === 'mcp')?.count).toBe(scan.servers.length);
  });
});
