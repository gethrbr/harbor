import { mkdtempSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the
// point is to exercise the FILE the agent actually executes.
import { mergeToolServedKeys, scanForContextTruncation } from '../../hooks/_shared.mjs';

interface Scan {
  truncated: boolean;
  offset: number;
  compactedAt?: string | null;
  servedKeys: string[];
}
type Scanner = (path: string, offset?: number) => Scan;
const scan = scanForContextTruncation as Scanner;
const merge = mergeToolServedKeys as (known: unknown, found: unknown) => string[];

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'recall-trunc-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** An ordinary turn, in Claude Code's JSONL shape. */
const turn = (text: string): string =>
  JSON.stringify({ type: 'user', timestamp: '2026-08-20T14:00:00Z', message: { content: text } });

/** The record Claude Code writes when it compacts. */
const compactBoundary = (): string =>
  [
    JSON.stringify({
      type: 'user',
      isCompactSummary: true,
      timestamp: '2026-08-20T14:45:48Z',
      message: { content: 'This session is being continued…' },
    }),
    JSON.stringify({
      type: 'system',
      compactMetadata: { trigger: 'auto', preTokens: 232794, postTokens: 17100 },
    }),
  ].join('\n');

function write(lines: string[], name = 'session.jsonl'): string {
  const path = join(dir, name);
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8');
  return path;
}

describe('scanForContextTruncation', () => {
  it('finds a compaction boundary in bytes it has not seen', () => {
    const path = write([turn('hello'), compactBoundary(), turn('continue')]);
    expect(scan(path, 0).truncated).toBe(true);
  });

  it('reports nothing for an ordinary session', () => {
    const path = write([turn('hello'), turn('and then'), turn('continue')]);
    const result = scan(path, 0);
    expect(result.truncated).toBe(false);
    expect(result.offset).toBe(statSync(path).size);
  });

  it('does not re-report a boundary it has already scanned past', () => {
    const path = write([turn('hello'), compactBoundary(), turn('continue')]);
    const first = scan(path, 0);
    expect(first.truncated).toBe(true);

    // The next prompt resumes from where the last one stopped.
    expect(scan(path, first.offset).truncated).toBe(false);
  });

  it('finds a SECOND compaction after the first was handled', () => {
    const path = write([turn('hello'), compactBoundary(), turn('continue')]);
    const first = scan(path, 0);
    appendFileSync(path, `${turn('more work')}\n${compactBoundary()}\n`, 'utf8');
    expect(scan(path, first.offset).truncated).toBe(true);
  });

  it('reports nothing when no bytes were appended since the last look', () => {
    const path = write([turn('hello'), compactBoundary()]);
    const size = statSync(path).size;
    expect(scan(path, size)).toEqual({ truncated: false, offset: size, servedKeys: [] });
  });

  it('leaves the offset alone when the transcript cannot be read', () => {
    expect(scan(join(dir, 'nope.jsonl'), 4096)).toEqual({
      truncated: false,
      offset: 4096,
      servedKeys: [],
    });
    expect(scan('', 128)).toEqual({ truncated: false, offset: 128, servedKeys: [] });
  });

  it('recovers when the transcript shrank under it', () => {
    const path = write([turn('hello'), compactBoundary(), turn('continue')]);
    expect(scan(path, 10_000_000).truncated).toBe(true);
  });

  it('answers on a transcript far past any whole-file reader ceiling', () => {
    const path = join(dir, 'huge.jsonl');
    const filler = `${turn('x'.repeat(4096))}\n`;
    writeFileSync(path, '', 'utf8');
    // ~17 MB, past the whole-file ceiling this detector never had.
    for (let i = 0; i < 4200; i += 1) appendFileSync(path, filler, 'utf8');
    expect(statSync(path).size).toBeGreaterThan(16 * 1024 * 1024);

    const before = statSync(path).size;
    appendFileSync(path, `${compactBoundary()}\n`, 'utf8');
    expect(scan(path, before).truncated).toBe(true);
  });

  it('reports when the newest compaction record was made', () => {
    const path = write([
      turn('hello'),
      JSON.stringify({ type: 'system', compactMetadata: {}, timestamp: '2026-09-25T13:12:30.591Z' }),
      JSON.stringify({ type: 'user', isCompactSummary: true, timestamp: '2026-09-25T13:12:28.352Z' }),
    ]);
    expect(scan(path, 0)).toMatchObject({ truncated: true, compactedAt: '2026-09-25T13:12:30.591Z' });
  });

  it('reports no time when a compaction record cannot be read whole', () => {
    const path = write([turn('hello'), '{ "type": "system", "compactMetadata": {} ']);
    expect(scan(path, 0)).toMatchObject({ truncated: true, compactedAt: null });
  });

  /** Whitespace is the host's to choose; the probe must not depend on it. */
  it('matches a boundary however the host spaced its JSON', () => {
    const path = write([
      turn('hello'),
      '{ "type": "user", "isCompactSummary" : true, "message": {} }',
    ]);
    expect(scan(path, 0).truncated).toBe(true);
  });
});

/** A tool call and its answer, as Claude Code writes them. */
const toolCall = (id: string, name: string, answer: string): string[] => [
  JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] },
  }),
  JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: answer }] }],
    },
  }),
];
const served = (key: string): string =>
  `<knowledge_graph>\nRecalled context.\nharbor-served: ${key}\n- [#1][conv] Use pnpm.\n</knowledge_graph>`;

// The MCP transport files a get_knowledge serve under its
// own key, so the hook has to read the key off the answer to leave it out later.
describe("scanForContextTruncation: the session's own get_knowledge keys", () => {
  it('reads the served key off a get_knowledge answer, oldest first, once each', () => {
    const path = write([
      turn('hello'),
      ...toolCall('toolu_1', 'mcp__harbor__harbor_get_knowledge', served('mcp-key-1')),
      ...toolCall('toolu_2', 'mcp__harbor__harbor_get_knowledge', served('mcp-key-2')),
      ...toolCall('toolu_3', 'mcp__harbor__harbor_get_knowledge', served('mcp-key-1')),
    ]);
    expect(scan(path, 0).servedKeys).toEqual(['mcp-key-1', 'mcp-key-2']);
  });

  it('takes no key from a file the agent read that prints the line', () => {
    const path = write([turn('hello'), ...toolCall('toolu_1', 'Read', served('not-a-serve'))]);
    expect(scan(path, 0).servedKeys).toEqual([]);
  });

  it('reads only the bytes since the last prompt', () => {
    const path = write([
      turn('hello'),
      ...toolCall('toolu_1', 'mcp__harbor__harbor_get_knowledge', served('mcp-key-1')),
    ]);
    const before = statSync(path).size;
    appendFileSync(path, `${turn('and then')}\n`, 'utf8');
    expect(scan(path, before).servedKeys).toEqual([]);
  });

  it('keeps the newest eight keys, a repeat moved to the end', () => {
    const known = Array.from({ length: 8 }, (_, i) => `k${i}`);
    expect(merge(known, ['k0', 'k8'])).toEqual(['k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k0', 'k8']);
    expect(merge(undefined, ['a', 7, 'a'])).toEqual(['a']);
  });
});
