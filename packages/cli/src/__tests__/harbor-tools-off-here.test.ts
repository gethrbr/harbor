import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const TOOL_HOOK = fileURLToPath(new URL('../../hooks/session-toolcontext.mjs', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const BOUND = 'https://github.com/acme/widgets';
const STRANGER = 'https://github.com/someone-else/side-project';

type Vendor = 'claude' | 'codex' | 'cursor';
const VENDORS: Vendor[] = ['claude', 'codex', 'cursor'];
const HARBOR_TOOLS = [
  'harbor_get_knowledge',
  'harbor_record_learning',
  'harbor_save_how_to',
  'harbor_revoke_learning',
];

/** The first pre-tool MCP payload each host sent the probe. */
function recorded(vendor: Vendor): Record<string, unknown> {
  const file = {
    claude: 'claude-code-2.1.286-mcp-subagent.json',
    codex: 'codex-0.155.1-mcp-subagent.json',
    cursor: 'cursor-2026.04.16-mcp-subagent.json',
  }[vendor];
  const rows = JSON.parse(readFileSync(join(FIXTURES, file), 'utf8')) as Array<{
    event: string;
    payload: Record<string, unknown>;
  }>;
  const row = rows.find(
    (r) =>
      r.event.toLowerCase() === 'pretooluse' &&
      /^(mcp__|MCP:)/.test(String(r.payload.tool_name))
  );
  if (!row) throw new Error(`${file} has no pre-tool MCP payload`);
  return row.payload;
}

/** How each host spells a tool on a server the person installed as `server`. */
function toolName(vendor: Vendor, tool: string, server = 'harbor'): string {
  return vendor === 'cursor' ? `MCP:${tool}` : `mcp__${server}__${tool}`;
}

let home: string;
let folder: string;
let harborDir: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-offhere-home-'));
  folder = await mkdtemp(join(tmpdir(), 'harbor-offhere-repo-'));
  harborDir = join(home, '.harbor');
  mkdirSync(harborDir, { recursive: true });
  // A refresh that just ran, so the hook starts no background fetch here.
  writeFileSync(join(harborDir, 'guardrails-refreshed-at'), '', 'utf8');
  config({});
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(folder, { recursive: true, force: true });
});

/** Make the folder a git repo whose origin is `origin`. */
function gitRepo(origin: string): void {
  spawnSync('git', ['init', '-q'], { cwd: folder });
  spawnSync('git', ['remote', 'add', 'origin', origin], { cwd: folder });
}

/** The synced config: only BOUND is connected, plus whatever pause the case needs. */
function config(extra: Record<string, unknown>): void {
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [BOUND], ...extra })
  );
}

/** Run the built hook on a host's own recorded payload, with this call swapped in. */
function call(vendor: Vendor, name: string, input: Record<string, unknown> = {}): string {
  const payload: Record<string, unknown> = {
    ...recorded(vendor),
    session_id: `offhere-${vendor}`,
    tool_name: name,
    tool_input: input,
  };
  // Cursor names the folder through `workspace_roots` and sends an empty `cwd`.
  if (vendor === 'cursor') payload.workspace_roots = [folder];
  else payload.cwd = folder;
  const result = spawnSync(process.execPath, [TOOL_HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  expect(result.status).toBe(0);
  return result.stdout ?? '';
}

/** The refusal the model reads, or null when the call went through. */
function refusal(vendor: Vendor, stdout: string): string | null {
  if (stdout === '') return null;
  const payload = JSON.parse(stdout) as Record<string, unknown>;
  if (vendor === 'cursor') {
    return payload.permission === 'deny' ? (payload.user_message as string) : null;
  }
  const inner = payload.hookSpecificOutput as Record<string, unknown> | undefined;
  return inner?.permissionDecision === 'deny' ? (inner.permissionDecisionReason as string) : null;
}

describe('a folder never connected to Harbor', () => {
  it.each(VENDORS)('%s: refuses every Harbor tool in a repo with a stranger origin', (vendor) => {
    gitRepo(STRANGER);
    for (const tool of HARBOR_TOOLS) {
      expect(refusal(vendor, call(vendor, toolName(vendor, tool)))).toMatch(/^Harbor is off in this folder/);
    }
  });

  it.each(VENDORS)('%s: refuses a Harbor tool in a folder that is not a git repo', (vendor) => {
    expect(refusal(vendor, call(vendor, toolName(vendor, 'harbor_get_knowledge')))).not.toBeNull();
  });

  /** The server key is whatever the install named it; a plugin install prefixes it. */
  it('keys on the tool, whatever the server was named', () => {
    gitRepo(STRANGER);
    for (const server of ['harbor-prod', 'plugin_harbor_harbor']) {
      expect(refusal('claude', call('claude', toolName('claude', 'harbor_get_knowledge', server)))).not.toBeNull();
    }
  });

  /** Only Harbor's own tools: another server's call and the shell are none of its business. */
  it.each(VENDORS)("%s: lets another server's tool through", (vendor) => {
    gitRepo(STRANGER);
    expect(refusal(vendor, call(vendor, toolName(vendor, 'merge_pull_request', 'github')))).toBeNull();
  });

  it('lets a shell command through', () => {
    gitRepo(STRANGER);
    expect(refusal('claude', call('claude', 'Bash', { command: 'ls' }))).toBeNull();
  });
});

describe('a connected repo', () => {
  beforeEach(() => gitRepo(BOUND));

  it.each(VENDORS)('%s: lets Harbor tools through', (vendor) => {
    for (const tool of HARBOR_TOOLS) {
      expect(refusal(vendor, call(vendor, toolName(vendor, tool)))).toBeNull();
    }
  });

  /** `off` stops both arms, so it stops the tools too. */
  it.each([
    ['globally', { pause: { global: 'off' } }],
    ['for this repo', { pause: { repos: { [BOUND]: 'off' } } }],
  ])('refuses Harbor tools when paused off %s', (_name, extra) => {
    config(extra);
    expect(refusal('claude', call('claude', toolName('claude', 'harbor_get_knowledge')))).not.toBeNull();
  });

  it('lets Harbor tools through under a capture pause', () => {
    config({ pause: { global: 'capture' } });
    expect(refusal('claude', call('claude', toolName('claude', 'harbor_get_knowledge')))).toBeNull();
  });
});

describe('a machine that has not synced yet', () => {
  it('lets Harbor tools through', () => {
    gitRepo(STRANGER);
    rmSync(join(harborDir, 'synced-origins.json'));
    expect(refusal('claude', call('claude', toolName('claude', 'harbor_get_knowledge')))).toBeNull();
  });
});
