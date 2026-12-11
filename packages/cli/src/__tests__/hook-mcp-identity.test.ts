// What an MCP server is, from its config entry (`hooks/_mcp-identity.mjs`): the host of a
// remote URL, or the program and package of a local command, never a secret. Imported in
// process from the hook source.

import { describe, expect, it } from 'vitest';

interface EntryFields {
  url: string | null;
  command: string | null;
  args: string[];
}

interface CodexEntry extends EntryFields {
  key: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  bearerToken: string | null;
  enabled: boolean;
}

interface IdentityModule {
  SECRET_NAME: RegExp;
  TOKEN_SHAPE: RegExp;
  UNREADABLE_URL: string;
  isOpaqueIdentity(identity: unknown): boolean;
  safeSpec(spec: string): string | null;
  localIdentity(command: string, args: string[]): string | null;
  remoteIdentity(url: string): string | null;
  jsonEntryFields(entry: unknown): EntryFields;
  entryIdentity(fields: EntryFields): string | null;
  parseCodexEntries(toml: string): CodexEntry[];
}

// `src/agent-inventory.ts` imports this file untyped and says so, so a `.d.mts` here would
// turn its marker into an error. The specifier is built at run time to stay untyped here too.
const HOOK = new URL('../hooks/_mcp-identity.mjs', import.meta.url).href;
const identity = (await import(HOOK)) as IdentityModule;
const { SECRET_NAME, TOKEN_SHAPE, UNREADABLE_URL, entryIdentity, isOpaqueIdentity, jsonEntryFields, localIdentity, parseCodexEntries, remoteIdentity, safeSpec } = identity;

describe('remote and local identities', () => {
  it('names a remote server by its lower-case host, port kept', () => {
    expect(remoteIdentity('https://MCP.Linear.app/sse?token=x')).toBe('mcp.linear.app');
    expect(remoteIdentity('http://localhost:4100/mcp')).toBe('localhost:4100');
    expect(remoteIdentity('not a url')).toBeNull();
    expect(remoteIdentity('mailto:')).toBeNull();
  });

  it.each<[string, string[], string]>([
    ['npx', ['-y', '@modelcontextprotocol/server-github@1.2.3'], 'npx @modelcontextprotocol/server-github'],
    ['/usr/local/bin/npx.cmd', ['pkg@latest'], 'npx pkg'],
    ['uvx', ['mcp-server-fetch==1.0'], 'uvx mcp-server-fetch'],
    ['npx', ['-p', 'harborloop', 'harbor'], 'npx harborloop'],
    ['npx', ['--package=a', '-p', 'b', 'bin'], 'npx -p a -p b'],
    ['npx', ['mcp-remote', 'https://mcp.posthog.com/sse'], 'mcp.posthog.com via mcp-remote'],
    ['npx', ['mcp-remote@0.1.2', 'https://mcp.linear.app/sse'], 'mcp.linear.app via mcp-remote'],
    ['npx', ['supergateway', '--sse', 'https://a.example/sse'], 'a.example via supergateway'],
    ['npx', ['supergateway', '--sse=https://a.example/sse'], 'a.example via supergateway'],
    ['npx', ['supergateway', '--sse', 'https://a.example', '--streamableHttp', 'https://b.example'], 'npx supergateway'],
    ['npx', ['mcp-remote', 'not-a-url'], 'npx mcp-remote'],
    ['npx', ['mcp-remote@npm:evil', 'https://mcp.linear.app'], 'npx mcp-remote'],
    ['npx', ['--registry', 'https://reg.example/', 'pkg'], 'npx --registry https://reg.example pkg'],
    ['npx', ['--registry=https://reg.example/_auth/tok/', 'pkg'], 'npx --registry https://reg.example/… pkg'],
    ['npx', ['--registry', 'user@host:x', '-p', 'pkg'], 'npx --registry ? -p pkg'],
    ['npx', ['--token', 'secret-value', 'pkg'], 'npx --token ? pkg'],
    ['npx', ['--with', 'extra', ''], 'npx --with extra ?'],
    ['npx', ['--cache', '/tmp/c'], 'npx --cache /tmp/c'],
    ['npx', ['-c', 'echo hi', 'mcp-remote', 'https://x.example'], 'npx -c'],
    ['npx', ['-yc', 'echo hi'], 'npx -c'],
    ['npx', ['--weird', 'pkg'], 'npx (unrecognised option --weird)'],
    ['npx', ['--weird', 'pkg', '--call', 'x'], 'npx -c'],
    ['npx', ['-%', 'pkg'], 'npx (unrecognised option ?)'],
    ['pnpm', ['dlx', '@scope/tool@2'], 'pnpm dlx @scope/tool'],
    ['npm', ['exec', '--package', 'pkg', 'bin'], 'npm exec pkg'],
    ['yarn', ['dlx', '--registry', 'r', 'tool'], 'yarn dlx tool'],
    ['npm', ['run', 'serve'], 'npm (local)'],
    ['docker', ['run', '-i', '--rm', '-e', 'TOKEN=abc', 'ghcr.io/acme/mcp@sha256:abc'], 'docker ghcr.io/acme/mcp'],
    ['podman', ['ps'], 'podman (local)'],
    ['node', ['/opt/servers/index.js', '--token', 'x'], 'node index.js'],
    ['python3', ['-m', 'mcp_server_time'], 'python3 -m mcp_server_time'],
    ['python', ['-c', 'print(1)'], 'python (local)'],
    ['node', ['--eval=1'], 'node (local)'],
    ['./mcp.linear.app', [], 'mcp.linear.app (local)'],
    ['C:\\tools\\Server.EXE', ['--flag'], 'server (local)'],
  ])('%s %j is %s', (command, args, expected) => {
    expect(localIdentity(command, args)).toBe(expected);
  });

  it('names nothing for an empty command', () => {
    expect(localIdentity('   ', [])).toBeNull();
  });

  it('never prints a credential carried in a package argument', () => {
    expect(localIdentity('npx', ['https://user:TOKEN@host.example/pkg.tgz'])).toBe('npx host.example/pkg.tgz');
    expect(localIdentity('npx', ['ghp_abcdef'])).toBe('npx (local)');
    expect(localIdentity('npx', ['KEY=value'])).toBe('npx (local)');
    // userinfo with no scheme: cutting at the last `@` used to print `user:s3cret` as the name.
    expect(localIdentity('npx', ['user:s3cret@registry.example'])).toBe('npx (local)');
  });
});

describe('safeSpec and isOpaqueIdentity', () => {
  it('makes a spec safe to print or refuses it', () => {
    expect(safeSpec('@scope/name@1.2.3')).toBe('@scope/name');
    expect(safeSpec('pkg==2.0')).toBe('pkg');
    expect(safeSpec('git+https://u:p@github.com/a/b')).toBe('github.com/a/b');
    expect(safeSpec('https://[bad')).toBeNull();
    expect(safeSpec('  ')).toBeNull();
    expect(safeSpec('sk-abc')).toBeNull();
    expect(safeSpec('user:pass@host')).toBeNull();
    expect(safeSpec('two words')).toBeNull();
  });

  it('marks a name that hides part of the command', () => {
    expect(isOpaqueIdentity('npx --registry ? pkg')).toBe(true);
    expect(isOpaqueIdentity('npx --registry https://r.example/… pkg')).toBe(true);
    expect(isOpaqueIdentity('npx (unrecognised option --x)')).toBe(true);
    expect(isOpaqueIdentity('npx -c')).toBe(true);
    expect(isOpaqueIdentity('npx pkg')).toBe(false);
    expect(isOpaqueIdentity('mcp.linear.app')).toBe(false);
  });

  it('recognises secret names and token shapes', () => {
    expect(['api_key', 'GITHUB_TOKEN', 'password', 'pat', 'my-key'].every((name) => SECRET_NAME.test(name))).toBe(true);
    expect(SECRET_NAME.test('region')).toBe(false);
    expect(TOKEN_SHAPE.test('ghp_x')).toBe(true);
    expect(TOKEN_SHAPE.test('Bearer abc')).toBe(true);
    expect(TOKEN_SHAPE.test('plain')).toBe(false);
  });
});

describe('config entries', () => {
  it('reads the fields an identity comes from, tolerating junk', () => {
    expect(jsonEntryFields({ url: 'https://a.example', args: ['x', 1] })).toEqual({ url: 'https://a.example', command: null, args: ['x'] });
    expect(jsonEntryFields({ serverUrl: 'https://b.example' }).url).toBe('https://b.example');
    expect(jsonEntryFields({ command: 'npx', args: 'no' })).toEqual({ url: null, command: 'npx', args: [] });
    expect(jsonEntryFields(null)).toEqual({ url: null, command: null, args: [] });
    expect(jsonEntryFields(['x'])).toEqual({ url: null, command: null, args: [] });
  });

  it('prefers the URL, then the command, and marks an unreadable URL', () => {
    expect(entryIdentity({ url: 'https://a.example/mcp', command: 'npx', args: [] })).toBe('a.example');
    expect(entryIdentity({ url: '::nope', command: null, args: [] })).toBe(UNREADABLE_URL);
    expect(entryIdentity({ url: null, command: 'npx', args: ['pkg'] })).toBe('npx pkg');
    expect(entryIdentity({ url: null, command: null, args: [] })).toBeNull();
  });
});

describe("parseCodexEntries: Codex's mcp_servers tables", () => {
  it('folds every table of one server into one entry', () => {
    const toml = [
      '# comment',
      'model = "o3"',
      '[mcp_servers.github]',
      'command = "npx"',
      'args = [',
      '  "-y",',
      "  '@modelcontextprotocol/server-github',",
      ']',
      'env = { GITHUB_TOKEN = "ghp_x", "MODE" = \'ro\' }',
      'enabled = false',
      '',
      '[mcp_servers.github.env]',
      'EXTRA = "1"',
      '',
      '[mcp_servers."my.remote"]',
      'url = "https://mcp.example/sse"',
      'bearer_token = "tok"',
      'http_headers = { "X-Id" = "abc" }',
      'bearer_token_env_var = "TOKEN"',
      '[mcp_servers."my.remote".http_headers]',
      'Authorization = "Bearer \\"q\\""',
      '[mcp_servers.my.remote.deep]',
      'ignored = "x"',
      '[[profiles]]',
      'url = "https://not.a.server"',
      '[other]',
      'url = "https://also.not"',
    ].join('\n');
    expect(parseCodexEntries(toml)).toEqual([
      {
        key: 'github',
        url: null,
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_TOKEN: 'ghp_x', MODE: 'ro', EXTRA: '1' },
        headers: {},
        bearerToken: null,
        enabled: false,
      },
      {
        key: 'my.remote',
        url: 'https://mcp.example/sse',
        command: null,
        args: [],
        env: {},
        headers: { 'X-Id': 'abc', Authorization: 'Bearer "q"' },
        bearerToken: 'tok',
        enabled: true,
      },
      {
        key: 'my',
        url: null,
        command: null,
        args: [],
        env: {},
        headers: {},
        bearerToken: null,
        enabled: true,
      },
    ]);
  });

  it('keeps a string that is not valid JSON escaping as written', () => {
    const [entry] = parseCodexEntries('[mcp_servers.x]\ncommand = "bad\\qescape"\n');
    expect(entry?.command).toBe('bad\\qescape');
  });

  it('reads nothing from a file with no servers, and skips lines that are not assignments', () => {
    expect(parseCodexEntries('[general]\nkey = "v"\n')).toEqual([]);
    const [entry] = parseCodexEntries('[mcp_servers.s]\nnot an assignment\nurl = "https://h.example"\r\n');
    expect(entry?.url).toBe('https://h.example');
    expect(parseCodexEntries('[mcp_servers.]\nurl = "x"\n')).toEqual([]);
  });
});
