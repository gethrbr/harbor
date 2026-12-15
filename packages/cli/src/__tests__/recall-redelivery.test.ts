import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Every test here is a session across turns: each turn is the real hook in a new Node
// process, reading what the last one left on disk, so none can be decided in-process.
// Up to five spawns a test, each up to about 3 s on a loaded Mac (2026-12-07), against
// vitest's 5 s default.
vi.setConfig({ testTimeout: 15_000 });

const HOOK_PATH = fileURLToPath(
  new URL('../../hooks/session-context.mjs', import.meta.url)
);
const ORIGIN = 'https://github.com/acme/repo';
const MCP_KEY = 'harbor';
const BLOCK = '<knowledge_graph>\n- [#1][conv] always update the plan docs\n</knowledge_graph>';

let home: string;
let repo: string;
let harborDir: string;
let server: ChildProcess;
let apiBase: string;
/** Where the stub appends one line per `session-bundle` POST it served. */
let callLog: string;
/** While this file exists the stub drops every `session-bundle` request. */
let failFlag: string;
let statusFlag: string;

const STUB_SOURCE = `
import { createServer } from 'node:http';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
// \`node -e\` leaves no script path in argv, so the extras start at [1].
const log = process.argv[1];
const block = process.argv[2];
// While this file exists a bundle request is dropped mid-flight, which reaches
// the hook the way a timeout or a reset does: no status, no body.
const failFlag = process.argv[3];
const statusFlag = process.argv[4];
createServer((req, res) => {
  // Every request, whatever its route: the drain and the session row are egress too.
  appendFileSync(log + '.urls', req.method + ' ' + req.url + '\\n');
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url.endsWith('/context/session-bundle')) {
      if (existsSync(failFlag)) {
        req.socket.destroy();
        return;
      }
      if (existsSync(statusFlag)) {
        appendFileSync(log, body + '\\n');
        res.writeHead(Number(readFileSync(statusFlag, 'utf8').trim()));
        res.end();
        return;
      }
      appendFileSync(log, body + '\\n');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ block }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
}).listen(0, '127.0.0.1', function () {
  process.stdout.write('PORT ' + this.address().port + '\\n');
});
`;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-recall-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-recall-repo-'));
  harborDir = join(home, '.harbor');
  callLog = join(repo, 'bundle-calls.jsonl');
  failFlag = join(repo, 'fail-bundle-requests');
  statusFlag = join(repo, 'bundle-status');
  writeFileSync(callLog, '', 'utf8');

  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });

  server = spawn(process.execPath, ['--input-type=module', '-e', STUB_SOURCE, callLog, BLOCK, failFlag, statusFlag], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const port = await new Promise<string>((done) => {
    server.stdout?.on('data', (chunk: Buffer) => {
      const match = /PORT (\d+)/.exec(chunk.toString());
      if (match) done(match[1]!);
    });
  });
  apiBase = `http://127.0.0.1:${port}/v1`;

  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({
      mcpServers: {
        [MCP_KEY]: { type: 'http', headers: { Authorization: 'Bearer test-token' } },
      },
    })
  );
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase, origins: [ORIGIN] })
  );
});

afterEach(async () => {
  server.kill();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

/** The host's own compaction event, as Claude Code fires it (`SessionStart`, source `compact`). */
function runCompactHook(sessionId: string, transcriptPath: string): void {
  spawnSync(process.execPath, [HOOK_PATH.replace('session-context.mjs', 'session-compact.mjs')], {
    input: JSON.stringify({
      session_id: sessionId,
      hook_event_name: 'SessionStart',
      source: 'compact',
      cwd: repo,
      transcript_path: transcriptPath,
    }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
}

/** Claude Code's two compaction records, stamped with when the host created them. */
const compactionAt = (at: string): string =>
  `${JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual' }, timestamp: at })}\n` +
  `${JSON.stringify({ type: 'user', isCompactSummary: true, message: { content: 'continued…' }, timestamp: at })}\n`;

function runHook(sessionId: string, prompt: string, transcriptPath: string): string {
  const result = spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify({
      session_id: sessionId,
      cwd: repo,
      prompt,
      transcript_path: transcriptPath,
    }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  return result.stdout ?? '';
}

const turn = (text: string): string =>
  `${JSON.stringify({ type: 'user', message: { content: text } })}\n`;

const COMPACTION =
  `${JSON.stringify({ type: 'user', isCompactSummary: true, message: { content: 'continued…' } })}\n` +
  `${JSON.stringify({ type: 'system', compactMetadata: { trigger: 'auto' } })}\n`;

/** The outcome names this session recorded, in order. */
function outcomes(sessionId: string): string[] {
  const raw = readFileSync(join(harborDir, 'recall-outcomes.jsonl'), 'utf8');
  return raw
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { sessionId: string; outcome: string })
    .filter((r) => r.sessionId === sessionId)
    .map((r) => r.outcome);
}

/** This session's outcome rows with their `detail`, in order. */
function rows(sessionId: string): Array<{ outcome: string; detail?: string }> {
  const raw = readFileSync(join(harborDir, 'recall-outcomes.jsonl'), 'utf8');
  return raw
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { sessionId: string; outcome: string; detail?: string })
    .filter((r) => r.sessionId === sessionId)
    .map(({ outcome, detail }) => ({ outcome, detail }));
}

/** The line the hook said to the PERSON this turn, if any. */
const spoken = (stdout: string): string => {
  if (stdout.trim() === '') return '';
  return (JSON.parse(stdout) as { systemMessage?: string }).systemMessage ?? '';
};

/** This session's marker, as it stands on disk. */
function marker(sessionId: string): {
  signature?: string[];
  redeliveryAttempts?: number;
  failureNoticedAt?: string;
} {
  return JSON.parse(
    readFileSync(join(harborDir, 'cli-sessions', `${sessionId}.json`), 'utf8')
  ) as { signature?: string[]; redeliveryAttempts?: number; failureNoticedAt?: string };
}

/** Every request the stub saw, any route, as `METHOD /path`. */
function requestsSeen(): string[] {
  const path = `${callLog}.urls`;
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean);
}

/** The `session-bundle` payloads the stub served, in order. */
function bundleCalls(): Array<Record<string, unknown>> {
  if (!existsSync(callLog)) return [];
  return readFileSync(callLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const injected = (stdout: string): string => {
  if (stdout.trim() === '') return '';
  const parsed = JSON.parse(stdout) as {
    hookSpecificOutput?: { additionalContext?: string };
  };
  return parsed.hookSpecificOutput?.additionalContext ?? '';
};

describe('recall survives a compaction', () => {
  it('re-delivers the full bundle on the first prompt after a compaction', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start the work'), 'utf8');

    expect(injected(runHook('s1', 'start the work', path))).toContain(BLOCK);

    // The host compacts. The injected block is gone from the model's context;
    // nothing on disk says so.
    appendFileSync(path, COMPACTION, 'utf8');

    const second = injected(runHook('s1', 'continue', path));
    expect(second).toContain(BLOCK);
    expect(outcomes('s1')).toEqual(['delivered', 'redelivered-after-compact']);
  });

  it('sends back what the compaction dropped: the plan, the files changed and the asks, once', () => {
    const path = join(repo, 'session.jsonl');
    const said = (text: string): string => `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`;
    const tool = (name: string, input: unknown): string =>
      `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: name, name, input }] } })}\n`;
    writeFileSync(path, said('release the app as 0.8.6'), 'utf8');
    expect(injected(runHook('s9', 'release the app as 0.8.6', path))).not.toContain('<kept_after_compact>');

    appendFileSync(
      path,
      tool('TodoWrite', { todos: [{ content: 'Sign the build', status: 'completed', activeForm: 'Signing' }, { content: 'Notarize it', status: 'pending', activeForm: 'Notarizing' }] }) +
        tool('Edit', { file_path: join(repo, 'src', 'release.ts'), old_string: 'a', new_string: 'b' }) +
        said('keep the version at 0.8.6') +
        COMPACTION,
      'utf8'
    );
    const after = injected(runHook('s9', 'continue', path));
    expect(after).toContain(BLOCK);
    expect(after).toContain('<kept_after_compact>');
    expect(after).toContain('The plan: 1 of 2 done. Still open:\n- Notarize it');
    expect(after).toContain('Files changed in this chat (1): src/release.ts.');
    expect(after).toContain('- "release the app as 0.8.6"\n- "keep the version at 0.8.6"');

    appendFileSync(path, said('continue'), 'utf8');
    expect(injected(runHook('s9', 'and the notes', path))).not.toContain('<kept_after_compact>');
  });

  it('tells the agent its context was dropped rather than repeating itself', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('s2', 'start', path);
    appendFileSync(path, COMPACTION, 'utf8');

    expect(injected(runHook('s2', 'continue', path))).toContain('compacted');
  });

  it('does not re-deliver again on the prompts that follow', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('s3', 'start', path);
    appendFileSync(path, COMPACTION, 'utf8');
    runHook('s3', 'continue', path);

    appendFileSync(path, turn('more'), 'utf8');
    runHook('s3', 'continue', path);
    appendFileSync(path, turn('more still'), 'utf8');
    runHook('s3', 'continue', path);

    expect(outcomes('s3').filter((o) => o === 'redelivered-after-compact')).toHaveLength(1);
  });

  it('repairs once when the host writes the boundary after the repair', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start the work'), 'utf8');
    runHook('s3b', 'start the work', path);

    const compactedAt = new Date().toISOString();
    runCompactHook('s3b', path);
    expect(injected(runHook('s3b', 'continue', path))).toContain(BLOCK);

    appendFileSync(path, compactionAt(compactedAt) + turn('continue'), 'utf8');
    runHook('s3b', 'and the next thing', path);

    expect(outcomes('s3b').filter((o) => o === 'redelivered-after-compact')).toHaveLength(1);
  });

  it('still repairs the next compaction after that one', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start the work'), 'utf8');
    runHook('s3c', 'start the work', path);
    const firstAt = new Date().toISOString();
    runCompactHook('s3c', path);
    runHook('s3c', 'continue', path);
    appendFileSync(path, compactionAt(firstAt) + turn('continue'), 'utf8');
    runHook('s3c', 'and the next thing', path);

    // A later compaction, on disk before its first prompt as usual.
    appendFileSync(path, compactionAt(new Date(Date.now() + 1_000).toISOString()), 'utf8');
    expect(injected(runHook('s3c', 'continue again', path))).toContain(BLOCK);
    expect(outcomes('s3c').filter((o) => o === 'redelivered-after-compact')).toHaveLength(2);
  });

  it('leaves an ordinary session on the delta path', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('s4', 'start', path);
    appendFileSync(path, turn('ordinary work'), 'utf8');
    runHook('s4', 'continue', path);

    const seen = outcomes('s4');
    expect(seen[0]).toBe('delivered');
    expect(['delivered-delta', 'no-shift']).toContain(seen[1]);
    expect(seen).not.toContain('redelivered-after-compact');
  });

  it('restores the always-on rules a delta would have left behind', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('s5', 'start', path);
    appendFileSync(path, COMPACTION, 'utf8');
    runHook('s5', 'continue', path);

    const calls = bundleCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ sessionId: 's5', taskContext: 'continue' });
    expect(calls[1]).not.toHaveProperty('charBudget');
    expect(calls[1]!.includeAlwaysInject).not.toBe(false);
  });

  it('declares a deadline on every read, a little longer on turn 1 than on a delta', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('s6', 'add a prisma migration for the payments table', path);
    runHook('s6', 'now wire the paypal webhook handler', path);

    const calls = bundleCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.deadlineMs).toBe(6100);
    expect(calls[1]!.deadlineMs).toBe(5600);
    // Room for the wrapper and a whole rule. At
    // 1,200 a delta that found a rule the reader passed often sent nothing.
    expect(calls[1]!.charBudget).toBe(2400);
  });

  it('gives a delta the short budget on a machine whose connection is known to hang', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('s6b', 'add a prisma migration for the payments table', path);
    // Two stalls in a row, just now: what `noteRecallStall` leaves behind.
    writeFileSync(
      join(harborDir, 'recall-stall.json'),
      JSON.stringify({ apiBase, stalls: 2, shortenedAt: Date.now() })
    );
    runHook('s6b', 'now wire the paypal webhook handler', path);

    const calls = bundleCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toHaveProperty('charBudget');
    // 1000 less the 400 ms margin.
    expect(calls[1]!.deadlineMs).toBe(600);
  });

  it('asks for a RESTORE rather than a re-rank of the noticing prompt', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('s6', 'start', path);
    appendFileSync(path, COMPACTION, 'utf8');
    runHook('s6', 'continue', path);

    const calls = bundleCalls();
    expect(calls[0]).not.toHaveProperty('restore'); // turn 1 still ranks
    expect(calls[1]).toMatchObject({ restore: true, taskContext: 'continue' });
  });

  it('keeps the session signature across a repair on a query-less turn', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('s7', 'prisma migration conventions', path);
    const seeded = marker('s7').signature ?? [];
    expect(seeded).toContain('prisma');

    appendFileSync(path, COMPACTION, 'utf8');
    // `thanks` is pure chatter: `buildRecallQuery` returns null for it.
    runHook('s7', 'thanks', path);

    expect(marker('s7').signature ?? []).toEqual(seeded);
  });

  /** And when the repair turn DOES carry a query, it folds rather than replaces. */
  it('folds a repair turn query into the signature instead of replacing it', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('s8', 'prisma migration conventions', path);
    appendFileSync(path, COMPACTION, 'utf8');
    runHook('s8', 'now the kafka consumer', path);

    const signature = marker('s8').signature ?? [];
    expect(signature).toContain('prisma'); // the old topic survives
    expect(signature).toContain('kafka'); // the new one is added
  });
});

describe('a delta request that fails', () => {
  it('lets the next prompt on the same topic ask again', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('s9', 'prisma migration conventions', path);
    const before = marker('s9').signature ?? [];

    const topic = 'the kafka consumer drops messages during a rebalance';
    writeFileSync(failFlag, '', 'utf8');
    appendFileSync(path, turn(topic), 'utf8');
    runHook('s9', topic, path);
    const afterFailure = outcomes('s9');
    expect(afterFailure[afterFailure.length - 1]).toBe('request-failed');
    expect(marker('s9').signature ?? []).toEqual(before);

    rmSync(failFlag);
    appendFileSync(path, turn(topic), 'utf8');
    runHook('s9', topic, path);
    const afterRetry = outcomes('s9');
    expect(afterRetry[afterRetry.length - 1]).toBe('delivered-delta');
    const calls = bundleCalls();
    expect(calls).toHaveLength(2);
    expect(String(calls[1]!.taskContext)).toContain('kafka');
  });
});

describe('what a delta asks the server', () => {
  it('sends the prompt as typed, not its token list', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('s10', 'prisma migration conventions', path);

    const topic = 'Why does the kafka consumer drop messages during a rebalance?';
    appendFileSync(path, turn(topic), 'utf8');
    runHook('s10', topic, path);

    const calls = bundleCalls();
    expect(calls).toHaveLength(2);
    // The delta's fingerprint, so this is the path under test.
    expect(calls[1]).toHaveProperty('charBudget');
    expect(calls[1]!.taskContext).toBe(topic);
  });

  it('sends the turn before it, and nothing on the first turn of a session', () => {
    const path = join(repo, 'session.jsonl');
    const said = (role: 'user' | 'assistant', text: string): string =>
      `${JSON.stringify({ type: role, message: { role, content: [{ type: 'text', text }] } })}\n`;
    writeFileSync(path, said('user', 'prisma migration conventions'), 'utf8');
    runHook('s11', 'prisma migration conventions', path);

    appendFileSync(path, said('assistant', 'Migrations are hand-written SQL here.'), 'utf8');
    const topic = 'Why does the kafka consumer drop messages during a rebalance?';
    runHook('s11', topic, path);

    const calls = bundleCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0]).not.toHaveProperty('conversation');
    expect(calls[1]).toHaveProperty('charBudget');
    expect(calls[1]!.conversation).toBe(
      'User: prisma migration conventions\nAssistant: Migrations are hand-written SQL here.'
    );
  });
});

describe('a chat carried into the prompt (a fork or an agent switch)', () => {
  /** What the Threads page sends: the earlier chat in its fence, then the person's words. */
  const carried = (words: string): string =>
    [
      '<carried_chat>',
      'This chat carries on from an earlier chat with you, "Cart". Here is that chat up to the point I am carrying on from:',
      '',
      '<earlier-chat>',
      'Me: always deploy the kafka consumer with terraform, never by hand',
      '',
      'You (Claude Code): Noted.',
      '</earlier-chat>',
      '',
      'Carry on from there. My next message follows this block.',
      '</carried_chat>',
      '',
      words,
    ].join('\n');

  it("searches on the person's own words, and the turn before it leaves the carried chat out", () => {
    const path = join(repo, 'session.jsonl');
    const said = (role: 'user' | 'assistant', text: string): string =>
      `${JSON.stringify({ type: role, message: { role, content: [{ type: 'text', text }] } })}\n`;
    const first = carried('prisma migration conventions for the cart');
    writeFileSync(path, said('user', first), 'utf8');
    runHook('s-carried', first, path);

    appendFileSync(path, said('assistant', 'Migrations are hand-written SQL here.'), 'utf8');
    const topic = 'Why does the payment webhook retry twice on a timeout?';
    runHook('s-carried', topic, path);

    const calls = bundleCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.taskContext).toBe('prisma migration conventions for the cart');
    expect(calls[1]!.conversation).toBe(
      'User: prisma migration conventions for the cart\nAssistant: Migrations are hand-written SQL here.'
    );
    for (const call of calls) expect(JSON.stringify(call)).not.toMatch(/terraform|carried_chat|earlier-chat/);
  });
});

describe("a delta names the session's own get_knowledge serves", () => {
  const getKnowledge = (id: string, key: string): string =>
    `${JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id, name: 'mcp__harbor__harbor_get_knowledge', input: {} }],
      },
    })}\n${JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: id,
            content: [{ type: 'text', text: `<knowledge_graph>\nharbor-served: ${key}\n</knowledge_graph>` }],
          },
        ],
      },
    })}\n`;

  it('sends the keys on later prompts, and keeps them past the bytes they came in', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('s12', 'prisma migration conventions', path);
    expect(bundleCalls()[0]).not.toHaveProperty('toolServedKeys');

    appendFileSync(path, getKnowledge('toolu_1', 'mcp-key-1'), 'utf8');
    const topic = 'Why does the kafka consumer drop messages during a rebalance?';
    appendFileSync(path, turn(topic), 'utf8');
    runHook('s12', topic, path);

    const next = 'How are the terraform workspaces split between staging and prod?';
    appendFileSync(path, turn(next), 'utf8');
    runHook('s12', next, path);

    const calls = bundleCalls();
    expect(calls).toHaveLength(3);
    expect(calls[1]!.toolServedKeys).toEqual(['mcp-key-1']);
    expect(calls[2]!.toolServedKeys).toEqual(['mcp-key-1']);
    expect((marker('s12') as { toolServedKeys?: string[] }).toolServedKeys).toEqual(['mcp-key-1']);
  });
});

describe('a thin prompt asks with the turn before it', () => {
  const said = (role: 'user' | 'assistant', text: string): string =>
    `${JSON.stringify({ type: role, message: { role, content: [{ type: 'text', text }] } })}\n`;
  const TURN =
    'User: prisma migration conventions\nAssistant: Next I wire the kafka consumer rebalance handler.';

  /** Turn 1 read, then the reply the thin prompt follows. */
  function startSession(sessionId: string, path: string): void {
    writeFileSync(path, said('user', 'prisma migration conventions'), 'utf8');
    runHook(sessionId, 'prisma migration conventions', path);
    appendFileSync(path, said('assistant', 'Next I wire the kafka consumer rebalance handler.'), 'utf8');
  }

  it('asks with the turn, says the prompt is thin, and gates on the turn words', () => {
    const path = join(repo, 'session.jsonl');
    startSession('st1', path);

    runHook('st1', 'continue', path);

    const calls = bundleCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toHaveProperty('charBudget');
    expect(calls[1]).toMatchObject({
      taskContext: 'continue',
      thinPrompt: true,
      conversation: TURN,
    });
    expect(rows('st1').at(-1)).toEqual({ outcome: 'delivered-delta', detail: 'thin' });
    expect(marker('st1').signature).toContain('kafka');
  });

  it('does not ask twice with the same turn', () => {
    const path = join(repo, 'session.jsonl');
    startSession('st2', path);
    runHook('st2', 'continue', path);

    runHook('st2', 'ok go', path);

    expect(bundleCalls()).toHaveLength(2);
    expect(rows('st2').at(-1)?.outcome).toBe('no-shift');
  });

  it('asks nothing when there is no turn to borrow', () => {
    const missing = join(repo, 'no-such-transcript.jsonl');
    runHook('st3', 'prisma migration conventions', missing);

    runHook('st3', 'ok so what now', missing);

    expect(bundleCalls()).toHaveLength(1);
    expect(rows('st3').at(-1)?.outcome).toBe('no-query');
  });

  it('keeps an empty thin answer out of the empty-ask cache', () => {
    const path = join(repo, 'session.jsonl');
    startSession('st4', path);
    writeFileSync(statusFlag, '204', 'utf8');

    runHook('st4', 'continue', path);

    expect(rows('st4').at(-1)).toEqual({ outcome: 'empty-bundle', detail: 'delta:204:thin' });
    const emptyAsk = (marker('st4') as { emptyAsk?: string[] }).emptyAsk ?? [];
    expect(emptyAsk).not.toContain('kafka');
  });

  it('asks with the turn on the first prompt of a resumed session', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(
      path,
      said('user', 'prisma migration conventions') +
        said('assistant', 'Next I wire the kafka consumer rebalance handler.'),
      'utf8'
    );

    runHook('st5', 'continue', path);

    const calls = bundleCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty('charBudget');
    expect(calls[0]).toMatchObject({ thinPrompt: true, conversation: TURN });
    expect(rows('st5').at(-1)).toEqual({ outcome: 'delivered', detail: 'thin' });
  });

  it('leaves a prompt with words of its own as it was', () => {
    const path = join(repo, 'session.jsonl');
    startSession('st6', path);

    runHook('st6', 'Why does the kafka consumer drop messages during a rebalance?', path);

    const calls = bundleCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1]).not.toHaveProperty('thinPrompt');
    expect(calls[1]!.conversation).toBe(TURN);
  });
});

describe('a delta the server answered with a fault', () => {
  it('files a 503 as a failed request, not as the server serving nothing', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('sf1', 'prisma migration conventions', path);

    writeFileSync(statusFlag, '503', 'utf8');
    const topic = 'the kafka consumer drops messages during a rebalance';
    appendFileSync(path, turn(topic), 'utf8');
    runHook('sf1', topic, path);

    const last = rows('sf1').at(-1);
    expect(last).toEqual({ outcome: 'request-failed', detail: 'delta:503' });
  });

  it('lets the next prompt on the same topic ask again', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('sf2', 'prisma migration conventions', path);
    const before = marker('sf2').signature ?? [];

    const topic = 'the kafka consumer drops messages during a rebalance';
    writeFileSync(statusFlag, '503', 'utf8');
    appendFileSync(path, turn(topic), 'utf8');
    runHook('sf2', topic, path);
    expect(marker('sf2').signature ?? []).toEqual(before);

    rmSync(statusFlag);
    appendFileSync(path, turn(topic), 'utf8');
    runHook('sf2', topic, path);
    expect(rows('sf2').at(-1)?.outcome).toBe('delivered-delta');
  });

  it('still files a 204 as an empty bundle', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('sf3', 'prisma migration conventions', path);

    writeFileSync(statusFlag, '204', 'utf8');
    appendFileSync(path, turn('the kafka consumer rebalance'), 'utf8');
    runHook('sf3', 'the kafka consumer drops messages during a rebalance', path);

    expect(rows('sf3').at(-1)).toEqual({ outcome: 'empty-bundle', detail: 'delta:204' });
  });
});

describe('a repair whose request failed', () => {
  it('tries once more on the next prompt', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('sr1', 'start', path);

    appendFileSync(path, COMPACTION, 'utf8');
    writeFileSync(failFlag, '', 'utf8');
    runHook('sr1', 'continue', path);
    expect(rows('sr1').at(-1)?.outcome).toBe('context-lost');

    rmSync(failFlag);
    appendFileSync(path, turn('more'), 'utf8');
    const repaired = runHook('sr1', 'continue', path);
    expect(injected(repaired)).toContain(BLOCK);
    expect(rows('sr1').at(-1)?.outcome).toBe('redelivered-after-compact');
  });

  it('gives up after that, rather than re-firing every prompt', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('sr2', 'start', path);

    appendFileSync(path, COMPACTION, 'utf8');
    writeFileSync(failFlag, '', 'utf8');
    runHook('sr2', 'continue', path); // attempt 0
    appendFileSync(path, turn('more'), 'utf8');
    runHook('sr2', 'continue', path); // attempt 1, the retry
    appendFileSync(path, turn('more still'), 'utf8');
    runHook('sr2', 'continue', path); // must not be a third

    expect(rows('sr2').filter((r) => r.outcome === 'context-lost')).toHaveLength(2);

    rmSync(failFlag);
    appendFileSync(path, turn('later'), 'utf8');
    runHook('sr2', 'continue', path);
    expect(rows('sr2').map((r) => r.outcome)).not.toContain('redelivered-after-compact');
  });

  it('does not retry when the server simply had nothing to restore', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('sr3', 'start', path);

    appendFileSync(path, COMPACTION, 'utf8');
    writeFileSync(statusFlag, '204', 'utf8');
    runHook('sr3', 'continue', path);
    expect(rows('sr3').at(-1)).toEqual({ outcome: 'context-lost', detail: 'redelivery:204' });

    appendFileSync(path, turn('more'), 'utf8');
    runHook('sr3', 'continue', path);
    expect(rows('sr3').filter((r) => r.outcome === 'context-lost')).toHaveLength(1);
  });
});

describe('what the person is told when recall fails', () => {
  it('says so, once', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('sn1', 'prisma migration conventions', path);

    writeFileSync(failFlag, '', 'utf8');
    appendFileSync(path, turn('the kafka consumer rebalance'), 'utf8');
    const first = runHook('sn1', 'the kafka consumer drops messages on rebalance', path);
    expect(spoken(first)).toContain('No Harbor context this turn');

    appendFileSync(path, turn('and the schema registry'), 'utf8');
    const second = runHook('sn1', 'and now the avro schema registry version check', path);
    expect(spoken(second)).not.toContain('No Harbor context this turn');
  });

  it('stays quiet when the server served nothing on purpose', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('sn2', 'prisma migration conventions', path);

    writeFileSync(statusFlag, '204', 'utf8');
    appendFileSync(path, turn('the kafka consumer rebalance'), 'utf8');
    const said = runHook('sn2', 'the kafka consumer drops messages on rebalance', path);
    expect(spoken(said)).not.toContain('No Harbor context');
  });

  it('does not send the reader to a command that is not there', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    writeFileSync(failFlag, '', 'utf8');
    const said = spoken(runHook('sn3', 'prisma migration conventions', path));

    expect(said).toContain('No Harbor context this turn');
    expect(said).toContain('Run `harbor doctor` to check the connection.');
    expect(said).not.toMatch(/--recall/);
  });

  it('says Harbor could not be reached, and keeps the error code in the log only', async () => {
    const closed = await new Promise<number>((done) => {
      const probe = createNetServer().listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as { port: number };
        probe.close(() => done(port));
      });
    });
    writeFileSync(
      join(harborDir, 'synced-origins.json'),
      JSON.stringify({ apiBase: `http://127.0.0.1:${closed}/v1`, origins: [ORIGIN] })
    );
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    const said = spoken(runHook('sn5', 'prisma migration conventions', path));

    expect(said).toBe(
      "⚓ No Harbor context this turn: Harbor could not be reached. The agent is answering without your rules. Run `harbor doctor` to check the connection."
    );
    expect(rows('sn5')).toEqual([{ outcome: 'request-failed', detail: 'first:ECONNREFUSED' }]);
  });

  it('says Harbor ran into an error when it answered with one, without the status', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    writeFileSync(statusFlag, '500', 'utf8');
    const said = spoken(runHook('sn6', 'prisma migration conventions', path));

    expect(said).toContain("No Harbor context this turn: Harbor's server ran into an error.");
    expect(said).toContain('Run `harbor doctor` to see why.');
    expect(said).not.toContain('500');
    expect(rows('sn6')).toEqual([{ outcome: 'request-failed', detail: 'first:500' }]);
  });

  it.each(['401', '403'])('says the sign-in was not accepted on a %s, not that the server failed', (status) => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    writeFileSync(statusFlag, status, 'utf8');
    const said = spoken(runHook(`sn7-${status}`, 'prisma migration conventions', path));

    expect(said).toBe(
      "⚓ No Harbor context this turn: Harbor did not accept this machine's sign-in. The agent is answering without your rules. Run `harbor doctor` to see why."
    );
    expect(rows(`sn7-${status}`)).toEqual([{ outcome: 'request-failed', detail: `first:${status}` }]);
  });
});

describe('the fields a later write must not drop', () => {
  it('says it once across a session that failed, recovered and failed again', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');

    // Turn 1 must SUCCEED, and that is the whole setup rather than scene
    // dressing: a failed first read deliberately writes no marker, so it has
    // nowhere to stamp the latch and this test would pass against a session
    // that never had one. The latch has to exist before the erasure can be
    // shown.
    runHook('sn4', 'prisma migration conventions', path);

    writeFileSync(failFlag, '', 'utf8');
    appendFileSync(path, turn('the kafka consumer rebalance'), 'utf8');
    expect(spoken(runHook('sn4', 'the kafka consumer drops messages on rebalance', path))).toContain(
      'No Harbor context this turn'
    );
    expect(typeof marker('sn4').failureNoticedAt).toBe('string');

    rmSync(failFlag);
    appendFileSync(path, turn('the avro schema registry'), 'utf8');
    runHook('sn4', 'now the avro schema registry version check', path);
    expect(typeof marker('sn4').failureNoticedAt).toBe('string');

    writeFileSync(failFlag, '', 'utf8');
    appendFileSync(path, turn('the outbox drain'), 'utf8');
    const again = runHook('sn4', 'and the transactional outbox drain job', path);
    expect(spoken(again)).not.toContain('No Harbor context this turn');
  });

  it('keeps the repair counter across a successful read', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('sn5', 'start', path);

    appendFileSync(path, COMPACTION, 'utf8');
    writeFileSync(failFlag, '', 'utf8');
    runHook('sn5', 'continue', path);
    expect(marker('sn5').redeliveryAttempts).toBe(1);

    rmSync(failFlag);
    appendFileSync(path, turn('more'), 'utf8');
    runHook('sn5', 'continue', path);
    expect(marker('sn5').redeliveryAttempts).toBe(0);
  });
});

describe('harbor does not ask harbor', () => {
  const CAPTURE_TRIGGER_PROMPT =
    'Capture pass: call harbor_record_learning for anything DURABLE + OURS + ' +
    'COSTLY from this session (see <capture_bar>): zero is the normal outcome; ' +
    'if nothing qualifies, just finish.';

  it('sends NO session-bundle request for the capture trigger turn', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start the work'), 'utf8');

    expect(injected(runHook('s1', 'start the work', path))).toContain(BLOCK);
    const afterFirst = bundleCalls().length;
    expect(afterFirst).toBe(1);

    appendFileSync(path, turn(CAPTURE_TRIGGER_PROMPT), 'utf8');
    runHook('s1', CAPTURE_TRIGGER_PROMPT, path);

    expect(bundleCalls()).toHaveLength(afterFirst);
    expect(outcomes('s1')).toContain('self-echo');
  });

  it('gates on the trigger even when it is the session FIRST prompt', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn(CAPTURE_TRIGGER_PROMPT), 'utf8');

    runHook('s2', CAPTURE_TRIGGER_PROMPT, path);

    expect(bundleCalls()).toHaveLength(0);
    expect(outcomes('s2')).toEqual(['self-echo']);
  });

  it('still recalls on the NEXT real prompt, the gate is per turn', () => {
    // The control arm. A gate that latched would silence the rest of the
    // session, which is the failure mode worth more than the trip it saves.
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn(CAPTURE_TRIGGER_PROMPT), 'utf8');
    runHook('s3', CAPTURE_TRIGGER_PROMPT, path);
    expect(bundleCalls()).toHaveLength(0);

    appendFileSync(path, turn('now fix the prisma migration on staging'), 'utf8');
    runHook('s3', 'now fix the prisma migration on staging', path);

    expect(bundleCalls()).toHaveLength(1);
  });

  it('does not gate a person ASKING about the capture pass', () => {
    // Anchored at the start, so a real question that mentions the trigger is a
    // real question. Without this arm the gate would fire on any mention of the topic.
    const asked =
      'why does the capture pass call harbor_record_learning and then record nothing?';
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn(asked), 'utf8');

    runHook('s4', asked, path);

    expect(bundleCalls()).toHaveLength(1);
    expect(outcomes('s4')).not.toContain('self-echo');
  });
});

describe('a host notice is not a prompt', () => {
  const NOTICE =
    '<task-notification>\n<task-id>b8vqsvlhh</task-id>\n<output-file>/private/tmp/claude-501/tasks/b8vqsvlhh.output</output-file>\n' +
    '<status>completed</status>\n<summary>Background command "render the 4K film" completed (exit code 0)</summary>\n</task-notification>';
  const PEER =
    'Another Claude session sent a message:\n<agent-message from="a948dfde939dac72e">\n[Subagent hand-back] The research file is written.\n</agent-message>';

  it('makes no request at all and writes no marker when it is the first thing the hook sees', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn(NOTICE), 'utf8');

    expect(runHook('hn1', NOTICE, path).trim()).toBe('');

    expect(requestsSeen()).toEqual([]);
    expect(outcomes('hn1')).toEqual(['host-notice']);
    expect(existsSync(join(harborDir, 'cli-sessions', 'hn1.json'))).toBe(false);
  });

  it('leaves the topic signature alone mid-session, and the next real prompt still recalls', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start the payments webhook work'), 'utf8');
    expect(injected(runHook('hn2', 'start the payments webhook work', path))).toContain(BLOCK);
    const signature = marker('hn2').signature;
    const requests = requestsSeen().length;

    appendFileSync(path, turn(NOTICE), 'utf8');
    runHook('hn2', NOTICE, path);

    expect(requestsSeen()).toHaveLength(requests);
    expect(marker('hn2').signature).toEqual(signature);
    expect(outcomes('hn2')).toEqual(['delivered', 'host-notice']);

    appendFileSync(path, turn('now fix the prisma migration on staging'), 'utf8');
    runHook('hn2', 'now fix the prisma migration on staging', path);
    expect(bundleCalls()).toHaveLength(2);
  });

  it('treats a peer reporting back the same way', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn(PEER), 'utf8');

    runHook('hn3', PEER, path);

    expect(requestsSeen()).toEqual([]);
    expect(outcomes('hn3')).toEqual(['host-notice']);
  });

  it('still recalls for a person whose message opens with a tag', () => {
    // The control arm: the gate matches the host's frames, not any `<`.
    const asked = '<Button> in the payments header is misaligned, fix it';
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn(asked), 'utf8');

    runHook('hn4', asked, path);

    expect(bundleCalls()).toHaveLength(1);
    expect(outcomes('hn4')).not.toContain('host-notice');
  });
});

/**
 * The bundle names the agent, so the server can leave
 * out the rules it already read from the repo's root rules file. A wrong name
 * would hide a rule, so the hook names one only from its transcript layout.
 */
describe('the bundle names the agent it runs under', () => {
  const UUID = '0b6f1a2e-3c4d-4e5f-8a9b-0c1d2e3f4a5b';

  function firstAgent(transcriptPath: string): unknown {
    mkdirSync(join(transcriptPath, '..'), { recursive: true });
    writeFileSync(transcriptPath, turn('start the work'), 'utf8');
    runHook(`s-agent-${bundleCalls().length}`, 'start the work', transcriptPath);
    return bundleCalls().at(-1)?.agent;
  }

  it('says claude for a Claude Code transcript', () => {
    expect(
      firstAgent(join(home, '.claude', 'projects', '-tmp-repo', `${UUID}.jsonl`))
    ).toBe('claude');
  });

  it('says codex for a Codex rollout', () => {
    expect(
      firstAgent(
        join(home, '.codex', 'sessions', '2026', '10', '11', `rollout-2026-10-11T10-00-00-${UUID}.jsonl`)
      )
    ).toBe('codex');
  });

  it('names none when the layout proves nothing', () => {
    expect(firstAgent(join(repo, 'session.jsonl'))).toBeNull();
  });
});

// The Stop hook sends its short capture line only to an
// agent that provably holds the capture bar, so the bar has to come back after a
// compaction, and the marker has to say when it went out.
describe('the capture bar survives a compaction', () => {
  const BAR_OPEN = '<capture_bar>';
  const barAt = (sessionId: string): unknown =>
    (JSON.parse(readFileSync(join(harborDir, 'cli-sessions', `${sessionId}.json`), 'utf8')) as {
      barAt?: unknown;
    }).barAt;

  it('goes out on turn 1, is stamped, and is not repeated on a quiet turn', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start the work'), 'utf8');

    expect(injected(runHook('bar1', 'start the work', path))).toContain(BAR_OPEN);
    expect(typeof barAt('bar1')).toBe('string');

    appendFileSync(path, turn('start the work'), 'utf8');
    expect(injected(runHook('bar1', 'start the work', path))).not.toContain(BAR_OPEN);
  });

  it('comes back on the first prompt after the host latches a compaction, once', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('bar2', 'start', path);
    const first = barAt('bar2');

    runCompactHook('bar2', path);
    const after = injected(runHook('bar2', 'continue', path));
    expect(after).toContain(BAR_OPEN);
    expect(barAt('bar2')).not.toBe(first);

    expect(injected(runHook('bar2', 'continue', path))).not.toContain(BAR_OPEN);
  });

  it('comes back when only the transcript shows the compaction', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('bar3', 'start', path);
    appendFileSync(path, COMPACTION, 'utf8');

    expect(injected(runHook('bar3', 'continue', path))).toContain(BAR_OPEN);
  });

  it('goes out once to a session from before the stamp existed', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('bar4', 'start', path);
    // A marker an older CLI wrote: no `barAt`.
    const file = join(harborDir, 'cli-sessions', 'bar4.json');
    const old = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    delete old.barAt;
    writeFileSync(file, JSON.stringify(old), 'utf8');

    expect(injected(runHook('bar4', 'continue', path))).toContain(BAR_OPEN);
    expect(injected(runHook('bar4', 'continue', path))).not.toContain(BAR_OPEN);
  });

  /**
   * Under Cursor an edit can repair the compaction first (`restoreLostContext`
   * clears `contextReset`) without re-sending the bar. So the compaction itself
   * drops the stamp, and the latch being cleared later cannot bring it back.
   */
  it('a compaction drops the stamp, so clearing the latch alone does not restore it', () => {
    const path = join(repo, 'session.jsonl');
    writeFileSync(path, turn('start'), 'utf8');
    runHook('bar5', 'start', path);
    expect(typeof barAt('bar5')).toBe('string');

    runCompactHook('bar5', path);
    expect(barAt('bar5')).toBeUndefined();

    // What Cursor's edit-time repair writes: the latch cleared, nothing else.
    const file = join(harborDir, 'cli-sessions', 'bar5.json');
    const marker = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    delete marker.contextReset;
    writeFileSync(file, JSON.stringify(marker), 'utf8');

    expect(injected(runHook('bar5', 'continue', path))).toContain(BAR_OPEN);
    expect(typeof barAt('bar5')).toBe('string');
  });

  /** A Cursor below 3.17 drops what its prompt event returns (`cursorDropsNotes`). */
  it('is not stamped as held when an old Cursor prompt event carried it', () => {
    const runCursor = (sessionId: string, prompt: string, version: string): string =>
      spawnSync(process.execPath, [HOOK_PATH], {
        input: JSON.stringify({
          session_id: sessionId,
          hook_event_name: prompt === '' ? 'sessionStart' : 'beforeSubmitPrompt',
          cursor_version: version,
          workspace_roots: [repo],
          ...(prompt === '' ? {} : { prompt }),
        }),
        encoding: 'utf8',
        env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
      }).stdout ?? '';
    const said = (stdout: string): string =>
      stdout.trim() === '' ? '' : ((JSON.parse(stdout) as { additional_context?: string }).additional_context ?? '');

    // sessionStart delivers on every Cursor, so turn 1 is stamped.
    expect(said(runCursor('bar6', '', '3.16.0'))).toContain(BAR_OPEN);
    expect(typeof barAt('bar6')).toBe('string');

    runCompactHook('bar6', '');
    // A Cursor without prompt context: the bar is offered, but it never arrives, so no stamp.
    expect(said(runCursor('bar6', 'continue', '3.16.0'))).toContain(BAR_OPEN);
    expect(barAt('bar6')).toBeUndefined();

    // A Cursor that takes prompt context is stamped.
    runCompactHook('bar7', '');
    expect(said(runCursor('bar7', 'continue', '3.17.21'))).toContain(BAR_OPEN);
    expect(typeof barAt('bar7')).toBe('string');
  });
});
