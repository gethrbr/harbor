import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const HOME = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-toolctx-'));
  process.env.HARBOR_HOME = dir;
  return dir;
});

// The hooks are plain untyped `.mjs` files, imported so the test runs the file
// the agent executes. Keep each import on one line: `@ts-expect-error` covers
// only the next line, and a multi-line import reports its error further down.

// @ts-expect-error: untyped `.mjs`.
import { TOOL_MISS_BACKOFF, TOOL_MISS_PAUSE, claimFiredKey, noteToolLookup, toolLookupPaused } from '../../hooks/_shared.mjs';
// @ts-expect-error: untyped `.mjs`.
import { MIN_CHANGE_OVERLAP, basenameTokens, changeTokens, pathTokens } from '../../hooks/_recall.mjs';

/**
 * The hook's `worthInjecting`, restated here so the RULE is under test rather
 * than one implementation of it. Keep the two in step: this is the whole filter.
 */
function namesTheFile(block: string, filePath: string): boolean {
  const tokens = basenameTokens(filePath) as string[];
  if (tokens.length === 0) return false;
  const haystack = block.toLowerCase();
  return tokens.some((token) => haystack.includes(token));
}

function worthInjecting(block: string, filePath: string, change: string): boolean {
  const changeWords = changeTokens(change) as Set<string>;
  if (changeWords.size < MIN_CHANGE_OVERLAP) return namesTheFile(block, filePath);
  let overlap = 0;
  for (const word of changeTokens(block) as Set<string>) {
    if (changeWords.has(word) && ++overlap >= MIN_CHANGE_OVERLAP) return true;
  }
  return false;
}

beforeEach(() => {
  rmSync(HOME, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(HOME, { recursive: true, force: true });
  delete process.env.HARBOR_HOME;
});

describe('pathTokens (the ranking query)', () => {
  it('strips path scaffolding that says nothing about the subject', () => {
    expect(pathTokens('packages/backend/src/utils/index.ts')).toEqual([
      'backend',
    ]);
  });

  it('keeps the distinctive parts of a real path', () => {
    const tokens = pathTokens('packages/backend/prisma/schema.prisma');
    expect(tokens).toContain('prisma');
    expect(tokens).toContain('schema');
    expect(tokens).not.toContain('packages');
  });

  it('dedupes a repeated word', () => {
    expect(pathTokens('prisma/prisma/prisma.prisma')).toEqual(['prisma']);
  });
});

describe('basenameTokens (the precision filter key)', () => {
  it('reads the BASENAME ONLY, never the directories', () => {
    expect(basenameTokens('packages/backend/src/services/retention.tsx')).toEqual([
      'retention',
    ]);
  });

  it('returns nothing for an all-scaffolding basename', () => {
    expect(basenameTokens('packages/backend/package.json')).toEqual([]);
    expect(basenameTokens('packages/backend/src/index.ts')).toEqual([]);
  });

  it('drops digit-only parts so a timestamp cannot match', () => {
    // A migration folder is `20260806120000_backfill_skill_scope_arrays`; a bare
    // number would match any atom that happens to quote any other number.
    const tokens = basenameTokens('prisma/migrations/20260806120000_x/migration.sql');
    expect(tokens).toEqual(['migration']);
  });

  it('drops the extension: a file-type marker is not a subject', () => {
    // `sql` is 3 chars and was not in the stopword list, so it survived and
    // would have matched any atom mentioning SQL, for every migration in the
    // repo. Stripping the extension kills that class rather than one person.
    expect(basenameTokens('x/migration.sql')).not.toContain('sql');
    expect(basenameTokens('x/query.graphql')).not.toContain('graphql');
  });

  it('splits a dotted or hyphenated basename into its parts', () => {
    expect(basenameTokens('a/b/context-session.controller.ts')).toEqual([
      'context',
      'session',
      'controller',
    ]);
  });
});

describe('namesTheFile (the FALLBACK, for a change too small to overlap)', () => {
  const PRISMA_RULE =
    'On a long-lived branch, never run `prisma migrate dev`: the auto-diff between ' +
    'schema.prisma and the DB is every change on the branch (~1000 lines dropping ' +
    'old tables and their FKs). Hand-author ' +
    'the migration for the one thing you changed instead.';

  it('keeps a block that names the file being edited', () => {
    expect(namesTheFile(PRISMA_RULE, 'packages/backend/prisma/schema.prisma')).toBe(
      true
    );
  });

  it('keeps it for a sibling the rule is genuinely about', () => {
    expect(
      namesTheFile(PRISMA_RULE, 'prisma/migrations/20260101000000_x/migration.sql')
    ).toBe(true);
  });

  it('REFUSES a same-area block that is not about this file', () => {
    // An area match alone is noise: a string helper must not pull an IPC rule.
    const ipcAtom =
      'Renderer→backend BINARY payloads need no new IPC channel: ' +
      '`AUTH_API_POST` validates only that the body round-trips JSON.';
    expect(namesTheFile(ipcAtom, 'packages/backend/src/utils/string-case.ts')).toBe(
      false
    );
  });

  it('REFUSES everything for a file with no distinctive name', () => {
    const backendAtom =
      'Before treating any backend surface in this repo as live, grep for a CLIENT.';
    expect(namesTheFile(backendAtom, 'packages/backend/package.json')).toBe(false);
  });
});

describe('claimFiredKey (the one surviving local gate, and it is not semantic)', () => {
  it('fires once per key per session, then refuses', () => {
    expect(claimFiredKey('sess-1', 'path:/a/b.ts')).toBe(true);
    // 18,379 Write/Edit calls touch 6,964 distinct files; re-asking on the
    // fourth edit of one file is pure waste.
    expect(claimFiredKey('sess-1', 'path:/a/b.ts')).toBe(false);
  });

  it('scopes the claim to its session', () => {
    expect(claimFiredKey('sess-1', 'path:/a/b.ts')).toBe(true);
    expect(claimFiredKey('sess-2', 'path:/a/b.ts')).toBe(true);
  });

  it('bounds the per-session file so a long session cannot grow it forever', () => {
    for (let i = 0; i < 205; i += 1) claimFiredKey('sess-3', `path:/f${i}.ts`);
    expect(claimFiredKey('sess-3', 'path:/f0.ts')).toBe(true);
    expect(claimFiredKey('sess-3', 'path:/f204.ts')).toBe(false);
  });
});

describe('cold-start backoff (the design-partner case)', () => {
  /** What the hook does per new file: the pause check, then the claim. */
  const asks = (session: string, key: string): boolean =>
    !toolLookupPaused(session, key) && claimFiredKey(session, key);

  it('pauses after N consecutive empty lookups, skips the next new files, then asks again', () => {
    // A brand-new workspace has an empty graph. Without this the hook pays a
    // BLOCKING round-trip on every edit, all session, to be told nothing.
    for (let i = 0; i < TOOL_MISS_BACKOFF; i += 1) {
      expect(asks('sess-cold', `path:/boring${i}.ts`)).toBe(true);
      noteToolLookup('sess-cold', false);
    }
    for (let i = 0; i < TOOL_MISS_PAUSE; i += 1) {
      expect(asks('sess-cold', `path:/skipped${i}.ts`)).toBe(false);
    }
    expect(asks('sess-cold', 'path:/later.ts')).toBe(true);
  });

  it('a file skipped in a pause asks once the pause is over', () => {
    for (let i = 0; i < TOOL_MISS_BACKOFF; i += 1) noteToolLookup('sess-skip', false);
    expect(asks('sess-skip', 'read:/rules.ts')).toBe(false);
    for (let i = 1; i < TOOL_MISS_PAUSE; i += 1) asks('sess-skip', `path:/f${i}.ts`);
    expect(asks('sess-skip', 'read:/rules.ts')).toBe(true);
  });

  it('a re-edit of a file already asked about does not use up the pause', () => {
    expect(asks('sess-reedit', 'path:/a.ts')).toBe(true);
    for (let i = 0; i < TOOL_MISS_BACKOFF; i += 1) noteToolLookup('sess-reedit', false);
    for (let i = 0; i < 20; i += 1) expect(toolLookupPaused('sess-reedit', 'path:/a.ts')).toBe(false);
    for (let i = 0; i < TOOL_MISS_PAUSE; i += 1) {
      expect(asks('sess-reedit', `path:/new${i}.ts`)).toBe(false);
    }
    expect(asks('sess-reedit', 'path:/after.ts')).toBe(true);
  });

  it('does not pause while the graph is still answering', () => {
    for (let i = 0; i < TOOL_MISS_BACKOFF * 3; i += 1) {
      noteToolLookup('sess-warm', true);
    }
    expect(toolLookupPaused('sess-warm', 'path:/x.ts')).toBe(false);
  });

  it('never pauses once the graph has answered in this session', () => {
    noteToolLookup('sess-answered', true);
    for (let i = 0; i < TOOL_MISS_BACKOFF * 4; i += 1) noteToolLookup('sess-answered', false);
    expect(toolLookupPaused('sess-answered', 'path:/bound-rule.ts')).toBe(false);
  });

  it('resets on a single hit: a graph that answered once will answer again', () => {
    noteToolLookup('sess-mixed', false);
    noteToolLookup('sess-mixed', false);
    noteToolLookup('sess-mixed', true);
    noteToolLookup('sess-mixed', false);
    expect(toolLookupPaused('sess-mixed', 'path:/x.ts')).toBe(false);
  });

  it('a latch file with misses at 3 and no pause asks again', () => {
    // The file 0.6.0 leaves behind once it stood a session down for good.
    mkdirSync(join(HOME, 'toolcontext'), { recursive: true });
    writeFileSync(join(HOME, 'toolcontext', 'sess-old.json'), JSON.stringify({ keys: [], misses: 3 }));
    expect(asks('sess-old', 'path:/q.ts')).toBe(true);
  });

  it('keeps the miss counter, the pause and the fired-key claims in one file', () => {
    // All live in `toolcontext/<session>.json`; a writer that dropped another
    // key would silently re-enable duplicate lookups or reset the backoff.
    claimFiredKey('sess-both', 'path:/a/b.ts');
    noteToolLookup('sess-both', false);
    expect(claimFiredKey('sess-both', 'path:/a/b.ts')).toBe(false);
    noteToolLookup('sess-both', false);
    noteToolLookup('sess-both', false);
    expect(toolLookupPaused('sess-both', 'path:/c.ts')).toBe(true);
    expect(claimFiredKey('sess-both', 'path:/a/b.ts')).toBe(false);
  });
});

describe('worthInjecting: relevance is to the CHANGE, not the filename', () => {
  // The measured failure of the filename filter: the best answers never name
  // the file. Editing a script that reads atom bodies wants this atom, and it
  // says nothing about `solo-coverage-population`.
  const BINARY_ATOM =
    'A raw 0x00 byte inside a .ts source string makes git classify the whole ' +
    'file as binary: every diff shows "Bin 5682 -> 6151 bytes" and grep ' +
    'silently returns nothing for a pattern that is genuinely present.';

  const CHANGE_READING_ATOM_BODIES =
    "const raw = (a?.body ?? {}) as Record<string, unknown>;\n" +
    "const text = typeof raw.body === 'string' ? raw.body : '';\n" +
    "// atoms whose source string may carry a stray binary byte\n" +
    'if (text.includes("\\u0000")) skipped.push(a.id);';

  it('keeps a conceptually relevant block that never names the file', () => {
    expect(
      worthInjecting(
        BINARY_ATOM,
        'packages/backend/tmp/solo-coverage-population.ts',
        CHANGE_READING_ATOM_BODIES
      )
    ).toBe(true);
    expect(
      namesTheFile(BINARY_ATOM, 'packages/backend/tmp/solo-coverage-population.ts')
    ).toBe(false);
  });

  it('still refuses a block with nothing to do with the change', () => {
    const unrelated =
      'The owner wants the landing fold to read AIRY, benchmarked against ' +
      'attio.com: pure white under the whole copy stack, generous nav clearance.';
    expect(
      worthInjecting(
        unrelated,
        'packages/backend/tmp/solo-coverage-population.ts',
        CHANGE_READING_ATOM_BODIES
      )
    ).toBe(false);
  });

  it('needs MIN_CHANGE_OVERLAP distinct words, not one lucky match', () => {
    const oneWord = 'Something about the atoms table and nothing else at all.';
    expect(
      worthInjecting(oneWord, 'x/unrelated-name.ts', CHANGE_READING_ATOM_BODIES)
    ).toBe(false);
  });

  it('falls back to the filename when the change is too small to overlap', () => {
    // A one-line edit has few distinctive words; the filename is a narrow signal
    // but a real one, so it carries the case rather than nothing carrying it.
    const tinyChange = 'x = 1;';
    expect(changeTokens(tinyChange).size).toBeLessThan(MIN_CHANGE_OVERLAP);
    expect(
      worthInjecting(
        'On a long-lived branch, never run `prisma migrate dev`: the auto-diff ' +
          'between schema.prisma and the DB is every change on the branch.',
        'packages/backend/prisma/schema.prisma',
        tinyChange
      )
    ).toBe(true);
  });

  it('ignores syntax words that appear in every source file', () => {
    const syntaxOnly = 'export const x: string = returnValue;';
    const atom = 'export const helper returns a string constant somewhere.';
    expect(worthInjecting(atom, 'x/whatever.ts', syntaxOnly)).toBe(false);
  });
});
