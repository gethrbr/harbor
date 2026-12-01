import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mergeMcpServer as mergeCodexMcp } from '../providers/codex.js';
import {
  mergeMcpServer as mergeCursorMcp,
  readInstalledToken as readCursorToken,
} from '../providers/cursor.js';

type SharedModule = {
  readAuthHeader: () => string | null;
  resolveMintProvider: (a?: boolean, b?: boolean, c?: boolean) => string;
  adoptHookInput: (input: unknown) => {
    agent: string | null;
    sessionId: string;
    cwd: string;
    event: string;
    toolName: string;
    transcriptPath: string;
  };
  hookAgent: () => string | null;
  canonicalEvent: (raw: unknown) => string;
  canonicalTool: (raw: unknown) => string;
  stripJsonComments: (raw: string) => string;
  postJson: (
    url: string,
    authHeader: string,
    body: unknown
  ) => Promise<{ status: number; body: unknown } | null>;
  lockPathFor: (targetPath: string) => string;
  CURSOR_MCP_PATH: string;
};

const MCP_URL = 'http://localhost:8101/mcp';
const API_URL = 'http://localhost:8100/v1';
const WORKSPACE_ID = 'ws_123';

let home: string;
let shared: SharedModule;

const claudeSettingsPath = (): string => join(home, '.claude', 'settings.json');
const codexConfigPath = (): string => join(home, '.codex', 'config.toml');
const cursorMcpPath = (): string => join(home, '.cursor', 'mcp.json');

async function writeClaudeSettings(token: string): Promise<void> {
  await mkdir(join(home, '.claude'), { recursive: true });
  await writeFile(
    claudeSettingsPath(),
    `${JSON.stringify(
      {
        mcpServers: {
          harbor: { type: 'http', url: MCP_URL, headers: { Authorization: `Bearer ${token}` } },
        },
      },
      null,
      2
    )}\n`
  );
}

async function writeCodexConfig(token: string): Promise<void> {
  await mkdir(join(home, '.codex'), { recursive: true });
  await writeFile(codexConfigPath(), mergeCodexMcp('', MCP_URL, token));
}

/** A foreign server sits alongside ours, so "we replaced the file" fails loudly. */
async function writeCursorMcp(token: string): Promise<void> {
  await mkdir(join(home, '.cursor'), { recursive: true });
  const foreign = `${JSON.stringify(
    { mcpServers: { context7: { url: 'https://mcp.context7.com/mcp' } } },
    null,
    2
  )}\n`;
  await writeFile(cursorMcpPath(), mergeCursorMcp(foreign, MCP_URL, token));
}

/** The shape Cursor puts on stdin, minus the fields nothing under test reads. */
const cursorPayload = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  session_id: 'sess-1',
  hook_event_name: 'sessionStart',
  cursor_version: '2026.05.01-eea359f',
  workspace_roots: ['/work/repo'],
  user_email: 'dev@example.com',
  transcript_path: '/tmp/t.jsonl',
  ...over,
});

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-cursor-heal-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('HARBOR_HOME', join(home, '.harbor'));
  // This machine may really export CODEX_HOME, which would point the hook at the
  // developer's own config. See `parity.test.ts`.
  vi.stubEnv('CODEX_HOME', '');
  vi.resetModules();
  // @ts-expect-error: a plain `.mjs` with no types, imported on purpose.
  shared = (await import('../../hooks/_shared.mjs')) as SharedModule;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

// ─── the payload ───────────────────────────────────────────────────────

describe('adoptHookInput: one normalisation, at the entry', () => {
  it('takes `cwd` from `workspace_roots[0]` when Cursor sends no `cwd`', () => {
    expect(shared.adoptHookInput(cursorPayload()).cwd).toBe('/work/repo');
  });

  it('prefers an explicit `cwd` when there is one', () => {
    expect(shared.adoptHookInput(cursorPayload({ cwd: '/explicit' })).cwd).toBe('/explicit');
  });

  it('normalises a Windows URI path out of `workspace_roots`', () => {
    expect(shared.adoptHookInput(cursorPayload({ workspace_roots: ['/C:/work/repo'] })).cwd).toBe(
      'C:\\work\\repo'
    );
    // Lower-case drive letters are what a `vscode-remote` authority tends to emit.
    expect(shared.adoptHookInput(cursorPayload({ workspace_roots: ['/d:/w'] })).cwd).toBe('d:\\w');
    // An explicit `cwd` takes the same path through the same normaliser.
    expect(shared.adoptHookInput(cursorPayload({ cwd: '/C:/explicit' })).cwd).toBe('C:\\explicit');
  });

  it('leaves a POSIX path alone', () => {
    expect(shared.adoptHookInput(cursorPayload({ workspace_roots: ['/work/repo'] })).cwd).toBe(
      '/work/repo'
    );
    // Not a drive letter: two characters before the colon, so it stays verbatim.
    expect(shared.adoptHookInput(cursorPayload({ workspace_roots: ['/ab:/w'] })).cwd).toBe('/ab:/w');
    expect(shared.adoptHookInput(cursorPayload({ cwd: 'C:\\work\\repo' })).cwd).toBe(
      'C:\\work\\repo'
    );
  });

  it('is empty: so the hook no-ops: when neither is usable', () => {
    expect(shared.adoptHookInput({ session_id: 'x' }).cwd).toBe('');
    expect(shared.adoptHookInput({ cwd: '   ', workspace_roots: [] }).cwd).toBe('');
    expect(shared.adoptHookInput(null).cwd).toBe('');
  });

  it('sets the agent hint from `cursor_version`, and clears it otherwise', () => {
    expect(shared.adoptHookInput(cursorPayload()).agent).toBe('cursor');
    expect(shared.hookAgent()).toBe('cursor');
    expect(shared.adoptHookInput({ session_id: 'x', cwd: '/w' }).agent).toBeNull();
    expect(shared.hookAgent()).toBeNull();
  });

  it('canonicalises Cursor’s event names into Claude’s spelling', () => {
    expect(shared.canonicalEvent('postToolUse')).toBe('PostToolUse');
    expect(shared.canonicalEvent('preToolUse')).toBe('PreToolUse');
    expect(shared.canonicalEvent('sessionStart')).toBe('SessionStart');
    expect(shared.canonicalEvent('sessionEnd')).toBe('SessionEnd');
    expect(shared.canonicalEvent('stop')).toBe('Stop');
    expect(shared.canonicalEvent('beforeSubmitPrompt')).toBe('UserPromptSubmit');
    expect(shared.canonicalEvent('PostToolUse')).toBe('PostToolUse');
    expect(shared.canonicalEvent(undefined)).toBe('');
  });

  it('canonicalises `Shell` to `Bash`, Cursor’s name for the same tool', () => {
    expect(shared.canonicalTool('Shell')).toBe('Bash');
    expect(shared.canonicalTool('Write')).toBe('Write');
    expect(shared.canonicalTool('Bash')).toBe('Bash');
    expect(shared.canonicalTool(undefined)).toBe('');
  });
});

// ─── the credential ────────────────────────────────────────────────────

describe('readAuthHeader: the Cursor arm, and the payload override', () => {
  it('reads Cursor when it is the only agent configured', async () => {
    await writeCursorMcp('cursor-jwt');
    expect(shared.readAuthHeader()).toBe('Bearer cursor-jwt');
  });

  it('is last in file order when nothing names the agent', async () => {
    await writeClaudeSettings('claude-jwt');
    await writeCodexConfig('codex-jwt');
    await writeCursorMcp('cursor-jwt');
    expect(shared.readAuthHeader()).toBe('Bearer claude-jwt');
  });

  it('the payload beats file order: `cursor_version` selects Cursor’s bearer', async () => {
    await writeClaudeSettings('claude-jwt');
    await writeCursorMcp('cursor-jwt');
    shared.adoptHookInput(cursorPayload());
    expect(shared.readAuthHeader()).toBe('Bearer cursor-jwt');
    expect(shared.resolveMintProvider(false, false, true)).toBe('cursor');
  });

  it('falls through when the hint says Cursor but no Cursor bearer exists', async () => {
    await writeClaudeSettings('claude-jwt');
    shared.adoptHookInput(cursorPayload());
    expect(shared.readAuthHeader()).toBe('Bearer claude-jwt');
  });

  it('is null when no agent is configured: the hook then no-ops', () => {
    shared.adoptHookInput(cursorPayload());
    expect(shared.readAuthHeader()).toBeNull();
  });

  it('never reads a neighbouring MCP server’s Authorization as ours', async () => {
    await mkdir(join(home, '.cursor'), { recursive: true });
    await writeFile(
      cursorMcpPath(),
      `${JSON.stringify({
        mcpServers: { linear: { url: 'x', headers: { Authorization: 'Bearer theirs' } } },
      })}\n`
    );
    expect(shared.readAuthHeader()).toBeNull();
  });

  it('reads a bearer out of a COMMENTED mcp.json, as Cursor would', async () => {
    await mkdir(join(home, '.cursor'), { recursive: true });
    await writeFile(
      cursorMcpPath(),
      `{\n  // my servers\n  "mcpServers": {\n    /* ours */\n    "harbor": { "url": "${MCP_URL}", "headers": { "Authorization": "Bearer commented-jwt" } }\n  }\n}\n`
    );
    expect(shared.readAuthHeader()).toBe('Bearer commented-jwt');
  });
});

describe('resolveMintProvider: a value the backend’s closed enum accepts', () => {
  it('names Cursor only when Cursor is the credential in play', () => {
    expect(shared.resolveMintProvider(true, false, true)).toBe('claude_code');
    expect(shared.resolveMintProvider(false, true, true)).toBe('codex');
    expect(shared.resolveMintProvider(false, false, true)).toBe('cursor');
    expect(shared.resolveMintProvider(false, false, false)).toBe('claude_code');
  });
});

// ─── the heal ──────────────────────────────────────────────────────────

describe('the heal persists into the config it read', () => {
  interface MintCall {
    readonly provider: unknown;
  }

  function stubHealNetwork(newToken: string): MintCall[] {
    const mints: MintCall[] = [];
    let first = true;
    vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      if (url.endsWith('/auth/runner-token/refresh')) {
        return { status: 200, json: async () => ({ token: 'rotated-runner' }) };
      }
      if (url.endsWith('/context/setup/token')) {
        mints.push({ provider: body['provider'] });
        return { status: 201, json: async () => ({ data: { token: newToken } }) };
      }
      if (first) {
        first = false;
        return { status: 401, json: async () => ({}) };
      }
      return { status: 200, json: async () => ({ served: true }) };
    });
    return mints;
  }

  async function writeAuthBlob(): Promise<void> {
    await mkdir(join(home, '.harbor'), { recursive: true });
    await writeFile(
      join(home, '.harbor', 'auth.json'),
      `${JSON.stringify({
        runnerToken: 'runner-jwt',
        workspaceId: WORKSPACE_ID,
        workspaceName: 'acme',
        apiUrl: API_URL,
      })}\n`
    );
  }

  it('a Cursor-only machine keeps the healed bearer, minted as `cursor`', async () => {
    await writeCursorMcp('revoked-jwt');
    await writeAuthBlob();
    const mints = stubHealNetwork('healed-jwt');

    const result = await shared.postJson(
      `${API_URL}/context/session-bundle`,
      'Bearer revoked-jwt',
      {}
    );

    expect(result?.status).toBe(200);
    expect(mints).toEqual([{ provider: 'cursor' }]);
    const onDisk = await readFile(cursorMcpPath(), 'utf8');
    expect(readCursorToken(onDisk)).toBe('healed-jwt');
    expect(shared.readAuthHeader()).toBe('Bearer healed-jwt');
    expect(onDisk).toContain('mcp.context7.com');
  });

  it('the three-way divergence: heals Cursor and touches nothing else', async () => {
    await writeClaudeSettings('claude-jwt');
    await writeCodexConfig('codex-jwt');
    await writeCursorMcp('revoked-jwt');
    await writeAuthBlob();
    const claudeBefore = await readFile(claudeSettingsPath(), 'utf8');
    const codexBefore = await readFile(codexConfigPath(), 'utf8');
    const mints = stubHealNetwork('healed-jwt');

    shared.adoptHookInput(cursorPayload());
    await shared.postJson(`${API_URL}/context/session-bundle`, 'Bearer revoked-jwt', {});

    expect(mints).toEqual([{ provider: 'cursor' }]);
    expect(readCursorToken(await readFile(cursorMcpPath(), 'utf8'))).toBe('healed-jwt');
    expect(await readFile(claudeSettingsPath(), 'utf8')).toBe(claudeBefore);
    expect(await readFile(codexConfigPath(), 'utf8')).toBe(codexBefore);
  });

  it('creates nothing when there is no entry to replace', async () => {
    await writeClaudeSettings('revoked-jwt');
    await mkdir(join(home, '.cursor'), { recursive: true });
    await writeFile(cursorMcpPath(), `${JSON.stringify({ mcpServers: {} })}\n`);
    await writeAuthBlob();
    stubHealNetwork('healed-jwt');

    shared.adoptHookInput(cursorPayload());
    await shared.postJson(`${API_URL}/context/session-bundle`, 'Bearer revoked-jwt', {});

    expect(readCursorToken(await readFile(cursorMcpPath(), 'utf8'))).toBeNull();
  });

  it('declines to rewrite a COMMENTED mcp.json rather than deleting the comments', async () => {
    await mkdir(join(home, '.cursor'), { recursive: true });
    const commented = `{\n  // keep me\n  "mcpServers": {\n    "harbor": { "url": "${MCP_URL}", "headers": { "Authorization": "Bearer revoked-jwt" } }\n  }\n}\n`;
    await writeFile(cursorMcpPath(), commented);
    await writeAuthBlob();
    stubHealNetwork('healed-jwt');

    shared.adoptHookInput(cursorPayload());
    const result = await shared.postJson(
      `${API_URL}/context/session-bundle`,
      'Bearer revoked-jwt',
      {}
    );

    expect(result?.status).toBe(200);
    // And the user's file is untouched, comment included.
    expect(await readFile(cursorMcpPath(), 'utf8')).toBe(commented);
  });
});

// The lock is what makes two writers on one file safe, and it is addressed by a
// hash of the target path. Two implementations that disagree about that path
// means both processes take a lock, neither excludes the other, and one write
// disappears with no error. The hook just gained a third locked target.
describe('lockPathFor: hook ⇄ CLI, including the new target', () => {
  it('agrees on `~/.cursor/mcp.json`', async () => {
    const { lockPathFor } = await import('../lock.js');
    for (const target of [cursorMcpPath(), join(home, '.cursor', 'hooks.json')]) {
      expect(shared.lockPathFor(target)).toBe(lockPathFor(target));
    }
  });
});
