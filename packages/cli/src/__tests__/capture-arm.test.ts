import { spawnSync } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type ToggleModule = typeof import('../commands/toggle.js');

const HOOK_PATH = fileURLToPath(
  new URL('../../hooks/session-capture.mjs', import.meta.url)
);

const ORIGIN = 'https://github.com/acme/repo';
/** The MCP entry key the hook reads the bearer from (`providers/claude.ts`). */
const MCP_KEY = 'harbor';

let home: string;
let repo: string;
let harborDir: string;
let toggle: ToggleModule;

interface HookRun {
  readonly stdout: string;
  readonly code: number | null;
}

function runCaptureHook(sessionId: string, transcriptPath: string): HookRun {
  const result = spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify({
      session_id: sessionId,
      cwd: repo,
      transcript_path: transcriptPath,
    }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  return { stdout: result.stdout ?? '', code: result.status };
}

/** A Claude Code transcript whose only file-mutating tool use targets `file`. */
function writeTranscript(name: string, file: string): string {
  const path = join(repo, name);
  writeFileSync(
    path,
    `${JSON.stringify({
      message: {
        content: [{ type: 'tool_use', name: 'Edit', input: { file_path: file } }],
      },
    })}\n`
  );
  return path;
}

const hasLatch = (sessionId: string): boolean =>
  existsSync(join(harborDir, 'capture', `${sessionId}.json`));

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-capture-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-capture-repo-'));
  harborDir = join(home, '.harbor');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });

  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({
      mcpServers: {
        [MCP_KEY]: {
          type: 'http',
          headers: { Authorization: 'Bearer test-token' },
        },
      },
    })
  );

  mkdirSync(harborDir, { recursive: true });
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN] })
  );

  vi.stubEnv('HARBOR_HOME', harborDir);
  vi.resetModules();
  toggle = await import('../commands/toggle.js');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

describe('capture arm: `harbor off --capture` ⇄ the Stop hook', () => {
  it('recording on: a session that edited repo files gets the forced pass', () => {
    const transcript = writeTranscript('t.jsonl', join(repo, 'src/x.ts'));

    const { stdout, code } = runCaptureHook('cap-on', transcript);

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ decision: 'block' });
    expect(JSON.parse(stdout).reason).toContain('harbor_record_learning');
    expect(hasLatch('cap-on')).toBe(true);
  });

  it('after `off --capture`: silent, exit 0, and NO latch', async () => {
    const transcript = writeTranscript('t.jsonl', join(repo, 'src/x.ts'));
    await toggle.runOff({ cwd: repo, captureOnly: true });

    const { stdout, code } = runCaptureHook('cap-off', transcript);

    expect(code).toBe(0);
    expect(stdout.trim()).toBe('');
    expect(hasLatch('cap-off')).toBe(false);
  });

  it('the pause `off --capture` writes is the `pause` shape, not the legacy flag', async () => {
    await toggle.runOff({ cwd: repo, captureOnly: true });
    const written = JSON.parse(
      execFileSync('cat', [join(harborDir, 'synced-origins.json')], {
        encoding: 'utf8',
      })
    ) as { pause?: { repos?: Record<string, string> }; capture?: boolean };

    expect(written.pause?.repos?.[ORIGIN]).toBe('capture');
    // The legacy field is read for compatibility and never written. Asserting its
    // absence is what keeps the test above from quietly becoming a re-test of
    // the compatibility path.
    expect(written.capture).toBeUndefined();
  });

  it('bare `off` stops the capture arm too', async () => {
    const transcript = writeTranscript('t.jsonl', join(repo, 'src/x.ts'));
    await toggle.runOff({ cwd: repo });

    expect(runCaptureHook('cap-both-off', transcript).stdout.trim()).toBe('');
    expect(hasLatch('cap-both-off')).toBe(false);
  });

  it('`on` restores the forced pass without re-running `init`', async () => {
    const transcript = writeTranscript('t.jsonl', join(repo, 'src/x.ts'));
    await toggle.runOff({ cwd: repo, captureOnly: true });
    await toggle.runOn({ cwd: repo });

    const { stdout } = runCaptureHook('cap-back-on', transcript);

    expect(JSON.parse(stdout)).toMatchObject({ decision: 'block' });
    expect(hasLatch('cap-back-on')).toBe(true);
  });

  it('recording ON but no repo edit: silent: a gate miss, not a pause', () => {
    const outside = writeTranscript('t.jsonl', join(tmpdir(), 'elsewhere.ts'));

    const { stdout, code } = runCaptureHook('cap-no-substance', outside);

    expect(code).toBe(0);
    expect(stdout.trim()).toBe('');
    expect(hasLatch('cap-no-substance')).toBe(false);
  });

  it('the latch holds: a second Stop in the same session lets it stop', () => {
    const transcript = writeTranscript('t.jsonl', join(repo, 'src/x.ts'));

    expect(JSON.parse(runCaptureHook('cap-latch', transcript).stdout)).toMatchObject(
      { decision: 'block' }
    );
    expect(runCaptureHook('cap-latch', transcript).stdout.trim()).toBe('');
  });
});
