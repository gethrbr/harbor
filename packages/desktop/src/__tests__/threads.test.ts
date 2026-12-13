import { describe, expect, it, vi } from 'vitest';

import { CHANNELS, mainCapabilities, type AgentThread, type ThreadDetail } from '../bridge.js';
import { isThreadId, parseThread, parseThreads, runThread, runThreads, type CliResult } from '../harbor-cli.js';

/** One row as `harbor threads --json` prints it (`cli/src/commands/threads.ts#AgentThread`). */
const THREAD: AgentThread = {
  id: 's1',
  vendor: 'claude',
  originUrl: 'https://github.com/acme/shop.git',
  repo: 'shop',
  branch: 'main',
  cwd: '/work/shop',
  at: '2026-12-10T09:06:00.000Z',
  prompts: [{ at: '2026-12-10T09:00:00.000Z', text: 'fix the cart' }],
  reply: 'Fixed it.',
  delivery: { start: 1, updates: 2, afterCompact: 0, nothingNew: 3 },
};

const answer = (stdout: string, code = 0, stderr = ''): (() => Promise<CliResult>) => async () => ({ code, stdout, stderr });

describe('the app reads the CLI\'s own threads', () => {
  it('runs harbor threads with --json, and reads what it prints', async () => {
    const run = vi.fn(answer(JSON.stringify({ threads: [THREAD] })));
    expect(await runThreads(run)).toEqual([THREAD]);
    expect(run).toHaveBeenCalledWith(['threads', '--json'], 60_000);
  });

  it('keeps only the documented fields', async () => {
    const extra = { ...THREAD, transcriptPath: '/secret.jsonl', delivery: { ...THREAD.delivery, later: 9 } };
    expect(parseThreads(JSON.stringify({ threads: [extra], next: 'x' }))).toEqual([THREAD]);
  });

  it('reads null fields as null', () => {
    const bare = { ...THREAD, originUrl: null, repo: null, branch: null, cwd: null, reply: null, prompts: [] };
    expect(parseThreads(JSON.stringify({ threads: [bare] }))).toEqual([bare]);
  });

  it('leaves out a row that is not a thread, and keeps the rest', () => {
    const bad = [
      null,
      'thread',
      { ...THREAD, id: '' },
      { ...THREAD, id: 'n', vendor: 5 },
      { ...THREAD, id: 't', at: 'yesterday' },
      { ...THREAD, id: 'r', repo: undefined },
      { ...THREAD, id: 'p', prompts: [{ at: 1, text: 'x' }] },
      { ...THREAD, id: 'd', delivery: { start: -1, updates: 0, afterCompact: 0, nothingNew: 0 } },
      { ...THREAD, id: 'e', delivery: { start: 1.5, updates: 0, afterCompact: 0, nothingNew: 0 } },
    ];
    expect(parseThreads(JSON.stringify({ threads: [...bad, THREAD] }))).toEqual([THREAD]);
  });

  it('takes nothing that is not the answer', () => {
    expect(parseThreads('not json')).toBeNull();
    expect(parseThreads('[]')).toBeNull();
    expect(parseThreads(JSON.stringify({ threads: 'none' }))).toBeNull();
    expect(parseThreads(JSON.stringify({ threads: [] }))).toEqual([]);
  });
});

describe('when it cannot', () => {
  it('says to update when the harbor command has no threads yet', async () => {
    await expect(runThreads(answer('', 2, 'harbor: there is no command "threads". Did you mean: harbor handoffs?'))).rejects.toThrow(
      /cannot list threads yet\. Run harbor update/
    );
  });

  it('says to update when the answer is not one the app understands', async () => {
    await expect(runThreads(answer('{"rows":[]}'))).rejects.toThrow(/answer the app does not understand\. Run harbor update/);
  });

  it('says where the command is missing, and what the CLI said when it failed', async () => {
    await expect(runThreads(answer('', 127))).rejects.toThrow(/could not find the harbor command/);
    await expect(runThreads(answer('', 124))).rejects.toThrow(/more than a minute and was stopped\. Try again\./);
    await expect(runThreads(answer('', 1, 'harbor: EACCES: permission denied, scandir'))).rejects.toThrow(
      'Harbor could not read the threads on this computer: EACCES: permission denied, scandir'
    );
  });
});

describe('the bridge call', () => {
  it('has its channel, and main says it answers it', () => {
    expect(CHANNELS.threads).toBe('harbor:threads');
    expect(mainCapabilities()).toContain('threads');
  });

  it('has the one-thread channel too', () => {
    expect(CHANNELS.thread).toBe('harbor:thread');
    expect(mainCapabilities()).toContain('thread');
  });
});

/** One thread as `harbor thread <id> --json` prints it (`cli/src/commands/thread.ts#ThreadDetail`). */
const DETAIL: ThreadDetail = {
  id: 's1',
  vendor: 'claude',
  source: 'transcript',
  messages: [
    { role: 'user', text: 'fix the cart', at: '2026-12-10T09:00:00.000Z' },
    { role: 'agent', text: 'Fixed.', at: null },
  ],
  events: [{ kind: 'start', at: '2026-12-10T09:00:01.000Z' }],
  truncated: false,
};

describe('the app reads one thread', () => {
  it('runs harbor thread <id> with --json, and reads what it prints', async () => {
    const run = vi.fn(answer(JSON.stringify({ ok: true, thread: DETAIL })));
    expect(await runThread(run, 's1')).toEqual(DETAIL);
    expect(run).toHaveBeenCalledWith(['thread', 's1', '--json'], 60_000);
  });

  it('passes on a late answer, and the second read waits for the learnings', async () => {
    const run = vi.fn(answer(JSON.stringify({ ok: true, thread: { ...DETAIL, learned: null, learnedLate: true } })));
    expect(await runThread(run, 's1')).toMatchObject({ learned: null, learnedLate: true });
    await runThread(run, 's1', true);
    expect(run).toHaveBeenLastCalledWith(['thread', 's1', '--json', '--wait-learned'], 60_000);
  });

  it('keeps only the documented fields, and leaves out a message or event that is not one', () => {
    const extra = {
      ...DETAIL,
      transcriptPath: '/secret.jsonl',
      messages: [...DETAIL.messages, { role: 'tool', text: 'x', at: null }, { role: 'user', text: 5, at: null }, { role: 'user', text: 'y' }],
      events: [...DETAIL.events, { kind: 'nothingNew', at: '2026-12-10T09:00:02.000Z' }, { kind: 'update', at: 'soon' }],
    };
    expect(parseThread(JSON.stringify({ ok: true, thread: extra }))).toEqual(DETAIL);
  });

  it('passes on a compaction with the command and what the agent said, dropping one with a bad command', () => {
    const compacted = { kind: 'compacted', at: '2026-12-10T09:00:02.000Z', command: '/compact keep the API notes', said: 'Compacted' };
    const auto = { kind: 'compacted', at: '2026-12-10T09:00:03.000Z', command: null, said: '' };
    const answer = { ...DETAIL, events: [...DETAIL.events, compacted, auto, { ...compacted, command: 7 }] };
    expect(parseThread(JSON.stringify({ ok: true, thread: answer }))).toEqual({ ...DETAIL, events: [...DETAIL.events, compacted, auto] });
  });

  it('passes on what Harbor learned and stopped, dropping rows that are not one', () => {
    const learning = {
      id: 'c1', shortId: 'lrn_0001', text: 'Use pnpm.', kind: 'CONVENTION', status: 'staged',
      createdAt: '2026-12-10T09:00:01.000Z', sessionId: 's1', said: null, recommendationId: null,
      rule: null, messageIndex: 0,
    };
    const block = {
      at: '2026-12-10T09:00:02.000Z', outcome: 'denied', mode: 'block', via: 'command',
      subject: 'npm publish', ruleId: 'g1', rule: 'Never publish.', code: null, messageIndex: null,
    };
    const answer = {
      ...DETAIL,
      learned: [learning, { ...learning, status: 'maybe' }, { ...learning, messageIndex: -1 }],
      blocked: [block, { ...block, via: 'shell' }],
    };
    expect(parseThread(JSON.stringify({ ok: true, thread: answer }))).toEqual({ ...DETAIL, learned: [learning], blocked: [block] });
    expect(parseThread(JSON.stringify({ ok: true, thread: { ...DETAIL, learned: null } }))).toEqual({ ...DETAIL, learned: null });
  });

  it('takes nothing that is not the answer', () => {
    expect(parseThread('not json')).toBeNull();
    expect(parseThread(JSON.stringify({ thread: DETAIL }))).toBeNull();
    expect(parseThread(JSON.stringify({ ok: true, thread: { ...DETAIL, source: 'guess' } }))).toBeNull();
    expect(parseThread(JSON.stringify({ ok: true, thread: { ...DETAIL, truncated: 'no' } }))).toBeNull();
    expect(parseThread(JSON.stringify({ ok: true, thread: { ...DETAIL, messages: null } }))).toBeNull();
    expect(parseThread(JSON.stringify({ ok: true, thread: { ...DETAIL, id: '' } }))).toBeNull();
  });

  it('passes on only an id that names one session', () => {
    for (const bad of [undefined, 5, '', '-x', '--json', '../s1', 'a/b', 'a\\b', '..', 'x'.repeat(121)]) expect(isThreadId(bad)).toBe(false);
    expect(isThreadId('a4224a51-52a5-414b-af63-1ca6aad3429c')).toBe(true);
    expect(isThreadId('x'.repeat(120))).toBe(true);
  });

  it('says to update when the harbor command has no thread yet, and what the CLI said when it failed', async () => {
    await expect(runThread(answer('', 2, 'harbor: there is no command "thread". Did you mean: harbor threads?'), 's1')).rejects.toThrow(
      /cannot open a thread yet\. Run harbor update/
    );
    await expect(runThread(answer('{"threads":[]}'), 's1')).rejects.toThrow(/answer the app does not understand/);
    await expect(runThread(answer('', 127), 's1')).rejects.toThrow(/could not find the harbor command/);
    await expect(runThread(answer('', 124), 's1')).rejects.toThrow(/more than a minute and was stopped\. Try again\./);
    await expect(runThread(answer('', 1, 'harbor: No thread s1 on this machine. Run harbor threads to see the ones there are.'), 's1')).rejects.toThrow(
      'Harbor could not open the thread: No thread s1 on this machine. Run harbor threads to see the ones there are.'
    );
  });
});

describe('a message sent while the agent worked', () => {
  const base = { id: 's1', vendor: 'claude', source: 'transcript', events: [], truncated: false };
  const said = { role: 'user', text: 'use the grid', at: '2026-12-11T09:00:00.000Z' };

  it('keeps the mark on the person\'s message, and on no other', () => {
    const answer = { ...base, messages: [{ ...said, steered: true }, { role: 'agent', text: 'On it.', at: null, steered: true }, { ...said, steered: 'yes' }] };
    expect(parseThread(JSON.stringify({ ok: true, thread: answer }))?.messages).toEqual([
      { ...said, steered: true },
      { role: 'agent', text: 'On it.', at: null },
      said,
    ]);
  });
});

describe('the tools a reply used and the work left running', () => {
  const base = { id: 's1', vendor: 'claude', source: 'transcript', events: [], truncated: false };

  it('keeps an agent reply\'s tools, each placed in its words, and drops one that is not one', () => {
    const steps = [
      { name: 'Bash', detail: 'npm test', offset: 0 },
      { name: 'Read', detail: 'a.ts', offset: 99 },
      { name: '', detail: 'x', offset: 1 },
      { name: 'Edit', detail: 'b.ts', offset: -1 },
      { name: 'Edit', detail: 4, offset: 1 },
    ];
    const answer = { ...base, messages: [{ role: 'user', text: 'go', at: null, steps }, { role: 'agent', text: 'Done.', at: null, steps }] };
    expect(parseThread(JSON.stringify({ ok: true, thread: answer }))?.messages).toEqual([
      { role: 'user', text: 'go', at: null },
      { role: 'agent', text: 'Done.', at: null, steps: [{ name: 'Bash', detail: 'npm test', offset: 0 }, { name: 'Read', detail: 'a.ts', offset: 5 }] },
    ]);
  });

  it('keeps the background tasks a thread names, and a row\'s count of them', () => {
    const task = { id: 'bg1', tool: 'Bash', what: 'gh pr checks 289 --watch', since: '2026-12-13T06:54:00.000Z' };
    const answer = { ...base, messages: [], background: [task, { ...task, tool: 'Agent' }, { ...task, id: '' }] };
    expect(parseThread(JSON.stringify({ ok: true, thread: answer }))?.background).toEqual([task]);
    expect(parseThread(JSON.stringify({ ok: true, thread: { ...base, messages: [] } }))?.background).toBeUndefined();
    expect(parseThreads(JSON.stringify({ threads: [{ ...THREAD, background: 2 }, { ...THREAD, id: 's2', background: 'x' }] }))?.map((row) => row.background)).toEqual([2, undefined]);
  });
});
