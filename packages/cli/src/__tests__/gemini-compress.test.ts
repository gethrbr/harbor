/**
 * Gemini CLI fires `PreCompress` before every automatic compression CHECK, on every turn,
 * and most checks end in no compression. Seen with the real binary (0.72.1) in the
 * real-agent proof: the latch re-served Harbor's whole bundle on every prompt and told the
 * agent its context was compacted when it was not. `geminiWillCompress` answers the
 * check the way Gemini does, from the last answer's prompt size in its chat file.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error - untyped `.mjs`, deliberate: this exercises the FILE the agent executes.
import { geminiWillCompress } from '../../hooks/_host.mjs';

type WillCompress = (input: unknown, cwd: string, dir: string) => boolean;
const willCompress = geminiWillCompress as WillCompress;

let root = '';
let dir = '';
let repo = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gemini-compress-'));
  dir = join(root, '.gemini');
  repo = join(root, 'repo');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(repo, '.gemini'), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A chat file as Gemini 0.72 writes it, the last answer's prompt `tokens` long. */
function chat(tokens: number, model = 'gemini-3.8-flash'): string {
  const file = join(root, 'session.jsonl');
  writeFileSync(
    file,
    [
      JSON.stringify({ sessionId: 's1', startTime: '2026-12-08T13:24:47.471Z', kind: 'main' }),
      JSON.stringify({ id: 'u1', type: 'user', content: [{ text: 'hi' }] }),
      JSON.stringify({ id: 'g1', type: 'gemini', content: 'ok', tokens: { input: 10, output: 1, total: 11 }, model }),
      JSON.stringify({ id: 'g2', type: 'gemini', content: 'ok', tokens: { input: tokens, output: 1, total: tokens + 1 }, model }),
      JSON.stringify({ $set: { lastUpdated: '2026-12-08T13:24:47.850Z' } }),
      '',
    ].join('\n')
  );
  return file;
}

describe("Gemini CLI's PreCompress", () => {
  it('is only a check under the default line (half of a 1M window)', () => {
    expect(willCompress({ trigger: 'auto', transcript_path: chat(100) }, repo, dir)).toBe(false);
    expect(willCompress({ trigger: 'auto', transcript_path: chat(524_287) }, repo, dir)).toBe(false);
  });

  it('is a compression at or over the line', () => {
    expect(willCompress({ trigger: 'auto', transcript_path: chat(524_288) }, repo, dir)).toBe(true);
  });

  it('reads the line from the repo settings first, then the person', () => {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ model: { compressionThreshold: 0.9 } }));
    expect(willCompress({ trigger: 'auto', transcript_path: chat(600_000) }, repo, dir)).toBe(false);
    writeFileSync(join(repo, '.gemini', 'settings.json'), JSON.stringify({ model: { compressionThreshold: 0.0001 } }));
    expect(willCompress({ trigger: 'auto', transcript_path: chat(200) }, repo, dir)).toBe(true);
  });

  it("uses Gemma's smaller window for a Gemma model", () => {
    expect(willCompress({ trigger: 'auto', transcript_path: chat(130_000, 'gemma-4-31b-it') }, repo, dir)).toBe(true);
    expect(willCompress({ trigger: 'auto', transcript_path: chat(130_000) }, repo, dir)).toBe(false);
  });

  it("sizes a session's first check, before any answer, by the chat file", () => {
    // Seen in the proof: every one-prompt session latched on its first check, which has no
    // recorded count yet, so a later resume was told its context was compacted.
    const file = join(root, 'first.jsonl');
    writeFileSync(file, `${JSON.stringify({ id: 'u1', type: 'user', content: [{ text: 'hi' }] })}\n`);
    expect(willCompress({ trigger: 'auto', transcript_path: file }, repo, dir)).toBe(false);
    writeFileSync(join(repo, '.gemini', 'settings.json'), JSON.stringify({ model: { compressionThreshold: 0.00001 } }));
    expect(willCompress({ trigger: 'auto', transcript_path: file }, repo, dir)).toBe(true);
  });

  it('always counts a manual /compress', () => {
    expect(willCompress({ trigger: 'manual', transcript_path: chat(5) }, repo, dir)).toBe(true);
  });

  it('counts when the chat file cannot be read: a bundle served twice beats one lost', () => {
    expect(willCompress({ trigger: 'auto', transcript_path: join(root, 'missing.jsonl') }, repo, dir)).toBe(true);
    expect(willCompress({ trigger: 'auto' }, repo, dir)).toBe(true);
  });
});
