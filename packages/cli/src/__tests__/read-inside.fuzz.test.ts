// Property tests for the folder check the knowledge scanner and the MCP inventory use
// before reading a file from a repo someone else may control. `isInside` decides whether a
// path stays in its root, so a `..` must never get a path out and a sibling folder whose
// name starts with the root's name must never count as inside. `textOf` decides whether
// bytes are text, so it must take any bytes without throwing.

import { join, resolve } from 'node:path';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { isInside, textOf } from '../read-inside.js';

const ROOT = '/base/root';

/** Path steps that never name the root's own folder, so a path that leaves cannot come back. */
const step: fc.Arbitrary<string> = fc.constantFrom('a', 'b', 'sub', '..', '.', '', 'r..', '..x', '...');

/** Where a list of steps ends, counted in folders below the root; it left when it ever went above. */
function stays(steps: readonly string[]): boolean {
  let depth = 0;
  for (const part of steps) {
    if (part === '..') depth -= 1;
    else if (part !== '.' && part !== '') depth += 1;
    if (depth < 0) return false;
  }
  return true;
}

describe('isInside: a path in its root', () => {
  it('a path built from the root is inside exactly when no `..` takes it above the root', () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 8 }), (steps) => {
        expect(isInside(join(ROOT, ...steps), ROOT)).toBe(stays(steps));
      }),
      { numRuns: 300 }
    );
  });

  it('a sibling whose name starts with the root name is outside', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9._-]{1,8}$/), fc.array(step, { maxLength: 3 }), (suffix, steps) => {
        fc.pre(suffix !== '.' && suffix !== '..');
        const sibling = join(`${ROOT}${suffix}`, ...steps.filter((part) => part !== '..'));
        expect(isInside(sibling, ROOT)).toBe(false);
      })
    );
  });

  it('agrees with a plain resolve for any text', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 30 }), (text) => {
        const path = resolve(ROOT, text);
        const expected = path === ROOT || path.startsWith(`${ROOT}/`);
        expect(isInside(path, ROOT)).toBe(expected);
      }),
      { numRuns: 300 }
    );
  });
});

describe('textOf: bytes as text', () => {
  it('never throws; text with no NUL comes back as itself', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), (bytes) => {
        const text = textOf(Buffer.from(bytes));
        if (text !== null) expect(Buffer.from(text, 'utf8').equals(Buffer.from(bytes))).toBe(true);
      })
    );
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme', maxLength: 30 }), (text) => {
        fc.pre(!text.includes('\0'));
        expect(textOf(Buffer.from(text, 'utf8'))).toBe(text);
      })
    );
  });

  it('turns down any bytes holding a NUL', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 32 }), fc.uint8Array({ maxLength: 32 }), (before, after) => {
        expect(textOf(Buffer.concat([Buffer.from(before), Buffer.from([0]), Buffer.from(after)]))).toBeNull();
      })
    );
  });
});
