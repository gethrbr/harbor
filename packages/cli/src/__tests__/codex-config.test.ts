import { describe, expect, it } from 'vitest';

import type { HookPaths } from '../providers/claude.js';
import {
  carryHookTrust,
  countHookTrustStamps,
  hasHooks,
  hasMcpServer,
  isOurHookCommand,
  mergeHooks,
  mergeHookTrust,
  mergeMcpServer,
  readInstalledHooks,
  readInstalledMcpUrl,
  readInstalledToken,
  removeHooks,
  removeMcpServer,
  resolveCodexPaths,
  tomlString,
} from '../providers/codex.js';

const HOOKS: HookPaths = {
  contextHookPath: '/home/u/.harbor/bin/session-context.mjs',
  reportHookPath: '/home/u/.harbor/bin/session-report.mjs',
  captureHookPath: '/home/u/.harbor/bin/session-capture.mjs',
  toolContextHookPath: '/home/u/.harbor/bin/session-toolcontext.mjs',
  compactHookPath: '/home/u/.harbor/bin/session-compact.mjs',
};

/** A real user's `config.toml`, with everything we must not disturb. */
const FOREIGN = `# My Codex config. Do not delete this comment.
model = "gpt-5-codex"
approval_policy = "on-request"

[mcp_servers.linear]
url = "https://mcp.linear.app/mcp"

[mcp_servers.linear.http_headers]
Authorization = "Bearer their-token"

# Trusted projects: added by Codex itself.
[projects."/Users/u/work/repo"]
trust_level = "trusted"

[tui]
notifications = ["agent-turn-complete"]
`;

const parse = (s: string): Record<string, unknown> =>
  JSON.parse(s) as Record<string, unknown>;

/** Every line of `before` still present in `after`, in the same relative order. */
function preservesLines(before: string, after: string): boolean {
  const wanted = before.split('\n').filter((l) => l.trim() !== '');
  const got = after.split('\n');
  let cursor = 0;
  for (const line of wanted) {
    const found = got.indexOf(line, cursor);
    if (found === -1) return false;
    cursor = found + 1;
  }
  return true;
}

describe('mergeMcpServer', () => {
  it('writes the entry into an empty file, bearer in http_headers', () => {
    const out = mergeMcpServer('', 'http://mcp', 'tok');
    expect(out).toContain('[mcp_servers.harbor]');
    expect(out).toContain('url = "http://mcp"');
    expect(out).toContain('[mcp_servers.harbor.http_headers]');
    expect(out).toContain('Authorization = "Bearer tok"');
    // Inline `bearer_token` is REJECTED by Codex for streamable-HTTP servers.
    // Pinning its absence stops a future "simplification" from reintroducing it.
    expect(out).not.toContain('bearer_token');
  });

  it('leaves every foreign line, comment and table byte-identical', () => {
    const out = mergeMcpServer(FOREIGN, 'http://mcp', 'tok');
    expect(preservesLines(FOREIGN, out)).toBe(true);
    expect(out).toContain('# My Codex config. Do not delete this comment.');
    expect(out).toContain('Authorization = "Bearer their-token"');
    expect(out).toContain('[projects."/Users/u/work/repo"]');
    expect(out).toContain('notifications = ["agent-turn-complete"]');
  });

  it('preserves a user preference that lives UNDER our own table prefix', () => {
    const withPreference = `${FOREIGN}
[mcp_servers.harbor]
url = "http://localhost:8001/mcp"

[mcp_servers.harbor.http_headers]
Authorization = "Bearer old"

[mcp_servers.harbor.tools.harbor_record_learning]
approval_mode = "approve"
`;
    const out = mergeMcpServer(withPreference, 'http://new', 'new-token');
    expect(out).toContain('[mcp_servers.harbor.tools.harbor_record_learning]');
    expect(out).toContain('approval_mode = "approve"');
    expect(readInstalledToken(out)).toBe('new-token');
    expect(readInstalledMcpUrl(out)).toBe('http://new');
    expect(out).not.toContain('Bearer old');
  });

  // Same rule one level in: keys the user added to a table we DO author.
  it('preserves unknown keys inside our own tables', () => {
    const withExtras = `[mcp_servers.harbor]
url = "http://old"
startup_timeout_sec = 30

[mcp_servers.harbor.http_headers]
Authorization = "Bearer old"
X-Trace = "on"
`;
    const out = mergeMcpServer(withExtras, 'http://new', 'tok');
    expect(out).toContain('startup_timeout_sec = 30');
    expect(out).toContain('X-Trace = "on"');
    expect(readInstalledToken(out)).toBe('tok');
    expect(readInstalledMcpUrl(out)).toBe('http://new');
  });

  // The mirror of the rule above, on the other side of the install: a key being
  // REMOVED takes its `tools.*` with it, because the preference has nothing left
  // to refer to and a transport-less table costs the user the whole file.
  it('takes the tools preference on removal, leaving no transport-less table', () => {
    const withPreference = `[mcp_servers.harbor]
url = "http://mcp"

[mcp_servers.harbor.tools.harbor_record_learning]
approval_mode = "approve"
`;
    const cleaned = removeMcpServer(withPreference);
    expect(hasMcpServer(cleaned)).toBe(false);
    expect(cleaned).not.toContain('mcp_servers.harbor');
    expect(cleaned).not.toContain('approval_mode = "approve"');
  });

  it('is idempotent: a re-install replaces rather than duplicates', () => {
    const once = mergeMcpServer(FOREIGN, 'http://mcp', 'tok-1');
    const twice = mergeMcpServer(once, 'http://mcp', 'tok-2');
    expect(readInstalledToken(twice)).toBe('tok-2');
    expect(twice.match(/\[mcp_servers\.harbor\]/g)).toHaveLength(1);
    expect(twice.match(/\[mcp_servers\.harbor\.http_headers\]/g)).toHaveLength(1);
    // And still exactly one banner, not one per install.
    expect(twice.match(/managed by the harbor CLI/g)).toHaveLength(1);
  });

  it('does not double the `Bearer ` prefix when handed a full header', () => {
    expect(readInstalledToken(mergeMcpServer('', 'http://mcp', 'Bearer tok'))).toBe(
      'tok'
    );
  });

  it('reads back the token and url, and null for anything else', () => {
    const out = mergeMcpServer('', 'http://mcp', 'tok');
    expect(readInstalledToken(out)).toBe('tok');
    expect(readInstalledMcpUrl(out)).toBe('http://mcp');
    expect(readInstalledToken('')).toBeNull();
    expect(readInstalledToken(FOREIGN)).toBeNull();
    expect(readInstalledMcpUrl(FOREIGN)).toBeNull();
  });

  it('never reads a neighbouring server\u2019s Authorization as ours', () => {
    expect(readInstalledToken(FOREIGN)).toBeNull();
    expect(readInstalledToken(mergeMcpServer(FOREIGN, 'http://mcp', 'ours'))).toBe(
      'ours'
    );

    const halfWritten = `${FOREIGN}
[mcp_servers.harbor]
url = "http://mcp"

[mcp_servers.harbor.http_headers]

[mcp_servers.appended_later.http_headers]
Authorization = "Bearer NOT-OURS"
`;
    expect(readInstalledToken(halfWritten)).toBeNull();
  });
});

describe('removeMcpServer', () => {
  it('removes our tables and our banner, and nothing else', () => {
    const withOurs = mergeMcpServer(FOREIGN, 'http://mcp', 'tok');
    const cleaned = removeMcpServer(withOurs);
    expect(hasMcpServer(cleaned)).toBe(false);
    expect(cleaned).not.toContain('managed by the harbor CLI');
    expect(preservesLines(FOREIGN, cleaned)).toBe(true);
    expect(cleaned).toContain('Authorization = "Bearer their-token"');
  });

  it('tolerates absence', () => {
    expect(removeMcpServer('')).toBe('');
    expect(removeMcpServer(FOREIGN)).toBe(FOREIGN);
  });
});

describe('tomlString', () => {
  // A value that can terminate its own string can inject an adjacent key.
  it('escapes quotes and backslashes so a value cannot break out', () => {
    expect(tomlString('a"b')).toBe('"a\\"b"');
    expect(tomlString('C:\\path')).toBe('"C:\\\\path"');
  });

  it('survives a round-trip through the reader', () => {
    const nasty = 'Bearer a"b\\c';
    const out = mergeMcpServer('', 'http://mcp', nasty);
    expect(readInstalledToken(out)).toBe('a"b\\c');
  });
});

describe('mergeHooks', () => {
  it('registers all six events, in PascalCase', () => {
    const hooks = parse(mergeHooks('', HOOKS)).hooks as Record<string, unknown>;
    expect(Object.keys(hooks).sort()).toEqual([
      'PostCompact',
      'PostToolUse',
      'PreToolUse',
      'Stop',
      // PascalCase for the same reason as `PostCompact`.
      'SubagentStart',
      'UserPromptSubmit',
    ]);
  });

  it('points SubagentStart at the recall script', () => {
    const hooks = parse(mergeHooks('', HOOKS)).hooks as Record<
      string,
      Array<{ hooks: Array<{ command: string }> }>
    >;
    expect(hooks.SubagentStart).toHaveLength(1);
    expect(hooks.SubagentStart![0]!.hooks[0]!.command).toBe(HOOKS.contextHookPath);
  });

  // Codex groups carry no `matcher`, so the script is spawned for every tool
  // call and filters on `tool_name` itself. Asserted so a future "parity" pass
  // doesn't add a matcher key Codex ignores and assume it took effect.
  it('registers the tool-context hook on both tool events without a matcher', () => {
    const hooks = parse(mergeHooks('', HOOKS)).hooks as Record<
      string,
      Array<{ matcher?: string; hooks: Array<{ command: string }> }>
    >;
    for (const event of ['PostToolUse', 'PreToolUse'] as const) {
      expect(hooks[event]).toHaveLength(1);
      expect(hooks[event]![0]!.hooks[0]!.command).toBe(HOOKS.toolContextHookPath);
      expect(hooks[event]![0]).not.toHaveProperty('matcher');
    }
  });

  it('puts report and capture on Stop as two ordered groups', () => {
    const hooks = parse(mergeHooks('', HOOKS)).hooks as Record<
      string,
      Array<{ hooks: Array<{ command: string }> }>
    >;
    expect(hooks.Stop).toHaveLength(2);
    expect(hooks.Stop![0]!.hooks[0]!.command).toBe(HOOKS.reportHookPath);
    expect(hooks.Stop![1]!.hooks[0]!.command).toBe(HOOKS.captureHookPath);
    expect(hooks).not.toHaveProperty('SessionEnd');
  });

  it('preserves a foreign hook registered on the same event', () => {
    const existing = JSON.stringify({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: '/usr/local/bin/their-hook' }] },
        ],
      },
    });
    const hooks = parse(mergeHooks(existing, HOOKS)).hooks as Record<
      string,
      Array<{ hooks: Array<{ command: string }> }>
    >;
    const commands = hooks.UserPromptSubmit!.flatMap((g) =>
      g.hooks.map((h) => h.command)
    );
    expect(commands).toContain('/usr/local/bin/their-hook');
    expect(commands).toContain(HOOKS.contextHookPath);
  });

  it('replaces a prior install registered from an app bundle path', () => {
    const bundle = '/Applications/M.app/Contents/Resources/hooks';
    const fromBundle = mergeHooks('', {
      contextHookPath: `${bundle}/session-context.mjs`,
      reportHookPath: `${bundle}/session-report.mjs`,
      captureHookPath: `${bundle}/session-capture.mjs`,
      toolContextHookPath: `${bundle}/session-toolcontext.mjs`,
      compactHookPath: `${bundle}/session-compact.mjs`,
    });
    const found = readInstalledHooks(mergeHooks(fromBundle, HOOKS));
    // FIVE scripts, seven registrations: the tool-context script rides both
    // PostToolUse and PreToolUse, the compaction latch adds one more, and the
    // recall script rides SubagentStart too.
    expect(found.commands).toHaveLength(7);
    expect(found.commands.every((c) => c.startsWith('/home/u/.harbor/bin/'))).toBe(true);
  });

  it('refuses to write over a file it cannot parse', () => {
    expect(() => mergeHooks('{ not json', HOOKS)).toThrow();
    expect(() => mergeHooks('[]', HOOKS)).toThrow();
  });

  // Codex on Windows runs a hook through PowerShell, which hands a `.mjs` file to its
  // file association instead of executing it. Each hook there names its `.exe` twin.
  it('gives every hook its .exe twin as commandWindows on Windows, and only there', () => {
    type Groups = Record<string, Array<{ hooks: Array<Record<string, string>> }>>;
    const hooksOf = (json: string) =>
      Object.values(parse(json).hooks as Groups).flatMap((groups) => groups.flatMap((g) => g.hooks));
    const onWindows = hooksOf(mergeHooks('', HOOKS, 'win32'));
    // Seven, SubagentStart included: a hook added without its twin runs
    // nowhere on Windows.
    expect(onWindows).toHaveLength(7);
    for (const hook of onWindows) {
      expect(hook.commandWindows).toBe(hook.command!.replace(/\.mjs$/, '.exe'));
    }
    expect(hooksOf(mergeHooks('', HOOKS, 'darwin')).some((h) => 'commandWindows' in h)).toBe(false);
  });

  it('re-merges a Windows install in place rather than appending', () => {
    const twice = mergeHooks(mergeHooks('', HOOKS, 'win32'), HOOKS, 'win32');
    expect(readInstalledHooks(twice).commands).toHaveLength(7);
  });

  it('recognises a Windows twin as ours, and nothing else that ends in .exe', () => {
    expect(isOurHookCommand('C:\\Users\\u\\.harbor\\bin\\session-context.exe')).toBe(true);
    expect(isOurHookCommand('C:\\tools\\their-hook.exe')).toBe(false);
  });
});

describe('removeHooks', () => {
  it('leaves foreign hooks and drops only ours', () => {
    const existing = mergeHooks(
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: 'command', command: '/usr/local/bin/their-hook' }] },
          ],
        },
      }),
      HOOKS
    );
    const hooks = parse(removeHooks(existing)).hooks as Record<
      string,
      Array<{ hooks: Array<{ command: string }> }>
    >;
    expect(hooks.UserPromptSubmit).toHaveLength(1);
    expect(hooks.UserPromptSubmit![0]!.hooks[0]!.command).toBe(
      '/usr/local/bin/their-hook'
    );
    expect(hooks.Stop).toBeUndefined();
  });

  it('drops the hooks object and our description when nothing is left', () => {
    const cleaned = parse(removeHooks(mergeHooks('', HOOKS)));
    expect(cleaned).not.toHaveProperty('hooks');
    expect(cleaned).not.toHaveProperty('description');
  });

  it('answers false rather than throwing on a malformed hooks.json', () => {
    expect(hasHooks('')).toBe(false);
    expect(hasHooks('{ not json')).toBe(false);
    expect(hasHooks(mergeHooks('', HOOKS))).toBe(true);
  });

  it('tolerates absence', () => {
    expect(removeHooks('')).toBe('');
    expect(hasHooks('')).toBe(false);
    expect(hasHooks('nope')).toBe(false);
  });

  it('removes a commandless entry left by a stale writer', () => {
    const stale = JSON.stringify({
      hooks: { PostToolUse: [{ hooks: [{ type: 'command', timeout: 5 }] }] },
    });
    expect(parse(removeHooks(stale))).not.toHaveProperty('hooks');
  });

  it('re-install replaces a stale commandless entry rather than stacking beside it', () => {
    const stale = JSON.stringify({
      hooks: { PostToolUse: [{ hooks: [{ type: 'command', timeout: 5 }] }] },
    });
    const hooks = parse(mergeHooks(stale, HOOKS)).hooks as Record<
      string,
      Array<{ hooks: Array<{ command?: string }> }>
    >;
    expect(hooks.PostToolUse).toHaveLength(1);
    expect(hooks.PostToolUse![0]!.hooks[0]!.command).toBe(HOOKS.toolContextHookPath);
  });
});

describe('hook trust stamps', () => {
  const HOOKS_JSON = '/home/u/.codex/hooks.json';
  // Codex's own key shape (`hooks/list`): Harbor's prompt hook and report hook in a
  // fresh `mergeHooks('', HOOKS)`.
  const IDS = [
    { key: `${HOOKS_JSON}:user_prompt_submit:0:0`, currentHash: 'aaa' },
    { key: `${HOOKS_JSON}:stop:0:0`, currentHash: 'bbb' },
  ];
  const OURS = mergeHooks('', HOOKS);
  /** The off-toggle's config edit: `uninstallHooks` runs exactly this. */
  const offToggle = (config: string): string =>
    carryHookTrust(config, HOOKS_JSON, OURS, removeHooks(OURS));

  it('writes one table per identity, keyed by the quoted hook key', () => {
    const out = mergeHookTrust('', HOOKS_JSON, IDS);
    expect(out).toContain(`[hooks.state."${IDS[0]!.key}"]`);
    expect(out).toContain('trusted_hash = "aaa"');
    expect(countHookTrustStamps(out, HOOKS_JSON)).toBe(2);
  });

  it('is idempotent across a re-stamp with changed hashes', () => {
    const once = mergeHookTrust(FOREIGN, HOOKS_JSON, IDS);
    const twice = mergeHookTrust(once, HOOKS_JSON, [
      { key: IDS[0]!.key, currentHash: 'ccc' },
    ]);
    expect(countHookTrustStamps(twice, HOOKS_JSON)).toBe(1);
    expect(twice).toContain('trusted_hash = "ccc"');
    expect(twice).not.toContain('trusted_hash = "aaa"');
    expect(preservesLines(FOREIGN, twice)).toBe(true);
  });

  it('does NOT count a headed table whose trusted_hash was deleted by hand', () => {
    const stamped = mergeHookTrust('', HOOKS_JSON, IDS);
    expect(countHookTrustStamps(stamped, HOOKS_JSON)).toBe(2);

    const gutted = stamped
      .split('\n')
      .filter((line) => !line.trim().startsWith('trusted_hash'))
      .join('\n');
    expect(gutted).toContain(`[hooks.state."${IDS[0]!.key}"]`);
    expect(countHookTrustStamps(gutted, HOOKS_JSON)).toBe(0);
  });

  it('never touches a stamp keyed to a different hooks.json', () => {
    const theirs = '[hooks.state."/opt/other/hooks.json:stop:0:0"]\ntrusted_hash = "zzz"\n';
    const out = mergeHookTrust(theirs, HOOKS_JSON, IDS);
    expect(out).toContain('/opt/other/hooks.json:stop:0:0');
    expect(out).toContain('trusted_hash = "zzz"');
    expect(countHookTrustStamps(out, HOOKS_JSON)).toBe(2);

    const cleaned = offToggle(out);
    expect(cleaned).toContain('trusted_hash = "zzz"');
    expect(countHookTrustStamps(cleaned, HOOKS_JSON)).toBe(0);
  });

  it('coexists with the MCP entry in the same file', () => {
    const both = mergeHookTrust(
      mergeMcpServer(FOREIGN, 'http://mcp', 'tok'),
      HOOKS_JSON,
      IDS
    );
    expect(readInstalledToken(both)).toBe('tok');
    expect(countHookTrustStamps(both, HOOKS_JSON)).toBe(2);
    expect(readInstalledToken(offToggle(both))).toBe('tok');
    expect(countHookTrustStamps(removeMcpServer(both), HOOKS_JSON)).toBe(2);
  });
});

describe("the person's own hook trust", () => {
  const HOOKS_JSON = '/home/u/.codex/hooks.json';
  const MINE = { type: 'command', command: '/home/u/bin/my-hook.sh', timeout: 5 };
  const stamp = (tail: string, hash: string): string =>
    `[hooks.state.${tomlString(`${HOOKS_JSON}:${tail}`)}]\ntrusted_hash = "${hash}"\n`;
  /** `hooks.json` with the person's hook in `event`, before Harbor's or after it. */
  const withMine = (event: string, where: 'before' | 'after'): string => {
    const root = parse(mergeHooks('', HOOKS)) as { hooks: Record<string, unknown[]> };
    const group = { hooks: [MINE] };
    const groups = root.hooks[event] ?? [];
    root.hooks[event] = where === 'before' ? [group, ...groups] : [...groups, group];
    return `${JSON.stringify(root, null, 2)}\n`;
  };
  /** The trust tables, key → hash. */
  const stamps = (config: string): Record<string, string> =>
    Object.fromEntries(
      [...config.matchAll(/^\[hooks\.state\."([^"]+)"\]\ntrusted_hash = "([^"]+)"/gm)].map((m) => [
        m[1]!.slice(HOOKS_JSON.length + 1),
        m[2]!,
      ])
    );

  it('is kept when Harbor stamps its own hooks in the same file', () => {
    const hooksJson = mergeHooks(withMine('UserPromptSubmit', 'before'), HOOKS);
    const config = `${FOREIGN}\n${stamp('user_prompt_submit:0:0', 'mine')}`;
    const out = mergeHookTrust(
      config,
      HOOKS_JSON,
      [{ key: `${HOOKS_JSON}:user_prompt_submit:1:0`, currentHash: 'ours' }],
      hooksJson
    );
    expect(stamps(out)).toEqual({ 'user_prompt_submit:0:0': 'mine', 'user_prompt_submit:1:0': 'ours' });
    expect(preservesLines(FOREIGN, out)).toBe(true);
    // And it is not one of Harbor's in the count `doctor` and `status` print.
    expect(countHookTrustStamps(out, HOOKS_JSON, hooksJson)).toBe(1);
  });

  it('moves with the hook when re-adding Harbor shifts it', () => {
    // The person added their Stop hook after Harbor's two; `mergeHooks` puts ours last.
    const before = withMine('Stop', 'after');
    const after = mergeHooks(before, HOOKS);
    const config = stamp('stop:0:0', 'report') + stamp('stop:1:0', 'capture') + stamp('stop:2:0', 'mine');
    expect(stamps(carryHookTrust(config, HOOKS_JSON, before, after))).toEqual({
      'stop:0:0': 'mine',
      'stop:1:0': 'report',
      'stop:2:0': 'capture',
    });
  });

  it('moves with the hook when the off-toggle removes Harbor ahead of it, and Harbor\'s go', () => {
    const before = withMine('UserPromptSubmit', 'after');
    const config = stamp('user_prompt_submit:0:0', 'ours') + stamp('user_prompt_submit:1:0', 'mine');
    expect(stamps(carryHookTrust(config, HOOKS_JSON, before, removeHooks(before)))).toEqual({
      'user_prompt_submit:0:0': 'mine',
    });
  });

  it('drops a stale stamp a rewrite would land on another hook', () => {
    const before = mergeHooks('', HOOKS);
    const after = withMine('PostCompact', 'before');
    // Nothing sat at post_compact:1:0 before; Harbor's hook does now.
    const config = stamp('post_compact:1:0', 'stale') + stamp('post_compact:0:0', 'ours');
    expect(stamps(carryHookTrust(config, HOOKS_JSON, before, after))).toEqual({ 'post_compact:1:0': 'ours' });
  });

  it('survives install, re-install and uninstall on disk', async () => {
    const { mkdtemp, readFile, rm, writeFile, mkdir } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { installHooks, stampHookTrust, uninstallHooks } = await import('../providers/codex.js');
    const saved = process.env.CODEX_HOME;
    delete process.env.CODEX_HOME;
    const home = await mkdtemp(join(tmpdir(), 'harbor-codex-trust-'));
    try {
      const paths = resolveCodexPaths(home);
      await mkdir(paths.codexDir, { recursive: true });
      // The person's hook, already trusted, keyed the way Codex reports it.
      await writeFile(paths.hooksJsonPath, JSON.stringify({ hooks: { Stop: [{ hooks: [MINE] }] } }));
      const { realpath } = await import('node:fs/promises');
      const reported = await realpath(paths.hooksJsonPath);
      const theirs = `[hooks.state.${tomlString(`${reported}:stop:0:0`)}]\ntrusted_hash = "mine"\n`;
      await writeFile(paths.configTomlPath, `${FOREIGN}\n${theirs}`);
      const config = () => readFile(paths.configTomlPath, 'utf8');

      for (let pass = 0; pass < 2; pass += 1) {
        await installHooks(HOOKS, home);
        await stampHookTrust({
          identities: [{ key: `${reported}:stop:1:0`, currentHash: 'report' }],
          hooksJsonPath: reported,
          home,
        });
        expect(await config()).toContain(theirs.trim());
      }
      await uninstallHooks(home);
      const after = await config();
      expect(after).toContain(theirs.trim());
      expect(after).not.toContain('"report"');
      expect(preservesLines(FOREIGN, after)).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = saved;
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('resolveCodexPaths', () => {
  it('defaults to ~/.codex', () => {
    delete process.env.CODEX_HOME;
    expect(resolveCodexPaths('/home/u').codexDir).toBe('/home/u/.codex');
  });

  it('honours CODEX_HOME, because Codex and the hook both do', () => {
    process.env.CODEX_HOME = '/custom/codex';
    try {
      const paths = resolveCodexPaths('/home/u');
      expect(paths.codexDir).toBe('/custom/codex');
      expect(paths.configTomlPath).toBe('/custom/codex/config.toml');
      expect(paths.hooksJsonPath).toBe('/custom/codex/hooks.json');
    } finally {
      delete process.env.CODEX_HOME;
    }
  });

  it('ignores a blank CODEX_HOME rather than writing to a relative path', () => {
    process.env.CODEX_HOME = '   ';
    try {
      expect(resolveCodexPaths('/home/u').codexDir).toBe('/home/u/.codex');
    } finally {
      delete process.env.CODEX_HOME;
    }
  });
});

describe('a table header INSIDE a multi-line string is prose, not structure', () => {
  const DOCUMENTED = `model = "o3"

[some_tool]
prompt = """
Here is an example config:
[mcp_servers.harbor]
url = "http://example.invalid/mcp"
"""

[mcp_servers.linear]
command = "npx"
`;

  it('does not mistake the documented header for an install', () => {
    expect(hasMcpServer(DOCUMENTED)).toBe(false);
    expect(readInstalledMcpUrl(DOCUMENTED)).toBeNull();
  });

  it('writes a REAL entry and leaves the prose byte-identical', () => {
    const merged = mergeMcpServer(DOCUMENTED, 'https://api.example.com/mcp', 'tok');
    // The user's example is untouched, including the URL inside it.
    expect(merged).toContain('url = "http://example.invalid/mcp"');
    // ...and our entry exists for real, outside the string.
    expect(hasMcpServer(merged)).toBe(true);
    expect(readInstalledMcpUrl(merged)).toBe('https://api.example.com/mcp');
    expect(readInstalledToken(merged)).toBe('tok');
  });

  it('applies to literal multi-line strings too', () => {
    const literal = `model = "o3"

[t]
s = '''
[mcp_servers.harbor]
url = "http://example.invalid/mcp"
'''
`;
    expect(hasMcpServer(literal)).toBe(false);
    const merged = mergeMcpServer(literal, 'https://api.example.com/mcp', 'tok');
    expect(merged).toContain('url = "http://example.invalid/mcp"');
    expect(readInstalledMcpUrl(merged)).toBe('https://api.example.com/mcp');
  });

  it('a `"""` inside a single-line string does not open a block', () => {
    // Otherwise everything after this line would be swallowed as string content
    // and the real tables below would vanish from the writer's view.
    const tricky = `note = "he wrote \\"\\"\\" once"

[mcp_servers.linear]
command = "npx"
`;
    const merged = mergeMcpServer(tricky, 'https://api.example.com/mcp', 'tok');
    expect(merged).toContain('[mcp_servers.linear]');
    expect(readInstalledMcpUrl(merged)).toBe('https://api.example.com/mcp');
  });

  it('a benign multi-line string is still left alone', () => {
    const benign = `[some_tool]
prompt = """
Be concise.
Always cite sources.
"""
`;
    const merged = mergeMcpServer(benign, 'https://api.example.com/mcp', 'tok');
    expect(merged).toContain('Be concise.');
    expect(merged).toContain('Always cite sources.');
    expect(readInstalledMcpUrl(merged)).toBe('https://api.example.com/mcp');
  });
});

