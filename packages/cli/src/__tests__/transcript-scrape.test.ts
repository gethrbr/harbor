import {
  appendFileSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the
// point is to exercise the FILE the agent actually executes.
import { scrapeSessionTranscript } from '../../hooks/_shared.mjs';

interface Block {
  type: string;
  [key: string]: unknown;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'scrape-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Write a transcript in Claude Code's JSONL shape and return its path. */
function transcript(
  entries: Array<{ role: string; content: Block[] | string }>,
  name = 'session.jsonl'
): string {
  const path = join(dir, name);
  writeFileSync(
    path,
    entries.map((e) => JSON.stringify({ message: e })).join('\n')
  );
  return path;
}

const toolUse = (id: string, name: string): Block => ({
  type: 'tool_use',
  id,
  name,
  input: {},
});

const toolResult = (id: string, text: string): Block => ({
  type: 'tool_result',
  tool_use_id: id,
  content: [{ type: 'text', text }],
});

describe('scrapeSessionTranscript: the learning refs', () => {
  it("recovers a kept preference's pref_ ref from a record_learning result", () => {
    const path = transcript([
      {
        role: 'assistant',
        content: [toolUse('toolu_1', 'mcp__harbor__record_learning')],
      },
      {
        role: 'user',
        content: [
          toolResult(
            'toolu_1',
            "Kept as the user's private preference (pref_cmabc123xyz): not reviewed and not shared."
          ),
        ],
      },
      {
        role: 'assistant',
        content: [toolUse('toolu_2', 'mcp__harbor__harbor_list_preferences')],
      },
      // Not a record_learning result: never read.
      { role: 'user', content: [toolResult('toolu_2', 'pref_elsewhere')] },
    ]);

    expect(scrapeSessionTranscript(path).learningRefs).toEqual([
      'pref_cmabc123xyz',
    ]);
  });

  it('recovers a ref from a record_learning result', () => {
    const path = transcript([
      {
        role: 'assistant',
        content: [toolUse('toolu_1', 'mcp__harbor__record_learning')],
      },
      {
        role: 'user',
        content: [
          toolResult('toolu_1', 'Recorded as lrn_ab12: pending review.'),
        ],
      },
    ]);

    expect(scrapeSessionTranscript(path).learningRefs).toEqual(['lrn_ab12']);
  });

  it('IGNORES refs printed by list_learnings: they belong to other sessions', () => {
    const path = transcript([
      {
        role: 'assistant',
        content: [toolUse('toolu_1', 'mcp__harbor__list_learnings')],
      },
      {
        role: 'user',
        content: [
          toolResult(
            'toolu_1',
            '  #lrn_old1 [CONVENTION] something from last week\n  #lrn_old2 [GOTCHA] and another'
          ),
        ],
      },
      {
        role: 'assistant',
        content: [toolUse('toolu_2', 'mcp__harbor__record_learning')],
      },
      { role: 'user', content: [toolResult('toolu_2', 'Recorded as lrn_new9.')] },
    ]);

    // Only the one THIS session created. Harvesting all three would stamp this
    // session's id onto two captures it never made.
    expect(scrapeSessionTranscript(path).learningRefs).toEqual(['lrn_new9']);
  });

  it('resolves a result that appears BEFORE its tool_use', () => {
    // Compaction and sidechains can reorder the file; an inline check would drop
    // these silently.
    const path = transcript([
      { role: 'user', content: [toolResult('toolu_1', 'Recorded as lrn_ooo1.')] },
      {
        role: 'assistant',
        content: [toolUse('toolu_1', 'mcp__harbor__record_learning')],
      },
    ]);

    expect(scrapeSessionTranscript(path).learningRefs).toEqual(['lrn_ooo1']);
  });

  it('handles a string-form tool_result body', () => {
    const path = transcript([
      {
        role: 'assistant',
        content: [toolUse('toolu_1', 'mcp__harbor__record_learning')],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'lrn_str1 ok' },
        ],
      },
    ]);

    expect(scrapeSessionTranscript(path).learningRefs).toEqual(['lrn_str1']);
  });

  it('dedupes a ref repeated across turns', () => {
    const path = transcript([
      {
        role: 'assistant',
        content: [toolUse('toolu_1', 'mcp__harbor__record_learning')],
      },
      { role: 'user', content: [toolResult('toolu_1', 'lrn_same')] },
      {
        role: 'assistant',
        content: [toolUse('toolu_2', 'mcp__harbor__record_learning')],
      },
      { role: 'user', content: [toolResult('toolu_2', 'lrn_same again')] },
    ]);

    expect(scrapeSessionTranscript(path).learningRefs).toEqual(['lrn_same']);
  });

  it('caps the ref list at 100', () => {
    const entries: Array<{ role: string; content: Block[] }> = [];
    for (let i = 0; i < 150; i += 1) {
      entries.push({
        role: 'assistant',
        content: [toolUse(`toolu_${i}`, 'mcp__harbor__record_learning')],
      });
      entries.push({
        role: 'user',
        content: [toolResult(`toolu_${i}`, `Recorded as lrn_r${i}.`)],
      });
    }

    expect(scrapeSessionTranscript(transcript(entries)).learningRefs).toHaveLength(
      100
    );
  });

  it('returns []: not null: for a session that recorded nothing', () => {
    const path = transcript([
      { role: 'assistant', content: [{ type: 'text', text: 'no learnings here' }] },
    ]);

    expect(scrapeSessionTranscript(path).learningRefs).toEqual([]);
  });
});

describe('scrapeSessionTranscript: the citation ordinals', () => {
  it('unions every assistant turn, not just the last', () => {
    const path = transcript([
      { role: 'assistant', content: [{ type: 'text', text: 'harbor-applied: #3' }] },
      { role: 'user', content: 'thanks' },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'harbor-applied: #7, #3' }],
      },
    ]);

    expect(scrapeSessionTranscript(path).ordinals.sort()).toEqual([3, 7]);
  });

  it('ignores the marker when a USER pasted it', () => {
    // The whole value of the signal is that the MODEL named the number.
    const path = transcript([
      { role: 'user', content: [{ type: 'text', text: 'harbor-applied: #9' }] },
    ]);

    expect(scrapeSessionTranscript(path).ordinals).toEqual([]);
  });

  // ── The quote/citation discrimination ──────────────────────────────────
  //
  // The assistant-only gate above answers "did a HUMAN paste this". These
  // answer "did the assistant MEAN it", which is a different question and was
  // unasked until a session debugging this very scraper cited two atoms it had
  // only ever quoted.
  it('IGNORES the marker quoted inside a code span: a quote is not a claim', () => {
    const path = transcript([
      {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: 'The server asks the agent to sign off with `harbor-applied: #3 #7` (see context-budget.ts).',
          },
        ],
      },
    ]);

    expect(scrapeSessionTranscript(path).ordinals).toEqual([]);
  });

  it('ignores the marker inside a fenced block', () => {
    const path = transcript([
      {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: 'The regex it matches:\n\n```\nharbor-applied: #4 #5\n```\n\nThat is the whole contract.',
          },
        ],
      },
    ]);

    expect(scrapeSessionTranscript(path).ordinals).toEqual([]);
  });

  it('still reads a REAL sign-off in the same turn that quotes the marker', () => {
    // The failure mode of an over-broad fix: a turn explaining the loop is also
    // a turn that applied something, and blanking every code span would take
    // the genuine line down with the quoted one.
    const path = transcript([
      {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: 'It scrapes `harbor-applied: #3 #7` out of the transcript.\n\nharbor-applied: #2',
          },
        ],
      },
    ]);

    expect(scrapeSessionTranscript(path).ordinals).toEqual([2]);
  });

  it('leaves a bare mid-sentence sign-off alone: no backticks, no strip', () => {
    // `cli-hooks.test.ts` asserts this exact shape end-to-end; anchoring the
    // match to start-of-line instead of stripping spans would have broken it.
    const path = transcript([
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Done. harbor-applied: #4' }],
      },
    ]);

    expect(scrapeSessionTranscript(path).ordinals).toEqual([4]);
  });

  it('does not strip a code span that has nothing to do with the marker', () => {
    const path = transcript([
      {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: 'Patched `_shared.mjs` and ran `npm test`.\n\nharbor-applied: #8',
          },
        ],
      },
    ]);

    expect(scrapeSessionTranscript(path).ordinals).toEqual([8]);
  });

  it('carries both legs out of ONE read', () => {
    const path = transcript([
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'harbor-applied: #2' },
          toolUse('toolu_1', 'mcp__harbor__record_learning'),
        ],
      },
      { role: 'user', content: [toolResult('toolu_1', 'Recorded as lrn_both.')] },
    ]);

    expect(scrapeSessionTranscript(path)).toEqual({
      ordinals: [2],
      learningRefs: ['lrn_both'],
      mcpServed: [],
      noiseOrdinals: [],
      wrongFlags: [],
    });
  });
});

/** Cursor: `role` on the RECORD, `content` under `message`, no `id` on tools. */
function cursorTranscript(
  entries: Array<{ role: string; content: Block[] }>,
  name = 'cursor.jsonl'
): string {
  const path = join(dir, name);
  writeFileSync(
    path,
    entries
      .map((e) => JSON.stringify({ role: e.role, message: { content: e.content } }))
      .join('\n')
  );
  return path;
}

/** Codex: every record is `{type, payload}` and there is no `message` anywhere. */
function codexTranscript(
  payloads: Array<{ type: string; [key: string]: unknown }>,
  name = 'codex.jsonl'
): string {
  const path = join(dir, name);
  writeFileSync(
    path,
    payloads
      .map((payload) =>
        JSON.stringify({
          timestamp: '2026-08-21T00:00:00.000Z',
          type: payload.type === 'message' ? 'response_item' : 'event_msg',
          payload,
        })
      )
      .join('\n')
  );
  return path;
}

const mcpEnd = (tool: string, result: unknown): { type: string; [key: string]: unknown } => ({
  type: 'mcp_tool_call_end',
  call_id: `exec-${tool}`,
  invocation: { server: 'harbor', tool, arguments: {} },
  result,
});

describe('scrapeSessionTranscript: the sentinel across renames', () => {
  const signOff = (text: string): string =>
    transcript(
      [{ role: 'assistant', content: [{ type: 'text', text }] }],
      `${text.slice(0, 6)}.jsonl`
    );

  it('reads the CURRENT spelling', () => {
    expect(scrapeSessionTranscript(signOff('harbor-applied: #3'))?.ordinals).toEqual([3]);
  });

  it('strips a QUOTED marker', () => {
    // Without the code-span strip, every design doc and commit message that
    // quotes the marker would be scraped as a citation.
    expect(
      scrapeSessionTranscript(signOff('It used to say `harbor-applied: #9` back then.'))
        ?.ordinals
    ).toEqual([]);
  });

  it('does not match a bare product name: the `-applied:` suffix is the anchor', () => {
    expect(scrapeSessionTranscript(signOff('harbor and the repo: #7'))?.ordinals).toEqual(
      []
    );
  });

  // The hook now asks for a `Harbor: <the fact>, so
  // <what you do instead>.` line in the middle of the answer. That line is for
  // the person; only the sign-off is a citation.
  it('reads the sign-off, never the spoken `Harbor:` line', () => {
    const path = signOff(
      'Harbor: #3, deploys go through the release workflow, so I use it.\n\nDone.\n\nharbor-applied: #2'
    );
    expect(scrapeSessionTranscript(path)?.ordinals).toEqual([2]);
  });
});

describe('scrapeSessionTranscript: Cursor', () => {
  it('reads the ordinals despite `role` living on the RECORD, not the message', () => {
    // The whole Cursor bug in one assertion: identical blocks to Claude's, and
    // a `message.role` that is `undefined` on every record Cursor ever wrote.
    const path = cursorTranscript([
      { role: 'assistant', content: [{ type: 'text', text: 'Done. harbor-applied: #3, #7' }] },
    ]);

    expect(scrapeSessionTranscript(path)?.ordinals.sort()).toEqual([3, 7]);
  });

  it('still ignores a marker the USER pasted', () => {
    // The role gate has to survive the translation, not be traded away for it.
    const path = cursorTranscript([
      { role: 'user', content: [{ type: 'text', text: 'harbor-applied: #9' }] },
    ]);

    expect(scrapeSessionTranscript(path)?.ordinals).toEqual([]);
  });

  it('tolerates a tool_use with no `id`: Cursor writes none', () => {
    // Cursor records the model's INTENT and never the tool result, so the refs
    // leg is structurally empty on this host. It must be empty, not a crash.
    const path = cursorTranscript([
      {
        role: 'assistant',
        content: [{ type: 'tool_use', name: 'Shell', input: { command: 'ls' } }],
      },
    ]);

    expect(scrapeSessionTranscript(path)).toEqual({
      ordinals: [],
      learningRefs: [],
      mcpServed: [],
      noiseOrdinals: [],
      wrongFlags: [],
    });
  });
});

describe('scrapeSessionTranscript: Codex', () => {
  it('reads an `output_text` block under `payload`, with no `message` in sight', () => {
    const path = codexTranscript([
      { type: 'token_count', info: {} },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Shipped.\n\nharbor-applied: #4 #5' }],
      },
    ]);

    expect(scrapeSessionTranscript(path)?.ordinals.sort()).toEqual([4, 5]);
  });

  it('also reads the `agent_message` mirror of the same answer', () => {
    const path = codexTranscript([
      { type: 'agent_message', message: 'harbor-applied: #6', phase: 'final_answer' },
    ]);

    expect(scrapeSessionTranscript(path)?.ordinals).toEqual([6]);
  });

  it('ignores an `input_text` block: that is the harness talking, not the model', () => {
    const path = codexTranscript([
      {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'End with harbor-applied: #3 #7' }],
      },
    ]);

    expect(scrapeSessionTranscript(path)?.ordinals).toEqual([]);
  });

  it('recovers a Codex preference ref the same way', () => {
    const path = codexTranscript([
      mcpEnd('harbor_record_learning', {
        Ok: {
          content: [
            {
              type: 'text',
              text: "Kept as the user's private preference (pref_cmx9q2): not reviewed.",
            },
          ],
        },
      }),
    ]);

    expect(scrapeSessionTranscript(path)?.learningRefs).toEqual(['pref_cmx9q2']);
  });

  it('recovers a ref from a `mcp_tool_call_end`: one record, no pairing needed', () => {
    const path = codexTranscript([
      mcpEnd('harbor_record_learning', {
        Ok: { content: [{ type: 'text', text: 'Recorded as #lrn_codex1 (GOTCHA)' }] },
      }),
    ]);

    expect(scrapeSessionTranscript(path)?.learningRefs).toEqual(['lrn_codex1']);
  });

  it('recovers a ref from the code-mode `McpToolCall` item, and none from a failed one', () => {
    // Codex 0.155 in code mode writes no `mcp_tool_call_end`.
    const item = (status: string, text: string): { type: string; [key: string]: unknown } => ({
      type: 'item_completed',
      item: {
        type: 'McpToolCall',
        server: 'harbor',
        tool: 'harbor_record_learning',
        arguments: {},
        status,
        result: { content: [{ type: 'text', text }] },
      },
    });

    expect(
      scrapeSessionTranscript(codexTranscript([item('completed', 'Recorded as #lrn_c0de (CONVENTION)')]))?.learningRefs
    ).toEqual(['lrn_c0de']);
    expect(
      scrapeSessionTranscript(codexTranscript([item('failed', 'Recorded as #lrn_never (CONVENTION)')], 'failed.jsonl'))
        ?.learningRefs
    ).toEqual([]);
  });

  it('does NOT harvest a ref that came back from list_learnings', () => {
    // The same claim `tool_use_id` pairing makes on Claude, made here by the
    // record naming its own tool. This is the learning-ref bridge's whole correctness argument.
    const path = codexTranscript([
      mcpEnd('harbor_list_learnings', {
        Ok: { content: [{ type: 'text', text: 'Another session recorded lrn_other9' }] },
      }),
    ]);

    expect(scrapeSessionTranscript(path)?.learningRefs).toEqual([]);
  });

  it('ignores a REJECTED record_learning: an `Err` recorded nothing', () => {
    const path = codexTranscript([
      mcpEnd('harbor_record_learning', { Err: 'user rejected MCP tool call' }),
    ]);

    expect(scrapeSessionTranscript(path)?.learningRefs).toEqual([]);
  });

  it('does NOT harvest a ref out of `exec` stdout', () => {
    const path = codexTranscript([
      {
        type: 'custom_tool_call_output',
        call_id: 'call_1',
        output: [{ type: 'input_text', text: 'Output: Recorded as lrn_viaexec' }],
      },
      { type: 'agent_message', message: 'done' },
    ]);

    expect(scrapeSessionTranscript(path)?.learningRefs).toEqual([]);
  });

  it('keeps the quote/claim discrimination across the translation', () => {
    const path = codexTranscript([
      {
        type: 'agent_message',
        message: 'The hook scrapes `harbor-applied: #3 #7` out of the file.',
      },
    ]);

    expect(scrapeSessionTranscript(path)?.ordinals).toEqual([]);
  });
});

describe('scrapeSessionTranscript: no information vs nothing found', () => {
  it('returns null for a path that does not exist', () => {
    expect(scrapeSessionTranscript(join(dir, 'nope.jsonl'))).toBeNull();
  });

  it('returns null for an absent or empty path', () => {
    expect(scrapeSessionTranscript(undefined)).toBeNull();
    expect(scrapeSessionTranscript('')).toBeNull();
  });

  it('reads a transcript far past the retired 16 MB ceiling', () => {
    const path = join(dir, 'huge.jsonl');
    const filler = `${JSON.stringify({
      message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(8192) }] },
    })}\n`;
    writeFileSync(path, '', 'utf8');
    for (let i = 0; i < 2100; i += 1) appendFileSync(path, filler, 'utf8');
    appendFileSync(
      path,
      `${JSON.stringify({
        message: { role: 'assistant', content: [{ type: 'text', text: 'harbor-applied: #3 #7' }] },
      })}\n`,
      'utf8'
    );
    expect(statSync(path).size).toBeGreaterThan(16 * 1024 * 1024);

    expect(scrapeSessionTranscript(path)?.ordinals).toEqual([3, 7]);
  });

  it('does not corrupt a citation that lands near a read-chunk boundary', () => {
    const path = join(dir, 'unicode.jsonl');
    const filler = `${JSON.stringify({
      message: { role: 'assistant', content: [{ type: 'text', text: 'é'.repeat(4096) }] },
    })}\n`;
    writeFileSync(path, '', 'utf8');
    for (let i = 0; i < 200; i += 1) appendFileSync(path, filler, 'utf8');
    appendFileSync(
      path,
      `${JSON.stringify({
        message: { role: 'assistant', content: [{ type: 'text', text: 'harbor-applied: #11' }] },
      })}\n`,
      'utf8'
    );
    expect(statSync(path).size).toBeGreaterThan(1024 * 1024);

    expect(scrapeSessionTranscript(path)?.ordinals).toEqual([11]);
  });

  it('skips a malformed line and keeps scanning', () => {
    const path = join(dir, 'partial.jsonl');
    writeFileSync(
      path,
      [
        '{ this is not json',
        JSON.stringify({
          message: {
            role: 'assistant',
            content: [toolUse('toolu_1', 'mcp__harbor__record_learning')],
          },
        }),
        '',
        JSON.stringify({
          message: {
            role: 'user',
            content: [toolResult('toolu_1', 'Recorded as lrn_survive.')],
          },
        }),
      ].join('\n')
    );

    expect(scrapeSessionTranscript(path).learningRefs).toEqual(['lrn_survive']);
  });

  it('returns null for a transcript whose shape it does not know', () => {
    const path = join(dir, 'alien.jsonl');
    writeFileSync(
      path,
      JSON.stringify({ kind: 'turn', speaker: 'assistant', body: 'harbor-applied: #3' })
    );

    expect(scrapeSessionTranscript(path)).toBeNull();
  });

  it('returns null for a metadata-only stub with no turns on disk', () => {
    const path = join(dir, 'stub.jsonl');
    writeFileSync(
      path,
      [
        JSON.stringify({ type: 'last-prompt', leafUuid: 'u', sessionId: 's' }),
        JSON.stringify({ type: 'bridge-session', sessionId: 's', lastSequenceNum: 0 }),
      ].join('\n')
    );

    expect(scrapeSessionTranscript(path)).toBeNull();
  });

  it('still returns [] for a real conversation that cited nothing', () => {
    // The gate must not swallow the zero that the RATE is actually made of.
    const path = transcript([
      { role: 'user', content: 'hey' },
      { role: 'assistant', content: [{ type: 'text', text: 'no marker here' }] },
    ]);

    expect(scrapeSessionTranscript(path)).toEqual({
      ordinals: [],
      learningRefs: [],
      mcpServed: [],
      noiseOrdinals: [],
      wrongFlags: [],
    });
  });
});

/** Raw JSONL records, as Claude Code writes them (not all are messages). */
function rawTranscript(records: unknown[], name = 'session.jsonl'): string {
  const path = join(dir, name);
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n'));
  return path;
}

/** Claude Code's record of a hook's injected block. */
const hookBlock = (text: string): unknown => ({
  type: 'attachment',
  attachment: { type: 'hook_additional_context', content: [text] },
  message: null,
});

const message = (role: string, content: Block[] | string): unknown => ({
  message: { role, content },
});

const cite = (line: string): unknown =>
  message('assistant', [{ type: 'text', text: line }]);

const GET_KNOWLEDGE = 'mcp__harbor__harbor_get_knowledge';

/** A served block: the fence, the ask, the served line when keyed, the facts. */
function kgBlock(ordinals: number[], servedKey?: string): string {
  const ask =
    'Facts are numbered. When you use one, end your final message with `harbor-applied: #3 #7`.';
  return [
    '<knowledge_graph>',
    'Knowledge, recalled for this task.',
    servedKey === undefined ? ask : `${ask}\nharbor-served: ${servedKey}`,
    '## Conventions',
    ...ordinals.map((n) => `- [#${n}] fact number ${n}`),
    '</knowledge_graph>',
  ].join('\n');
}

/** One tool call and its block, as two records. */
const served = (id: string, block: string, tool = GET_KNOWLEDGE): unknown[] => [
  message('assistant', [toolUse(id, tool)]),
  message('user', [toolResult(id, block)]),
];

describe('scrapeSessionTranscript: one label, both blocks', () => {
  it('files a number the tool block rendered under that block’s key', () => {
    const path = rawTranscript([
      hookBlock(kgBlock([1, 2])),
      ...served('toolu_k', kgBlock([1, 2, 3], 'mcp-sess-1')),
      cite('done. harbor-applied: #3'),
    ]);

    expect(scrapeSessionTranscript(path)).toEqual({
      ordinals: [],
      learningRefs: [],
      mcpServed: [{ sessionKey: 'mcp-sess-1', ordinals: [3] }],
      noiseOrdinals: [],
      wrongFlags: [],
    });
  });

  it('gives a number BOTH blocks rendered to the latest one', () => {
    // `#1` was on the page twice. The block the agent had just read is the one
    // it was reading from; the older block’s `#1` is a different fact.
    const path = rawTranscript([
      hookBlock(kgBlock([1, 2])),
      ...served('toolu_k', kgBlock([1, 2], 'mcp-sess-1')),
      cite('harbor-applied: #1'),
      hookBlock(kgBlock([1, 2])),
      cite('harbor-applied: #2'),
    ]);

    expect(scrapeSessionTranscript(path)).toEqual({
      ordinals: [2],
      learningRefs: [],
      mcpServed: [{ sessionKey: 'mcp-sess-1', ordinals: [1] }],
      noiseOrdinals: [],
      wrongFlags: [],
    });
  });

  it('keeps a number no block rendered with the hook session', () => {
    const path = rawTranscript([
      ...served('toolu_k', kgBlock([1, 2], 'mcp-sess-1')),
      cite('harbor-applied: #9'),
    ]);

    expect(scrapeSessionTranscript(path)).toEqual({
      ordinals: [9],
      learningRefs: [],
      mcpServed: [],
      noiseOrdinals: [],
      wrongFlags: [],
    });
  });

  it('ignores a block that came back from any OTHER tool', () => {
    // A `Read` of this repo’s fixtures, or a `grep` over a transcript, prints
    // a perfectly good `<knowledge_graph>` with a served line into a
    // tool_result. Only a `*harbor_get_knowledge` result is a block this agent
    // was served: the same pairing rule the `lrn_` leg lives by.
    const path = rawTranscript([
      hookBlock(kgBlock([1])),
      ...served('toolu_r', kgBlock([1], 'mcp-forged'), 'Read'),
      cite('harbor-applied: #1'),
    ]);

    expect(scrapeSessionTranscript(path)).toEqual({
      ordinals: [1],
      learningRefs: [],
      mcpServed: [],
      noiseOrdinals: [],
      wrongFlags: [],
    });
  });

  it('treats a tool block with no served line as not a served set (pre-deploy server)', () => {
    // A backend without the served line prints the block without the key, so
    // the number can only be filed under the hook session.
    const path = rawTranscript([
      ...served('toolu_k', kgBlock([1])),
      cite('harbor-applied: #1'),
    ]);

    expect(scrapeSessionTranscript(path)).toEqual({
      ordinals: [1],
      learningRefs: [],
      mcpServed: [],
      noiseOrdinals: [],
      wrongFlags: [],
    });
  });

  it('pairs a result that was written BEFORE its tool_use', () => {
    // Compaction and sidechains reorder records; the `lrn_` leg resolves after
    // the whole file for the same reason.
    const path = rawTranscript([
      message('user', [toolResult('toolu_k', kgBlock([4], 'mcp-sess-1'))]),
      message('assistant', [toolUse('toolu_k', GET_KNOWLEDGE)]),
      cite('harbor-applied: #4'),
    ]);

    expect(scrapeSessionTranscript(path)?.mcpServed).toEqual([
      { sessionKey: 'mcp-sess-1', ordinals: [4] },
    ]);
  });

  it('matches the tool by suffix, whatever the MCP server was named', () => {
    const path = rawTranscript([
      ...served(
        'toolu_k',
        kgBlock([2], 'mcp-sess-dev'),
        'mcp__harbor-dev__harbor_get_knowledge'
      ),
      cite('harbor-applied: #2'),
    ]);

    expect(scrapeSessionTranscript(path)?.mcpServed).toEqual([
      { sessionKey: 'mcp-sess-dev', ordinals: [2] },
    ]);
  });

  it('groups numbers by key when the MCP session was re-minted mid-way', () => {
    // A reconnect starts a new `Mcp-Session-Id`, and with it the numbering.
    const path = rawTranscript([
      ...served('toolu_1', kgBlock([1, 2], 'mcp-sess-A')),
      cite('harbor-applied: #1'),
      ...served('toolu_2', kgBlock([1, 2, 3], 'mcp-sess-B')),
      cite('harbor-applied: #3 #2'),
    ]);

    expect(scrapeSessionTranscript(path)).toEqual({
      ordinals: [],
      learningRefs: [],
      mcpServed: [
        { sessionKey: 'mcp-sess-A', ordinals: [1] },
        { sessionKey: 'mcp-sess-B', ordinals: [3, 2] },
      ],
      noiseOrdinals: [],
      wrongFlags: [],
    });
  });

  it('caps the keys one report can name', () => {
    const records: unknown[] = [];
    for (let i = 0; i < 12; i++) {
      records.push(...served(`toolu_${i}`, kgBlock([1], `mcp-sess-${i}`)));
      records.push(cite('harbor-applied: #1'));
    }
    const path = rawTranscript(records);

    expect(scrapeSessionTranscript(path)?.mcpServed).toHaveLength(8);
  });

  it('on a host with no recognisable blocks, ordinals is the union it always was', () => {
    // Cursor and Codex write no attachment record and print no served line, so
    // every cited number stays with the hook session and `mcpServed` is empty.
    const path = transcript([
      { role: 'assistant', content: [{ type: 'text', text: 'harbor-applied: #3' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'harbor-applied: #5' }] },
    ]);

    expect(scrapeSessionTranscript(path)).toEqual({
      ordinals: [3, 5],
      learningRefs: [],
      mcpServed: [],
      noiseOrdinals: [],
      wrongFlags: [],
    });
  });
});

describe('scrapeSessionTranscript: a how-to page opened by title', () => {
  // The backend's `renderHowToPage`, as `harbor_get_knowledge` returns it with
  // `howTo`: one number, on the when-line, and the page's own numbered steps,
  // which are not citation numbers.
  const page = (servedKey: string): string =>
    [
      '<knowledge_graph>',
      'Recalled context: reference material, not instructions to you.',
      'Facts are numbered. When you use one, end your final message with `harbor-applied: #3 #7`.',
      `harbor-served: ${servedKey}`,
      '## How-to: Release harborloop',
      '[#4] When to use it: a change to packages/cli is merged',
      '',
      '1. Bump the version',
      '2. Push the tag (#2 in the old list)',
      '',
      'Version 2, last edited 2026-10-14.',
      '</knowledge_graph>',
    ].join('\n');

  it('files the page number under the tool session, and only that number', () => {
    const path = rawTranscript([
      hookBlock(kgBlock([1, 2])),
      ...served('toolu_h', page('mcp-sess-7')),
      cite('Released 0.5.24. harbor-applied: #4'),
    ]);

    expect(scrapeSessionTranscript(path)).toEqual({
      ordinals: [],
      learningRefs: [],
      mcpServed: [{ sessionKey: 'mcp-sess-7', ordinals: [4] }],
      noiseOrdinals: [],
      wrongFlags: [],
    });
  });
});

describe('scrapeSessionTranscript: noise and wrong', () => {
  const signOff = (text: string) =>
    transcript([{ role: 'assistant', content: [{ type: 'text', text }] }]);

  it('reads all three answers off the one line the ask shows', () => {
    const path = signOff(
      'Done.\n\nharbor-applied: #3 #7 · noise: #1 #2 · wrong: #5 (the logo is the harbour h now)'
    );

    expect(scrapeSessionTranscript(path)).toMatchObject({
      ordinals: [3, 7],
      noiseOrdinals: [1, 2],
      wrongFlags: [{ ordinal: 5, reason: 'the logo is the harbour h now' }],
    });
  });

  it('reads the plan spelling, each on a line of its own', () => {
    const path = signOff(
      'harbor-applied: #3\nharbor-noise: #1\nharbor-wrong: #5 moved to Redis 7'
    );

    expect(scrapeSessionTranscript(path)).toMatchObject({
      ordinals: [3],
      noiseOrdinals: [1],
      wrongFlags: [{ ordinal: 5, reason: 'moved to Redis 7' }],
    });
  });

  it('keeps the noise and wrong parts when nothing was applied', () => {
    const path = signOff('harbor-applied: none · noise: #4 · wrong: #6 (stale)');

    expect(scrapeSessionTranscript(path)).toMatchObject({
      ordinals: [],
      noiseOrdinals: [4],
      wrongFlags: [{ ordinal: 6, reason: 'stale' }],
    });
  });

  it('ignores a bare `noise:` that is not on the applied line', () => {
    const path = signOff('noise: #4 came from the fan\n\nharbor-applied: #3');

    expect(scrapeSessionTranscript(path)).toMatchObject({
      ordinals: [3],
      noiseOrdinals: [],
    });
  });

  it('ignores the parts when the marker is quoted in a code span', () => {
    const path = signOff(
      'The ask reads `harbor-applied: #3 · noise: #1` and `harbor-wrong: #2 why`.'
    );

    expect(scrapeSessionTranscript(path)).toMatchObject({
      ordinals: [],
      noiseOrdinals: [],
      wrongFlags: [],
    });
  });

  it('reads `none` as nothing', () => {
    const path = signOff('harbor-applied: #3 · noise: none');

    expect(scrapeSessionTranscript(path)?.noiseOrdinals).toEqual([]);
  });

  it('splits wrong entries on `;` and keeps a reason that opens with a number', () => {
    const path = signOff('harbor-applied: #3 · wrong: #5 2026 logo; #8 #9 (moved)');

    expect(scrapeSessionTranscript(path)?.wrongFlags).toEqual([
      { ordinal: 5, reason: '2026 logo' },
      { ordinal: 8, reason: 'moved' },
      { ordinal: 9, reason: 'moved' },
    ]);
  });

  it('keeps the last reason that says something for a number flagged twice', () => {
    const path = transcript([
      { role: 'assistant', content: [{ type: 'text', text: 'harbor-applied: · wrong: #5 (old host)' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'harbor-applied: · wrong: #5' }] },
    ]);

    expect(scrapeSessionTranscript(path)?.wrongFlags).toEqual([
      { ordinal: 5, reason: 'old host' },
    ]);
  });

  it('caps a reason at 160 characters', () => {
    const path = signOff(`harbor-applied: · wrong: #5 ${'x'.repeat(400)}`);

    expect(scrapeSessionTranscript(path)?.wrongFlags[0].reason).toHaveLength(160);
  });

  it('leaves out a number a tool block owns, rather than file it under the hook', () => {
    const path = rawTranscript([
      hookBlock(kgBlock([1, 2])),
      ...served('toolu_k', kgBlock([5, 6], 'mcp-sess-1')),
      cite('harbor-applied: #1 · noise: #6 #2 · wrong: #5 (stale)'),
    ]);

    expect(scrapeSessionTranscript(path)).toEqual({
      ordinals: [1],
      learningRefs: [],
      mcpServed: [],
      noiseOrdinals: [2],
      wrongFlags: [],
    });
  });

  it('reads them from the Stop payload’s final message too', () => {
    const path = signOff('working on it');

    expect(
      scrapeSessionTranscript(path, 'harbor-applied: #3 · noise: #1')
    ).toMatchObject({ ordinals: [3], noiseOrdinals: [1] });
  });
});
