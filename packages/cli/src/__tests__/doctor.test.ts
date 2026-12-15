import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LOCAL_FOLDER_FIX } from '../outside-repos.js';
import type { Check, CheckState } from '../render.js';
import { CLI_PACKAGE } from '../cli-package.js';

type DoctorModule = typeof import('../commands/doctor.js');

let home: string;
let repo: string;
let doctor: DoctorModule;

const ENDPOINTS = {
  apiUrl: 'http://127.0.0.1:59999/v1',
  mcpUrl: 'http://127.0.0.1:59999/mcp',
  webUrl: 'http://127.0.0.1:59999',
};
const ORIGIN = 'https://github.com/acme/repo';

/** A JWT whose only job is to carry an `exp` and a `workspaceId` claim. */
function fakeJwt(claims: Record<string, unknown>): string {
  const encode = (obj: unknown): string =>
    Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${encode({ alg: 'HS256' })}.${encode(claims)}.signature`;
}

const HOUR = 60 * 60 * 1000;
const live = (): number => Math.floor((Date.now() + 24 * HOUR) / 1000);
const dead = (): number => Math.floor((Date.now() - HOUR) / 1000);

async function writeAuthFile(runnerExp: number): Promise<void> {
  await writeFile(
    join(home, 'auth.json'),
    JSON.stringify({
      runnerToken: fakeJwt({ exp: runnerExp, type: 'runner' }),
      workspaceId: 'ws_1',
      workspaceName: 'harbor',
      apiUrl: ENDPOINTS.apiUrl,
      signedInAt: new Date(0).toISOString(),
    })
  );
}

async function writeClaudeSettings(opts: {
  mcpExp?: number;
  workspaceId?: string;
  hooks?: 'harbor' | 'bundle' | 'none';
} = {}): Promise<void> {
  const claudeDir = join(home, '.claude');
  await mkdir(claudeDir, { recursive: true });
  if ((opts.hooks ?? 'harbor') === 'harbor') {
    const { installHookScripts } = await import('../install-hooks.js');
    await installHookScripts();
  }
  const hookDir =
    opts.hooks === 'bundle'
      ? '/Applications/Harbor.app/Contents/Resources/hooks'
      : join(home, 'bin');
  const { installMcpServer } = await import('../providers/claude.js');
  await installMcpServer({
    mcpUrl: ENDPOINTS.mcpUrl,
    token: fakeJwt({
      exp: opts.mcpExp ?? live(),
      workspaceId: opts.workspaceId ?? 'ws_1',
    }),
    home,
  });

  const settings: Record<string, unknown> = {};
  if (opts.hooks !== 'none') {
    const { mergeHooks } = await import('../providers/claude.js');
    const { hookPathsIn } = await import('../install-hooks.js');
    settings.hooks = (
      JSON.parse(mergeHooks('', hookPathsIn(hookDir))) as { hooks: unknown }
    ).hooks;
  }
  await writeFile(join(claudeDir, 'settings.json'), JSON.stringify(settings));
}

async function writeCodex(opts: {
  mcp?: boolean;
  hooks?: boolean;
  trusted?: boolean;
  hookDir?: string;
} = {}): Promise<void> {
  const { mergeHooks, mergeHookTrust, mergeMcpServer, ourCodexHooks, resolveCodexPaths } =
    await import('../providers/codex.js');
  const paths = resolveCodexPaths();
  await mkdir(paths.codexDir, { recursive: true });

  const hookDir = opts.hookDir ?? join(home, 'bin');
  if (opts.hooks ?? true) {
    const { installHookScripts } = await import('../install-hooks.js');
    if (opts.hookDir === undefined) await installHookScripts();
    await writeFile(
      paths.hooksJsonPath,
      mergeHooks('', {
        contextHookPath: join(hookDir, 'session-context.mjs'),
        reportHookPath: join(hookDir, 'session-report.mjs'),
        captureHookPath: join(hookDir, 'session-capture.mjs'),
        toolContextHookPath: join(hookDir, 'session-toolcontext.mjs'),
        compactHookPath: join(hookDir, 'session-compact.mjs'),
      })
    );
  }

  let config = '';
  if (opts.mcp ?? true) {
    config = mergeMcpServer(config, ENDPOINTS.mcpUrl, fakeJwt({ exp: live() }));
  }
  if (opts.trusted ?? true) {
    // Stamped the way `init` stamps them: each of our hooks at the key Codex lists it
    // under, with the hash Codex computes (pinned in `codex-trust-tally.test.ts`).
    const { readFile } = await import('node:fs/promises');
    const json = await readFile(paths.hooksJsonPath, 'utf8').catch(() => '');
    config = mergeHookTrust(
      config,
      paths.hooksJsonPath,
      ourCodexHooks(json, paths.hooksJsonPath)
    );
  }
  if (config !== '') await writeFile(paths.configTomlPath, config);
}

async function writeCursor(opts: {
  mcp?: boolean;
  hooks?: boolean;
  hookDir?: string;
  comments?: boolean;
} = {}): Promise<void> {
  const { mergeHooks, mergeMcpServer, resolveCursorPaths } = await import(
    '../providers/cursor.js'
  );
  const paths = resolveCursorPaths();
  await mkdir(paths.cursorDir, { recursive: true });

  const hookDir = opts.hookDir ?? join(home, 'bin');
  if (opts.hooks ?? true) {
    const { installHookScripts } = await import('../install-hooks.js');
    if (opts.hookDir === undefined) await installHookScripts();
    await writeFile(
      paths.hooksJsonPath,
      mergeHooks('', {
        contextHookPath: join(hookDir, 'session-context.mjs'),
        reportHookPath: join(hookDir, 'session-report.mjs'),
        captureHookPath: join(hookDir, 'session-capture.mjs'),
        toolContextHookPath: join(hookDir, 'session-toolcontext.mjs'),
        compactHookPath: join(hookDir, 'session-compact.mjs'),
      })
    );
  }
  if (opts.mcp ?? true) {
    let mcp = mergeMcpServer('', ENDPOINTS.mcpUrl, fakeJwt({ exp: live() }));
    if (opts.comments === true) mcp = `// my servers\n${mcp}`;
    await writeFile(paths.mcpJsonPath, mcp);
  }
}

async function writeSynced(
  origins: string[],
  pause?: Record<string, unknown>,
  extra?: Record<string, unknown>
): Promise<void> {
  await writeFile(
    join(home, 'synced-origins.json'),
    JSON.stringify({
      apiBase: ENDPOINTS.apiUrl,
      origins,
      ...(pause ? { pause } : {}),
      ...extra,
    })
  );
}

/** The state of one labelled check. */
function stateOf(checks: readonly Check[], label: string): CheckState {
  const check = checks.find((c) => c.label === label);
  if (!check) throw new Error(`No check labelled "${label}"`);
  return check.state;
}

function detailOf(checks: readonly Check[], label: string): string {
  return checks.find((c) => c.label === label)?.detail ?? '';
}

/**
 * A `codex app-server` that answers `hooks/list` for the real `$CODEX_HOME/hooks.json`,
 * with the verdict a test names per key tail (`stop:1:0`) and `trusted` for the rest.
 * Keyed and sourced through `realpath`, as Codex reports them.
 */
async function fakeCodexHost(
  verdicts: Record<string, string> = {}
): Promise<import('../providers/codex-trust.js').CodexProbeHost> {
  const script = join(home, 'fake-codex');
  await writeFile(
    script,
    `#!${process.execPath}
const { readFileSync, realpathSync } = require('node:fs');
const { join } = require('node:path');
const verdicts = ${JSON.stringify(verdicts)};
const file = realpathSync(join(process.env.CODEX_HOME, 'hooks.json'));
const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let at;
  while ((at = buffer.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    if (msg.id === 1) out({ id: 1, result: {} });
    if (msg.id !== 2) continue;
    const hooks = [];
    for (const [event, groups] of Object.entries(JSON.parse(readFileSync(file, 'utf8')).hooks)) {
      const label = event.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
      groups.forEach((group, g) => group.hooks.forEach((hook, h) => {
        const tail = label + ':' + g + ':' + h;
        hooks.push({ key: file + ':' + tail, eventName: label, command: hook.command, sourcePath: file,
          enabled: true, currentHash: 'sha256:codex', trustStatus: verdicts[tail] || 'trusted' });
      }));
    }
    out({ id: 2, result: { data: [{ hooks, warnings: [] }] } });
  }
});
`,
    { mode: 0o755 }
  );
  return {
    binary: script,
    env: { ...process.env, CODEX_HOME: join(home, '.codex') },
    client: { name: 'test', title: 'test', version: '0' },
  };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-doctor-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  vi.stubEnv('HARBOR_HOME', home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('CODEX_HOME', join(home, '.codex'));
  vi.stubEnv('COPILOT_HOME', join(home, '.copilot'));
  // The `Other Harbor` line reads Claude transcripts, which follow this variable.
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'));
  vi.resetModules();
  doctor = await import('../commands/doctor.js');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

describe('doctor: recall possession', () => {
  const outcomes = async (rows: Array<{ outcome: string }>): Promise<void> => {
    await writeFile(
      join(home, 'recall-outcomes.jsonl'),
      `${rows.map((r) => JSON.stringify({ at: '2026-08-20T00:00:00Z', sessionId: 's', ...r })).join('\n')}\n`
    );
  };

  const recallLine = async (): Promise<string> => {
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    return detailOf(checks, 'Recall delivery');
  };

  it('leaves host notices out: they are not prompts, so not unhealthy ones', async () => {
    await outcomes([
      { outcome: 'delivered' },
      { outcome: 'host-notice' },
      { outcome: 'host-notice' },
    ]);
    const { checks } = await doctor.runDoctor({ cwd: repo, endpoints: ENDPOINTS, offline: true });
    const line = checks.find((c) => c.label === 'Recall delivery');
    expect(line?.state).toBe('ok');
    expect(line?.detail).toContain('1 of 1 (100%) healthy over 1 prompts');
    expect(line?.detail).not.toContain('host-notice');
  });

  it('counts a repaired compaction as served context, not as a miss', async () => {
    await outcomes([
      { outcome: 'delivered' },
      { outcome: 'redelivered-after-compact' },
      { outcome: 'no-shift' },
    ]);
    const line = await recallLine();
    expect(line).toContain('2 served context');
    expect(line).toContain('1 of 1 restored after a compaction');
  });

  it('does not score a context it failed to restore as healthy', async () => {
    await outcomes([
      { outcome: 'delivered' },
      { outcome: 'redelivered-after-compact' },
      { outcome: 'context-lost' },
    ]);
    const line = await recallLine();
    expect(line).toContain('1 of 2 restored after a compaction');
    expect(line).toContain('context-lost');
    expect(line).not.toContain('100%');
  });

  it('says nothing about compaction on a session that never lost context', async () => {
    await outcomes([{ outcome: 'delivered' }, { outcome: 'no-shift' }]);
    expect(await recallLine()).not.toContain('restored');
  });

  it('scores a chatter turn healthy, exactly as it scores a steady one', async () => {
    await outcomes([
      { outcome: 'delivered' },
      { outcome: 'no-query' },
      { outcome: 'no-shift' },
    ]);
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Recall delivery')).toBe('ok');
    expect(detailOf(checks, 'Recall delivery')).not.toContain('no-query');
  });
});

describe('doctor: which repo the empty bundles came from', () => {
  const recallLine = async (): Promise<string> => {
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    return detailOf(checks, 'Recall delivery');
  };

  it('names the repo behind most of the empty bundles', async () => {
    await writeFile(
      join(home, 'recall-outcomes.jsonl'),
      `${[
        { outcome: 'delivered', origin: 'https://github.com/acme/api' },
        { outcome: 'empty-bundle', origin: 'https://github.com/acme/api' },
        { outcome: 'empty-bundle', origin: 'https://github.com/acme/thin-repo' },
        { outcome: 'empty-bundle', origin: 'https://github.com/acme/thin-repo' },
        { outcome: 'empty-bundle', origin: 'https://github.com/acme/thin-repo' },
      ]
        .map((r) => JSON.stringify({ at: '2026-08-20T00:00:00Z', sessionId: 's', ...r }))
        .join('\n')}\n`
    );
    const line = await recallLine();
    expect(line).toContain('4 empty bundles');
    expect(line).toContain('acme/thin-repo×3');
  });

  it('says nothing about repos when no row carried one', async () => {
    await writeFile(
      join(home, 'recall-outcomes.jsonl'),
      `${[{ outcome: 'delivered' }, { outcome: 'empty-bundle' }]
        .map((r) => JSON.stringify({ at: '2026-08-20T00:00:00Z', sessionId: 's', ...r }))
        .join('\n')}\n`
    );
    expect(await recallLine()).not.toContain('empty bundles');
  });
});

describe('doctor can say no', () => {
  it('a clean machine fails on every plumbing check, and names the fix', async () => {
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Signed in')).toBe('fail');
    expect(stateOf(checks, 'Token')).toBe('fail');
    expect(stateOf(checks, 'Hooks')).toBe('fail');
    expect(stateOf(checks, 'This repo')).toBe('fail');
    for (const label of ['Signed in', 'Token', 'Hooks', 'This repo']) {
      expect(checks.find((c) => c.label === label)?.fix).toBeTruthy();
    }
  });

  it('an UNBOUND repo fails "This repo" while everything else passes', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced(['https://github.com/acme/somewhere-else']);
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Signed in')).toBe('ok');
    expect(stateOf(checks, 'This repo')).toBe('fail');
    expect(detailOf(checks, 'This repo')).toContain(ORIGIN);
  });

  it('a DEAD MCP token fails "Token" and does not blame anything else', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings({ mcpExp: dead() });
    await writeSynced([ORIGIN]);
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Token')).toBe('fail');
    expect(detailOf(checks, 'Token')).toContain('expired');
    expect(stateOf(checks, 'This repo')).toBe('ok');
    expect(stateOf(checks, 'Hooks')).toBe('ok');
  });

  it('an expired browser sign-in fails "Signed in" and points at login', async () => {
    await writeAuthFile(dead());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Signed in')).toBe('fail');
    expect(checks.find((c) => c.label === 'Signed in')?.fix).toBe('harbor login');
  });

  it('a token minted for another workspace fails rather than looking healthy', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings({ workspaceId: 'ws_someone_else' });
    await writeSynced([ORIGIN]);
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Token')).toBe('fail');
  });

  // The app-independent-path bullet, as a check: hooks that still point into a
  // `.app` bundle work today and die the moment the app moves.
  it('warns when the hooks are still registered from an app bundle', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings({ hooks: 'bundle' });
    await writeSynced([ORIGIN]);
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Hooks')).toBe('warn');
    expect(detailOf(checks, 'Hooks')).toContain('dies with the app');
  });

  it('a non-git directory warns rather than claiming a binding', async () => {
    const plain = await mkdtemp(join(tmpdir(), 'harbor-plain-'));
    try {
      await writeAuthFile(live());
      await writeClaudeSettings();
      await writeSynced([ORIGIN]);
      const { checks } = await doctor.runDoctor({
        cwd: plain,
        endpoints: ENDPOINTS,
        offline: true,
      });
      expect(stateOf(checks, 'This repo')).toBe('warn');
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });
});

/**
 * Work outside a repo, the same three states `status` reports: on (and where the work
 * goes), paused on this machine, and off for the workspace, which warns with the person's
 * fix and never fails. `no-origin` in the recall log gets that fix too.
 */
describe('doctor in a folder with no git remote', () => {
  const OUTSIDE = 'https://outside-repos.harbor.invalid';
  let plain: string;

  beforeEach(async () => {
    plain = await mkdtemp(join(tmpdir(), 'harbor-doctor-plain-'));
    await writeAuthFile(live());
    await writeClaudeSettings();
  });

  afterEach(async () => {
    await rm(plain, { recursive: true, force: true });
  });

  const run = async (): Promise<readonly Check[]> =>
    (await doctor.runDoctor({ cwd: plain, endpoints: ENDPOINTS, offline: true })).checks;
  const line = (checks: readonly Check[], label: string): Check | undefined =>
    checks.find((c) => c.label === label);

  it('is on, and names the Space, when the workspace sends such work to one', async () => {
    await writeSynced([ORIGIN, OUTSIDE], undefined, { outsideReposSpace: 'Research' });
    const checks = await run();
    expect(line(checks, 'This repo')).toEqual({
      label: 'This repo',
      state: 'ok',
      detail: 'not a repo: work here goes to the "Research" Space',
    });
    expect(stateOf(checks, 'Recording')).toBe('ok');
  });

  it('warns, never fails, with the way to turn it on as the fix when it is off', async () => {
    await writeSynced([ORIGIN]);
    const checks = await run();
    expect(line(checks, 'This repo')).toEqual({
      label: 'This repo',
      state: 'warn',
      detail: 'not a repo: Harbor is off here',
      fix: LOCAL_FOLDER_FIX,
    });
  });

  it('is paused, with `harbor on` as the way back, after `harbor off` here', async () => {
    await writeSynced([ORIGIN, OUTSIDE], { global: null, repos: { [OUTSIDE]: 'off' } });
    const checks = await run();
    expect(line(checks, 'This repo')).toMatchObject({ state: 'paused', fix: 'harbor on' });
    expect(stateOf(checks, 'Recording')).toBe('paused');
    expect(checks.some((c) => c.state === 'fail')).toBe(false);
  });

  it('gives `no-origin` prompts the way to turn it on as their fix, and names the folders, not the key', async () => {
    await writeSynced([ORIGIN]);
    await writeFile(
      join(home, 'recall-outcomes.jsonl'),
      `${[
        { outcome: 'no-origin' },
        { outcome: 'no-origin' },
        { outcome: 'empty-bundle', origin: OUTSIDE },
      ]
        .map((r) => JSON.stringify({ at: '2026-08-20T00:00:00Z', sessionId: 's', ...r }))
        .join('\n')}\n`
    );
    const recall = line(await run(), 'Recall delivery');
    expect(recall?.fix).toBe(LOCAL_FOLDER_FIX);
    expect(recall?.detail).toContain('most in folders outside a repo×1');
    expect(recall?.detail).not.toContain('harbor.invalid');
  });
});

describe('doctor in the home folder itself', () => {
  const OUTSIDE = 'https://outside-repos.harbor.invalid';

  it('says it stays off and names where the folders inside it go, at ok level', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN, OUTSIDE], undefined, { outsideReposSpace: 'Research' });
    const { checks } = await doctor.runDoctor({ cwd: home, endpoints: ENDPOINTS, offline: true });
    expect(checks.find((c) => c.label === 'This repo')).toEqual({
      label: 'This repo',
      state: 'ok',
      detail: 'your home folder: Harbor stays off here; folders inside it go to the "Research" Space',
    });
    // No Recording line: it would read a switch that is not this folder's.
    expect(checks.find((c) => c.label === 'Recording')).toBeUndefined();
  });

  it("gives today's off line when the workspace sends such work nowhere", async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
    const { checks } = await doctor.runDoctor({ cwd: home, endpoints: ENDPOINTS, offline: true });
    expect(checks.find((c) => c.label === 'This repo')).toMatchObject({
      state: 'warn',
      detail: 'not a repo: Harbor is off here',
    });
  });
});

describe('doctor does not cry wolf about a silence you asked for', () => {
  it('renders a fully paused repo as paused, never as a failure', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN], { global: null, repos: { [ORIGIN]: 'off' } });
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Recording')).toBe('paused');
    expect(detailOf(checks, 'Recording')).toContain('on purpose');
    // The whole point: a paused repo must not make the command exit non-zero,
    // or a script wrapping `doctor` learns to ignore it.
    expect(checks.some((c) => c.state === 'fail')).toBe(false);
  });

  it('renders capture-only pause as paused too, with recall still on', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN], { global: 'capture', repos: {} });
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Recording')).toBe('paused');
    expect(detailOf(checks, 'Recording')).toContain('recall on');
  });

  it('says the receipt is off when this machine turned it off, with the way back on', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN], undefined, { receipt: false });
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Receipt')).toBe('paused');
    // The one thing that must still be true underneath it.
    expect(detailOf(checks, 'Receipt')).toContain('still reach the agent');
    expect(checks.find((c) => c.label === 'Receipt')?.fix).toBe('harbor on --receipt');
    expect(checks.some((c) => c.state === 'fail')).toBe(false);
  });

  it('says on by default, since 0.6.12', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Receipt')).toBe('ok');
    expect(detailOf(checks, 'Receipt')).toMatch(/^on\b/);
  });

  it('reads an opt-in written before 0.6.12 as on', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN], undefined, { receipt: true });
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Receipt')).toBe('ok');
  });
});

describe('doctor after the sync was retired', () => {
  async function healthyBoundRepo(): Promise<void> {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
  }

  it('prints no line about synced documents, skills or a background job', async () => {
    await healthyBoundRepo();
    const { hashDocument, renderManifest } = await import('../documents/manifest.js');
    const BODY = '# Design system\n';
    await mkdir(join(repo, '.claude', 'docs'), { recursive: true });
    await writeFile(join(repo, '.claude', 'docs', 'design-system.md'), BODY, 'utf8');
    await writeFile(
      join(repo, '.claude', 'docs', '.harbor-managed'),
      renderManifest([{ file: 'design-system.md', sha256: hashDocument(BODY) }]),
      'utf8'
    );

    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
      home,
    });

    const labels = checks.map((c) => c.label);
    for (const retired of ['Documents', 'Skills', 'Your skills', 'Background sync']) {
      expect(labels).not.toContain(retired);
    }
  });

  it('says exactly what the daily job sends', async () => {
    await healthyBoundRepo();

    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });

    expect(stateOf(checks, 'Sent to harbor')).toBe('ok');
    expect(detailOf(checks, 'Sent to harbor')).toBe(
      "to the Harbor app on this machine, once a day: this machine's id, hostname, OS and harborloop version, and the tools, " +
        'scripts and deny rules each connected repo commits. Never file contents.'
    );
  });

  it('a hosted Harbor gets no "on this machine"', async () => {
    await healthyBoundRepo();

    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: { apiUrl: 'https://api.example.com/v1', mcpUrl: 'https://api.example.com/mcp', webUrl: 'https://app.example.com' },
      offline: true,
    });

    expect(detailOf(checks, 'Sent to harbor')).toMatch(/^once a day: /);
  });
});

describe('the loop block', () => {
  it('says Attribution ✗ when the numbers cannot be read at all', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
    const { checks, metrics } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      fetchImpl: (() =>
        Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch,
    });
    expect(metrics).toBeNull();
    expect(stateOf(checks, 'Attribution')).toBe('fail');
    expect(detailOf(checks, 'Attribution')).toBe(
      'the backend did not answer, so this machine can neither recall nor count sessions until it does'
    );
    expect(checks.find((c) => c.label === 'Attribution')?.fix).not.toContain('--offline');
  });

  it('reports each loop line with a denominator when the server answers', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
    const body = {
      success: true,
      data: {
        windowDays: 7,
        spaceId: 'proj_1',
        recall: { sessions: 41, served: 28 },
        fit: { servedAtoms: 300, citedAtoms: 100, avgBundle: 7.2 },
        attribution: { recalls: 41, keyed: 41 },
        contributed: { total: 3, approved: 2, pending: 1 },
      },
    };
    const fetchImpl = (async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      fetchImpl,
    });
    expect(stateOf(checks, 'Recall')).toBe('ok');
    expect(detailOf(checks, 'Recall')).toContain('28 of 41 (68%)');
    expect(stateOf(checks, 'Fit')).toBe('warn');
    expect(detailOf(checks, 'Fit')).toContain('200 of 300');
    expect(detailOf(checks, 'Fit')).toContain('went uncited');
    expect(stateOf(checks, 'Attribution')).toBe('ok');
    expect(stateOf(checks, 'Contributed')).toBe('ok');
    expect(stateOf(checks, 'Surfaces')).toBe('unknown');
  });


  it('names the four surfaces, and the arms only where a row is a group', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
    const body = {
      success: true,
      data: {
        windowDays: 7,
        spaceId: 'proj_1',
        recall: { sessions: 41, served: 28 },
        fit: { servedAtoms: 300, citedAtoms: 100, avgBundle: 7.2 },
        attribution: { recalls: 41, keyed: 38 },
        contributed: { total: 3, approved: 2, pending: 1 },
        byTransport: [
          {
            transport: 'cli',
            label: 'CLI',
            attribution: { recalls: 38, keyed: 38 },
            clients: [{ surface: 'cli-hook' }, { surface: 'claude-code' }],
          },
          {
            transport: 'unknown',
            label: 'Unknown',
            attribution: { recalls: 3, keyed: 0 },
            clients: [{ surface: 'unknown' }],
          },
        ],
      },
    };
    const fetchImpl = (async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      fetchImpl,
    });
    const detail = detailOf(checks, 'Surfaces');
    expect(stateOf(checks, 'Surfaces')).toBe('ok');
    expect(detail).toContain('CLI 38 of 38');
    // The two arms of one human session, named because the row is a GROUP.
    expect(detail).toContain('[cli-hook + claude-code]');
    // …and a single-client row prints no bracket: "Unknown (unknown)" is noise.
    expect(detail).toContain('Unknown 0 of 3');
    expect(detail).not.toContain('[unknown]');
  });

  it('prints cost per cited atom in dollars, never the stored cents', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
    const body = {
      success: true,
      data: {
        windowDays: 7,
        spaceId: null,
        recall: { sessions: 4, served: 4 },
        fit: { servedAtoms: 20, citedAtoms: 64, avgBundle: 5 },
        attribution: { recalls: 4, keyed: 4 },
        contributed: { total: 0, approved: 0, pending: 0 },
        // The real 7-day reading, verbatim.
        spend: {
          writeSpendCents: 13.7113,
          writeSpendUsd: 0.137113,
          spendRows: 64,
          unpricedRows: 0,
          citedAtoms: 26,
          costPerCitedAtomUsd: 0.005273576923076921,
        },
      },
    };
    const fetchImpl = (async () =>
      new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      fetchImpl,
    });
    expect(stateOf(checks, 'Cost')).toBe('ok');
    expect(detailOf(checks, 'Cost')).toContain('$0.0053 per cited atom');
    expect(detailOf(checks, 'Cost')).toContain('over 26 atoms');
    expect(detailOf(checks, 'Cost')).not.toContain('13.7113');
  });

  it('says the spend bought nothing cited, rather than printing $0.00', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
    const body = {
      success: true,
      data: {
        windowDays: 7,
        spaceId: null,
        recall: { sessions: 1, served: 1 },
        fit: { servedAtoms: 5, citedAtoms: 0, avgBundle: 5 },
        attribution: { recalls: 1, keyed: 1 },
        contributed: { total: 0, approved: 0, pending: 0 },
        spend: {
          writeSpendCents: 3.19,
          writeSpendUsd: 0.0319,
          spendRows: 21,
          unpricedRows: 21,
          citedAtoms: 0,
          costPerCitedAtomUsd: null,
        },
      },
    };
    const fetchImpl = (async () =>
      new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      fetchImpl,
    });
    expect(stateOf(checks, 'Cost')).toBe('unknown');
    expect(detailOf(checks, 'Cost')).toContain('bought nothing anyone cited');
    expect(detailOf(checks, 'Cost')).not.toContain('$0.00');
  });

  it('declines to price a backend that predates the number', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
    const body = {
      success: true,
      data: {
        windowDays: 7,
        spaceId: null,
        recall: { sessions: 1, served: 1 },
        fit: { servedAtoms: 5, citedAtoms: 2, avgBundle: 5 },
        attribution: { recalls: 1, keyed: 1 },
        contributed: { total: 0, approved: 0, pending: 0 },
      },
    };
    const fetchImpl = (async () =>
      new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      fetchImpl,
    });
    expect(stateOf(checks, 'Cost')).toBe('unknown');
    expect(detailOf(checks, 'Cost')).toContain('does not price the corpus yet');
  });

  it('goes red when some recalls are unkeyed', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
    const body = {
      success: true,
      data: {
        windowDays: 7,
        spaceId: null,
        recall: { sessions: 4, served: 4 },
        fit: { servedAtoms: 20, citedAtoms: 15, avgBundle: 5 },
        attribution: { recalls: 10, keyed: 4 },
        contributed: { total: 0, approved: 0, pending: 0 },
      },
    };
    const fetchImpl = (async () =>
      new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      fetchImpl,
    });
    expect(stateOf(checks, 'Attribution')).toBe('fail');
    expect(detailOf(checks, 'Attribution')).toContain('4 of 10');
  });
});

describe('a rejected bearer is named on the Token line, not only in the numbers', () => {
  it('overwrites a locally-valid Token when the backend answers 401', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ message: 'Invalid token' }), {
        status: 401,
      })) as unknown as typeof fetch;

    const { checks } = await doctor.runDoctor({ cwd: repo, endpoints: ENDPOINTS, fetchImpl });

    expect(stateOf(checks, 'Token')).toBe('fail');
    expect(detailOf(checks, 'Token')).toContain('rejected');
    // Still loud in the place the attribution check asks for.
    expect(stateOf(checks, 'Attribution')).toBe('fail');
  });

  it('neither passes nor fails the Token line when the backend is unreachable', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;

    const { checks } = await doctor.runDoctor({ cwd: repo, endpoints: ENDPOINTS, fetchImpl });

    expect(stateOf(checks, 'Token')).toBe('unknown');
    expect(detailOf(checks, 'Token')).toMatch(/^not expired \(expires .+\), not confirmed: the backend did not answer$/);
    expect(checks.find((c) => c.label === 'Token')?.fix).toBeUndefined();
    expect(detailOf(checks, 'Recall')).toContain('unreachable');
  });
});

describe('a machine never set up gets no green line it has not earned', () => {
  it('says Recording is not configured and that no prompt has been measured', async () => {
    const { checks } = await doctor.runDoctor({ cwd: repo, endpoints: ENDPOINTS, offline: true });
    expect(stateOf(checks, 'Recording')).toBe('unknown');
    expect(detailOf(checks, 'Recording')).toBe('not configured');
    expect(stateOf(checks, 'Recall delivery')).toBe('unknown');
    expect(detailOf(checks, 'Recall delivery')).toBe('no prompts recorded yet');
  });
});

describe('a wrong hook path is described as the kind of wrong path it is', () => {
  it('says "dies with the app" only for a real app-bundle path', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings({ hooks: 'bundle' });
    await writeSynced([ORIGIN]);
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Hooks')).toBe('warn');
    expect(detailOf(checks, 'Hooks')).toContain('dies with the app');
  });

  it('does not claim a non-bundle path dies with the app', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings({ hooks: 'none' });
    await writeSynced([ORIGIN]);
    const claudeDir = join(home, '.claude');
    const settings = JSON.parse(
      await (await import('node:fs/promises')).readFile(
        join(claudeDir, 'settings.json'),
        'utf8'
      )
    ) as Record<string, unknown>;
    const { mergeHooks } = await import('../providers/claude.js');
    const { hookPathsIn } = await import('../install-hooks.js');
    settings.hooks = (
      JSON.parse(
        mergeHooks('', hookPathsIn('/Users/someone-else/.harbor/bin'))
      ) as { hooks: unknown }
    ).hooks;
    await writeFile(join(claudeDir, 'settings.json'), JSON.stringify(settings));

    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Hooks')).toBe('warn');
    expect(detailOf(checks, 'Hooks')).toContain('not where this CLI installs them');
    expect(detailOf(checks, 'Hooks')).not.toContain('dies with the app');
  });
});

describe('doctor counts hook EVENTS, not just hook commands', () => {
  async function registerOnly(events: readonly string[]): Promise<void> {
    const { mergeHooks } = await import('../providers/claude.js');
    const { hookPathsIn } = await import('../install-hooks.js');
    const { installHookScripts } = await import('../install-hooks.js');
    await installHookScripts();
    const claudeDir = join(home, '.claude');
    const settings = JSON.parse(
      await (await import('node:fs/promises')).readFile(
        join(claudeDir, 'settings.json'),
        'utf8'
      )
    ) as Record<string, unknown>;
    const full = (
      JSON.parse(mergeHooks('', hookPathsIn(join(home, 'bin')))) as {
        hooks: Record<string, unknown>;
      }
    ).hooks;
    settings.hooks = Object.fromEntries(
      Object.entries(full).filter(([event]) => events.includes(event))
    );
    await writeFile(join(claudeDir, 'settings.json'), JSON.stringify(settings));
  }

  it('WARNS on a recall-only install, and names what stopped working', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings({ hooks: 'none' });
    await writeSynced([ORIGIN]);
    await registerOnly(['UserPromptSubmit']);

    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });

    expect(stateOf(checks, 'Hooks')).toBe('warn');
    const detail = detailOf(checks, 'Hooks');
    // The fraction, so it can be re-checked against the config by hand…
    expect(detail).toContain('1 of 7 events registered');
    // …and the features, because "PostToolUse" is not a thing anybody lost.
    expect(detail).toContain('capture');
    expect(detail).toContain('the served and cited counts');
    expect(detail).toContain('tool context');
    expect(detail).toContain('the end-of-session report');
    expect(detail).toContain('recall after a compaction');
    expect(detail).toContain('recall in subagents');
    expect(detail).not.toContain('1 installed from');
  });

  it('says "is not wired" for one feature and "are" for several', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings({ hooks: 'none' });
    await writeSynced([ORIGIN]);
    // Everything but the two tool-context events, which are one feature.
    await registerOnly([
      'UserPromptSubmit',
      'SessionEnd',
      'Stop',
      'SessionStart',
      'SubagentStart',
    ]);

    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });

    expect(stateOf(checks, 'Hooks')).toBe('warn');
    expect(detailOf(checks, 'Hooks')).toBe(
      '5 of 7 events registered: tool context is not wired'
    );
  });

  it('a wrong path is a warn, because placement is not a failure', async () => {
    // The other arm must not be swept up: a bundled install's hooks are ours and
    // current, and a health check that misdiagnoses is worse than one that just
    // reports the difference.
    await writeAuthFile(live());
    await writeClaudeSettings({ hooks: 'bundle' });
    await writeSynced([ORIGIN]);

    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });

    expect(stateOf(checks, 'Hooks')).toBe('warn');
    expect(detailOf(checks, 'Hooks')).not.toContain('older sentinel');
  });

  it('still reads ✓ when every event a real install writes is present', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);

    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });

    expect(stateOf(checks, 'Hooks')).toBe('ok');
    expect(detailOf(checks, 'Hooks')).toContain('installed from');
  });
});

// ─── Codex ─────────────────────────────────────────────────────────────
//
// The Codex half of "doctor can say no", and it has one state Claude does not:
// hooks registered, listed by Codex, and never executed because no trust hash
// was stamped. Every other check on the report reads green in that state.
describe('doctor, on Codex', () => {
  const healthy = async (): Promise<void> => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
  };

  const run = async (): Promise<readonly Check[]> =>
    (await doctor.runDoctor({ cwd: repo, endpoints: ENDPOINTS, offline: true }))
      .checks;

  it('says NOTHING when Codex is neither installed nor configured', async () => {
    await healthy();
    vi.stubEnv('PATH', join(home, 'no-bins-here'));
    const checks = await run();
    expect(checks.find((c) => c.label === 'Codex')).toBeUndefined();
  });

  // The other half of that branch, and the one that makes detection safe: a
  // Codex the user HAS but has never wired must say so. Detection without this
  // line would trade a nag for a silence, which is the worse of the two.
  it('WARNS when Codex is installed but never configured', async () => {
    await healthy();
    await mkdir(join(home, '.codex'), { recursive: true });
    const checks = await run();
    expect(stateOf(checks, 'Codex')).toBe('warn');
    expect(detailOf(checks, 'Codex')).toContain('not configured');
  });

  it('passes when Codex is installed, configured and trusted', async () => {
    await healthy();
    await writeCodex();
    const checks = await run();
    expect(stateOf(checks, 'Codex')).toBe('ok');
    expect(detailOf(checks, 'Codex')).toContain('trusted');
  });

  it('WARNS on a partial Codex registration, and counts against SIX events', async () => {
    await healthy();
    await writeCodex();
    const codexProvider = await import('../providers/codex.js');
    const paths = codexProvider.resolveCodexPaths();
    const { readFile } = await import('node:fs/promises');
    const hooksJson = JSON.parse(await readFile(paths.hooksJsonPath, 'utf8')) as {
      hooks: Record<string, unknown>;
    };
    delete hooksJson.hooks.Stop;
    await writeFile(paths.hooksJsonPath, JSON.stringify(hooksJson));

    const checks = await run();
    expect(stateOf(checks, 'Codex')).toBe('warn');
    expect(detailOf(checks, 'Codex')).toBe(
      '5 of 6 events registered: capture and the served and cited counts are not wired'
    );
  });

  it('FAILS on hooks that are registered and untrusted: the silent state', async () => {
    await healthy();
    await writeCodex({ trusted: false });
    const checks = await run();
    expect(stateOf(checks, 'Codex')).toBe('fail');
    expect(detailOf(checks, 'Codex')).toContain('NONE trusted');
    expect(checks.find((c) => c.label === 'Codex')?.fix).toBeTruthy();
    // …and it must not spill onto the checks that are genuinely fine.
    expect(stateOf(checks, 'Token')).toBe('ok');
    expect(stateOf(checks, 'Hooks')).toBe('ok');
    expect(stateOf(checks, 'This repo')).toBe('ok');
  });

  it("WARNS when the user's hook above ours is deleted and ours lose their trust keys", async () => {
    await healthy();
    const { mergeHooks, mergeHookTrust, mergeMcpServer, ourCodexHooks, resolveCodexPaths } =
      await import('../providers/codex.js');
    const { installHookScripts, hookPathsIn } = await import('../install-hooks.js');
    await installHookScripts();
    const paths = resolveCodexPaths();
    await mkdir(paths.codexDir, { recursive: true });
    const user = { hooks: { Stop: [{ hooks: [{ type: 'command', command: '/usr/local/bin/notify-done' }] }] } };
    const withUser = mergeHooks(JSON.stringify(user), hookPathsIn(join(home, 'bin')));
    await writeFile(
      paths.configTomlPath,
      mergeHookTrust(
        mergeMcpServer('', ENDPOINTS.mcpUrl, fakeJwt({ exp: live() })),
        paths.hooksJsonPath,
        ourCodexHooks(withUser, paths.hooksJsonPath)
      )
    );
    const after = JSON.parse(withUser) as { hooks: { Stop: unknown[] } };
    after.hooks.Stop.shift();
    await writeFile(paths.hooksJsonPath, JSON.stringify(after));

    // What Codex 0.163.0 listed for this file: the changed stamp is confirmed with it.
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
      codexHost: await fakeCodexHost({ 'stop:0:0': 'untrusted', 'stop:1:0': 'modified' }),
    });
    expect(stateOf(checks, 'Codex')).toBe('warn');
    expect(detailOf(checks, 'Codex')).toBe(
      '5 of 7 hooks trusted; Codex skips the rest (1 changed since it was trusted, 1 not trusted)'
    );
    expect(checks.find((c) => c.label === 'Codex')?.fix).toContain('harbor init');
  });

  it('WARNS when one of our hooks was edited after Codex trusted it', async () => {
    await healthy();
    await writeCodex();
    const { resolveCodexPaths } = await import('../providers/codex.js');
    const { readFile } = await import('node:fs/promises');
    const path = resolveCodexPaths().hooksJsonPath;
    const json = JSON.parse(await readFile(path, 'utf8')) as {
      hooks: Record<string, { hooks: { timeout: number }[] }[]>;
    };
    json.hooks.UserPromptSubmit![0]!.hooks[0]!.timeout = 9;
    await writeFile(path, JSON.stringify(json));

    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
      codexHost: await fakeCodexHost({ 'user_prompt_submit:0:0': 'modified' }),
    });
    expect(stateOf(checks, 'Codex')).toBe('warn');
    expect(detailOf(checks, 'Codex')).toContain('6 of 7 hooks trusted');
    expect(detailOf(checks, 'Codex')).toContain('1 changed since it was trusted');
  });

  describe('when the local hash disagrees with the one Codex stamped', () => {
    const drifted = async (): Promise<void> => {
      await healthy();
      await writeCodex();
      const { mergeHookTrust, mergeMcpServer, ourCodexHooks, resolveCodexPaths } = await import(
        '../providers/codex.js'
      );
      const { readFile } = await import('node:fs/promises');
      const paths = resolveCodexPaths();
      const json = await readFile(paths.hooksJsonPath, 'utf8');
      const fromAnotherCodex = ourCodexHooks(json, paths.hooksJsonPath).map((hook) => ({
        key: hook.key,
        currentHash: 'sha256:hashed-by-a-later-codex',
      }));
      await writeFile(
        paths.configTomlPath,
        mergeHookTrust(
          mergeMcpServer('', ENDPOINTS.mcpUrl, fakeJwt({ exp: live() })),
          paths.hooksJsonPath,
          fromAnotherCodex
        )
      );
    };

    it('asks Codex, and is green when Codex runs them', async () => {
      await drifted();
      const { checks } = await doctor.runDoctor({
        cwd: repo,
        endpoints: ENDPOINTS,
        offline: true,
        codexHost: await fakeCodexHost(),
      });
      expect(stateOf(checks, 'Codex')).toBe('ok');
      expect(detailOf(checks, 'Codex')).toBe('7 hooks installed, 7 trusted');
    });

    it('says it could not confirm, and never fails, when no codex can be asked', async () => {
      await drifted();
      const { checks } = await doctor.runDoctor({
        cwd: repo,
        endpoints: ENDPOINTS,
        offline: true,
        codexHost: {
          binary: join(home, 'no-such-codex'),
          env: process.env,
          client: { name: 'test', title: 'test', version: '0' },
        },
      });
      expect(stateOf(checks, 'Codex')).toBe('warn');
      expect(detailOf(checks, 'Codex')).toMatch(
        /^0 of 7 hooks trusted by Harbor's reading \(7 changed since they were trusted\); Codex could not confirm: /
      );
    });
  });

  it('FAILS when the MCP entry exists but no hooks are registered', async () => {
    await healthy();
    await writeCodex({ hooks: false });
    const checks = await run();
    expect(stateOf(checks, 'Codex')).toBe('fail');
    expect(detailOf(checks, 'Codex')).toContain('no hooks');
  });

  it('FAILS when hooks are registered but there is no bearer for them', async () => {
    await healthy();
    await writeCodex({ mcp: false });
    const checks = await run();
    expect(stateOf(checks, 'Codex')).toBe('fail');
    expect(detailOf(checks, 'Codex')).toContain('no MCP bearer');
  });

  it('WARNS on hooks registered from a dead app-bundle path', async () => {
    await healthy();
    await writeCodex({
      hookDir: '/Applications/Harbor.app/Contents/Resources/hooks',
    });
    const checks = await run();
    expect(stateOf(checks, 'Codex')).toBe('warn');
    expect(detailOf(checks, 'Codex')).toContain('dies with the app');
  });
});

describe('Claude Code without its MCP entry, beside a configured Codex', () => {
  it('fails the Claude line and names the file, with the fix that restores it', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeCodex();
    await writeSynced([ORIGIN]);
    const { resolveClaudePaths } = await import('../providers/claude.js');
    const { readFile } = await import('node:fs/promises');
    const path = resolveClaudePaths(home).mcpConfigPath;
    const root = JSON.parse(await readFile(path, 'utf8')) as { mcpServers: Record<string, unknown> };
    delete root.mcpServers.harbor;
    await writeFile(path, JSON.stringify(root));

    const { checks } = await doctor.runDoctor({ cwd: repo, endpoints: ENDPOINTS, offline: true });

    expect(stateOf(checks, 'Hooks')).toBe('fail');
    expect(detailOf(checks, 'Hooks')).toContain('~/.claude.json has no Harbor MCP entry');
    expect(checks.find((c) => c.label === 'Hooks')?.fix).toBe('harbor init');
    // Codex's own entry is intact, so its line stays green.
    expect(stateOf(checks, 'Codex')).toBe('ok');
  });
});

describe('a Codex-ONLY machine is a correct install, not a broken one', () => {
  /**
   * A PATH carrying `git` and nothing else.
   *
   * Both halves are load-bearing. Without `git`, `repoOrigin` returns `''` and
   * every repo-scoped assertion quietly stops testing anything; with the real
   * PATH, `detectAgents` finds the `claude` binary on this machine and the case
   * never reaches the branch it exists to prove.
   */
  const gitOnlyPath = async (): Promise<void> => {
    const dir = join(home, 'git-only-path');
    await mkdir(dir, { recursive: true });
    const git = ((): string => {
      try {
        return execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      } catch {
        return '/usr/bin/git';
      }
    })();
    await symlink(git, join(dir, 'git'));
    vi.stubEnv('PATH', dir);
  };

  it('says nothing about Claude, and does not fail', async () => {
    await writeAuthFile(live());
    await writeCodex();
    await writeSynced([ORIGIN]);
    await gitOnlyPath();

    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });

    expect(stateOf(checks, 'Codex')).toBe('ok');
    expect(checks.find((c) => c.label === 'Hooks')).toBeUndefined();
    expect(stateOf(checks, 'This repo')).toBe('ok');
    expect(checks.some((c) => c.state === 'fail')).toBe(false);
  });

  it('reads the bearer Codex actually uses, so the loop block still answers', async () => {
    await writeAuthFile(live());
    await writeCodex();
    await writeSynced([ORIGIN]);
    await gitOnlyPath();

    const body = {
      success: true,
      data: {
        windowDays: 7,
        spaceId: null,
        recall: { sessions: 10, served: 8 },
        fit: { servedAtoms: 100, citedAtoms: 90, bundles: 8, avgBundle: 12.5 },
        attribution: { recalls: 10, keyed: 10 },
        contributed: { total: 1, approved: 1, pending: 0 },
      },
    };
    const fetchImpl = (async () =>
      new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;

    const { checks, metrics } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      fetchImpl,
    });

    expect(metrics).not.toBeNull();
    expect(stateOf(checks, 'Token')).toBe('ok');
    expect(stateOf(checks, 'Attribution')).toBe('ok');
    expect(detailOf(checks, 'Recall')).not.toContain('no bearer');
  });

  it('still fails when NEITHER agent is wired: silence is not the fallback', async () => {
    await writeAuthFile(live());
    await writeSynced([ORIGIN]);
    await gitOnlyPath();

    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Hooks')).toBe('fail');
    expect(stateOf(checks, 'Token')).toBe('fail');
  });
});

describe('doctor, on Cursor', () => {
  const healthy = async (): Promise<void> => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
  };

  const run = async (): Promise<readonly Check[]> =>
    (await doctor.runDoctor({ cwd: repo, endpoints: ENDPOINTS, offline: true }))
      .checks;

  /** A PATH with `git` and nothing else, so `repoOrigin` still works. */
  const gitOnly = async (): Promise<void> => {
    const dir = join(home, 'cursor-git-only');
    await mkdir(dir, { recursive: true });
    const git = ((): string => {
      try {
        return execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      } catch {
        return '/usr/bin/git';
      }
    })();
    await symlink(git, join(dir, 'git'));
    vi.stubEnv('PATH', dir);
  };

  it('says NOTHING when Cursor is neither installed nor configured', async () => {
    await healthy();
    await gitOnly();
    const checks = await run();
    expect(checks.find((c) => c.label === 'Cursor')).toBeUndefined();
  });

  it('WARNS when Cursor is installed but never configured', async () => {
    await healthy();
    await gitOnly();
    await mkdir(join(home, '.cursor'), { recursive: true });
    const checks = await run();
    expect(stateOf(checks, 'Cursor')).toBe('warn');
    expect(detailOf(checks, 'Cursor')).toContain('not configured');
  });

  it('passes when Cursor is configured, and says recall runs on every prompt', async () => {
    await healthy();
    await gitOnly();
    await writeCursor();
    const checks = await run();
    expect(stateOf(checks, 'Cursor')).toBe('ok');
    expect(detailOf(checks, 'Cursor')).toContain('15 hooks installed');
    expect(detailOf(checks, 'Cursor')).toContain('session start and on every prompt');
    expect(detailOf(checks, 'Cursor')).toContain('restored after a compaction');
  });

  it('WARNS on a partial registration, and counts against EIGHT events', async () => {
    await healthy();
    await gitOnly();
    await writeCursor();
    const { resolveCursorPaths } = await import('../providers/cursor.js');
    const paths = resolveCursorPaths();
    const { readFile } = await import('node:fs/promises');
    const hooksJson = JSON.parse(await readFile(paths.hooksJsonPath, 'utf8')) as {
      hooks: Record<string, unknown>;
    };
    delete hooksJson.hooks.sessionStart;
    await writeFile(paths.hooksJsonPath, JSON.stringify(hooksJson));

    const checks = await run();
    expect(stateOf(checks, 'Cursor')).toBe('warn');
    expect(detailOf(checks, 'Cursor')).toBe(
      '7 of 8 events registered: recall is not wired'
    );
  });

  // A machine set up before recall rode Cursor's prompt event (harborloop 0.5.11
  // and earlier) is told so, and `harbor init` adds it.
  it('warns a Cursor install without the prompt hook, with harbor init as the fix', async () => {
    await healthy();
    await gitOnly();
    await writeCursor();
    const { resolveCursorPaths } = await import('../providers/cursor.js');
    const paths = resolveCursorPaths();
    const { readFile } = await import('node:fs/promises');
    const hooksJson = JSON.parse(await readFile(paths.hooksJsonPath, 'utf8')) as {
      hooks: Record<string, unknown>;
    };
    delete hooksJson.hooks.beforeSubmitPrompt;
    await writeFile(paths.hooksJsonPath, JSON.stringify(hooksJson));

    const checks = await run();
    expect(stateOf(checks, 'Cursor')).toBe('warn');
    expect(detailOf(checks, 'Cursor')).toBe(
      '7 of 8 events registered: recall on every prompt is not wired'
    );
    expect(checks.find((c) => c.label === 'Cursor')?.fix).toContain('harbor init');
  });

  // Below 3.17 Cursor drops the hidden
  // note a hook adds to a prompt, so a rule the person states is caught only at
  // the end of the turn. The app's own package.json says which Cursor this is.
  const writeCursorApp = async (version: string): Promise<void> => {
    const dir = join(home, 'Applications', 'Cursor.app', 'Contents', 'Resources', 'app');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'Cursor', version }));
  };

  it('WARNS that a Cursor below 3.17 cannot take the hidden note', async () => {
    await healthy();
    await gitOnly();
    await writeCursor();
    await writeCursorApp('3.9.4');
    const checks = await run();
    const note = checks.find((c) => c.label === 'Cursor' && c.detail.includes('hidden note'));
    expect(note?.state).toBe('warn');
    expect(note?.detail).toContain('app 3.9.4');
    expect(note?.detail).toContain('caught at the end of the turn');
    expect(note?.fix).toContain('3.17');
    // The install itself is still correct, and says so first.
    expect(stateOf(checks, 'Cursor')).toBe('ok');
  });

  it('says nothing about the version on 3.17 or later', async () => {
    await healthy();
    await gitOnly();
    await writeCursor();
    await writeCursorApp('3.17.21');
    const checks = await run();
    expect(checks.some((c) => c.label === 'Cursor' && c.detail.includes('hidden note'))).toBe(false);
  });

  it('FAILS when the MCP entry exists but no hooks are registered', async () => {
    await healthy();
    await gitOnly();
    await writeCursor({ hooks: false });
    const checks = await run();
    expect(stateOf(checks, 'Cursor')).toBe('fail');
    expect(detailOf(checks, 'Cursor')).toContain('no hooks');
  });

  it('FAILS when hooks are registered but there is no bearer for them', async () => {
    await healthy();
    await gitOnly();
    await writeCursor({ mcp: false });
    const checks = await run();
    expect(stateOf(checks, 'Cursor')).toBe('fail');
    expect(detailOf(checks, 'Cursor')).toContain('no MCP bearer');
  });

  it('WARNS on hooks registered from a dead app-bundle path', async () => {
    await healthy();
    await gitOnly();
    await writeCursor({
      hookDir: '/Applications/Harbor.app/Contents/Resources/hooks',
    });
    const checks = await run();
    expect(stateOf(checks, 'Cursor')).toBe('warn');
    expect(detailOf(checks, 'Cursor')).toContain('dies with the app');
  });

  it('WARNS that a commented config is one Harbor will not rewrite', async () => {
    await healthy();
    await gitOnly();
    await writeCursor({ comments: true });
    const checks = await run();
    expect(stateOf(checks, 'Cursor')).toBe('warn');
    expect(detailOf(checks, 'Cursor')).toContain('comments');
    expect(checks.find((c) => c.label === 'Cursor')?.fix).toBeTruthy();
  });

  it('finds the bearer on a machine where only Cursor is configured', async () => {
    await gitOnly();
    await writeSynced([ORIGIN]);
    await writeAuthFile(live());
    await writeCursor();
    const checks = await run();
    expect(stateOf(checks, 'Token')).toBe('ok');
    expect(stateOf(checks, 'Cursor')).toBe('ok');
  });
});

// Copilot's line reads what `init` writes, so these cases write through the
// provider itself (`providers/copilot.ts`) rather than hand-built JSON: a writer and
// a reader that drift apart fail here, not on a user's machine. PATH is stubbed for
// the reason the Cursor block gives: `detectAgents` also looks for `copilot` there.
describe('doctor, on Copilot', () => {
  const LABEL = 'Copilot';
  const copilotDir = (): string => join(home, '.copilot');

  const run = async (): Promise<readonly Check[]> =>
    (await doctor.runDoctor({ cwd: repo, endpoints: ENDPOINTS, offline: true }))
      .checks;

  const gitOnly = async (): Promise<void> => {
    const dir = join(home, 'copilot-git-only');
    await mkdir(dir, { recursive: true });
    const git = ((): string => {
      try {
        return execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      } catch {
        return '/usr/bin/git';
      }
    })();
    await symlink(git, join(dir, 'git'));
    vi.stubEnv('PATH', dir);
  };

  const writeCopilot = async (opts: { mcp?: boolean; hooks?: boolean } = {}): Promise<void> => {
    const copilot = await import('../providers/copilot.js');
    await mkdir(copilotDir(), { recursive: true });
    await writeFile(join(copilotDir(), 'config.json'), '{}');
    if (opts.hooks ?? true) {
      const { installHookScripts } = await import('../install-hooks.js');
      const install = await installHookScripts();
      await copilot.installHooks(install.paths, home);
    }
    if (opts.mcp ?? true) {
      await copilot.installMcpServer({
        mcpUrl: ENDPOINTS.mcpUrl,
        token: fakeJwt({ exp: live() }),
        home,
      });
    }
  };

  it('says NOTHING when Copilot CLI is neither installed nor configured', async () => {
    await writeAuthFile(live());
    await gitOnly();
    expect((await run()).find((c) => c.label === LABEL)).toBeUndefined();
  });

  it('WARNS when Copilot CLI is installed but never configured', async () => {
    await writeAuthFile(live());
    await gitOnly();
    await mkdir(copilotDir(), { recursive: true });
    await writeFile(join(copilotDir(), 'config.json'), '{}');
    const checks = await run();
    expect(stateOf(checks, LABEL)).toBe('warn');
    expect(detailOf(checks, LABEL)).toContain('not configured');
  });

  it('passes when Copilot CLI is configured, and says what it does not get', async () => {
    await writeAuthFile(live());
    await gitOnly();
    await writeCopilot();
    const checks = await run();
    expect(stateOf(checks, LABEL)).toBe('ok');
    expect(detailOf(checks, LABEL)).toContain('7 hooks installed');
    expect(detailOf(checks, LABEL)).toContain('no ⚓ line');
  });

  it('FAILS when the MCP entry is there and the hook file is not', async () => {
    await writeAuthFile(live());
    await gitOnly();
    await writeCopilot({ hooks: false });
    const checks = await run();
    expect(stateOf(checks, LABEL)).toBe('fail');
    expect(detailOf(checks, LABEL)).toContain('no hooks');
  });

  it('FAILS when the hook file is there and the MCP entry is not', async () => {
    await writeAuthFile(live());
    await gitOnly();
    await writeCopilot({ mcp: false });
    const checks = await run();
    expect(stateOf(checks, LABEL)).toBe('fail');
    expect(detailOf(checks, LABEL)).toContain('no MCP bearer');
  });

  // Said as what stops working, never the raw key (`providers/hook-coverage.ts`).
  it('WARNS on a hook file missing one of its events, and says what it costs', async () => {
    await writeAuthFile(live());
    await gitOnly();
    await writeCopilot();
    const file = join(copilotDir(), 'hooks', 'harbor.json');
    const { readFile } = await import('node:fs/promises');
    const parsed = JSON.parse(await readFile(file, 'utf8')) as {
      hooks: Record<string, unknown>;
    };
    delete parsed.hooks.PreCompact;
    await writeFile(file, JSON.stringify(parsed));
    const checks = await run();
    expect(stateOf(checks, LABEL)).toBe('warn');
    expect(detailOf(checks, LABEL)).toBe(
      '6 of 7 events registered: recall after a compaction is not wired'
    );
  });

  it('finds the bearer on a machine where only Copilot CLI is configured', async () => {
    await gitOnly();
    await writeSynced([ORIGIN]);
    await writeAuthFile(live());
    await writeCopilot();
    const checks = await run();
    expect(stateOf(checks, 'Token')).toBe('ok');
    expect(stateOf(checks, LABEL)).toBe('ok');
  });

  // VS Code's agent mode runs the same hook file, unless someone turned its hooks off;
  // then every line above still reads whole.
  it('WARNS when VS Code\'s agent hooks are turned off, and only then', async () => {
    vi.stubEnv('XDG_CONFIG_HOME', '');
    vi.stubEnv('APPDATA', '');
    await writeAuthFile(live());
    await gitOnly();
    await writeCopilot();
    const { vscodeUserDirs } = await import('../providers/copilot.js');
    const user = vscodeUserDirs(home)[0]!;
    await mkdir(user, { recursive: true });
    await writeFile(join(user, 'settings.json'), '{\n  // agent hooks\n  "chat.useHooks": true,\n}\n');
    expect((await run()).find((c) => c.label === 'VS Code')).toBeUndefined();
    await writeFile(join(user, 'settings.json'), '{\n  // "chat.useHooks": true,\n  "chat.useHooks": false,\n}\n');
    const checks = await run();
    expect(stateOf(checks, LABEL)).toBe('ok');
    expect(stateOf(checks, 'VS Code')).toBe('warn');
    expect(detailOf(checks, 'VS Code')).toContain('chat.useHooks');
  });
});

describe('doctor: which graph the MCP tools reach', () => {
  const REMOTE = {
    apiUrl: 'https://app.example.com/v1',
    mcpUrl: 'https://mcp.example.com/mcp',
    webUrl: 'https://app.example.com',
  };

  async function writeRemoteMcpEntry(): Promise<void> {
    const { installMcpServer } = await import('../providers/claude.js');
    await installMcpServer({
      mcpUrl: REMOTE.mcpUrl,
      token: fakeJwt({ exp: live(), workspaceId: 'ws_1' }),
    });
  }

  async function writeProjectMcpJson(key: string): Promise<void> {
    await writeFile(
      join(repo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          [key]: {
            command: 'bash',
            args: ['-c', 'exec npx tsx packages/mcp-server/src/stdio-dev.ts'],
          },
        },
      })
    );
  }

  it('FAILS when the tools reach a local server and recall reads a remote one', async () => {
    await writeRemoteMcpEntry();
    await writeProjectMcpJson('harbor');
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: REMOTE,
      offline: true,
    });
    expect(stateOf(checks, 'MCP target')).toBe('fail');
    expect(detailOf(checks, 'MCP target')).toContain('SPLIT BRAIN');
    expect(checks.find((c) => c.label === 'MCP target')?.fix).toBeTruthy();
  });

  it('is clean once the local server is renamed out of the way', async () => {
    await writeRemoteMcpEntry();
    await writeProjectMcpJson('harbor-dev');
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: REMOTE,
      offline: true,
    });
    expect(stateOf(checks, 'MCP target')).toBe('ok');
    expect(detailOf(checks, 'MCP target')).toContain(REMOTE.mcpUrl);
  });

  it('does not call a fully-local dev machine a split', async () => {
    await writeProjectMcpJson('harbor');
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'MCP target')).toBe('ok');
  });

  // `claude mcp add -s local` keeps the entry per folder inside `~/.claude.json`,
  // and Claude Code lets it win over the other two scopes.
  it('reads the local-scope entry, which beats the user one', async () => {
    await writeRemoteMcpEntry();
    const path = join(home, '.claude.json');
    const root = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    root.projects = { [repo]: { mcpServers: { harbor: { type: 'http', url: 'https://elsewhere.example/mcp' } } } };
    await writeFile(path, JSON.stringify(root));
    const { checks } = await doctor.runDoctor({ cwd: repo, endpoints: REMOTE, offline: true });
    expect(stateOf(checks, 'MCP target')).toBe('warn');
    expect(detailOf(checks, 'MCP target')).toContain('https://elsewhere.example/mcp from ~/.claude.json (this folder)');
  });

  it('warns when no harbor MCP server is registered at all', async () => {
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: REMOTE,
      offline: true,
    });
    expect(stateOf(checks, 'MCP target')).toBe('warn');
    expect(checks.find((c) => c.label === 'MCP target')?.fix).toBeTruthy();
  });

  it('says nothing when only Codex holds the server', async () => {
    const { installMcpServer } = await import('../providers/codex.js');
    await installMcpServer({
      mcpUrl: REMOTE.mcpUrl,
      token: fakeJwt({ exp: live(), workspaceId: 'ws_1' }),
    });
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: REMOTE,
      offline: true,
    });
    expect(checks.find((c) => c.label === 'MCP target')).toBeUndefined();
  });

  it('says nothing when only Cursor holds the server', async () => {
    const { installMcpServer } = await import('../providers/cursor.js');
    await installMcpServer({
      mcpUrl: REMOTE.mcpUrl,
      token: fakeJwt({ exp: live(), workspaceId: 'ws_1' }),
    });
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: REMOTE,
      offline: true,
    });
    expect(checks.find((c) => c.label === 'MCP target')).toBeUndefined();
  });

  it('says nothing when only Copilot holds the server', async () => {
    const { installMcpServer } = await import('../providers/copilot.js');
    await installMcpServer({
      mcpUrl: REMOTE.mcpUrl,
      token: fakeJwt({ exp: live(), workspaceId: 'ws_1' }),
      home,
    });
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: REMOTE,
      offline: true,
    });
    expect(checks.find((c) => c.label === 'MCP target')).toBeUndefined();
  });
});

describe('the Receipt line, per agent', () => {
  const on = { receipt: true } as unknown as Parameters<typeof doctor.receiptCheck>[0];
  const present = (agents: Partial<Record<'claude' | 'codex' | 'cursor' | 'copilot', boolean>>) => ({
    claude: false,
    codex: false,
    cursor: false,
    copilot: false,
    gemini: false,
    opencode: false,
    antigravity: false,
    ...agents,
  });

  it('is paused on a machine whose only agent cannot show it, and says why', () => {
    expect(doctor.receiptCheck(on, present({ copilot: true }))).toMatchObject({
      state: 'paused',
      detail: 'Copilot cannot show it - its hooks have no way to show the person a line',
    });
    expect(doctor.receiptCheck(on, present({ cursor: true }))).toMatchObject({
      state: 'paused',
      detail: 'Cursor cannot show it - its session-start hook discards the message',
    });
    expect(doctor.receiptCheck(on, present({ cursor: true, copilot: true }))?.detail).toBe(
      'Cursor and Copilot cannot show it - their hooks have no line for the person'
    );
  });

  it('is on beside an agent that shows it, and names the ones that do not', () => {
    expect(doctor.receiptCheck(on, present({ claude: true }))).toMatchObject({ state: 'ok', detail: 'on' });
    expect(doctor.receiptCheck(on, present({ codex: true, copilot: true }))).toMatchObject({
      state: 'ok',
      detail: 'on (not in Copilot - that host has no line for it)',
    });
    expect(doctor.receiptCheck(on, present({ claude: true, cursor: true, copilot: true }))?.detail).toBe(
      'on (not in Cursor and Copilot - those hosts have no line for it)'
    );
  });
});

describe('the Version line', () => {
  const registry = (version: string): typeof fetch =>
    (async (url: unknown) =>
      new URL(String(url)).hostname === 'registry.npmjs.org'
        ? new Response(JSON.stringify({ version }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        : new Response('{}', { status: 500 })) as unknown as typeof fetch;

  it('warns with the exact command when a newer release exists', async () => {
    await writeSynced([ORIGIN]);
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      fetchImpl: registry('99.0.0'),
    });
    expect(stateOf(checks, 'Version')).toBe('warn');
    expect(detailOf(checks, 'Version')).toContain('99.0.0 is available');
    expect(checks.find((c) => c.label === 'Version')?.fix).toBe(`npx ${CLI_PACKAGE}@latest init`);
  });

  it('is ok, not silent, when the machine is current', async () => {
    // A green line is the point: "I checked, you are fine" and "I did not check"
    // must not look the same.
    await writeSynced([ORIGIN]);
    const current = await (await import('../machine.js')).readCliVersion();
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      fetchImpl: registry(current),
    });
    expect(stateOf(checks, 'Version')).toBe('ok');
  });

  it('says unknown rather than ok when the registry cannot be reached', async () => {
    await writeSynced([ORIGIN]);
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      fetchImpl: (() => Promise.reject(new Error('ENOTFOUND'))) as unknown as typeof fetch,
    });
    expect(stateOf(checks, 'Version')).toBe('unknown');
  });

  it('does not reach the network under --offline', async () => {
    await writeSynced([ORIGIN]);
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(detailOf(checks, 'Version')).toContain('--offline');
  });
});

describe('the Guardrails check says which of the two switches is off', () => {
  /** One armed rule, delivered exactly as `syncGuardrails` leaves it. */
  async function writeArmedRule(): Promise<void> {
    await writeFile(
      join(home, 'guardrails.synced.json'),
      JSON.stringify({
        version: 1,
        workspaceId: 'ws_1',
        syncedAt: new Date(0).toISOString(),
        rules: [{ id: 'rm-recursive', mode: 'block' }],
      })
    );
  }

  function fixOf(checks: readonly Check[], label: string): string {
    return checks.find((c) => c.label === label)?.fix ?? '';
  }

  it('enforces on a machine that has never touched the key', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
    await writeArmedRule();
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Guardrails')).toBe('ok');
    expect(detailOf(checks, 'Guardrails')).toContain('enforcing');
    expect(detailOf(checks, 'Guardrails')).toContain('rm-recursive=block');
    expect(detailOf(checks, 'Guardrails')).toContain('"toolGuard": false in ');
  });

  it('warns, and names the way back, when the machine opted out', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN], undefined, { toolGuard: false });
    await writeArmedRule();
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Guardrails')).toBe('warn');
    expect(detailOf(checks, 'Guardrails')).toContain('nothing will be refused');
    // The fix points at removing the opt-out, not at adding an opt-in.
    expect(fixOf(checks, 'Guardrails')).toContain('remove');
    expect(fixOf(checks, 'Guardrails')).toContain('synced-origins.json');
  });

  it('stays ok when the workspace has armed nothing', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(stateOf(checks, 'Guardrails')).toBe('ok');
    expect(detailOf(checks, 'Guardrails')).toContain('none on, nothing counted');
  });

  /** One armed Space rule, and the repo map that says which repo is in that Space. */
  async function writeArmedSpaceRule(repoSpaces: Record<string, string>): Promise<void> {
    await writeFile(
      join(home, 'guardrails.synced.json'),
      JSON.stringify({
        version: 1,
        workspaceId: 'ws_1',
        syncedAt: new Date(0).toISOString(),
        rules: [],
        spaceRules: [{ id: 'rm-recursive', mode: 'block', spaceId: 'prj_a' }],
        repoSpaces,
      })
    );
  }

  // A Space rule refuses only in that Space's repos, so doctor counts it where the
  // hook would run it and nowhere else.
  it("counts a Space rule in a repo bound to that Space, as the hook will run it", async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
    await writeArmedSpaceRule({ [ORIGIN]: 'prj_a' });
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(detailOf(checks, 'Guardrails')).toContain('rm-recursive=block');
    expect(detailOf(checks, 'Guardrails')).toContain("1 from this repo's Space");
  });

  it("leaves out another Space's rule", async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);
    await writeArmedSpaceRule({ 'https://github.com/acme/other': 'prj_a' });
    const { checks } = await doctor.runDoctor({
      cwd: repo,
      endpoints: ENDPOINTS,
      offline: true,
    });
    expect(detailOf(checks, 'Guardrails')).toContain('none on, nothing counted');
    expect(detailOf(checks, 'Guardrails')).not.toContain('Space');
  });
});


describe('the sandbox checks say whether an agent can switch the rules off itself', () => {
  async function writeArmedRule(): Promise<void> {
    await writeFile(
      join(home, 'guardrails.synced.json'),
      JSON.stringify({
        version: 1,
        workspaceId: 'ws_1',
        syncedAt: new Date(0).toISOString(),
        rules: [{ id: 'rm-recursive', mode: 'block' }],
      })
    );
  }

  /** Adds the sandbox block to the settings.json `writeClaudeSettings` wrote. */
  async function guardClaude(): Promise<void> {
    const path = join(home, '.claude', 'settings.json');
    const { readFile } = await import('node:fs/promises');
    const settings = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    // HARBOR_HOME is the temp home itself here, so the deny names that path.
    settings.sandbox = {
      enabled: true,
      allowUnsandboxedCommands: false,
      filesystem: { denyWrite: [home] },
    };
    settings.permissions = { deny: [`Edit(/${home}/**)`] };
    await writeFile(path, JSON.stringify(settings));
  }

  async function writeCodexConfig(text: string): Promise<void> {
    await mkdir(join(home, '.codex'), { recursive: true });
    await writeFile(join(home, '.codex', 'config.toml'), text);
  }

  function fixOf(checks: readonly Check[], label: string): string {
    return checks.find((c) => c.label === label)?.fix ?? '';
  }

  async function run(): Promise<readonly Check[]> {
    const { checks } = await doctor.runDoctor({ cwd: repo, endpoints: ENDPOINTS, offline: true });
    return checks;
  }

  it('warns while a rule refuses and neither agent sandboxes the harbor directory', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeCodexConfig('model = "gpt-5"\n');
    await writeSynced([ORIGIN]);
    await writeArmedRule();

    const checks = await run();

    expect(stateOf(checks, 'Claude sandbox')).toBe('warn');
    expect(detailOf(checks, 'Claude sandbox')).toContain('can switch these rules off itself');
    expect(fixOf(checks, 'Claude sandbox')).toContain('"allowUnsandboxedCommands": false');
    expect(fixOf(checks, 'Claude sandbox')).toContain('"permissions": {"deny": ["Edit(');
    expect(stateOf(checks, 'Codex sandbox')).toBe('warn');
    expect(detailOf(checks, 'Codex sandbox')).toContain('sandbox_mode not set');
    expect(fixOf(checks, 'Codex sandbox')).toContain('sandbox_mode = "workspace-write"');
  });

  it('is ok when both sandboxes refuse the write', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await guardClaude();
    await writeCodexConfig('sandbox_mode = "workspace-write"\n');
    await writeSynced([ORIGIN]);
    await writeArmedRule();

    const checks = await run();

    expect(stateOf(checks, 'Claude sandbox')).toBe('ok');
    expect(stateOf(checks, 'Codex sandbox')).toBe('ok');
    // A launch flag can still loosen Codex, and no file records it.
    expect(detailOf(checks, 'Codex sandbox')).toContain(
      '--dangerously-bypass-approvals-and-sandbox'
    );
  });

  it("reads the repo's own .codex/config.toml over the user's", async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await guardClaude();
    await writeCodexConfig('sandbox_mode = "workspace-write"\n');
    await mkdir(join(repo, '.codex'), { recursive: true });
    await writeFile(join(repo, '.codex', 'config.toml'), 'sandbox_mode = "danger-full-access"\n');
    await writeSynced([ORIGIN]);
    await writeArmedRule();

    const checks = await run();

    expect(stateOf(checks, 'Codex sandbox')).toBe('warn');
    expect(detailOf(checks, 'Codex sandbox')).toContain('danger-full-access');
  });

  // Nothing is refusing, so there is nothing to switch off; a warning here
  // would teach people to skip the block.
  it('says nothing when no rule is refusing', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN]);

    const checks = await run();

    expect(checks.some((c) => c.label === 'Claude sandbox')).toBe(false);
    expect(checks.some((c) => c.label === 'Codex sandbox')).toBe(false);
  });

  it('says nothing when the machine opted out of refusing', async () => {
    await writeAuthFile(live());
    await writeClaudeSettings();
    await writeSynced([ORIGIN], undefined, { toolGuard: false });
    await writeArmedRule();

    const checks = await run();

    expect(checks.some((c) => c.label === 'Claude sandbox')).toBe(false);
  });
});
