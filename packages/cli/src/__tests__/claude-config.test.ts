import { describe, expect, it } from 'vitest';

import {
  mergeHooks,
  mergeMcpServer,
  readInstalledHooks,
  readInstalledMcpUrl,
  readInstalledToken,
  removeHooks,
  removeMcpServer,
} from '../providers/claude.js';

const HOOKS = {
  contextHookPath: '/home/u/.harbor/bin/session-context.mjs',
  reportHookPath: '/home/u/.harbor/bin/session-report.mjs',
  captureHookPath: '/home/u/.harbor/bin/session-capture.mjs',
  toolContextHookPath: '/home/u/.harbor/bin/session-toolcontext.mjs',
  compactHookPath: '/home/u/.harbor/bin/session-compact.mjs',
};

const parse = (s: string): Record<string, unknown> =>
  JSON.parse(s) as Record<string, unknown>;

describe('mergeMcpServer', () => {
  it('starts from {} on an empty file', () => {
    const out = parse(mergeMcpServer('', 'http://mcp', 'tok'));
    expect(out.mcpServers).toEqual({
      harbor: {
        type: 'http',
        url: 'http://mcp',
        headers: { Authorization: 'Bearer tok' },
      },
    });
  });

  it('leaves foreign MCP servers and unknown root keys untouched', () => {
    const existing = JSON.stringify({
      mcpServers: { linear: { type: 'http', url: 'http://linear' } },
      permissions: { allow: ['Bash(ls)'] },
      model: 'opus',
    });
    const out = parse(mergeMcpServer(existing, 'http://mcp', 'tok'));
    expect((out.mcpServers as Record<string, unknown>).linear).toEqual({
      type: 'http',
      url: 'http://linear',
    });
    expect(out.permissions).toEqual({ allow: ['Bash(ls)'] });
    expect(out.model).toBe('opus');
  });

  it('is idempotent: a re-install replaces rather than duplicates', () => {
    const once = mergeMcpServer('', 'http://mcp', 'tok-1');
    const twice = mergeMcpServer(once, 'http://mcp', 'tok-2');
    expect(readInstalledToken(twice)).toBe('tok-2');
    expect(Object.keys(parse(twice).mcpServers as object)).toEqual(['harbor']);
  });

  it('refuses to write over a file it cannot parse', () => {
    expect(() => mergeMcpServer('{ not json', 'http://mcp', 'tok')).toThrow();
    expect(() => mergeMcpServer('[]', 'http://mcp', 'tok')).toThrow();
  });

  it('reads back the installed token and url', () => {
    const out = mergeMcpServer('', 'http://mcp', 'tok');
    expect(readInstalledToken(out)).toBe('tok');
    expect(readInstalledMcpUrl(out)).toBe('http://mcp');
    expect(readInstalledToken('')).toBeNull();
    expect(readInstalledToken('{}')).toBeNull();
    expect(readInstalledToken('garbage')).toBeNull();
  });

  it('refuses a parseable file whose `mcpServers` is not an object', () => {
    expect(() =>
      mergeMcpServer(JSON.stringify({ mcpServers: 5 }), 'http://mcp', 'tok')
    ).toThrow();
  });
});

// The merge tests prove we do not disturb a
// foreign server on the way IN; these prove the same on the way OUT, which is
// the half an uninstall gets wrong.
describe('removeMcpServer', () => {
  it('removes only the harbor key, leaving foreign servers intact', () => {
    const existing = mergeMcpServer(
      JSON.stringify({ mcpServers: { linear: { type: 'http', url: 'http://linear' } } }),
      'http://mcp',
      'tok'
    );
    const out = parse(removeMcpServer(existing));
    expect(out.mcpServers).toEqual({ linear: { type: 'http', url: 'http://linear' } });
  });

  it('tolerates a file with no mcpServers at all', () => {
    expect(parse(removeMcpServer(JSON.stringify({ model: 'opus' })))).toEqual({
      model: 'opus',
    });
  });
});

describe('mergeHooks', () => {
  it('registers all seven events', () => {
    const hooks = parse(mergeHooks('', HOOKS)).hooks as Record<string, unknown>;
    expect(Object.keys(hooks).sort()).toEqual([
      'PostToolUse',
      'PreToolUse',
      'SessionEnd',
      'SessionStart',
      'Stop',
      // The recall script's subagent branch.
      'SubagentStart',
      'UserPromptSubmit',
    ]);
  });

  // The same script as the prompt, with no matcher: every subagent type.
  it('points SubagentStart at the recall script, for every subagent', () => {
    const hooks = parse(mergeHooks('', HOOKS)).hooks as Record<
      string,
      Array<{ matcher?: string; hooks: Array<{ command: string }> }>
    >;
    expect(hooks.SubagentStart).toHaveLength(1);
    expect(hooks.SubagentStart![0]!.matcher).toBeUndefined();
    expect(hooks.SubagentStart![0]!.hooks[0]!.command).toBe(HOOKS.contextHookPath);
  });

  // The pull side is tool-scoped, and the matcher is the only thing keeping the
  // script from being spawned on all ~80k tool calls a fleet of sessions makes.
  it('scopes the tool-context hook with a matcher on both tool events', () => {
    const hooks = parse(mergeHooks('', HOOKS)).hooks as Record<
      string,
      Array<{ matcher?: string; hooks: Array<{ command: string }> }>
    >;
    expect(hooks.PostToolUse![0]!.matcher).toBe('Write|Edit|Read|Bash|Grep|mcp__.*__harbor_record_learning|exec|edit|write|read|grep');
    expect(hooks.PostToolUse![0]!.hooks[0]!.command).toBe(
      HOOKS.toolContextHookPath
    );
    expect(hooks.PreToolUse![0]!.matcher).toBe('Bash|Write|Edit|MultiEdit|NotebookEdit|Read|Grep|mcp__.*|exec|edit|write|read|grep');
    expect(hooks.PreToolUse![0]!.hooks[0]!.command).toBe(
      HOOKS.toolContextHookPath
    );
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

  // Identity is by BASENAME, which is what lets a re-install find and replace an
  // entry written from inside an app bundle.
  it('replaces a prior install registered from a different directory', () => {
    const bundle = '/Applications/M.app/Contents/Resources/hooks';
    const fromBundle = mergeHooks('', {
      contextHookPath: `${bundle}/session-context.mjs`,
      reportHookPath: `${bundle}/session-report.mjs`,
      captureHookPath: `${bundle}/session-capture.mjs`,
      toolContextHookPath: `${bundle}/session-toolcontext.mjs`,
      compactHookPath: `${bundle}/session-compact.mjs`,
    });
    const reinstalled = mergeHooks(fromBundle, HOOKS);
    const found = readInstalledHooks(reinstalled);
    // FIVE scripts, seven registrations: the tool-context script rides both
    // PostToolUse and PreToolUse, the compaction latch adds one more, and the
    // recall script rides SubagentStart too.
    expect(found.commands).toHaveLength(7);
    expect(found.commands.every((c) => c.startsWith('/home/u/.harbor/bin/'))).toBe(
      true
    );
  });

  it('refuses a file whose `hooks` is not an object', () => {
    expect(() => mergeHooks(JSON.stringify({ hooks: 'yes please' }), HOOKS)).toThrow();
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
    const cleaned = parse(removeHooks(existing));
    const hooks = cleaned.hooks as Record<
      string,
      Array<{ hooks: Array<{ command: string }> }>
    >;
    expect(hooks.UserPromptSubmit).toHaveLength(1);
    expect(hooks.UserPromptSubmit![0]!.hooks[0]!.command).toBe(
      '/usr/local/bin/their-hook'
    );
    expect(hooks.SessionEnd).toBeUndefined();
    expect(hooks.Stop).toBeUndefined();
  });

  it('drops the whole hooks object when nothing is left', () => {
    const cleaned = parse(removeHooks(mergeHooks('', HOOKS)));
    expect(cleaned).not.toHaveProperty('hooks');
  });

  it('does not touch the MCP entry', () => {
    const both = mergeHooks(mergeMcpServer('', 'http://mcp', 'tok'), HOOKS);
    expect(readInstalledToken(removeHooks(both))).toBe('tok');
  });

  it('tolerates absence and returns empty input unchanged', () => {
    expect(removeHooks('')).toBe('');
    expect(removeMcpServer('')).toBe('');
    expect(parse(removeHooks('{}'))).toEqual({});
  });

  it('removes a commandless entry left by a stale writer', () => {
    const stale = JSON.stringify({
      hooks: {
        PostToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', timeout: 5 }] }],
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', timeout: 5 }] }],
      },
    });
    expect(parse(removeHooks(stale))).not.toHaveProperty('hooks');
  });

  it('re-install does not stack them: one entry per event, and it runs', () => {
    const stale = JSON.stringify({
      hooks: { PostToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', timeout: 5 }] }] },
    });
    const hooks = (parse(mergeHooks(mergeHooks(stale, HOOKS), HOOKS)).hooks ?? {}) as Record<
      string,
      Array<{ hooks: Array<{ command?: string }> }>
    >;
    expect(hooks.PostToolUse).toHaveLength(1);
    expect(hooks.PostToolUse![0]!.hooks[0]!.command).toBe(HOOKS.toolContextHookPath);
  });

  it('keeps a foreign hook that HAS a command, dead-entry rule notwithstanding', () => {
    const mixed = JSON.stringify({
      hooks: {
        PostToolUse: [
          {
            hooks: [
              { type: 'command', timeout: 5 },
              { type: 'command', command: '/usr/local/bin/their-hook' },
            ],
          },
        ],
      },
    });
    const hooks = parse(removeHooks(mixed)).hooks as Record<
      string,
      Array<{ hooks: Array<{ command: string }> }>
    >;
    expect(hooks.PostToolUse![0]!.hooks).toHaveLength(1);
    expect(hooks.PostToolUse![0]!.hooks[0]!.command).toBe('/usr/local/bin/their-hook');
  });
});

describe('readInstalledHooks', () => {
  it('detects a Stop-only install (the capture hook alone)', () => {
    const stopOnly = JSON.stringify({
      hooks: {
        Stop: [
          { hooks: [{ type: 'command', command: HOOKS.captureHookPath }] },
        ],
      },
    });
    const found = readInstalledHooks(stopOnly);
    expect(found.installed).toBe(true);
    expect(found.commands).toEqual([HOOKS.captureHookPath]);
  });

  it('reports not-installed for empty, malformed, and foreign-only files', () => {
    expect(readInstalledHooks('').installed).toBe(false);
    expect(readInstalledHooks('nope').installed).toBe(false);
    expect(
      readInstalledHooks(
        JSON.stringify({
          hooks: {
            UserPromptSubmit: [{ hooks: [{ command: '/bin/theirs' }] }],
          },
        })
      ).installed
    ).toBe(false);
  });
});
