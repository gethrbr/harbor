// The dictation helper's `Take.joined` (native/dictation/HarborDictation.swift):
// how each new text from macOS's recognizer joins what was heard before. Built
// with swiftc from the helper's own source, so it runs only where Xcode is (the
// macOS CI job and a Mac with Xcode); elsewhere it is skipped.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SOURCE = fileURLToPath(new URL('../../native/dictation/HarborDictation.swift', import.meta.url));

const hasSwift = process.platform === 'darwin' && spawnSync('xcrun', ['--find', 'swiftc']).status === 0;

/** The `Take` class alone, without the recognizer types it holds. */
function takeClass(): string {
  const text = readFileSync(SOURCE, 'utf8');
  const start = text.indexOf('final class Take {');
  const end = text.indexOf('\n}\n', start);
  if (start < 0 || end < 0) throw new Error('Take is no longer in HarborDictation.swift');
  return text
    .slice(start, end + 2)
    .split('\n')
    .filter((line) => !/SFSpeech|var task|var deadline|lastLevelAt/.test(line))
    .join('\n');
}

/** Each case: the recognizer's texts in order, and what the box should hold after the last. */
const CASES: { name: string; updates: string[]; want: string }[] = [
  { name: 'a revision that grows replaces the stretch', updates: ['Hello', 'Hello wor', 'Hello world'], want: 'Hello world' },
  { name: 'a revision that fixes a word replaces it', updates: ['I want to go their', 'I want to go there'], want: 'I want to go there' },
  { name: 'a fresh stretch that opens differently follows the last', updates: ['So I think the app is good', 'Now'], want: 'So I think the app is good Now' },
  {
    name: 'a fresh stretch that opens like the last one keeps every sentence before it',
    updates: ['It looks good. It needs work on the list. It should be faster.', 'It', "It's not impressive"],
    want: "It looks good. It needs work on the list. It should be faster. It's not impressive",
  },
  { name: 'an empty text after a pause drops nothing', updates: ['We should ship it today', '', "It's not impressive"], want: "We should ship it today It's not impressive" },
  { name: 'a short first word can still be corrected', updates: ['Hi', 'Hey'], want: 'Hey' },
];

let work = '';
let results: string[] = [];

beforeAll(() => {
  if (!hasSwift) return;
  work = mkdtempSync(join(tmpdir(), 'harbor-take-'));
  const calls = CASES.map(
    (each) =>
      `do { let take = Take(); var out = ""; for u in ${JSON.stringify(each.updates)} { out = take.joined(u) }; print(out) }`,
  ).join('\n');
  writeFileSync(join(work, 'take.swift'), `import Foundation\n${takeClass()}\n`);
  writeFileSync(join(work, 'main.swift'), `${calls}\n`);
  execFileSync('xcrun', ['swiftc', join(work, 'take.swift'), join(work, 'main.swift'), '-o', join(work, 'take')]);
  results = execFileSync(join(work, 'take'), { encoding: 'utf8' }).trimEnd().split('\n');
}, 180_000);

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

describe.skipIf(!hasSwift)('dictation keeps everything said across the recognizer starting over', () => {
  CASES.forEach((each, index) => {
    it(each.name, () => {
      expect(results[index]).toBe(each.want);
    });
  });
});
