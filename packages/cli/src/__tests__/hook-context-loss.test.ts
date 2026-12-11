// Whether a session's context was truncated since the last prompt (`hooks/_context-loss.mjs`),
// read off the transcript the host writes. Imported in process from the hook source.

import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { mergeToolServedKeys, scanForContextTruncation } from '../hooks/_context-loss.mjs';

let dir: string;
let transcript: string;

const line = (row: unknown): string => `${JSON.stringify(row)}\n`;

const compaction = (timestamp: string): string =>
  line({ type: 'user', isCompactSummary: true, timestamp, message: { role: 'user', content: 'summary' } });

const knowledgeCall = (id: string): string =>
  line({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'mcp__harbor__harbor_get_knowledge', input: {} }] },
  });

const knowledgeAnswer = (id: string, key: string): string =>
  line({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: `<knowledge_graph>\nharbor-served: ${key}` }] }],
    },
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harbor-context-loss-'));
  transcript = join(dir, 'session.jsonl');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('scanForContextTruncation', () => {
  it('reads no information from a missing or unnamed transcript, keeping the offset', () => {
    expect(scanForContextTruncation('', 10)).toEqual({ truncated: false, offset: 10, servedKeys: [] });
    expect(scanForContextTruncation(42, 5)).toEqual({ truncated: false, offset: 5, servedKeys: [] });
    expect(scanForContextTruncation(join(dir, 'missing.jsonl'), 7)).toEqual({ truncated: false, offset: 7, servedKeys: [] });
    expect(scanForContextTruncation(join(dir, 'missing.jsonl'), -1)).toEqual({ truncated: false, offset: 0, servedKeys: [] });
  });

  it('finds no truncation in an ordinary transcript and moves the offset to its end', () => {
    const text = line({ type: 'user', message: { role: 'user', content: 'hi' } });
    writeFileSync(transcript, text);
    expect(scanForContextTruncation(transcript)).toEqual({ truncated: false, offset: text.length, servedKeys: [] });
  });

  it('reports a compaction with its time', () => {
    writeFileSync(transcript, compaction('2026-12-01T10:00:00.000Z'));
    const scan = scanForContextTruncation(transcript, 0);
    expect(scan.truncated).toBe(true);
    expect(scan.compactedAt).toBe('2026-12-01T10:00:00.000Z');
  });

  it('takes the newest of several compactions, either probe counting', () => {
    writeFileSync(
      transcript,
      compaction('2026-12-01T10:00:00.000Z') +
        line({ type: 'system', compactMetadata: { trigger: 'auto' }, timestamp: '2026-12-02T10:00:00.000Z' }) +
        compaction('2026-11-30T10:00:00.000Z'),
    );
    expect(scanForContextTruncation(transcript).compactedAt).toBe('2026-12-02T10:00:00.000Z');
  });

  it('reads a compaction whose time cannot be read as new (null)', () => {
    writeFileSync(transcript, line({ isCompactSummary: true, timestamp: 'not a date' }));
    expect(scanForContextTruncation(transcript)).toMatchObject({ truncated: true, compactedAt: null });
    writeFileSync(transcript, '{"isCompactSummary": true, "cut off\n');
    expect(scanForContextTruncation(transcript)).toMatchObject({ truncated: true, compactedAt: null });
  });

  it('reads only the bytes appended since the last offset', () => {
    writeFileSync(transcript, compaction('2026-12-01T10:00:00.000Z'));
    const first = scanForContextTruncation(transcript, 0);
    expect(first.truncated).toBe(true);
    expect(scanForContextTruncation(transcript, first.offset)).toEqual({ truncated: false, offset: first.offset, servedKeys: [] });
    appendFileSync(transcript, line({ type: 'user', message: { role: 'user', content: 'next' } }));
    expect(scanForContextTruncation(transcript, first.offset).truncated).toBe(false);
  });

  it('looks back over the whole file when the transcript shrank under the offset', () => {
    writeFileSync(transcript, compaction('2026-12-01T10:00:00.000Z'));
    expect(scanForContextTruncation(transcript, 10_000).truncated).toBe(true);
  });

  it("collects the keys of this session's own knowledge answers, paired by tool_use_id", () => {
    writeFileSync(
      transcript,
      knowledgeCall('t1') +
        knowledgeAnswer('t1', 'key-one') +
        knowledgeAnswer('t-other', 'not-ours') +
        knowledgeCall('t2') +
        knowledgeAnswer('t2', 'key-two') +
        knowledgeAnswer('t2', 'key-two') +
        '{"broken <knowledge_graph>\n',
    );
    expect(scanForContextTruncation(transcript).servedKeys).toEqual(['key-one', 'key-two']);
  });

  it('carries served keys beside a truncation', () => {
    writeFileSync(transcript, knowledgeCall('a') + knowledgeAnswer('a', 'k1') + compaction('2026-12-01T10:00:00.000Z'));
    expect(scanForContextTruncation(transcript)).toEqual({
      truncated: true,
      offset: expect.any(Number) as number,
      compactedAt: '2026-12-01T10:00:00.000Z',
      servedKeys: ['k1'],
    });
  });
});

describe('mergeToolServedKeys', () => {
  it('adds new keys last and moves a repeated one to the end', () => {
    expect(mergeToolServedKeys(['a', 'b'], ['a', 'c'])).toEqual(['b', 'a', 'c']);
  });

  it('drops anything that is not a string and tolerates non-arrays', () => {
    expect(mergeToolServedKeys(['a', 3, null], [4, 'b'])).toEqual(['a', 'b']);
    expect(mergeToolServedKeys(undefined, 'x')).toEqual([]);
  });

  it('keeps only the newest eight', () => {
    const known = ['1', '2', '3', '4', '5', '6', '7'];
    expect(mergeToolServedKeys(known, ['8', '9'])).toEqual(['2', '3', '4', '5', '6', '7', '8', '9']);
  });
});
