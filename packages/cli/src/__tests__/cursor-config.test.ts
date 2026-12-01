import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MANAGED_HOOK_EVENTS as CLAUDE_EVENTS } from '../providers/claude.js';
import {
  MANAGED_HOOK_EVENTS,
  hasMcpServer,
  installHooks,
  installMcpServer,
  isOurHookCommand,
  mergeHooks,
  mergeMcpServer,
  readInstalledHooks,
  readInstalledMcpUrl,
  readInstalledToken,
  removeHooks,
  removeMcpServer,
  resolveCursorPaths,
  shellQuote,
  stripJsonComments,
  uninstallHooks,
  uninstallMcpServer,
} from '../providers/cursor.js';
import type { HookPaths } from '../providers/claude.js';

const MCP_URL = 'https://api.example.com/mcp';

const BIN = '/Users/dev/.harbor/bin';
const PATHS: HookPaths = {
  contextHookPath: `${BIN}/session-context.mjs`,
  reportHookPath: `${BIN}/session-report.mjs`,
  captureHookPath: `${BIN}/session-capture.mjs`,
  toolContextHookPath: `${BIN}/session-toolcontext.mjs`,
  compactHookPath: `${BIN}/session-compact.mjs`,
};

/** A hostile-on-purpose `mcp.json`: another server, and a comment-free baseline. */
const FOREIGN_MCP = `${JSON.stringify(
  {
    mcpServers: {
      context7: { url: 'https://mcp.context7.com/mcp' },
      linear: { url: 'https://mcp.linear.app/sse', headers: { Authorization: 'Bearer theirs' } },
    },
  },
  null,
  2
)}\n`;

/** Another tool's hooks, on events we also write, in Cursor's own flat shape. */
const FOREIGN_HOOKS = `${JSON.stringify(
  {
    version: 1,
    hooks: {
      sessionStart: [{ command: '/opt/theirs/greet.sh' }],
      postToolUse: [{ matcher: 'Read', command: '/opt/theirs/audit.sh' }],
      beforeShellExecution: [{ command: '/opt/theirs/guard.sh' }],
    },
  },
  null,
  2
)}\n`;

interface HookEntry {
  readonly command?: unknown;
  readonly matcher?: unknown;
  readonly timeout?: unknown;
  readonly type?: unknown;
}
interface HooksFile {
  version?: unknown;
  hooks?: Record<string, HookEntry[]>;
}

const parseHooks = (text: string): HooksFile => JSON.parse(text) as HooksFile;

// ─── paths ─────────────────────────────────────────────────────────────

describe('resolveCursorPaths: literal, and deliberately env-blind', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is `<home>/.cursor/{mcp,hooks}.json`', () => {
    const paths = resolveCursorPaths('/home/u');
    expect(paths.cursorDir).toBe('/home/u/.cursor');
    expect(paths.mcpJsonPath).toBe('/home/u/.cursor/mcp.json');
    expect(paths.hooksJsonPath).toBe('/home/u/.cursor/hooks.json');
  });

  it('ignores CURSOR_CONFIG_DIR and XDG_CONFIG_HOME, because Cursor does here', () => {
    vi.stubEnv('CURSOR_CONFIG_DIR', '/somewhere/else');
    vi.stubEnv('XDG_CONFIG_HOME', '/xdg');
    expect(resolveCursorPaths('/home/u').hooksJsonPath).toBe('/home/u/.cursor/hooks.json');
  });
});

// ─── JSONC ─────────────────────────────────────────────────────────────

describe('stripJsonComments', () => {
  it('removes line and block comments', () => {
    const { text, hadComments } = stripJsonComments(
      '{\n  // a note\n  "a": 1, /* inline */ "b": 2\n}'
    );
    expect(hadComments).toBe(true);
    expect(JSON.parse(text)).toEqual({ a: 1, b: 2 });
  });

  it('leaves `//` inside a string alone', () => {
    const src = '{"url": "https://mcp.example.com/x"}';
    const { text, hadComments } = stripJsonComments(src);
    expect(hadComments).toBe(false);
    expect(JSON.parse(text)).toEqual({ url: 'https://mcp.example.com/x' });
  });

  it('is not fooled by an escaped quote before a comment marker', () => {
    const src = '{"a": "he said \\"hi\\"" // trailing\n}';
    const { text, hadComments } = stripJsonComments(src);
    expect(hadComments).toBe(true);
    expect(JSON.parse(text)).toEqual({ a: 'he said "hi"' });
  });

  it('reports no comments for a file that has none', () => {
    expect(stripJsonComments(FOREIGN_MCP).hadComments).toBe(false);
    expect(stripJsonComments(FOREIGN_HOOKS).hadComments).toBe(false);
  });
});

describe('a commented file is REFUSED, never silently rewritten', () => {
  const commented = '{\n  // my servers\n  "mcpServers": {}\n}\n';

  it('refuses to merge into it', () => {
    expect(() => mergeMcpServer(commented, MCP_URL, 'jwt')).toThrow(/comments/i);
  });

  it('refuses to remove from it', () => {
    expect(() => removeMcpServer(commented)).toThrow(/comments/i);
  });

  it('refuses hooks.json too', () => {
    expect(() => mergeHooks('{\n  // hi\n  "version": 1\n}', PATHS)).toThrow(/comments/i);
  });

  it('still READS a commented file correctly', () => {
    const withComment = `{\n  // ours\n  "mcpServers": { "harbor": { "url": "${MCP_URL}", "headers": { "Authorization": "Bearer jwt" } } }\n}\n`;
    expect(readInstalledToken(withComment)).toBe('jwt');
    expect(readInstalledMcpUrl(withComment)).toBe(MCP_URL);
    expect(hasMcpServer(withComment)).toBe(true);
  });
});

// ─── MCP entry ─────────────────────────────────────────────────────────

describe('mergeMcpServer', () => {
  it('adds our server and preserves every foreign one', () => {
    const out = JSON.parse(mergeMcpServer(FOREIGN_MCP, MCP_URL, 'jwt')) as {
      mcpServers: Record<string, { url: string; headers?: { Authorization: string } }>;
    };
    expect(out.mcpServers.harbor).toEqual({
      url: MCP_URL,
      headers: { Authorization: 'Bearer jwt' },
    });
    expect(out.mcpServers.context7).toEqual({ url: 'https://mcp.context7.com/mcp' });
    expect(out.mcpServers.linear?.headers?.Authorization).toBe('Bearer theirs');
  });

  it('writes no `type` key, because Cursor infers it from `url`', () => {
    const entry = (
      JSON.parse(mergeMcpServer('', MCP_URL, 'jwt')) as {
        mcpServers: Record<string, Record<string, unknown>>;
      }
    ).mcpServers.harbor!;
    expect(Object.keys(entry).sort()).toEqual(['headers', 'url']);
  });

  it('is idempotent: a re-install replaces rather than accumulates', () => {
    const once = mergeMcpServer(FOREIGN_MCP, MCP_URL, 'a');
    const twice = mergeMcpServer(once, MCP_URL, 'b');
    expect(readInstalledToken(twice)).toBe('b');
    expect(Object.keys((JSON.parse(twice) as { mcpServers: object }).mcpServers)).toHaveLength(3);
  });

  it('starts from nothing when the file is absent', () => {
    expect(readInstalledToken(mergeMcpServer('', MCP_URL, 'jwt'))).toBe('jwt');
  });

  it('never reads a neighbouring server’s Authorization as ours', () => {
    expect(readInstalledToken(FOREIGN_MCP)).toBeNull();
    expect(hasMcpServer(FOREIGN_MCP)).toBe(false);
  });

  it('removeMcpServer takes ours out and leaves theirs', () => {
    const installed = mergeMcpServer(FOREIGN_MCP, MCP_URL, 'jwt');
    const out = JSON.parse(removeMcpServer(installed)) as {
      mcpServers: Record<string, unknown>;
    };
    expect(out.mcpServers.harbor).toBeUndefined();
    expect(Object.keys(out.mcpServers).sort()).toEqual(['context7', 'linear']);
  });
});

// ─── hooks.json ────────────────────────────────────────────────────────

describe('mergeHooks: the file Cursor actually validates', () => {
  const written = () => parseHooks(mergeHooks(FOREIGN_HOOKS, PATHS));

  it('always writes a positive integer `version`', () => {
    const v = parseHooks(mergeHooks('', PATHS)).version;
    expect(typeof v).toBe('number');
    expect(Number.isInteger(v) && (v as number) >= 1).toBe(true);
  });

  it('leaves a foreign `version` alone: it is Cursor’s schema, not ours', () => {
    expect(parseHooks(mergeHooks('{"version": 2, "hooks": {}}', PATHS)).version).toBe(2);
  });

  it('repairs a version that would fail validation', () => {
    expect(parseHooks(mergeHooks('{"version": 0, "hooks": {}}', PATHS)).version).toBe(1);
  });

  it('registers exactly the seven managed events', () => {
    expect(readInstalledHooks(mergeHooks('', PATHS)).events).toEqual([...MANAGED_HOOK_EVENTS]);
  });

  it('registers recall on `beforeSubmitPrompt` and `sessionStart` both', () => {
    const hooks = written().hooks!;
    for (const event of ['beforeSubmitPrompt', 'sessionStart']) {
      const ours = (hooks[event] ?? []).filter((e) => e.command === PATHS.contextHookPath);
      expect(ours, event).toHaveLength(1);
      // A matcher on a lifecycle event unregisters it in Cursor.
      expect(ours[0]?.matcher, event).toBeUndefined();
    }
    expect(MANAGED_HOOK_EVENTS).toContain('beforeSubmitPrompt');
  });

  it('uses CURSOR’s tool vocabulary in the matchers, not Claude’s', () => {
    const hooks = written().hooks!;
    const post = hooks.postToolUse!.find((e) => isOurHookCommand(e.command))!;
    const pre = hooks.preToolUse!.find((e) => isOurHookCommand(e.command))!;
    expect(post.matcher).toBe('Write');
    expect(pre.matcher).toBe('Shell');
    const text = JSON.stringify(written());
    expect(text).not.toContain('"matcher": "Bash"');
    expect(text).not.toContain('Write|Edit');
  });

  it('writes NO matcher on the three lifecycle events', () => {
    const hooks = written().hooks!;
    for (const event of ['sessionStart', 'sessionEnd', 'stop']) {
      for (const entry of hooks[event]!.filter((e) => isOurHookCommand(e.command))) {
        expect(entry.matcher).toBeUndefined();
      }
    }
  });

  it('writes flat entries, not Claude’s `{hooks:[…]}` grouping', () => {
    for (const entries of Object.values(written().hooks!)) {
      for (const entry of entries) {
        expect(entry).not.toHaveProperty('hooks');
      }
    }
  });

  it('carries a per-entry timeout, in seconds', () => {
    const start = written().hooks!.sessionStart!.find((e) => isOurHookCommand(e.command))!;
    // Seconds, not milliseconds: Cursor computes `1000 * timeout`. An 8000 here
    // would be a two-and-a-quarter-hour budget, which is indistinguishable from
    // no timeout at all on the event that opens a session.
    expect(start.timeout).toBe(8);
  });

  it('preserves foreign hooks on the events it writes, and events it does not', () => {
    const hooks = written().hooks!;
    expect(hooks.sessionStart!.some((e) => e.command === '/opt/theirs/greet.sh')).toBe(true);
    expect(hooks.postToolUse!.some((e) => e.command === '/opt/theirs/audit.sh')).toBe(true);
    expect(hooks.beforeShellExecution).toEqual([{ command: '/opt/theirs/guard.sh' }]);
  });

  it('is idempotent: three installs leave one copy of each script', () => {
    const thrice = mergeHooks(mergeHooks(mergeHooks(FOREIGN_HOOKS, PATHS), PATHS), PATHS);
    const found = readInstalledHooks(thrice);
    expect(found.commands).toHaveLength(MANAGED_HOOK_EVENTS.length + 7);
    expect(found.events).toEqual([...MANAGED_HOOK_EVENTS]);
  });

  it('drops an unrunnable command entry, ours or foreign', () => {
    const dirty = JSON.stringify({
      version: 1,
      hooks: { stop: [{ type: 'command', timeout: 5 }, { command: '/opt/theirs/x.sh' }] },
    });
    const stop = parseHooks(mergeHooks(dirty, PATHS)).hooks!.stop!;
    expect(stop.some((e) => e.type === 'command' && e.command === undefined)).toBe(false);
    expect(stop.some((e) => e.command === '/opt/theirs/x.sh')).toBe(true);
  });

  it('throws rather than guessing when `hooks` is not an object', () => {
    expect(() => mergeHooks('{"version":1,"hooks":[]}', PATHS)).toThrow(/not an object/);
  });
});

describe('removeHooks: leaves no cruft', () => {
  it('takes ours out, keeps theirs, and drops the emptied keys', () => {
    const installed = mergeHooks(FOREIGN_HOOKS, PATHS);
    const cleaned = parseHooks(removeHooks(installed));
    expect(readInstalledHooks(JSON.stringify(cleaned)).installed).toBe(false);
    expect(cleaned.hooks!.sessionStart).toEqual([{ command: '/opt/theirs/greet.sh' }]);
    // We were the only entry on these two, so the keys go entirely.
    expect(cleaned.hooks!.sessionEnd).toBeUndefined();
    expect(cleaned.hooks!.stop).toBeUndefined();
  });

  it('removes `version` when it removes the last hook', () => {
    const only = parseHooks(removeHooks(mergeHooks('', PATHS)));
    expect(only.hooks).toBeUndefined();
    expect(only.version).toBeUndefined();
  });

  it('keeps `version` while any foreign hook survives', () => {
    const left = parseHooks(removeHooks(mergeHooks(FOREIGN_HOOKS, PATHS)));
    expect(left.version).toBe(1);
  });
});

// ─── the dedupe contract ───────────────────────────────────────────────

describe('shellQuote: the dedupe key, and the reason it is conditional', () => {
  it('leaves an ordinary path untouched, so the Claude copy is suppressed', () => {
    expect(shellQuote('/Users/dev/.harbor/bin/session-capture.mjs')).toBe(
      '/Users/dev/.harbor/bin/session-capture.mjs'
    );
  });

  it('quotes a path that would word-split', () => {
    expect(shellQuote('/Users/First Last/.harbor/bin/x.mjs')).toBe(
      `'/Users/First Last/.harbor/bin/x.mjs'`
    );
  });

  it('escapes an embedded single quote rather than closing the string early', () => {
    expect(shellQuote("/tmp/o'brien/x.mjs")).toBe(`'/tmp/o'\\''brien/x.mjs'`);
  });

  // The events Cursor maps Claude's onto. If our written command differs from
  // the one in `~/.claude/settings.json`, BOTH register and both fire.
  it('writes the identical command string on every event Claude also registers', () => {
    const hooks = parseHooks(mergeHooks('', PATHS)).hooks!;
    const claudeToCursor: Record<string, string> = {
      SessionEnd: 'sessionEnd',
      Stop: 'stop',
      PostToolUse: 'postToolUse',
      PreToolUse: 'preToolUse',
    };
    for (const claudeEvent of CLAUDE_EVENTS) {
      const cursorEvent = claudeToCursor[claudeEvent];
      if (cursorEvent === undefined) continue; // UserPromptSubmit has no Cursor twin
      for (const entry of hooks[cursorEvent]!.filter((e) => isOurHookCommand(e.command))) {
        expect(String(entry.command).startsWith(BIN)).toBe(true);
        expect(String(entry.command)).not.toContain("'");
      }
    }
  });

  it('recognises a quoted entry as ours, so re-install and uninstall find it', () => {
    const quoted = JSON.stringify({
      version: 1,
      hooks: { stop: [{ command: `'/Users/First Last/.harbor/bin/session-capture.mjs'` }] },
    });
    expect(readInstalledHooks(quoted).installed).toBe(true);
    // Reported unquoted, or `doctor`'s `startsWith(hooksBinDir())` reads every
    // quoted install as installed-from-somewhere-else and offers a fix that
    // changes nothing.
    expect(readInstalledHooks(quoted).commands[0]).toBe(
      '/Users/First Last/.harbor/bin/session-capture.mjs'
    );
    expect(parseHooks(removeHooks(quoted)).hooks).toBeUndefined();
  });
});

// ─── on real files ─────────────────────────────────────────────────────

describe('install / uninstall, on disk', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'harbor-cursor-'));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('creates `~/.cursor` when it does not exist yet', async () => {
    const path = await installMcpServer({ mcpUrl: MCP_URL, token: 'jwt', home });
    expect(path).toBe(join(home, '.cursor', 'mcp.json'));
    expect(readInstalledToken(await readFile(path, 'utf8'))).toBe('jwt');
  });

  it('round-trips a full install and uninstall, leaving the user’s file intact', async () => {
    await mkdir(join(home, '.cursor'), { recursive: true });
    await writeFile(join(home, '.cursor', 'mcp.json'), FOREIGN_MCP);
    await writeFile(join(home, '.cursor', 'hooks.json'), FOREIGN_HOOKS);

    await installMcpServer({ mcpUrl: MCP_URL, token: 'jwt', home });
    await installHooks(PATHS, home);

    const paths = resolveCursorPaths(home);
    expect(readInstalledToken(await readFile(paths.mcpJsonPath, 'utf8'))).toBe('jwt');
    expect(readInstalledHooks(await readFile(paths.hooksJsonPath, 'utf8')).events).toEqual([
      ...MANAGED_HOOK_EVENTS,
    ]);

    await uninstallHooks(home);
    await uninstallMcpServer(home);

    const mcp = JSON.parse(await readFile(paths.mcpJsonPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(mcp.mcpServers).sort()).toEqual(['context7', 'linear']);
    const hooks = parseHooks(await readFile(paths.hooksJsonPath, 'utf8'));
    expect(readInstalledHooks(JSON.stringify(hooks)).installed).toBe(false);
    expect(hooks.hooks!.beforeShellExecution).toEqual([{ command: '/opt/theirs/guard.sh' }]);
  });
});
