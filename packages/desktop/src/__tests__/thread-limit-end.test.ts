// A run that ends on its agent's usage limit says so on its done event (`limit`), so the
// page can move the chat to the next agent; and the dev hook HARBOR_FAKE_LIMIT ends one
// run that way after the agent answered.
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ThreadRunEvent, ThreadSendRequest } from '../bridge.js';
import { ThreadRuns } from '../thread-runs.js';
import { fakeClaude } from './_fake-claude.js';

const FAKE_CLAUDE = fakeClaude(`
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
if (text === 'limit') {
  say({ type: 'system', subtype: 'init', session_id: 's1', apiKeySource: 'none' });
  say({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', utilization: 1, resetsAt: 1797350400 } });
  say({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit · resets 4pm" });
} else if (text === 'broke') {
  say({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Could not read the file.' });
} else {
  say({ type: 'result', subtype: 'success', is_error: false, result: 'Done.' });
}
`);

let root = '';
let bin = '';
let cwd = '';

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-limit-end-')));
  bin = join(root, 'bin');
  cwd = join(root, 'shop');
  mkdirSync(bin);
  mkdirSync(cwd);
  const script = join(bin, 'claude');
  writeFileSync(script, `#!${process.execPath}\n${FAKE_CLAUDE}`);
  chmodSync(script, 0o755);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const env = (): NodeJS.ProcessEnv => ({ PATH: bin });

const request = (text: string, more: Partial<ThreadSendRequest> = {}): ThreadSendRequest => ({
  id: 's1',
  vendor: 'claude',
  cwd,
  text,
  mode: 'ask',
  newChat: false,
  model: null,
  ...more,
});

function doneOf(runs: ThreadRuns, text: string, more: Partial<ThreadSendRequest> = {}): Promise<Extract<ThreadRunEvent, { kind: 'done' }>> {
  return new Promise((resolve, reject) => {
    const reply = runs.send(request(text, more), (event) => {
      if (event.kind === 'done') resolve(event);
    });
    if (!reply.ok) reject(new Error(reply.error));
  });
}

describe('a run that ends on a usage limit', () => {
  it("carries the limit, with the window and reset Claude Code's rejected event gave", async () => {
    const done = await doneOf(new ThreadRuns({ env: env() }), 'limit');
    expect(done).toMatchObject({
      ok: false,
      error: "You've hit your limit · resets 4pm",
      limit: { vendor: 'claude', resetsAt: '2026-12-15T16:00:00.000Z', label: '5-hour limit' },
    });
  });

  it('carries no limit when it failed for another reason, or ended well', async () => {
    const runs = new ThreadRuns({ env: env() });
    expect((await doneOf(runs, 'broke')).limit).toBeUndefined();
    expect((await doneOf(runs, 'fine', { id: 's2' })).limit).toBeUndefined();
  });
});

describe('HARBOR_FAKE_LIMIT', () => {
  it("lets that agent's next run answer, ends it on a limit, then runs as usual", async () => {
    let n = 0;
    const runs = new ThreadRuns({ env: env(), fakeLimit: 'claude', newRunId: () => `run-${++n}` });
    const done = await doneOf(runs, 'fine');
    expect(done).toMatchObject({ runId: 'run-1', threadId: 's1', ok: false, limit: { vendor: 'claude', label: '5-hour limit' } });
    // Used once: the next run ends as the agent says.
    expect((await doneOf(runs, 'fine', { id: 's2' })).ok).toBe(true);
  });

  it('leaves other agents alone', async () => {
    const runs = new ThreadRuns({ env: env(), fakeLimit: 'codex' });
    expect((await doneOf(runs, 'fine')).ok).toBe(true);
  });
});
