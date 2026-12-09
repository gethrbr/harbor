// Skill sources priced per use, the context-tax way, and the Claude Code turns that price
// them, on made-up transcripts in a scratch folder.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SkillUse } from '../knowledge/contract.js';
import { commandHistory } from '../knowledge/history.js';
import { costPerUse, countTurns, skillSourceCosts } from '../knowledge/skill-sources.js';
import { claudeTranscriptUse } from '../transcripts.js';

let root: string;

function put(path: string, lines: readonly unknown[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8');
}

/** One line of an assistant reply, as Claude Code writes one per content block. */
function reply(id: string, at: string, cwd: string, content: unknown[] = [{ type: 'text', text: 'ok' }]): unknown {
  return {
    type: 'assistant',
    timestamp: at,
    cwd,
    message: { id, role: 'assistant', content, usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100 } },
  };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-skill-sources-')));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('Claude Code turns', () => {
  it('counts each billed reply once, though its blocks are written as several lines', async () => {
    const file = join(root, 'session.jsonl');
    put(file, [
      { type: 'user', timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'hi' } },
      reply('msg_A', '2026-12-01T10:00:01Z', '/code/shop', [{ type: 'thinking', thinking: '' }]),
      reply('msg_A', '2026-12-01T10:00:02Z', '/code/shop', [{ type: 'tool_use', id: 'toolu_1', name: 'Skill', input: { skill: 'pdf' } }]),
      reply('msg_B', '2026-12-01T10:00:03Z', '/code/shop'),
      // No billed input: not a turn.
      { type: 'assistant', timestamp: '2026-12-01T10:00:04Z', message: { id: 'msg_C', content: [], usage: { input_tokens: 0 } } },
    ]);
    const used = await claudeTranscriptUse(file);
    expect(used.turns.map((turn) => turn.id)).toEqual(['msg_A', 'msg_B']);
    expect(used.turns[0]?.cwd).toBe('/code/shop');
    expect(used.skillUses.map((use) => use.name)).toEqual(['pdf']);
  });

  it("counts a copied reply once across files, leaves out a subagent's turns and the ones before the window", async () => {
    const claude = join(root, 'projects');
    const at = '2026-12-01T10:00:00Z';
    put(join(claude, '-code-shop', 's1.jsonl'), [reply('msg_one_aaaaaaaaaaaa', at, '/code/shop'), reply('msg_two_bbbbbbbbbbbb', at, '/code/shop')]);
    // A resumed session copies its history into a new file.
    put(join(claude, '-code-shop', 's2.jsonl'), [reply('msg_two_bbbbbbbbbbbb', at, '/code/shop'), reply('msg_new_cccccccccccc', at, '/code/shop')]);
    put(join(claude, '-code-shop', 's1', 'subagents', 'agent-1.jsonl'), [reply('msg_sub_dddddddddddd', at, '/code/shop')]);
    put(join(claude, '-code-shop', 's3.jsonl'), [reply('msg_old_eeeeeeeeeeee', '2026-10-01T10:00:00Z', '/code/shop')]);
    const history = await commandHistory(
      { claude, codex: join(root, 'none-codex'), cursor: join(root, 'none-cursor') },
      Date.parse('2026-11-07T00:00:00Z'),
      { cachePath: null }
    );
    expect(history.claudeTurns).toHaveLength(3);
    // s1 and s2 each add a new turn; the old s3 and the subagent are not chats.
    expect(history.claudeChats).toHaveLength(2);
    expect(history.claudeTurns.every((turn) => turn.cwd === '/code/shop')).toBe(true);
  });
});

describe('skill sources', () => {
  const row = (extra: Partial<SkillUse>): SkillUse => ({
    agent: 'claude',
    name: 'x',
    source: 'user',
    path: '/x/SKILL.md',
    plugin: null,
    repoId: null,
    tokens: 20,
    uses30: 0,
    ...extra,
  });

  it('prices a use as tokens per turn times every turn, over the uses', () => {
    expect(costPerUse(3600, 109_715, 1)).toBe(394_974_000);
    expect(costPerUse(3600, 109_715, 0)).toBeNull();
    expect(costPerUse(3600, 109_715, null)).toBeNull();
  });

  it('groups Claude Code rows by plugin, own, project and built-in, the costliest first', () => {
    const sources = skillSourceCosts(
      [
        row({ name: 'posthog:a', source: 'plugin', plugin: 'posthog@official', tokens: 30, uses30: 1 }),
        row({ name: 'posthog:b', source: 'plugin', plugin: 'posthog@official', tokens: 30, uses30: 0 }),
        row({ name: 'mine', tokens: 10, uses30: 4 }),
        row({ name: 'deploy', source: 'project', repoId: 'shop', tokens: 50, uses30: 2 }),
        row({ name: 'pdf', source: 'built-in', path: 'built-in:pdf', tokens: 5, uses30: null }),
        // Codex rows are not priced: its skill uses are not in the transcripts.
        row({ agent: 'codex', name: 'mine', tokens: 999, uses30: null }),
      ],
      { all: 1000, byRepo: new Map([['shop', 100]]) }
    );
    expect(sources).toEqual([
      { source: 'plugin', plugin: 'posthog@official', repoId: null, skills: 2, uses30: 1, tokensPerTurn: 60, turns30: 1000, costPerUse: 60_000 },
      { source: 'user', plugin: null, repoId: null, skills: 1, uses30: 4, tokensPerTurn: 10, turns30: 1000, costPerUse: 2500 },
      { source: 'built-in', plugin: null, repoId: null, skills: 1, uses30: null, tokensPerTurn: 5, turns30: 1000, costPerUse: null },
      { source: 'project', plugin: null, repoId: 'shop', skills: 1, uses30: 2, tokensPerTurn: 50, turns30: 100, costPerUse: 2500 },
    ]);
  });
});

describe('turns where a person worked', () => {
  const at = (cwd: string | null): { cwd: string | null } => ({ cwd });
  const REVIEW = '/private/var/folders/x/T/harbor-review-cc-1';
  const repoIdOf = (cwd: string): string | null =>
    cwd.startsWith('/Users/me/code/shop') ? 'shop' : cwd.startsWith(REVIEW) ? 'clone' : null;

  it("leaves out Harbor's own runs in temp folders and sessions with no folder, keeps repos and home", () => {
    const counts = countTurns({
      turns: [
        at('/Users/me/code/shop'),
        at('/Users/me/code/shop/web'),
        at('/Users/me'),
        at('/Users/me/notes'),
        // A review clone is a git repo, but in a temp folder: not the person's.
        at(REVIEW),
        at('/private/tmp/scratch'),
        at('/opt/elsewhere'),
        at(null),
      ],
      chats: [at('/Users/me/code/shop'), at(REVIEW), at('/Users/me')],
      repoIdOf,
      home: '/Users/me',
      skipUnder: ['/private/var/folders/x/T', '/private/tmp'],
      readByRepo: new Map([['shop', 25_000]]),
    });
    expect(counts.all).toBe(4);
    expect([...counts.byRepo]).toEqual([['shop', 2]]);
    expect(counts.chats).toBe(2);
    expect([...(counts.chatsByRepo ?? [])]).toEqual([['shop', 1]]);
    // A source every chat gets is weighed against the repo Claude Code is used in most.
    expect(counts.readAll).toBe(25_000);
  });

  it('carries chats and the read total onto each source', () => {
    const [source] = skillSourceCosts(
      [{ agent: 'claude', name: 'p:one', source: 'plugin', path: '/p/one/SKILL.md', plugin: 'p@m', repoId: null, tokens: 3600, uses30: 1 }],
      { all: 100, byRepo: new Map(), chats: 40, chatsByRepo: new Map(), readAll: 25_000, readByRepo: new Map() }
    );
    expect(source).toMatchObject({ turns30: 100, chats30: 40, readTokens: 25_000 });
  });
});
