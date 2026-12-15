import { tmpdir } from 'node:os';

import { describe, expect, it } from 'vitest';

import { leftOffAnswer, parseThread, parseThreads, runLeftOff, runTurnCheck, turnCheckAnswer, type RunCli } from '../harbor-cli.js';
import { checkSendRequest, leftOffEnv } from '../thread-runs.js';

describe('parseThread plan and what a compaction kept', () => {
  const base = { id: 's1', vendor: 'claude', source: 'transcript', messages: [], truncated: false };
  const plan = [
    { text: 'Sign the build', done: true },
    { text: 'Notarize it', done: false },
  ];
  const compacted = { kind: 'compacted', at: '2026-12-11T10:00:00.000Z', command: null, said: '' };

  it('copies the plan and each compaction\'s kept work, dropping what is not one', () => {
    const thread = parseThread(
      JSON.stringify({
        ok: true,
        thread: {
          ...base,
          plan: [...plan, { done: true }],
          events: [{ ...compacted, kept: { plan, files: 14, asks: 38 } }, { ...compacted, kept: { plan: null, files: -1, asks: 2 } }],
        },
      })
    );
    expect(thread?.plan).toEqual(plan);
    expect(thread?.events).toEqual([{ ...compacted, kept: { plan, files: 14, asks: 38 } }, compacted]);
  });

  it('leaves the plan out for an older CLI, and keeps a null', () => {
    expect(parseThread(JSON.stringify({ ok: true, thread: { ...base, events: [] } }))).not.toHaveProperty('plan');
    expect(parseThread(JSON.stringify({ ok: true, thread: { ...base, events: [], plan: null } }))?.plan).toBeNull();
  });
});

describe('parseThread sentBack', () => {
  const base = {
    id: 's1',
    vendor: 'claude',
    source: 'transcript',
    messages: [],
    events: [],
    truncated: false,
  };
  const row = {
    at: '2026-12-11T10:06:00.000Z',
    mode: 'block',
    via: 'file',
    subject: 'Edit /repo/src/generated/api.ts',
    ruleId: 'g1',
    rule: 'Never hand-edit files under src/generated.',
    messageIndex: 0,
  };

  it('copies the turns Harbor sent back, dropping a row that is not one', () => {
    const thread = parseThread(
      JSON.stringify({
        ok: true,
        thread: {
          ...base,
          sentBack: [row, { ...row, mode: 'observe' }, { ...row, via: 'mcp' }, { ...row, at: 'soon' }, { ...row, messageIndex: null }, 7],
        },
      })
    );
    expect(thread?.sentBack).toEqual([row, { ...row, messageIndex: null }]);
  });

  it('leaves the field out for an older CLI', () => {
    expect(parseThread(JSON.stringify({ ok: true, thread: base }))).not.toHaveProperty('sentBack');
  });
});

const chat = {
  vendor: 'codex',
  sessionId: 'c1',
  at: '2026-12-11T09:00:00.000Z',
  title: 'Fix the upload test',
  summary: 'and run it 20 times',
  summaryFrom: 'asks',
};
const BLOCK = '<left_off>\n- 3h ago, Codex: "Fix the upload test".\n</left_off>';

describe('leftOffAnswer', () => {
  it('reads the chats and the exact text the agent gets, dropping a row that is not one', () => {
    const out = JSON.stringify({
      originUrl: 'https://github.com/acme/widgets',
      chats: [chat, { ...chat, at: 'x' }, { ...chat, title: 3 }, { ...chat, summary: undefined }, null],
      block: BLOCK,
    });
    // An older CLI says nothing of the work: no plan, no files.
    expect(leftOffAnswer(out)).toEqual({ chats: [{ ...chat, plan: null, files: [], open: 0 }], block: BLOCK });
  });

  it("reads each chat's plan and files, dropping a step or a file that is not one", () => {
    const plan = [
      { text: 'Fix the failing receipt test', done: true },
      { text: 'Check the receipt in the real app', done: false },
    ];
    const out = JSON.stringify({
      chats: [{ ...chat, plan: [...plan, { text: 4 }, 'x'], files: ['receipt.tsx', 9, 'receipt.test.tsx'], open: 99 }],
      block: BLOCK,
    });
    expect(leftOffAnswer(out)?.chats[0]).toEqual({ ...chat, plan, files: ['receipt.tsx', 'receipt.test.tsx'], open: 1 });
  });

  it('is null for output that is not its answer, and has no text with no chats', () => {
    expect(leftOffAnswer('Usage: harbor threads')).toBeNull();
    expect(leftOffAnswer(JSON.stringify({ threads: [] }))).toBeNull();
    expect(leftOffAnswer(JSON.stringify({ chats: [], block: BLOCK }))).toEqual({ chats: [], block: null });
  });
});

describe('turnCheckAnswer', () => {
  it('names the rules broken and the follow-up', () => {
    const out = JSON.stringify({
      breaks: [{ rule: 'Never hand-edit src/generated.' }],
      followUp: 'Harbor checked...',
      notice: 'Harbor sent it back: "Never hand-edit src/generated."',
    });
    expect(turnCheckAnswer(out)).toEqual({
      followUp: 'Harbor checked...',
      notice: 'Harbor sent it back: "Never hand-edit src/generated."',
      rules: ['Never hand-edit src/generated.'],
    });
  });

  it('sends nothing with no break, and is null for output that is not its answer', () => {
    expect(turnCheckAnswer(JSON.stringify({ breaks: [], followUp: 'stale', notice: null }))).toEqual({
      followUp: null,
      notice: null,
      rules: [],
    });
    expect(turnCheckAnswer('{}')).toBeNull();
    expect(turnCheckAnswer('not json')).toBeNull();
  });
});

describe('the CLI calls', () => {
  const calls: (readonly string[])[] = [];
  const answering =
    (code: number, stdout: string): RunCli =>
    async (args) => {
      calls.push(args);
      return { code, stdout, stderr: '' };
    };

  it('asks the CLI for where you left off and the turn check, in the folder', async () => {
    expect(await runLeftOff(answering(0, JSON.stringify({ chats: [chat], block: BLOCK })), '/r/widgets')).toEqual({
      chats: [{ ...chat, plan: null, files: [], open: 0 }],
      block: BLOCK,
    });
    expect(calls.at(-1)).toEqual(['threads', '--left-off', '--json', '--cwd', '/r/widgets']);
    await runLeftOff(answering(0, JSON.stringify({ chats: [] })), '/r/widgets', ['open-1', 'open-2']);
    expect(calls.at(-1)).toEqual(['threads', '--left-off', '--json', '--cwd', '/r/widgets', '--exclude', 'open-1,open-2']);
    const answer = await runTurnCheck(answering(0, JSON.stringify({ breaks: [], followUp: null, notice: null })), '/r/widgets', 'c1');
    expect(answer).toEqual({ followUp: null, notice: null, rules: [] });
    expect(calls.at(-1)).toEqual(['check', '--turn', 'c1', '--json', '--cwd', '/r/widgets']);
  });

  it('shows no card and sends nothing back when the CLI fails or is older', async () => {
    expect(await runLeftOff(answering(1, ''), '/r')).toEqual({ chats: [], block: null });
    expect(await runTurnCheck(answering(2, 'unknown flag --turn'), '/r', 'c1')).toBeNull();
    const throwing: RunCli = async () => {
      throw new Error('no CLI');
    };
    expect(await runLeftOff(throwing, '/r')).toEqual({ chats: [], block: null });
    expect(await runTurnCheck(throwing, '/r', 'c1')).toBeNull();
  });
});

describe('the left-off env of a new chat', () => {
  const send = (more: Record<string, unknown>): Record<string, unknown> => ({
    id: '3f2b8c1e-9a4d-4e7f-8b6a-1c2d3e4f5a6b',
    vendor: 'claude',
    cwd: tmpdir(),
    text: 'hi',
    mode: 'ask',
    model: null,
    newChat: true,
    ...more,
  });
  const envOf = (request: Record<string, unknown>): NodeJS.ProcessEnv => {
    const checked = checkSendRequest(request);
    if ('error' in checked) throw new Error(checked.error);
    return leftOffEnv({ PATH: '/bin' }, checked);
  };

  it('tells the agent the chats the card left out, so it gets what the card showed', () => {
    expect(envOf(send({ leftOffExclude: ['open-1', 'open-2', '../bad'] }))).toEqual({
      PATH: '/bin',
      HARBOR_LEFT_OFF_EXCLUDE: 'open-1,open-2',
    });
  });

  it('switched off wins, and a chat that exists already is never briefed', () => {
    expect(envOf(send({ leftOff: false, leftOffExclude: ['open-1'] }))).toEqual({ PATH: '/bin', HARBOR_LEFT_OFF: '0' });
    expect(envOf(send({ newChat: false, id: 's1', leftOffExclude: ['open-1'] }))).toEqual({ PATH: '/bin' });
  });
});

describe('parseThreads title', () => {
  const row = {
    id: 's1',
    vendor: 'claude',
    originUrl: null,
    repo: 'shop',
    branch: null,
    cwd: null,
    at: '2026-12-11T09:00:00.000Z',
    prompts: [{ at: '2026-12-11T09:00:00.000Z', text: 'yes' }],
    reply: null,
    delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
  };

  it("copies the CLI's chat title, and leaves it out for an older CLI or a blank one", () => {
    const [titled, older, blank] =
      parseThreads(
        JSON.stringify({
          threads: [
            { ...row, title: 'Fix the cart total' },
            { ...row, id: 's2' },
            { ...row, id: 's3', title: '  ' },
          ],
        })
      ) ?? [];
    expect(titled?.title).toBe('Fix the cart total');
    expect(older).not.toHaveProperty('title');
    expect(blank).not.toHaveProperty('title');
  });
});
