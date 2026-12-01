// The capture pass, as the person sees it.
//
// Claude Code labels every Stop block as an error, so the pass goes out as Stop
// `additionalContext` on a Claude Code that can take it (shown as "Stop hook
// feedback"), and as a short line when the agent provably holds the capture bar.
// These tests run the built hook the way the host does, and pin every branch that
// must keep the block.

import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const HOOK_PATH = fileURLToPath(new URL('../../hooks/session-capture.mjs', import.meta.url));
const SHARED_PATH = fileURLToPath(new URL('../../hooks/_shared.mjs', import.meta.url));

const ORIGIN = 'https://github.com/acme/repo';
const SESSION = '0f8d2c4e-1111-4222-8333-944455556666';

interface Shared {
  CAPTURE_TRIGGER: string;
  CAPTURE_TRIGGER_SHORT: string;
  renderCaptureTrigger(hints: readonly string[], options?: { short?: boolean }): string;
  capturePassOutcome(transcriptPath: string): string;
  isCaptureTriggerPrompt(text: string): boolean;
  transcriptHostVersion(transcriptPath: string): [number, number, number] | null;
  versionAtLeast(version: unknown, floor: readonly number[]): boolean;
  endsOnQuestion(text: unknown): boolean;
  waitsOnPerson(text: unknown): boolean;
}

let home: string;
let repo: string;
let harborDir: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-quiet-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-quiet-repo-'));
  harborDir = join(home, '.harbor');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({
      mcpServers: { harbor: { type: 'http', headers: { Authorization: 'Bearer test-token' } } },
    })
  );
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN] })
  );
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

/** A transcript where Claude Code's layout and version stamp are what the hook reads. */
function claudeTranscript(version: string | null): string {
  const dir = join(home, '.claude', 'projects', '-acme-repo');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${SESSION}.jsonl`);
  const record = {
    type: 'assistant',
    timestamp: new Date().toISOString(),
    ...(version === null ? {} : { version }),
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: join(repo, 'src/x.ts') } }],
    },
  };
  writeFileSync(path, `${JSON.stringify(record)}\n`);
  return path;
}

/** The same work in a transcript that does not sit where Claude Code writes them. */
function otherHostTranscript(): string {
  const path = join(repo, 'rollout.jsonl');
  writeFileSync(
    path,
    `${JSON.stringify({
      version: '2.1.318',
      message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: join(repo, 'src/x.ts') } }] },
    })}\n`
  );
  return path;
}

/** The recall marker `session-context.mjs` writes, with the fields the Stop hook reads. */
function writeRecallMarker(fields: Record<string, unknown>): void {
  mkdirSync(join(harborDir, 'cli-sessions'), { recursive: true });
  writeFileSync(
    join(harborDir, 'cli-sessions', `${SESSION}.json`),
    JSON.stringify({ sessionId: SESSION, createdAt: new Date().toISOString(), reported: false, ...fields })
  );
}

function runStop(transcriptPath: string, env: Record<string, string> = {}): Record<string, unknown> {
  const result = spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify({ session_id: SESSION, cwd: repo, transcript_path: transcriptPath, hook_event_name: 'Stop' }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir, ...env },
  });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

async function shared(): Promise<Shared> {
  return (await import(SHARED_PATH)) as Shared;
}

describe('how the pass goes out', () => {
  it('Claude Code 2.1.163 and later: additionalContext, no block, so no error label', () => {
    const out = runStop(claudeTranscript('2.1.318'));
    expect(out.decision).toBeUndefined();
    expect(out.hookSpecificOutput).toMatchObject({ hookEventName: 'Stop' });
    const text = (out.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(text).toMatch(/^Harbor capture pass: call harbor_record_learning/);
  });

  it('exactly 2.1.163 counts as new enough', () => {
    expect(runStop(claudeTranscript('2.1.163')).hookSpecificOutput).toBeDefined();
  });

  it('a Claude Code older than 2.1.163 keeps the block, which it does continue on', () => {
    const out = runStop(claudeTranscript('2.1.162'));
    expect(out.decision).toBe('block');
    expect(out.hookSpecificOutput).toBeUndefined();
  });

  it('a Claude transcript with no version stamp keeps the block', () => {
    expect(runStop(claudeTranscript(null)).decision).toBe('block');
  });

  it('a host that is not provably Claude Code keeps the block (Cursor, an unknown layout)', () => {
    const out = runStop(otherHostTranscript());
    expect(out.decision).toBe('block');
    expect(out.hookSpecificOutput).toBeUndefined();
  });

  it('Copilot keeps both of its block forms, even on a Claude-shaped transcript', () => {
    const out = runStop(claudeTranscript('2.1.318'), { HARBOR_HOST_AGENT: 'copilot' });
    expect(out.decision).toBe('block');
    expect(out.hookSpecificOutput).toMatchObject({ hookEventName: 'Stop', decision: 'block' });
  });
});

describe('which line goes out', () => {
  it('the full line when the session has no record of the bar', () => {
    const out = runStop(otherHostTranscript());
    expect(out.reason).toContain('DURABLE + OURS + COSTLY');
  });

  it('the short line when the bar went out and nothing compacted since', async () => {
    const { CAPTURE_TRIGGER_SHORT } = await shared();
    writeRecallMarker({ barAt: new Date().toISOString() });
    const out = runStop(otherHostTranscript());
    expect(out.reason).toBe(CAPTURE_TRIGGER_SHORT);
  });

  it('the full line again when a compaction is latched, since the bar may be gone', () => {
    writeRecallMarker({ barAt: new Date().toISOString(), contextReset: true });
    expect(runStop(otherHostTranscript()).reason).toContain('DURABLE + OURS + COSTLY');
  });

  it('short and as feedback together on a current Claude Code', async () => {
    const { CAPTURE_TRIGGER_SHORT } = await shared();
    writeRecallMarker({ barAt: new Date().toISOString() });
    const out = runStop(claudeTranscript('2.1.318'));
    expect((out.hookSpecificOutput as { additionalContext: string }).additionalContext).toBe(CAPTURE_TRIGGER_SHORT);
  });
});

describe('the short line', () => {
  it('opens with the clause every detector finds the pass by', async () => {
    const { CAPTURE_TRIGGER, CAPTURE_TRIGGER_SHORT, isCaptureTriggerPrompt } = await shared();
    const clause = 'Harbor capture pass: call harbor_record_learning';
    expect(CAPTURE_TRIGGER.startsWith(clause)).toBe(true);
    expect(CAPTURE_TRIGGER_SHORT.startsWith(clause)).toBe(true);
    expect(isCaptureTriggerPrompt(CAPTURE_TRIGGER_SHORT)).toBe(true);
    // The backend's echo gate, copied from turn-gate.ts.
    expect(/^\s*(?:harbor\s+)?capture pass:?\s*call\s+harbor_record_learning\b/i.test(CAPTURE_TRIGGER_SHORT)).toBe(true);
  });

  it('is under half the full line and keeps the reply line last', async () => {
    const { CAPTURE_TRIGGER, CAPTURE_TRIGGER_SHORT } = await shared();
    expect(CAPTURE_TRIGGER_SHORT.length * 2).toBeLessThan(CAPTURE_TRIGGER.length);
    expect(CAPTURE_TRIGGER_SHORT.endsWith('Reply only Done., or Harbor: saved "<title>".')).toBe(true);
  });

  it('hints go before the reply line, on both lines', async () => {
    const { renderCaptureTrigger } = await shared();
    for (const short of [false, true]) {
      const line = renderCaptureTrigger(['`a.ts` edited 9 times'], { short });
      expect(line).toMatch(/Worth a look: `a\.ts` edited 9 times\. Reply only Done\./);
    }
  });

  it('the full line is unchanged with no hints', async () => {
    const { CAPTURE_TRIGGER, renderCaptureTrigger } = await shared();
    expect(renderCaptureTrigger([])).toBe(CAPTURE_TRIGGER);
  });
});

describe('reading the pass back from a transcript', () => {
  function transcriptOf(records: readonly unknown[]): string {
    const path = join(repo, 'read.jsonl');
    writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    return path;
  }

  const injected = (text: string, hookEvent = 'Stop'): unknown => ({
    type: 'attachment',
    timestamp: new Date().toISOString(),
    attachment: { type: 'hook_additional_context', content: [text], hookName: hookEvent, hookEvent },
  });

  it('a pass sent as additionalContext is seen, and a record after it lands', async () => {
    const { CAPTURE_TRIGGER_SHORT, capturePassOutcome } = await shared();
    const path = transcriptOf([
      injected(CAPTURE_TRIGGER_SHORT),
      {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'mcp__harbor__harbor_record_learning', input: {} }] },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Recorded as #lrn_1' }] },
      },
    ]);
    expect(capturePassOutcome(path)).toBe('landed');
  });

  it('a pass sent as additionalContext with no record after it is "none", not "unknown"', async () => {
    const { CAPTURE_TRIGGER, capturePassOutcome } = await shared();
    expect(capturePassOutcome(transcriptOf([injected(CAPTURE_TRIGGER)]))).toBe('none');
  });

  it('a recall block that quotes the trigger is not a pass', async () => {
    const { CAPTURE_TRIGGER, capturePassOutcome } = await shared();
    const quoted = `<prior_knowledge>\nthe Stop hook says "${CAPTURE_TRIGGER}"\n</prior_knowledge>`;
    expect(capturePassOutcome(transcriptOf([injected(quoted, 'UserPromptSubmit')]))).toBe('unknown');
    expect(capturePassOutcome(transcriptOf([injected(quoted)]))).toBe('unknown');
  });
});

describe('the host version', () => {
  it('reads the last stamp in the transcript, so an upgraded session reads the new one', async () => {
    const { transcriptHostVersion } = await shared();
    const path = join(repo, 'v.jsonl');
    writeFileSync(path, `${JSON.stringify({ version: '2.1.100' })}\n${JSON.stringify({ version: '2.1.318' })}\n`);
    expect(transcriptHostVersion(path)).toEqual([2, 1, 318]);
  });

  it('null for a missing file or a transcript with no stamp', async () => {
    const { transcriptHostVersion } = await shared();
    expect(transcriptHostVersion(join(repo, 'missing.jsonl'))).toBeNull();
    const path = join(repo, 'none.jsonl');
    writeFileSync(path, `${JSON.stringify({ type: 'user' })}\n`);
    expect(transcriptHostVersion(path)).toBeNull();
  });

  it('compares part by part, not as text', async () => {
    const { versionAtLeast } = await shared();
    expect(versionAtLeast([2, 1, 163], [2, 1, 163])).toBe(true);
    expect(versionAtLeast([2, 1, 1000], [2, 1, 163])).toBe(true);
    expect(versionAtLeast([2, 2, 0], [2, 1, 163])).toBe(true);
    expect(versionAtLeast([3, 0, 0], [2, 1, 163])).toBe(true);
    expect(versionAtLeast([2, 1, 99], [2, 1, 163])).toBe(false);
    expect(versionAtLeast([1, 9, 999], [2, 1, 163])).toBe(false);
    expect(versionAtLeast(null, [2, 1, 163])).toBe(false);
  });
});

describe('Codex gets no end-of-task pass', () => {
  /** A Codex rollout where Codex keeps it: its `session_meta` line, then the same work as the other host's. */
  function codexRollout(source: string): string {
    const dir = join(home, '.codex', 'sessions', '2026', '11', '09');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `rollout-2026-11-09T19-51-59-${source}.jsonl`);
    const meta = { timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: SESSION, cwd: repo, originator: 'codex_exec', cli_version: '0.167.0', source } };
    const work = { message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: join(repo, 'src/x.ts') } }] } };
    writeFileSync(path, `${JSON.stringify(meta)}\n${JSON.stringify(work)}\n`);
    return path;
  }
  const stop = (transcriptPath: string): string =>
    spawnSync(process.execPath, [HOOK_PATH], {
      input: JSON.stringify({ session_id: SESSION, turn_id: 't1', cwd: repo, transcript_path: transcriptPath, hook_event_name: 'Stop', last_assistant_message: 'Added pow(a, b).' }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
    }).stdout ?? '';

  it('no block from an exec run, and no latch, so its answer is what the script gets', () => {
    expect(stop(codexRollout('exec'))).toBe('');
    expect(existsSync(join(harborDir, 'capture', `${SESSION}.json`))).toBe(false);
  });

  it('a vscode-source session gets no pass and no latch either', () => {
    expect(stop(codexRollout('vscode'))).toBe('');
    expect(existsSync(join(harborDir, 'capture', `${SESSION}.json`))).toBe(false);
  });
});

describe('the pass waits while the agent is asking the person something', () => {
  const stopWith = (transcriptPath: string, lastAssistantMessage?: string): string =>
    spawnSync(process.execPath, [HOOK_PATH], {
      input: JSON.stringify({
        session_id: SESSION,
        cwd: repo,
        transcript_path: transcriptPath,
        hook_event_name: 'Stop',
        ...(lastAssistantMessage === undefined ? {} : { last_assistant_message: lastAssistantMessage }),
      }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
    }).stdout ?? '';
  const latch = (): string => join(harborDir, 'capture', `${SESSION}.json`);

  it('a turn that ends on a question gets no pass and no latch, and the next real end does', () => {
    const path = claudeTranscript('2.1.318');

    const asked = stopWith(path, 'Created a.txt containing one. Should I continue with step 2?');
    expect(asked).not.toContain('Harbor capture pass');
    expect(existsSync(latch())).toBe(false);

    const finished = stopWith(path, 'Created b.txt and c.txt.');
    expect(finished).toContain('Harbor capture pass');
    expect(existsSync(latch())).toBe(true);
  });

  it('an ask with no question mark, followed by a status line, also holds the pass (Codex, 2026-11-11)', () => {
    const asked = stopWith(
      claudeTranscript('2.1.318'),
      'The plan is ready. Please approve this plan before implementation, as you requested. ' +
        'No application code or production state was changed.'
    );
    expect(asked).not.toContain('Harbor capture pass');
    expect(existsSync(latch())).toBe(false);
  });

  it('reads the transcript when the host sends no last message (Cursor)', () => {
    const path = claudeTranscript('2.1.318');
    appendFileSync(
      path,
      `${JSON.stringify({
        type: 'assistant',
        timestamp: new Date().toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: 'Done with step 1. Want me to run the tests too?' }] },
      })}\n`
    );
    expect(stopWith(path)).not.toContain('Harbor capture pass');
    expect(existsSync(latch())).toBe(false);
  });

  it('a question in the middle of a finished answer does not hold the pass', () => {
    expect(stopWith(claudeTranscript('2.1.318'), 'Why did it fail? A stale build. Fixed it.')).toContain(
      'Harbor capture pass'
    );
  });

  it('what counts as ending on a question', async () => {
    const { endsOnQuestion } = await shared();
    expect(endsOnQuestion('Should I continue with step 2?')).toBe(true);
    expect(endsOnQuestion('Want me to commit it? 🙂')).toBe(true);
    expect(endsOnQuestion('**Should I push it?**')).toBe(true);
    expect(endsOnQuestion('Which one: `a` or `b`?\n')).toBe(true);
    expect(endsOnQuestion('(or should I wait?)')).toBe(true);
    expect(endsOnQuestion('להמשיך לשלב הבא?')).toBe(true);
    expect(endsOnQuestion('続けますか？')).toBe(true);
    expect(endsOnQuestion('Done.')).toBe(false);
    expect(endsOnQuestion('Why? A stale build. Fixed.')).toBe(false);
    expect(endsOnQuestion('')).toBe(false);
    expect(endsOnQuestion(null)).toBe(false);
  });

  it('what counts as waiting on the person', async () => {
    const { waitsOnPerson } = await shared();
    expect(waitsOnPerson('Should I push it?')).toBe(true);
    expect(
      waitsOnPerson('Please approve this plan before implementation. No application code was changed.')
    ).toBe(true);
    expect(waitsOnPerson('Want me to switch it to the new logo?\n\nharbor-applied: #1 #2')).toBe(true);
    expect(waitsOnPerson("I'll wait for your go before pushing anything.")).toBe(true);
    expect(waitsOnPerson('Merging deploys prod, so I need your decision first. CI is green.')).toBe(true);
    expect(waitsOnPerson('הכל מוכן, מחכה לאישור שלך.')).toBe(true);
    expect(waitsOnPerson('Done.')).toBe(false);
    expect(waitsOnPerson('Why did it fail? A stale build. Fixed it.')).toBe(false);
    expect(waitsOnPerson('On the call, ask him: "What did you build?" That is the gap.')).toBe(false);
    expect(waitsOnPerson('Docs: https://example.com/?utm_source=x if you want to try it.')).toBe(false);
    expect(waitsOnPerson('Created b.txt and c.txt.')).toBe(false);
    expect(waitsOnPerson(null)).toBe(false);
  });
});
