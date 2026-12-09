// What Claude Code says about its skill list, read from its `/context` listing. A
// made-up `claude` script stands in for Claude Code, so no real one ever runs here.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { builtInSkillsFromContext, probeClaudeContext, windowFromContext } from '../knowledge/builtin-skills.js';

const CONTEXT_TEXT = [
  '## Context Usage',
  '',
  '**Model:** made-up-model  ',
  '**Tokens:** 13.9k / 1m (1%)',
  '',
  '| Category | Tokens | Percentage |',
  '|----------|--------|------------|',
  '| Skills | 2.1k | 0.2% |',
  '',
  '### Skills',
  '',
  '| Skill | Source | Tokens |',
  '|-------|--------|--------|',
  '| chart-maker | Built-in | ~480 |',
  '| my-notes | User | ~90 |',
  '| big-one | Built-in | 1.2k |',
  '',
  '### Agents',
  '| helper | Built-in | ~70 |',
].join('\n');

function streamJson(text: string): string {
  return [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }),
    'not json',
    JSON.stringify({ type: 'result' }),
  ].join('\n');
}

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-builtin-skills-')));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A made-up `claude` on a PATH of its own: prints a version, and logs each `/context` run. */
function fakeClaude(version: string, text: string): { path: string; runs: string } {
  const bin = join(root, `bin-${version}`);
  mkdirSync(bin, { recursive: true });
  const out = join(root, `context-${version}.jsonl`);
  writeFileSync(out, streamJson(text));
  const runs = join(root, 'runs.log');
  const script = [
    '#!/bin/sh',
    `if [ "$1" = "--version" ]; then echo "${version} (Claude Code)"; exit 0; fi`,
    `echo "$HOME|$ANTHROPIC_BASE_URL|$*" >> "${runs}"`,
    `/bin/cat "${out}"`,
  ].join('\n');
  writeFileSync(join(bin, 'claude'), `${script}\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  return { path: bin, runs };
}

const SKILLS = [
  { name: 'chart-maker', tokens: 480 },
  { name: 'big-one', tokens: 1_200 },
];

describe('what /context says', () => {
  it('reads only the Built-in rows of the Skills table, and the window from the Tokens line', () => {
    expect(builtInSkillsFromContext(streamJson(CONTEXT_TEXT))).toEqual(SKILLS);
    expect(windowFromContext(streamJson(CONTEXT_TEXT))).toBe(1_000_000);
    expect(windowFromContext(streamJson('**Tokens:** 9k / 200k (4%)'))).toBe(200_000);
    expect(builtInSkillsFromContext('')).toEqual([]);
    expect(windowFromContext(streamJson('no tokens line'))).toBeNull();
  });

  it('asks Claude Code once per version and model, in a made-up home, with requests sent to a closed port', async () => {
    const cache = join(root, 'cache', 'context.json');
    const first = fakeClaude('9.9.1', CONTEXT_TEXT);
    const env = { PATH: first.path };
    expect(await probeClaudeContext(null, env, cache)).toEqual({ skills: SKILLS, window: 1_000_000 });
    expect(await probeClaudeContext(null, env, cache)).toEqual({ skills: SKILLS, window: 1_000_000 });
    // The person's model is passed on, and is its own cache entry.
    expect(await probeClaudeContext('sonnet[1m]', env, cache)).toEqual({ skills: SKILLS, window: 1_000_000 });
    const runs = readFileSync(first.runs, 'utf8').trim().split('\n');
    expect(runs).toHaveLength(2);
    const [home, api, args] = (runs[0] ?? '').split('|');
    expect(existsSync(home ?? '/')).toBe(false);
    expect(api).toBe('http://127.0.0.1:9');
    expect(args).toBe('-p /context --output-format stream-json --verbose');
    expect((runs[1] ?? '').split('|')[2]).toBe('-p /context --model sonnet[1m] --output-format stream-json --verbose');

    // A new version asks again.
    const second = fakeClaude('9.9.2', '**Tokens:** 1k / 200k (0%)\n### Skills\n| Skill | Source | Tokens |\n| loop | Built-in | ~120 |');
    expect(await probeClaudeContext(null, { PATH: second.path }, cache)).toEqual({ skills: [{ name: 'loop', tokens: 120 }], window: 200_000 });
  });

  it('gives nothing without a claude on PATH, from a relative PATH folder, or for a model name that is a flag', async () => {
    const cache = join(root, 'cache', 'context.json');
    expect(await probeClaudeContext(null, { PATH: join(root, 'nowhere') }, cache)).toBeNull();
    const fake = fakeClaude('9.9.1', CONTEXT_TEXT);
    expect(await probeClaudeContext(null, { PATH: 'bin-9.9.1' }, cache)).toBeNull();
    expect(await probeClaudeContext('--dangerously-skip-permissions', { PATH: fake.path }, cache)).toBeNull();
    expect(existsSync(cache)).toBe(false);
  });
});
