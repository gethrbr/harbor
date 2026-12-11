// Reading a session for the server (`hooks/_session-read.mjs`): secrets redacted before
// anything leaves, the turn before a prompt, the last reply, the person's picks, and the
// end-of-session scrape of citations and learning refs.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  isSecretFile,
  readLastReply,
  readPickedTurn,
  readPreviousTurn,
  redactSecrets,
  scrapeSessionTranscript,
  turnWords,
} from '../hooks/_session-read.mjs';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harbor-read-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function transcript(records: unknown[]): string {
  const path = join(dir, `t-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(path, records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n'));
  return path;
}

const user = (content: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'user',
  message: { role: 'user', content },
  ...extra,
});
const assistant = (content: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'assistant',
  message: { role: 'assistant', content },
  ...extra,
});

const AWS_KEY = 'AKIAABCDEFGHIJKLMNOP';
const GH_TOKEN = `ghp_${'a'.repeat(36)}`;

describe('redactSecrets', () => {
  it('replaces every known credential and keeps the words around it', () => {
    expect(redactSecrets(`key ${AWS_KEY} and ${GH_TOKEN} done`)).toBe('key [REDACTED] and [REDACTED] done');
    expect(redactSecrets('postgres://app:hunter2@db.internal:5432/x')).toBe('postgres://app:[REDACTED]@db.internal:5432/x');
    expect(redactSecrets('password = "abcdefghijklmnopqrst"')).toBe('[REDACTED]');
  });

  it('runs twice the same way, its global patterns reset each time', () => {
    expect(redactSecrets(GH_TOKEN)).toBe('[REDACTED]');
    expect(redactSecrets(GH_TOKEN)).toBe('[REDACTED]');
  });

  it('leaves plain text, empty text and non-strings alone', () => {
    expect(redactSecrets('nothing to see')).toBe('nothing to see');
    expect(redactSecrets('')).toBe('');
    expect(redactSecrets(undefined)).toBeUndefined();
  });
});

describe('isSecretFile', () => {
  it.each(['/r/.env', '/r/.env.local', 'C:\\r\\server.pem', 'id_ed25519.pub', '/r/aws-credentials.json', '.npmrc', '.netrc', 'x.key'])(
    '%s is a secret file',
    (path) => {
      expect(isSecretFile(path)).toBe(true);
    },
  );

  it.each(['/r/src/env.ts', '/r/README.md', 'keys.ts'])('%s is not', (path) => {
    expect(isSecretFile(path)).toBe(false);
  });
});

describe('readPreviousTurn', () => {
  it('renders the previous message and the start of the last reply, skipping the current prompt', () => {
    const path = transcript([
      '{"cut in half',
      user('why is the build red'),
      assistant([{ type: 'tool_use', id: 't', name: 'Bash', input: {} }]),
      user([{ type: 'tool_result', tool_use_id: 't', content: 'x' }]),
      assistant([{ type: 'text', text: 'Narration.' }]),
      assistant([{ type: 'text', text: `The test   uses ${AWS_KEY}.` }]),
      assistant('side', { isSidechain: true }),
      user('so how do we fix it'),
    ]);
    expect(readPreviousTurn(path, 'so how do  we fix it')).toBe(`User: why is the build red\nAssistant: The test uses [REDACTED].`);
  });

  it('skips host lines, meta records and compaction summaries', () => {
    const path = transcript([
      user('the real question'),
      user('summary', { isCompactSummary: true }),
      user('meta', { isMeta: true }),
      user('<command-name>/x</command-name>'),
      user('[Request interrupted by user]'),
      user('Another Claude session sent a message: hi'),
      { payload: { type: 'other' } },
    ]);
    expect(readPreviousTurn(path, 'now')).toBe('User: the real question');
  });

  it("reads Codex's input_text and gives just the reply when no message is found", () => {
    const codex = transcript([{ payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'codex said' }] } }]);
    expect(readPreviousTurn(codex, 'now')).toBe('User: codex said');
    expect(readPreviousTurn(transcript([assistant('only a reply')]), '')).toBe('Assistant: only a reply');
  });

  it('cuts the message and the reply to their limits', () => {
    const path = transcript([user('m'.repeat(1000)), assistant('r'.repeat(1000))]);
    const [said, reply] = readPreviousTurn(path, 'now').split('\n');
    expect(said).toBe(`User: ${'m'.repeat(400)}`);
    expect(reply).toBe(`Assistant: ${'r'.repeat(700)}`);
  });

  it('is empty for no file, an empty file or no path', () => {
    expect(readPreviousTurn(join(dir, 'missing'), 'x')).toBe('');
    expect(readPreviousTurn(transcript([]), 'x')).toBe('');
    expect(readPreviousTurn('', 'x')).toBe('');
    expect(readPreviousTurn(42, undefined)).toBe('');
  });
});

describe('readLastReply', () => {
  it('reads the last assistant text, skipping tool-only entries, keeping the tail', () => {
    const path = transcript([
      assistant('first answer'),
      assistant([{ type: 'text', text: `second ${GH_TOKEN} answer` }]),
      assistant([{ type: 'tool_use', id: 't', name: 'Bash', input: {} }]),
      assistant('ignored', { isSidechain: true }),
      assistant('ignored', { isCompactSummary: true }),
      'not json',
      user('a question'),
    ]);
    expect(readLastReply(path, 1000)).toBe('second [REDACTED] answer');
    expect(readLastReply(path, 6)).toBe('answer');
  });

  it('is empty when there is no reply or no file', () => {
    expect(readLastReply(transcript([user('x')]), 100)).toBe('');
    expect(readLastReply(join(dir, 'missing'), 100)).toBe('');
  });
});

describe('turnWords', () => {
  it('drops the two speaker labels at line starts only', () => {
    expect(turnWords('User: a\nAssistant: b User: c')).toBe('a\nb User: c');
  });
});

describe('readPickedTurn', () => {
  it("keeps the picks after the newest typed message, and the person's last two messages", () => {
    const path = transcript([
      user('oldest'),
      { ...user([{ type: 'tool_result', tool_use_id: 'old', content: 'x' }]), toolUseResult: { answers: { 'Old?': 'no' } } },
      user('first\nline two'),
      user('second'),
      { ...user([{ type: 'tool_result', tool_use_id: 'q', content: 'x' }]), toolUseResult: { answers: { 'Which DB?': 'Postgres', bad: 3 } } },
      user('ignored', { isMeta: true }),
      user('<task-notification>x</task-notification>'),
      'partial',
    ]);
    expect(readPickedTurn(path)).toEqual({
      typed: ['second', 'first\nline two'],
      answers: [{ question: 'Which DB?', answer: 'Postgres' }],
    });
  });

  it('reads nothing from a missing file', () => {
    expect(readPickedTurn(join(dir, 'missing'))).toEqual({ typed: [], answers: [] });
  });
});

describe('scrapeSessionTranscript', () => {
  const kg = (ordinals: number[], served = ''): string =>
    `<knowledge_graph>\n${ordinals.map((n) => `[#${n}] fact ${n}`).join('\n')}\n</knowledge_graph>${served}`;

  it('is null for no path, a missing file, or a file it does not understand', () => {
    expect(scrapeSessionTranscript('')).toBeNull();
    expect(scrapeSessionTranscript(join(dir, 'missing'))).toBeNull();
    expect(scrapeSessionTranscript(transcript([{ type: 'last-prompt' }, 'junk']))).toBeNull();
  });

  it('is an understood zero for a session that cited nothing', () => {
    expect(scrapeSessionTranscript(transcript([user('hi'), assistant('hello')]))).toEqual({
      ordinals: [],
      learningRefs: [],
      mcpServed: [],
      noiseOrdinals: [],
      wrongFlags: [],
    });
  });

  it("gives each cited number to the block that rendered it, the hook's or a tool's", () => {
    const path = transcript([
      { type: 'attachment', attachment: { type: 'hook_additional_context', content: [kg([1, 2, 3])] } },
      { type: 'attachment', attachment: { type: 'hook_additional_context', content: 'no fence' } },
      assistant([{ type: 'tool_use', id: 'k1', name: 'mcp__harbor__harbor_get_knowledge', input: {} }]),
      user([{ type: 'tool_result', tool_use_id: 'k1', content: [{ type: 'text', text: kg([1, 4], '\nharbor-served: key-a') }] }]),
      user([{ type: 'tool_result', tool_use_id: 'other', content: kg([2], '\nharbor-served: key-b') }]),
      assistant('Done. harbor-applied: #1 #3 · noise: #2 · wrong: #3 (out of date)'),
      assistant('`harbor-applied: #9` is how you cite'),
    ]);
    expect(scrapeSessionTranscript(path, 'harbor-applied: #4')).toEqual({
      ordinals: [3],
      learningRefs: [],
      mcpServed: [{ sessionKey: 'key-a', ordinals: [1, 4] }],
      noiseOrdinals: [2],
      wrongFlags: [{ ordinal: 3, reason: 'out of date' }],
    });
  });

  it('keeps the last reason a repeated wrong flag gave that says something', () => {
    const path = transcript([assistant('harbor-wrong: #5 (moved to CI)'), assistant('harbor-wrong: #5')]);
    expect(scrapeSessionTranscript(path)?.wrongFlags).toEqual([{ ordinal: 5, reason: 'moved to CI' }]);
  });

  it('takes learning refs only from record_learning results, in either order', () => {
    const path = transcript([
      user([{ type: 'tool_result', tool_use_id: 'r1', content: 'Recorded lrn_abc123' }]),
      assistant([{ type: 'tool_use', id: 'r1', name: 'mcp__harbor__harbor_record_learning', input: {} }]),
      assistant([{ type: 'tool_use', id: 'l1', name: 'mcp__harbor__harbor_list_learnings', input: {} }]),
      user([{ type: 'tool_result', tool_use_id: 'l1', content: 'lrn_other' }]),
      user([{ type: 'tool_result', tool_use_id: 'r2', content: '' }]),
      { payload: { type: 'mcp_tool_call_end', invocation: { tool: 'harbor_record_learning' }, result: { Ok: { content: [{ text: 'Saved lrn_codex1' }] } } } },
      { payload: { type: 'mcp_tool_call_end', invocation: { tool: 'harbor_get_knowledge' }, result: { Ok: {} } } },
    ]);
    expect(scrapeSessionTranscript(path)?.learningRefs.sort()).toEqual(['lrn_abc123', 'lrn_codex1']);
  });
});
