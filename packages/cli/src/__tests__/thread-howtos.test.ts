/**
 * The how-tos an agent saved during a chat with Harbor's tool, read from its
 * transcript, and `harbor thread` placing them under the person's message of
 * their turn. Every test runs in scratch folders (`_isolate-home.ts` moves
 * HOME first, and each test points HARBOR_HOME, CLAUDE_CONFIG_DIR and
 * CODEX_HOME at its own), never the person's own.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { renderThread, runThread } from '../commands/thread.js';
import { howTosFromCodexLines, howTosFromLines, isSaveHowToTool, savedState } from '../commands/thread-howtos.js';

let home: string;
let claude: string;
let codex: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'harbor-howtos-'));
  claude = mkdtempSync(join(tmpdir(), 'harbor-howtos-claude-'));
  codex = mkdtempSync(join(tmpdir(), 'harbor-howtos-codex-'));
  vi.stubEnv('HARBOR_HOME', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
  vi.stubEnv('CODEX_HOME', codex);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
  rmSync(claude, { recursive: true, force: true });
  rmSync(codex, { recursive: true, force: true });
});

const T = (minute: number): string => `2026-12-10T09:${String(minute).padStart(2, '0')}:00.000Z`;

const SAVED_LIVE = 'Saved "Release the CLI" as version 1. It is live: your agents see its title at the start of a session and can open it.';
const SAVED_HELD =
  'Saved "Rotate the keys" as version 2, but it waits for a person before agents get it, because it adds a link. Agents keep getting version 1 until then. Tell the user, so they can approve it in Review in Harbor.';
const SAME = '"Release the CLI" already says exactly this (version 1). Nothing changed.';

const user = (content: unknown, minute: number): Record<string, unknown> => ({
  type: 'user',
  sessionId: 's1',
  timestamp: T(minute),
  message: { role: 'user', content },
});

const assistant = (content: unknown[], minute: number): Record<string, unknown> => ({
  type: 'assistant',
  sessionId: 's1',
  timestamp: T(minute),
  message: { role: 'assistant', model: 'claude-opus', content },
});

const saveCall = (id: string, title: string, name = 'mcp__harbor__harbor_save_how_to'): Record<string, unknown> => ({
  type: 'tool_use',
  id,
  name,
  input: { title, whenToUse: 'When releasing', body: '1. Build\n2. Publish' },
});

const result = (id: string, text: string, isError = false): Record<string, unknown> => ({
  type: 'tool_result',
  tool_use_id: id,
  content: [{ type: 'text', text }],
  ...(isError ? { is_error: true } : {}),
});

const json = (rows: readonly unknown[]): string[] => rows.map((row) => JSON.stringify(row));

describe('isSaveHowToTool', () => {
  it('knows the tool bare and as an MCP server tool, and nothing else', () => {
    expect(isSaveHowToTool('harbor_save_how_to')).toBe(true);
    expect(isSaveHowToTool('mcp__harbor__harbor_save_how_to')).toBe(true);
    expect(isSaveHowToTool('mcp__plugin_harbor_harbor__harbor_save_how_to')).toBe(true);
    expect(isSaveHowToTool('harbor_get_knowledge')).toBe(false);
    expect(isSaveHowToTool('my_harbor_save_how_to_v2')).toBe(false);
    expect(isSaveHowToTool(undefined)).toBe(false);
  });
});

describe('savedState', () => {
  it('reads live, waiting, and nothing saved from the tool answer', () => {
    expect(savedState(SAVED_LIVE)).toBe('live');
    expect(savedState('Updated "Release the CLI" to version 3. It is live now, and earlier versions are kept.')).toBe('live');
    expect(savedState([{ type: 'text', text: SAVED_HELD }])).toBe('waiting');
    expect(savedState(SAME)).toBeNull();
    expect(savedState('Harbor could not tell which Space this repo belongs to, so the how-to was not saved.')).toBeNull();
    // Codex wraps the answer as JSON in a string.
    expect(savedState(JSON.stringify({ content: [{ type: 'text', text: SAVED_LIVE }] }))).toBe('live');
  });
});

describe('howTosFromLines (Claude Code)', () => {
  it('keeps each save Harbor took, in call order, and drops refused, failed and unchanged ones', async () => {
    const found = await howTosFromLines(
      json([
        user('save the release steps', 0),
        assistant([saveCall('a', 'Release the CLI')], 1),
        user([result('a', SAVED_LIVE)], 1),
        assistant([saveCall('b', 'Rotate the keys')], 2),
        user([result('b', SAVED_HELD)], 2),
        assistant([saveCall('c', 'Release the CLI')], 3),
        user([result('c', SAME)], 3),
        assistant([saveCall('d', 'Broken')], 4),
        user([result('d', 'Saved "Broken" as version 1.', true)], 4),
        assistant([saveCall('e', 'Never answered')], 5),
      ]).concat(['not json {'])
    );
    expect(found).toEqual([
      { at: T(1), title: 'Release the CLI', state: 'live' },
      { at: T(2), title: 'Rotate the keys', state: 'waiting' },
    ]);
  });
});

describe('howTosFromCodexLines', () => {
  it('reads an MCP call end line, and a function call with its output, each once', async () => {
    const found = await howTosFromCodexLines(
      json([
        {
          timestamp: T(1),
          type: 'event_msg',
          payload: {
            type: 'mcp_tool_call_end',
            call_id: 'x1',
            invocation: { server: 'harbor', tool: 'harbor_save_how_to', arguments: { title: 'Deploy the site' } },
            result: { Ok: { content: [{ type: 'text', text: 'Saved "Deploy the site" as version 1. It is live.' }] } },
          },
        },
        {
          timestamp: T(2),
          type: 'response_item',
          payload: { type: 'function_call', name: 'mcp__harbor__harbor_save_how_to', call_id: 'x2', arguments: JSON.stringify({ title: 'Cut a release' }) },
        },
        {
          timestamp: T(2),
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: 'x2', output: SAVED_HELD },
        },
        {
          timestamp: T(3),
          type: 'event_msg',
          payload: {
            type: 'mcp_tool_call_end',
            call_id: 'x3',
            invocation: { server: 'harbor', tool: 'harbor_save_how_to', arguments: { title: 'Refused' } },
            result: { Err: 'no space' },
          },
        },
      ])
    );
    expect(found).toEqual([
      { at: T(1), title: 'Deploy the site', state: 'live' },
      { at: T(2), title: 'Cut a release', state: 'waiting' },
    ]);
  });
});

describe('harbor thread', () => {
  it('puts a saved how-to under the message of its turn, and says it in the terminal', async () => {
    const dir = join(claude, 'projects', '-work-shop');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 's1.jsonl'),
      json([
        user('fix the cart', 0),
        assistant([{ type: 'text', text: 'Fixed.' }], 1),
        user('now write down how to release', 2),
        assistant([saveCall('a', 'Release the CLI')], 3),
        user([result('a', SAVED_LIVE)], 3),
        assistant([{ type: 'text', text: 'Saved it.' }], 4),
      ]).join('\n') + '\n'
    );
    const output = await runThread('s1', { learnings: async () => null });
    expect(output.thread.howTos).toEqual([{ at: T(3), title: 'Release the CLI', state: 'live', messageIndex: 2 }]);
    expect(renderThread(output)).toContain('Harbor saved how-to: Release the CLI');
  });

  it('says nothing about how-tos when no transcript was read', async () => {
    mkdirSync(join(home, 'handoff'), { recursive: true });
    writeFileSync(
      join(home, 'handoff', 'snap-gemini-g1.json'),
      JSON.stringify({
        v: 1,
        vendor: 'gemini',
        sessionId: 'g1',
        originUrl: null,
        cwd: '/work/shop',
        branch: 'main',
        transcriptPath: null,
        prompts: [{ at: T(0), text: 'fix the cart' }],
        lastReply: 'Fixed.',
        at: T(3),
      })
    );
    const output = await runThread('g1', { learnings: async () => null });
    expect(output.thread.howTos).toBeNull();
  });
});
