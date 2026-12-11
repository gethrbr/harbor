// The capture latch and its outcome (`hooks/_capture-pass.mjs`): one forced
// `record_learning` pass per session, and whether it landed, was refused or said nothing.
// The outcome is read off transcripts in Claude's, Codex's and Cursor's shapes.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CAPTURE_MAX_RETRIES,
  captureMarkerPathFor,
  capturePassOutcome,
  codexItemFailed,
  codexMcpItem,
  endsOnQuestion,
  hasCaptureMarker,
  isCaptureTriggerPrompt,
  lastAgentText,
  noteLiveScan,
  pruneCaptureMarkers,
  readCaptureMarker,
  rearmCaptureMarker,
  recordCallEvents,
  recordLandedAfterWork,
  ruleFollowUpScan,
  settleCaptureMarker,
  waitsOnPerson,
  writeCaptureMarker,
} from '../hooks/_capture-pass.mjs';
import { CAPTURE_TRIGGER } from '../hooks/_session-work.mjs';

const CAPTURE_DIR = join(homedir(), '.harbor', 'capture');
const RECORD = 'mcp__harbor__harbor_record_learning';
let dir: string;
let repo: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harbor-capture-'));
  repo = join(dir, 'repo');
  mkdirSync(repo);
});

afterEach(() => {
  rmSync(CAPTURE_DIR, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

function transcript(records: unknown[]): string {
  const path = join(dir, `t-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n'));
  return path;
}

const user = (content: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'user',
  message: { role: 'user', content },
  ...extra,
});
const assistant = (content: unknown[]): Record<string, unknown> => ({ type: 'assistant', message: { role: 'assistant', content } });
const call = (id: string, name = RECORD, input: unknown = {}): Record<string, unknown> => assistant([{ type: 'tool_use', id, name, input }]);
const result = (id: string, content: unknown = 'Recorded lrn_1', isError = false): Record<string, unknown> =>
  user([{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }]);
const trigger = (): Record<string, unknown> => user(CAPTURE_TRIGGER);
const text = (words: string): Record<string, unknown> => assistant([{ type: 'text', text: words }]);
const edit = (path: string): Record<string, unknown> => assistant([{ type: 'tool_use', id: 'e', name: 'Edit', input: { file_path: path } }]);

describe('the latch', () => {
  it('is written, settled, re-armed and noted in place', () => {
    expect(hasCaptureMarker('s1')).toBe(false);
    expect(readCaptureMarker('s1')).toBeNull();
    rearmCaptureMarker('s1');
    expect(hasCaptureMarker('s1')).toBe(false);

    writeCaptureMarker('s1', 1, '2026-12-01T00:00:00.000Z');
    expect(readCaptureMarker('s1')).toMatchObject({ sessionId: 's1', retries: 1, rearmedAt: '2026-12-01T00:00:00.000Z' });
    expect(readCaptureMarker('s1')?.firedAt).toBe(readCaptureMarker('s1')?.createdAt);

    settleCaptureMarker('s1');
    expect(readCaptureMarker('s1')?.settled).toBe(true);

    rearmCaptureMarker('s1', '2026-12-02T00:00:00.000Z');
    expect(readCaptureMarker('s1')).toMatchObject({ settled: false, retries: 0, rearmedAt: '2026-12-02T00:00:00.000Z' });
    rearmCaptureMarker('s1');
    expect(Date.parse(readCaptureMarker('s1')?.rearmedAt ?? '')).toBeGreaterThan(Date.parse('2026-12-02T00:00:00.000Z'));

    noteLiveScan('s1', 120);
    expect(readCaptureMarker('s1')?.liveScannedTo).toBe(120);
  });

  it('writes no rearmedAt for a blank one, and settles a session it never saw', () => {
    writeCaptureMarker('s2', 0, '');
    expect(readCaptureMarker('s2')).not.toHaveProperty('rearmedAt');
    settleCaptureMarker('fresh');
    expect(readCaptureMarker('fresh')).toEqual({ sessionId: 'fresh', settled: true });
    noteLiveScan('nobody', 5);
    expect(hasCaptureMarker('nobody')).toBe(false);
  });

  it('keeps file names safe and allows one retry', () => {
    expect(captureMarkerPathFor('a/b')).toBe(join(CAPTURE_DIR, 'a_b.json'));
    expect(CAPTURE_MAX_RETRIES).toBe(1);
  });

  it('prunes only latches older than the marker lifetime', () => {
    pruneCaptureMarkers();
    mkdirSync(CAPTURE_DIR, { recursive: true });
    const old = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
    writeFileSync(join(CAPTURE_DIR, 'old.json'), JSON.stringify({ sessionId: 'old', createdAt: old }));
    writeCaptureMarker('new');
    writeFileSync(join(CAPTURE_DIR, 'other.txt'), 'x');
    pruneCaptureMarkers();
    expect(readdirSync(CAPTURE_DIR).sort()).toEqual(['new.json', 'other.txt']);
  });
});

describe('isCaptureTriggerPrompt', () => {
  it('matches the trigger only at the start of the prompt', () => {
    expect(isCaptureTriggerPrompt(CAPTURE_TRIGGER)).toBe(true);
    expect(isCaptureTriggerPrompt('  capture pass: call harbor_record_learning now')).toBe(true);
    expect(isCaptureTriggerPrompt(`why did you get this? ${CAPTURE_TRIGGER}`)).toBe(false);
    expect(isCaptureTriggerPrompt(undefined)).toBe(false);
  });
});

describe('Codex MCP items', () => {
  it('finds a code-mode McpToolCall and nothing else', () => {
    const item = { type: 'McpToolCall', tool: 'x' };
    expect(codexMcpItem({ type: 'item_completed', item })).toBe(item);
    expect(codexMcpItem({ type: 'item_completed', item: { type: 'FileChange' } })).toBeNull();
    expect(codexMcpItem({ type: 'other' })).toBeNull();
    expect(codexMcpItem(null)).toBeNull();
  });

  it('reads a code-mode call as failed unless it completed cleanly', () => {
    expect(codexItemFailed({ status: 'completed', result: { content: [{ text: 'Recorded' }] } })).toBe(false);
    expect(codexItemFailed({ status: 'failed', result: {} })).toBe(true);
    expect(codexItemFailed({ status: 'completed', result: null })).toBe(true);
    expect(codexItemFailed({ status: 'completed', result: { isError: true } })).toBe(true);
    expect(codexItemFailed({ status: 'completed', result: { content: 'Failed to record learning: x' } })).toBe(true);
    expect(codexItemFailed({ status: 'completed', result: { Ok: { content: 'ok' } } })).toBe(false);
    expect(codexItemFailed({ status: 'completed', result: { Err: 'x' } })).toBe(true);
    expect(codexItemFailed({ status: 'completed', result: { Ok: null } })).toBe(true);
    expect(codexItemFailed({ status: 'completed', result: { Ok: { is_error: true } } })).toBe(true);
  });
});

describe('recordCallEvents', () => {
  it("reads Claude's call and its result, failures included", () => {
    expect(recordCallEvents(call('c1'))).toEqual([{ kind: 'call', id: 'c1' }]);
    expect(recordCallEvents(result('c1'))).toEqual([{ kind: 'result', id: 'c1', failed: false }]);
    expect(recordCallEvents(result('c1', 'x', true))).toEqual([{ kind: 'result', id: 'c1', failed: true }]);
    expect(recordCallEvents(result('c1', [{ text: 'Failed to record learning: no space' }]))).toEqual([
      { kind: 'result', id: 'c1', failed: true },
    ]);
    expect(recordCallEvents(result('c1', "The user doesn't want to proceed with this tool use."))).toEqual([
      { kind: 'result', id: 'c1', failed: true },
    ]);
  });

  it("reads Cursor's calls, which never get a result, as done", () => {
    expect(recordCallEvents(call('', 'harbor-harbor_record_learning'))).toEqual([{ kind: 'done', failed: false }]);
    expect(recordCallEvents(call('c', 'CallDynamicTool', { toolName: 'harbor_record_learning' }))).toEqual([{ kind: 'call', id: 'c' }]);
    expect(recordCallEvents(call('c', 'CallDynamicTool', { toolName: 'other' }))).toEqual([]);
    expect(recordCallEvents(call('c', 'Bash'))).toEqual([]);
  });

  it("reads Codex's call and outcome in one record", () => {
    const end = (tool: string, res: unknown): Record<string, unknown> => ({ payload: { type: 'mcp_tool_call_end', invocation: { tool }, result: res } });
    expect(recordCallEvents(end('harbor_record_learning', { Ok: { content: [{ text: 'ok' }] } }))).toEqual([{ kind: 'done', failed: false }]);
    expect(recordCallEvents(end('harbor_record_learning', { Err: 'x' }))).toEqual([{ kind: 'done', failed: true }]);
    expect(recordCallEvents(end('harbor_record_learning', null))).toEqual([{ kind: 'done', failed: true }]);
    expect(recordCallEvents(end('harbor_get_knowledge', { Ok: {} }))).toEqual([]);
    const item = (tool: string): Record<string, unknown> => ({
      payload: { type: 'item_completed', item: { type: 'McpToolCall', tool, status: 'completed', result: { content: 'ok' } } },
    });
    expect(recordCallEvents(item('harbor_record_learning'))).toEqual([{ kind: 'done', failed: false }]);
    expect(recordCallEvents(item('other'))).toEqual([]);
    expect(recordCallEvents({ message: { content: 'text' } })).toEqual([]);
  });
});

describe('capturePassOutcome', () => {
  it('is unknown with no trigger, and none when the trigger got no call', () => {
    expect(capturePassOutcome(transcript([call('c1'), result('c1')]))).toBe('unknown');
    expect(capturePassOutcome(transcript([trigger(), text('Done.')]))).toBe('none');
  });

  it('is landed when a call after the trigger came back, and stays landed', () => {
    expect(capturePassOutcome(transcript([trigger(), call('c1'), result('c1'), call('c2'), result('c2', 'x', true)]))).toBe('landed');
  });

  it('is rejected for a refused call, or one that never came back', () => {
    expect(capturePassOutcome(transcript([trigger(), call('c1'), result('c1', 'tool use was rejected')]))).toBe('rejected');
    expect(capturePassOutcome(transcript([trigger(), call('c1')]))).toBe('rejected');
  });

  it('ignores a result for a call it never saw', () => {
    expect(capturePassOutcome(transcript([trigger(), result('stray')]))).toBe('none');
  });

  it('finds the trigger in every shape a host writes it back', () => {
    const shapes = [
      { attachment: { blockingError: { blockingError: CAPTURE_TRIGGER } } },
      { attachment: { type: 'hook_additional_context', hookEvent: 'Stop', content: [CAPTURE_TRIGGER] } },
      { payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: CAPTURE_TRIGGER }] } },
      { payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: CAPTURE_TRIGGER }] } },
      user([{ type: 'text', text: CAPTURE_TRIGGER }]),
    ];
    for (const shape of shapes) expect(capturePassOutcome(transcript([shape]))).toBe('none');
  });

  it('does not take a quoted trigger inside a tagged block for the pass', () => {
    const quoted = { payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: `<recall>${CAPTURE_TRIGGER}</recall>` }] } };
    expect(capturePassOutcome(transcript([quoted]))).toBe('unknown');
    const recall = { attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [CAPTURE_TRIGGER] } };
    expect(capturePassOutcome(transcript([recall]))).toBe('unknown');
    expect(capturePassOutcome(transcript([text(CAPTURE_TRIGGER)]))).toBe('unknown');
  });

  it('reads only the window it is given', () => {
    const path = transcript([{ ...trigger(), timestamp: '2026-11-01T00:00:00Z' }]);
    expect(capturePassOutcome(path, Date.parse('2026-12-01T00:00:00Z'))).toBe('unknown');
  });
});

describe('recordLandedAfterWork', () => {
  it('is true only when a record landed after the last edit in the repo', () => {
    const file = join(repo, 'a.ts');
    expect(recordLandedAfterWork(transcript([edit(file), call('c1'), result('c1')]), repo, repo)).toBe(true);
    expect(recordLandedAfterWork(transcript([call('c1'), result('c1'), edit(file)]), repo, repo)).toBe(false);
    expect(recordLandedAfterWork(transcript([edit(file), call('c1'), result('c1', 'x', true)]), repo, repo)).toBe(false);
    expect(recordLandedAfterWork(transcript([edit(file), result('stray')]), repo, repo)).toBe(false);
  });

  it('counts writing commands, live changes and, when asked, prompts as work', () => {
    const shell = (command: string): Record<string, unknown> => assistant([{ type: 'tool_use', id: 's', name: 'Bash', input: { command } }]);
    expect(recordLandedAfterWork(transcript([call('c1'), result('c1'), shell('git commit -m x')]), repo, repo)).toBe(false);
    expect(recordLandedAfterWork(transcript([call('c1'), result('c1'), shell('aws ssm put-parameter --name x')]), repo, repo)).toBe(false);
    const said = transcript([call('c1'), result('c1'), user('we always rebase')]);
    expect(recordLandedAfterWork(said, repo, repo)).toBe(true);
    expect(recordLandedAfterWork(said, repo, repo, undefined, { prompts: true })).toBe(false);
  });
});

describe('ruleFollowUpScan', () => {
  it("anchors on the person's own line and reads what followed", () => {
    const path = transcript([
      user('hello'),
      text('Hi.'),
      user('From now on we always use pnpm'),
      call('c1'),
      result('c1'),
      text('Saved it.'),
    ]);
    expect(ruleFollowUpScan(path, 'from now on   we always use pnpm')).toEqual({ anchored: true, landed: true, agentText: 'Saved it.' });
  });

  it('reports no landing and no reply when nothing followed the line', () => {
    const path = transcript([text('Earlier.'), call('c1'), result('c1'), user('we never push to master')]);
    expect(ruleFollowUpScan(path, 'we never push to master')).toEqual({ anchored: true, landed: false, agentText: '' });
  });

  it('skips host lines, tool results and meta records when anchoring', () => {
    const path = transcript([
      user('<command>we never push</command>'),
      user('we never push', { isMeta: true }),
      user([{ type: 'tool_result', tool_use_id: 'x', content: 'we never push' }]),
      text('Reply.'),
    ]);
    expect(ruleFollowUpScan(path, 'we never push')).toEqual({ anchored: false, landed: false, agentText: 'Reply.' });
  });

  it('falls back to the clock when the line is not found', () => {
    const path = transcript([
      { ...text('Before.'), timestamp: '2026-11-01T00:00:00Z' },
      { ...user('reworded line'), timestamp: '2026-12-02T00:00:00Z' },
      { ...text('After.'), timestamp: '2026-12-02T00:00:01Z' },
    ]);
    expect(ruleFollowUpScan(path, 'missing', Date.parse('2026-12-01T00:00:00Z'))).toEqual({ anchored: true, landed: false, agentText: 'After.' });
  });

  it('lastAgentText is the last thing the agent said', () => {
    expect(lastAgentText(transcript([text('one'), assistant([{ type: 'text', text: '  ' }]), text('two')]))).toBe('two');
    expect(lastAgentText(join(dir, 'missing'))).toBe('');
  });
});

describe('endsOnQuestion and waitsOnPerson', () => {
  it.each([
    ['Should I push?', true],
    ['Ship it? 🚀', true],
    ['Which one?**', true],
    ['האם להמשיך؟', true],
    ['Done.', false],
  ])('endsOnQuestion(%s) is %s', (words, expected) => {
    expect(endsOnQuestion(words)).toBe(expected);
  });

  it('endsOnQuestion is false for a non-string', () => {
    expect(endsOnQuestion(null)).toBe(false);
  });

  it.each([
    ['Please approve this plan before implementation. No code was changed.', true],
    ['I need your approval to deploy. Tests pass.', true],
    ['Do you want me to merge it. Everything is green.', true],
    ['Should I continue? Build passed.', true],
    ['Why? A stale build. Fixed it.', false],
    ['Ask him: "What did you build?" Then report back.', false],
    ['See https://x.com/a?b=1 for details.', false],
    ['All done.', false],
  ])('waitsOnPerson(%s) is %s', (words, expected) => {
    expect(waitsOnPerson(words)).toBe(expected);
  });

  it('waitsOnPerson is false for a non-string', () => {
    expect(waitsOnPerson(42)).toBe(false);
  });
});

describe('latch files', () => {
  it('are created under the Harbor capture folder', () => {
    writeCaptureMarker('f1');
    expect(existsSync(join(CAPTURE_DIR, 'f1.json'))).toBe(true);
  });
});
