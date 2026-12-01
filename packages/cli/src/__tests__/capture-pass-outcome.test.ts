import { describe, expect, it } from 'vitest';

// @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the
// point is to exercise the FILE the hook actually executes.
import { capturePassOutcome } from '../../hooks/_shared.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

type Outcome = 'landed' | 'rejected' | 'none' | 'unknown';
const outcomeOf = capturePassOutcome as (path: string, sinceMs?: number) => Outcome;

/** The stable prefix `carriesCaptureTrigger` matches, as the hook emits it. */
const TRIGGER = 'Capture pass: call harbor_record_learning for anything this session settled.';
/** The tool name as the MCP client reports it; only the suffix is matched. */
const TOOL = 'mcp__harbor__harbor_record_learning';
const CALL_ID = 'toolu_01CaptureCall';

interface ResultBlock {
  readonly text: string;
  readonly isError?: boolean;
}

/**
 * A transcript carrying the forced trigger, one `record_learning` call, and the
 * results it came back with. Written to a real file because the reader takes a
 * path and streams it, exactly as it does under `Stop`.
 */
function transcriptWith(...results: ResultBlock[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'capture-outcome-'));
  const path = join(dir, 'session.jsonl');
  const lines = [
    JSON.stringify({ type: 'user', message: { content: TRIGGER } }),
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: CALL_ID, name: TOOL, input: {} }] },
    }),
    ...results.map((result) =>
      JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: CALL_ID,
              ...(result.isError === undefined ? {} : { is_error: result.isError }),
              content: result.text,
            },
          ],
        },
      })
    ),
  ];
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8');
  return path;
}

const SUCCESS =
  'Recorded as #lrn_a1b2c3 (CONVENTION): staged for review on the /review page of the Harbor web app. ' +
  'Use harbor_revoke_learning with id "lrn_a1b2c3" to undo if the user changes their mind.';

const DECLINED =
  "The user doesn't want to proceed with this tool use. The tool use was rejected " +
  '(eg. if it was a file edit, the new_string was NOT written to the file).';

function verdict(...results: ResultBlock[]): Outcome {
  const path = transcriptWith(...results);
  try {
    return outcomeOf(path);
  } finally {
    rmSync(dirname(path), { recursive: true, force: true });
  }
}

describe('a pass that wrote something', () => {
  it('lands on a result the server acknowledged', () => {
    // The control. Without this the file could pass by calling everything
    // `rejected`, which would re-fire the capture block on every settled session
    // on every machine.
    expect(verdict({ text: SUCCESS })).toBe('landed');
  });

  it('stays landed when a LATER call in the same pass fails', () => {
    // `landed` is sticky by design: one write that got through means the pass
    // did its job. A second call erroring is not a reason to make the user sit
    // through the block again.
    expect(verdict({ text: SUCCESS }, { text: 'Failed to record learning: HTTP 503', isError: true })).toBe(
      'landed'
    );
  });
});

describe('a pass that wrote nothing', () => {
  it('rejects on `is_error`, whatever the text says', () => {
    expect(
      verdict({
        text:
          'MCP error -32602: Input validation error: Invalid arguments for tool ' +
          'harbor_record_learning: Required at kind',
        isError: true,
      })
    ).toBe('rejected');
  });

  it('rejects a 507-second abort, which is not worded like an error at all', () => {
    // The measured case that makes `is_error` load-bearing rather than
    // belt-and-braces: nothing in this sentence matches a failure pattern, and
    // the learning is just as gone.
    expect(
      verdict({
        text:
          'MCP server "harbor" tool "harbor_record_learning" sent no response or ' +
          'progress for 507s; aborting.',
        isError: true,
      })
    ).toBe('rejected');
  });

  it('rejects the server failure line on a host that does not set `is_error`', () => {
    // The text arm's whole reason to exist. `record-learning.ts` spells all four
    // of its failure exits this way; a host that drops `isError` in translation
    // still delivers the sentence.
    expect(verdict({ text: 'Failed to record learning: Not in this workspace' })).toBe(
      'rejected'
    );
  });

  it('still rejects a human decline, unchanged', () => {
    // The behaviour that was already right, pinned so the rewrite cannot drop
    // it. Claude Code sets `is_error` here too, but the wording is what this has
    // always matched on and the two arms must both hold.
    expect(verdict({ text: DECLINED })).toBe('rejected');
    expect(verdict({ text: DECLINED, isError: true })).toBe('rejected');
  });

  it('rejects a call that never came back at all', () => {
    // No result block follows the `tool_use`: the session ended mid-flight.
    expect(verdict()).toBe('rejected');
  });
});

describe('a learning whose text names a failure', () => {
  it('does not read a learning about a failure as its own failure', () => {
    expect(
      verdict({
        text:
          'Recorded as #lrn_x9y8z7 (GOTCHA): staged for review on the /review page of the Harbor web app: ' +
          '"a tool_result reading Failed to record learning used to score as landed, ' +
          'so the capture latch closed on a learning that was never written".',
      })
    ).toBe('landed');
  });
});

// The same verdict on the
// other two hosts, and the reader that lets the Stop hook skip a pass the agent
// already ran on its own.

// @ts-expect-error: a plain `.mjs` with no types, imported on purpose (see above).
import { recordLandedAfterWork } from '../../hooks/_shared.mjs';

const landedAfterWork = recordLandedAfterWork as (
  path: string,
  root: string,
  cwd: string,
  sinceMs?: number
) => boolean;

/** Any records, one per line, in a throwaway file. */
function transcriptOf(records: readonly object[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'capture-outcome-'));
  const path = join(dir, 'session.jsonl');
  writeFileSync(path, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  return path;
}

function withTranscript<T>(records: readonly object[], read: (path: string) => T): T {
  const path = transcriptOf(records);
  try {
    return read(path);
  } finally {
    rmSync(dirname(path), { recursive: true, force: true });
  }
}

const HOOK_TRIGGER =
  'Harbor capture pass: call harbor_record_learning for anything DURABLE + OURS + COSTLY ' +
  'this session settled (see <capture_bar>). Zero is the normal outcome; if nothing qualifies, just finish.';

const codexTrigger = (role: 'user' | 'developer' = 'user'): object => ({
  type: 'response_item',
  payload: { type: 'message', role, content: [{ type: 'input_text', text: HOOK_TRIGGER }] },
});
const codexRecord = (result: object): object => ({
  type: 'event_msg',
  payload: {
    type: 'mcp_tool_call_end',
    invocation: { server: 'harbor', tool: 'harbor_record_learning' },
    result,
  },
});
const CODEX_OK = { Ok: { content: [{ type: 'text', text: SUCCESS }] } };

describe('Codex: one record carries the call and its outcome', () => {
  it('lands on an `Ok` result', () => {
    expect(withTranscript([codexTrigger(), codexRecord(CODEX_OK)], outcomeOf)).toBe('landed');
  });

  it('reads the trigger as a developer message too', () => {
    expect(withTranscript([codexTrigger('developer'), codexRecord(CODEX_OK)], outcomeOf)).toBe('landed');
  });

  it('rejects an `Err` result, the shape of a refused call', () => {
    expect(
      withTranscript([codexTrigger(), codexRecord({ Err: 'user rejected MCP tool call' })], outcomeOf)
    ).toBe('rejected');
  });

  it('rejects an `Ok` that carries the MCP error flag', () => {
    expect(
      withTranscript(
        [codexTrigger(), codexRecord({ Ok: { isError: true, content: [{ type: 'text', text: 'boom' }] } })],
        outcomeOf
      )
    ).toBe('rejected');
  });

  it('is `none` when the trigger rode out and nothing was called', () => {
    expect(withTranscript([codexTrigger()], outcomeOf)).toBe('none');
  });

  it('does not read our own recall block quoting the trigger as the trigger', () => {
    // On Codex the recall block is a developer message, and an atom in it can
    // quote the trigger sentence word for word.
    const recall = {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: `<prior_knowledge>\n- ${HOOK_TRIGGER}\n</prior_knowledge>` }],
      },
    };
    expect(withTranscript([recall, codexRecord(CODEX_OK)], outcomeOf)).toBe('unknown');
  });
});

// Codex 0.155 in code mode logs an MCP call as an `McpToolCall` item, with a
// bare result and no `mcp_tool_call_end`.
const codexItem = (status: string, result: object, tool = 'harbor_record_learning'): object => ({
  type: 'event_msg',
  payload: {
    type: 'item_completed',
    item: { type: 'McpToolCall', server: 'harbor', tool, arguments: {}, status, result },
  },
});
const CODEX_ITEM_OK = { content: [{ type: 'text', text: SUCCESS }] };

describe('Codex code mode: the call is an `McpToolCall` item', () => {
  it('lands on a completed call', () => {
    expect(withTranscript([codexTrigger(), codexItem('completed', CODEX_ITEM_OK)], outcomeOf)).toBe('landed');
  });

  it('rejects a call that failed, or came back with the MCP error flag', () => {
    expect(withTranscript([codexTrigger(), codexItem('failed', CODEX_ITEM_OK)], outcomeOf)).toBe('rejected');
    expect(
      withTranscript(
        [codexTrigger(), codexItem('completed', { isError: true, content: [{ type: 'text', text: 'boom' }] })],
        outcomeOf
      )
    ).toBe('rejected');
  });

  it('is `none` when the only call was another tool', () => {
    expect(
      withTranscript([codexTrigger(), codexItem('completed', CODEX_ITEM_OK, 'harbor_get_knowledge')], outcomeOf)
    ).toBe('none');
  });
});

const cursorTrigger = {
  role: 'user',
  message: { content: [{ type: 'text', text: `<user_query>\n${HOOK_TRIGGER}\n</user_query>` }] },
};
const cursorRecordDynamic = {
  role: 'assistant',
  message: {
    content: [
      {
        type: 'tool_use',
        name: 'CallDynamicTool',
        input: { namespace: 'harbor', toolName: 'harbor_record_learning', arguments: {} },
      },
    ],
  },
};
const cursorRecordNamed = {
  role: 'assistant',
  message: { content: [{ type: 'tool_use', name: 'harbor-harbor_record_learning', input: {} }] },
};

describe('Cursor: a call with no id and no result', () => {
  it('lands on a dynamic-tool call, because no result will ever come', () => {
    // Read as pending, every Cursor pass would score `rejected` and re-fire.
    expect(withTranscript([cursorTrigger, cursorRecordDynamic], outcomeOf)).toBe('landed');
  });

  it('lands on a directly named call', () => {
    expect(withTranscript([cursorTrigger, cursorRecordNamed], outcomeOf)).toBe('landed');
  });

  it('ignores a dynamic call to some other tool', () => {
    const other = {
      role: 'assistant',
      message: {
        content: [
          { type: 'tool_use', name: 'CallDynamicTool', input: { namespace: 'harbor', toolName: 'harbor_get_knowledge' } },
        ],
      },
    };
    expect(withTranscript([cursorTrigger, other], outcomeOf)).toBe('none');
  });
});

describe('recordLandedAfterWork: did the agent already look back over its work?', () => {
  const ROOT = '/repo';
  const edit = (path: string): object => ({
    message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: path } }] },
  });
  const call = (id: string): object => ({
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: TOOL, input: {} }] },
  });
  const result = (id: string, text: string, isError = false): object => ({
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: text }] },
  });
  const read = (records: readonly object[]): boolean =>
    withTranscript(records, (path) => landedAfterWork(path, ROOT, ROOT));

  it('is true for a record that landed after the last edit', () => {
    expect(read([edit('/repo/a.ts'), call('t1'), result('t1', SUCCESS)])).toBe(true);
  });

  it('is false when work came after the record: the spoken rule at turn one is not the hour after it', () => {
    expect(read([call('t1'), result('t1', SUCCESS), edit('/repo/a.ts')])).toBe(false);
  });

  it('is false for a record that failed', () => {
    expect(read([edit('/repo/a.ts'), call('t1'), result('t1', 'Failed to record learning: 500', true)])).toBe(false);
  });

  it('counts a writing shell command as work', () => {
    const shell = {
      message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: "sed -i '' s/a/b/ x.ts" } }] },
    };
    expect(read([call('t1'), result('t1', SUCCESS), shell])).toBe(false);
  });

  it('reads a Codex record after a Codex patch', () => {
    const patch = {
      type: 'event_msg',
      payload: { type: 'patch_apply_end', success: true, changes: { '/repo/a.ts': { update: {} } } },
    };
    expect(read([patch, codexRecord(CODEX_OK)])).toBe(true);
    expect(read([codexRecord(CODEX_OK), patch])).toBe(false);
  });

  it('is false on a transcript with no record at all', () => {
    expect(read([edit('/repo/a.ts')])).toBe(false);
  });
});
