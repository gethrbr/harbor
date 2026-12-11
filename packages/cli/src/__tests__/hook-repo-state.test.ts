// The repo registry the hooks write (`repos.json`) and the tool-context hook's per-session
// state (`hooks/_repo-state.mjs`). Imported in process from the hook source; every path is
// under the test's own HOME (`_isolate-home.ts`).

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  TOOL_MISS_BACKOFF,
  TOOL_MISS_PAUSE,
  claimFiredKey,
  firedKeysPathFor,
  noteCheckout,
  noteToolLookup,
  toolLookupPaused,
} from '../hooks/_repo-state.mjs';

const HARBOR = join(homedir(), '.harbor');
const REGISTRY = join(HARBOR, 'repos.json');

interface RegistryRow {
  originUrl: string;
  path: string;
  addedAt?: string;
}

const registry = (): RegistryRow[] => (JSON.parse(readFileSync(REGISTRY, 'utf8')) as { repos: RegistryRow[] }).repos;

const writeRegistry = (repos: unknown[]): void => {
  mkdirSync(HARBOR, { recursive: true });
  writeFileSync(REGISTRY, JSON.stringify({ version: 1, repos }));
};

afterEach(() => {
  rmSync(HARBOR, { recursive: true, force: true });
});

describe('noteCheckout', () => {
  it('files a new checkout under its normalised origin', () => {
    expect(noteCheckout('git@github.com:Acme/Widgets.git', '/work/widgets')).toBe(true);
    expect(registry()).toEqual([
      { originUrl: 'https://github.com/acme/widgets', path: '/work/widgets', addedAt: expect.any(String) as string },
    ]);
  });

  it('writes nothing when the row is already there', () => {
    writeRegistry([{ originUrl: 'https://github.com/acme/widgets', path: '/work/widgets' }]);
    expect(noteCheckout('https://github.com/acme/widgets.git', '/work/widgets')).toBe(false);
    expect(registry()).toEqual([{ originUrl: 'https://github.com/acme/widgets', path: '/work/widgets' }]);
  });

  it('refuses an empty origin or path', () => {
    expect(noteCheckout('', '/x')).toBe(false);
    expect(noteCheckout(null, '/x')).toBe(false);
    expect(noteCheckout('https://github.com/a/b', '')).toBe(false);
    expect(noteCheckout('https://github.com/a/b', 7)).toBe(false);
    expect(existsSync(REGISTRY)).toBe(false);
  });

  it('re-files a path whose origin moved, last write wins per path, keeping other rows', () => {
    writeRegistry([
      { originUrl: 'https://github.com/acme/old', path: '/work/app' },
      { originUrl: 'https://github.com/acme/other', path: '/work/other' },
      null,
    ]);
    expect(noteCheckout('https://github.com/acme/new', '/work/app')).toBe(true);
    expect(registry().map((row) => [row.originUrl, row.path])).toEqual([
      ['https://github.com/acme/other', '/work/other'],
      ['https://github.com/acme/new', '/work/app'],
    ]);
  });

  it('does not move a checkout filed under another origin Harbor still knows', () => {
    writeRegistry([{ originUrl: 'https://github.com/acme/old', path: '/work/app' }]);
    const known = new Set(['https://github.com/acme/old', 'https://github.com/acme/new']);
    expect(noteCheckout('https://github.com/acme/new', '/work/app', known)).toBe(false);
    expect(registry()[0]?.originUrl).toBe('https://github.com/acme/old');
    expect(noteCheckout('https://github.com/acme/new', '/work/app', new Set(['https://github.com/acme/new']))).toBe(true);
  });

  it('writes nothing while another process holds the registry lock', () => {
    // The lock file `_lock.mjs` takes for a path: a fresh one is never broken.
    const lock = join(HARBOR, 'locks', `${createHash('sha256').update(REGISTRY).digest('hex').slice(0, 16)}.lock`);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: 1, at: new Date().toISOString(), token: 'other' }));
    expect(noteCheckout('https://github.com/acme/a', '/work/a')).toBe(false);
    rmSync(lock);
    expect(noteCheckout('https://github.com/acme/a', '/work/a')).toBe(true);
  });
});

describe('the tool-context hook state', () => {
  it('keeps a session id from climbing out of its folder', () => {
    expect(firedKeysPathFor('../../etc/passwd')).toBe(join(HARBOR, 'toolcontext', '.._.._etc_passwd.json'));
    expect(firedKeysPathFor(42)).toBe(join(HARBOR, 'toolcontext', '42.json'));
  });

  it('claims a key once per session', () => {
    expect(claimFiredKey('s1', '/repo/a.ts')).toBe(true);
    expect(claimFiredKey('s1', '/repo/a.ts')).toBe(false);
    expect(claimFiredKey('s1', '/repo/b.ts')).toBe(true);
    expect(claimFiredKey('s2', '/repo/a.ts')).toBe(true);
  });

  it('keeps only the last 200 keys', () => {
    for (let index = 0; index < 205; index += 1) claimFiredKey('busy', `k${index}`);
    const stored = JSON.parse(readFileSync(firedKeysPathFor('busy'), 'utf8')) as { keys: string[] };
    expect(stored.keys).toHaveLength(200);
    expect(stored.keys[0]).toBe('k5');
    expect(claimFiredKey('busy', 'k0')).toBe(true);
  });

  it('still fires once when the claim cannot be written', () => {
    mkdirSync(HARBOR, { recursive: true });
    writeFileSync(join(HARBOR, 'toolcontext'), 'a file where the folder should be');
    expect(claimFiredKey('s', 'k')).toBe(true);
  });

  it(`pauses for ${TOOL_MISS_PAUSE} new files after ${TOOL_MISS_BACKOFF} empty answers in a row`, () => {
    for (let index = 0; index < TOOL_MISS_BACKOFF; index += 1) noteToolLookup('cold', false);
    const skipped = Array.from({ length: TOOL_MISS_PAUSE }, (_, index) => toolLookupPaused('cold', `f${index}`));
    expect(skipped.every(Boolean)).toBe(true);
    expect(toolLookupPaused('cold', 'after')).toBe(false);
  });

  it('never pauses a session once the graph has answered', () => {
    noteToolLookup('warm', true);
    for (let index = 0; index < TOOL_MISS_BACKOFF + 2; index += 1) noteToolLookup('warm', false);
    expect(toolLookupPaused('warm', 'x')).toBe(false);
  });

  it('does not spend the pause on a file already claimed', () => {
    claimFiredKey('mixed', 'seen.ts');
    for (let index = 0; index < TOOL_MISS_BACKOFF; index += 1) noteToolLookup('mixed', false);
    expect(toolLookupPaused('mixed', 'seen.ts')).toBe(false);
    const state = JSON.parse(readFileSync(firedKeysPathFor('mixed'), 'utf8')) as { pause: number; keys: string[] };
    expect(state.pause).toBe(TOOL_MISS_PAUSE);
    expect(state.keys).toEqual(['seen.ts']);
  });

  it('ends a pause early when its counter cannot be written', () => {
    const path = firedKeysPathFor('stuck');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ pause: 2 }));
    chmodSync(path, 0o444);
    expect(toolLookupPaused('stuck', 'x')).toBe(false);
    chmodSync(path, 0o644);
    expect(toolLookupPaused('stuck', 'x')).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ pause: 1 });
  });

  it('survives an unwritable counter in noteToolLookup', () => {
    mkdirSync(HARBOR, { recursive: true });
    writeFileSync(join(HARBOR, 'toolcontext'), 'not a folder');
    expect(() => noteToolLookup('s', false)).not.toThrow();
  });
});
