import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const CAPTURE_HOOK = fileURLToPath(new URL('../../hooks/session-capture.mjs', import.meta.url));
const CONTEXT_HOOK = fileURLToPath(new URL('../../hooks/session-context.mjs', import.meta.url));

const ORIGIN = 'https://github.com/acme/repo';
let home: string;
let repo: string;
let harborDir: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-unreachable-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-unreachable-repo-'));
  harborDir = join(home, '.harbor');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });

  // The bearer: without it the pass skips for its own reason, and every arm
  // below would "pass" without reaching the gate under test.
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({
      mcpServers: { harbor: { type: 'http', headers: { Authorization: 'Bearer test-token' } } },
    })
  );
  // A port that was free a moment ago, so a connect is refused at once. Not
  // port 1: fetch refuses that one itself as a "bad port", with a TypeError.
  const port = await new Promise<number>((done) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address() as { port: number };
      probe.close(() => done(free));
    });
  });
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase: `http://127.0.0.1:${port}/v1`, origins: [ORIGIN] })
  );
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

const env = (): NodeJS.ProcessEnv => ({ ...process.env, HOME: home, HARBOR_HOME: harborDir });

/** A transcript whose turn edited a file in the repo: the substance gate says yes. */
function workedTranscript(): string {
  const path = join(repo, 'session.jsonl');
  writeFileSync(
    path,
    `${JSON.stringify({ type: 'user', message: { content: 'fix the kafka consumer rebalance' } })}\n` +
      `${JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: join(repo, 'src', 'consumer.ts') } }] },
      })}\n`
  );
  return path;
}

/** The Stop hook, as Claude Code spawns it. True when it blocked with the capture pass. */
function stopBlocks(sessionId: string, transcriptPath: string): boolean {
  const result = spawnSync(process.execPath, [CAPTURE_HOOK], {
    input: JSON.stringify({ session_id: sessionId, cwd: repo, transcript_path: transcriptPath }),
    encoding: 'utf8',
    env: env(),
  });
  const out = (result.stdout ?? '').trim();
  if (out === '') return false;
  const parsed = JSON.parse(out) as { decision?: string; reason?: string };
  return parsed.decision === 'block' && (parsed.reason ?? '').startsWith('Harbor capture pass: call harbor_record_learning');
}

const latched = (sessionId: string): boolean => existsSync(join(harborDir, 'capture', `${sessionId}.json`));

/** One outcome row, the shape `recordRecallOutcome` appends. */
function outcome(sessionId: string, name: string, detail?: string): void {
  appendFileSync(
    join(harborDir, 'recall-outcomes.jsonl'),
    `${JSON.stringify({ at: new Date().toISOString(), sessionId, outcome: name, ...(detail ? { detail } : {}) })}\n`
  );
}

describe('the capture pass when Harbor cannot be reached', () => {
  /**
   * The real chain: the prompt hook fails to reach a refused port and writes its
   * row, and the Stop that ends the same turn reads it.
   */
  it('is skipped after this turn read nothing because the connection was refused', () => {
    const transcript = workedTranscript();
    spawnSync(process.execPath, [CONTEXT_HOOK], {
      input: JSON.stringify({
        session_id: 'refused-1',
        cwd: repo,
        prompt: 'the kafka consumer drops messages on rebalance',
        transcript_path: transcript,
      }),
      encoding: 'utf8',
      env: env(),
    });
    const rows = readFileSync(join(harborDir, 'recall-outcomes.jsonl'), 'utf8');
    expect(rows).toContain('"outcome":"request-failed"');
    expect(rows).toContain('ECONNREFUSED');

    expect(stopBlocks('refused-1', transcript)).toBe(false);
    // No latch: the pass is put off, not spent.
    expect(latched('refused-1')).toBe(false);
  });

  it('still fires when the last read was answered', () => {
    const transcript = workedTranscript();
    outcome('healthy-1', 'delivered');
    expect(stopBlocks('healthy-1', transcript)).toBe(true);
    expect(latched('healthy-1')).toBe(true);
  });

  it('fires on the first Stop after a read gets through again', () => {
    const transcript = workedTranscript();
    outcome('back-1', 'request-failed', 'first:ECONNREFUSED');
    expect(stopBlocks('back-1', transcript)).toBe(false);

    outcome('back-1', 'delivered-delta');
    expect(stopBlocks('back-1', transcript)).toBe(true);
  });

  it('reads past turns that sent nothing to the last read that did', () => {
    const transcript = workedTranscript();
    outcome('quiet-1', 'request-failed', 'first:ECONNREFUSED');
    outcome('quiet-1', 'no-shift');
    outcome('quiet-1', 'no-query');
    expect(stopBlocks('quiet-1', transcript)).toBe(false);
  });

  it("is not skipped when another session's request failed", () => {
    const transcript = workedTranscript();
    outcome('mine-1', 'empty-bundle', 'first:204');
    outcome('other-1', 'request-failed', 'first:ECONNREFUSED');
    expect(stopBlocks('mine-1', transcript)).toBe(true);
  });

  it.each([
    ['first:ENOTFOUND', false],
    ['delta:EAI_AGAIN', false],
    ['delta:TypeError', false],
    ['first:503', false],
    ['first:500', true],
    ['delta:401', true],
    ['first:ETIMEDOUT', true],
    ['delta:UND_ERR_SOCKET', true],
  ])('reads a failed read with detail %s as fire=%s', (detail, fires) => {
    const transcript = workedTranscript();
    outcome('reason-1', 'request-failed', detail);
    expect(stopBlocks('reason-1', transcript)).toBe(fires);
  });

  it.each(['first:timeout', 'delta:timeout:short', 'redelivery:timeout'])(
    'still fires after a read that timed out (%s)',
    (detail) => {
      const transcript = workedTranscript();
      outcome('slow-1', detail.startsWith('redelivery') ? 'context-lost' : 'request-failed', detail);
      expect(stopBlocks('slow-1', transcript)).toBe(true);
      expect(latched('slow-1')).toBe(true);
    }
  );

  it('reads a compaction re-delivery the same way', () => {
    const transcript = workedTranscript();
    outcome('compact-1', 'context-lost', 'redelivery:ECONNRESET');
    expect(stopBlocks('compact-1', transcript)).toBe(false);

    outcome('compact-2', 'context-lost', 'redelivery:204');
    expect(stopBlocks('compact-2', transcript)).toBe(true);
  });
});
