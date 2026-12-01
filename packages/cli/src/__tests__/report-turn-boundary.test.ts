import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const HOOK_PATH = fileURLToPath(
  new URL('../../hooks/session-report.mjs', import.meta.url)
);
const CAPTURE_HOOK_PATH = fileURLToPath(
  new URL('../../hooks/session-capture.mjs', import.meta.url)
);
const ORIGIN = 'https://github.com/acme/repo';

let home: string;
let workdir: string;
let harborDir: string;
let server: ChildProcess;
let apiBase: string;
let callLog: string;
let transcriptPath: string;

/** Same reason as `recall-redelivery.test.ts`: `spawnSync` blocks our loop. */
const STUB_SOURCE = `
import { createServer } from 'node:http';
import { appendFileSync, existsSync } from 'node:fs';
const log = process.argv[1];
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url.endsWith('/context/session-report')) {
      appendFileSync(log, body + '\\n');
      // A file beside the log turns the report route into a failing server.
      if (existsSync(log + '.fail')) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: true, reinforced: 1, cited: 0 }));
  });
}).listen(0, '127.0.0.1', function () {
  process.stdout.write('PORT ' + this.address().port + '\\n');
});
`;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-report-home-'));
  workdir = await mkdtemp(join(tmpdir(), 'harbor-report-work-'));
  harborDir = join(home, '.harbor');
  callLog = join(workdir, 'report-calls.jsonl');
  writeFileSync(callLog, '', 'utf8');

  server = spawn(
    process.execPath,
    ['--input-type=module', '-e', STUB_SOURCE, callLog],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );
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
        harbor: {
          type: 'http',
          headers: { Authorization: 'Bearer test-token' },
        },
      },
    })
  );
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase, origins: [ORIGIN] })
  );

  transcriptPath = join(workdir, 'session.jsonl');
  writeFileSync(
    transcriptPath,
    `${JSON.stringify({
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'done. harbor-applied: #3' }],
      },
    })}\n`,
    'utf8'
  );
});

afterEach(async () => {
  server.kill();
  await rm(home, { recursive: true, force: true });
  await rm(workdir, { recursive: true, force: true });
});

function seedMarker(sessionId: string): void {
  mkdirSync(join(harborDir, 'cli-sessions'), { recursive: true });
  writeFileSync(
    join(harborDir, 'cli-sessions', `${sessionId}.json`),
    JSON.stringify({
      sessionId,
      createdAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      reported: false,
      transcriptPath,
      deliveredAt: new Date().toISOString(),
    })
  );
}

function runHook(
  sessionId: string,
  event: string,
  hookPath = HOOK_PATH,
  extra: Record<string, unknown> = {}
): void {
  spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify({
      session_id: sessionId,
      hook_event_name: event,
      transcript_path: transcriptPath,
      ...extra,
    }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
}

function reports(): Array<Record<string, unknown>> {
  if (!existsSync(callLog)) return [];
  return readFileSync(callLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function readSessionMarker(sessionId: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join(harborDir, 'cli-sessions', `${sessionId}.json`), 'utf8')
  ) as Record<string, unknown>;
}

function markerReported(sessionId: string): boolean {
  return readSessionMarker(sessionId).reported === true;
}

/** The end of a turn: `session-capture.mjs` on Stop, as every host runs it. */
function endTurn(sessionId: string, extra: Record<string, unknown> = {}): void {
  runHook(sessionId, 'Stop', CAPTURE_HOOK_PATH, extra);
}

/** The agent writes one more message into the transcript. */
function appendAssistant(text: string): void {
  writeFileSync(
    transcriptPath,
    `${readFileSync(transcriptPath, 'utf8')}${JSON.stringify({
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    })}\n`,
    'utf8'
  );
}

describe('session-report on a Codex turn boundary (Stop)', () => {
  it('sends nothing: the end-of-turn report is the capture hook\'s', () => {
    seedMarker('codex-1');
    runHook('codex-1', 'Stop');

    expect(reports()).toHaveLength(0);
  });

  it('leaves the session open for the drain to close properly', () => {
    seedMarker('codex-3');
    runHook('codex-3', 'Stop');

    expect(markerReported('codex-3')).toBe(false);
  });
});

describe('the end-of-turn report (session-capture on Stop)', () => {
  it('files the citation at the end of the turn, on every host', () => {
    seedMarker('turn-1');
    endTurn('turn-1');

    const sent = reports();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ sessionId: 'turn-1', citedOrdinals: [3] });
    expect(sent[0]).not.toHaveProperty('interim');
  });

  it('never marks the session reported, and remembers what landed', () => {
    seedMarker('turn-2');
    endTurn('turn-2');

    expect(markerReported('turn-2')).toBe(false);
    expect(readSessionMarker('turn-2').reportKey).toEqual(expect.any(String));
  });

  it('sends nothing at a turn end that has nothing new to say', () => {
    seedMarker('turn-3');
    endTurn('turn-3');
    endTurn('turn-3');

    expect(reports()).toHaveLength(1);
  });

  it('sends again when the agent cites something new', () => {
    seedMarker('turn-4');
    endTurn('turn-4');
    appendAssistant('also. harbor-applied: #4');
    endTurn('turn-4');

    const sent = reports();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ citedOrdinals: [3, 4] });
  });

  it('sends again after a new serve, even with nothing new cited', () => {
    seedMarker('turn-5');
    endTurn('turn-5');
    const marker = readSessionMarker('turn-5');
    writeFileSync(
      join(harborDir, 'cli-sessions', 'turn-5.json'),
      JSON.stringify({ ...marker, deliveredAt: new Date(Date.now() + 1000).toISOString() })
    );
    endTurn('turn-5');

    expect(reports()).toHaveLength(2);
  });

  it('sends a report that did not land again at the next turn end', () => {
    seedMarker('turn-6');
    writeFileSync(`${callLog}.fail`, '', 'utf8');
    endTurn('turn-6');
    expect(readSessionMarker('turn-6')).not.toHaveProperty('reportKey');

    rmSync(`${callLog}.fail`, { force: true });
    endTurn('turn-6');

    expect(reports()).toHaveLength(2);
    expect(readSessionMarker('turn-6').reportKey).toEqual(expect.any(String));
  });

  it('sends nothing for a session that never read a bundle (no marker, no egress)', () => {
    endTurn('turn-7');

    expect(reports()).toHaveLength(0);
  });
});

describe('the final message from the Stop payload', () => {
  it('counts its citation when the transcript has not caught up', () => {
    seedMarker('late-1');
    endTurn('late-1', { last_assistant_message: 'done. harbor-applied: #5' });

    expect(reports()[0]).toMatchObject({ citedOrdinals: [3, 5] });
  });

  it('adds nothing when the transcript already holds it', () => {
    seedMarker('late-2');
    endTurn('late-2', { last_assistant_message: 'done. harbor-applied: #3' });

    expect(reports()[0]).toMatchObject({ citedOrdinals: [3] });
  });

  it('lets the close go with no request once the transcript catches up', () => {
    seedMarker('late-3');
    endTurn('late-3', { last_assistant_message: 'done. harbor-applied: #5' });
    appendAssistant('done. harbor-applied: #5');
    runHook('late-3', 'SessionEnd');

    expect(reports()).toHaveLength(1);
    expect(markerReported('late-3')).toBe(true);
  });

  it('ignores a quoted marker in it, as in the transcript', () => {
    seedMarker('late-4');
    endTurn('late-4', { last_assistant_message: 'the line is `harbor-applied: #9`' });

    expect(reports()[0]).toMatchObject({ citedOrdinals: [3] });
  });
});

describe('SessionEnd after the end-of-turn report', () => {
  it('closes with no request when the last turn already said it all', () => {
    seedMarker('close-1');
    endTurn('close-1');
    expect(reports()).toHaveLength(1);
    runHook('close-1', 'SessionEnd');

    expect(reports()).toHaveLength(1);
    expect(markerReported('close-1')).toBe(true);
  });

  it('still sends when the transcript moved on after the last turn report', () => {
    seedMarker('close-2');
    endTurn('close-2');
    appendAssistant('one more. harbor-applied: #8');
    runHook('close-2', 'SessionEnd');

    const sent = reports();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ citedOrdinals: [3, 8] });
    expect(markerReported('close-2')).toBe(true);
  });

  it('still sends when the last turn report did not land', () => {
    seedMarker('close-3');
    writeFileSync(`${callLog}.fail`, '', 'utf8');
    endTurn('close-3');
    rmSync(`${callLog}.fail`, { force: true });
    runHook('close-3', 'SessionEnd');

    expect(reports()).toHaveLength(2);
    expect(markerReported('close-3')).toBe(true);
  });
});

describe('session-report on a real close (SessionEnd)', () => {
  it('scrapes and files the citation, unchanged', () => {
    seedMarker('claude-1');
    runHook('claude-1', 'SessionEnd');

    const sent = reports();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ citedOrdinals: [3] });
    expect(sent[0]).not.toHaveProperty('interim');
  });

  it('marks the session reported so the drain skips it', () => {
    seedMarker('claude-2');
    runHook('claude-2', 'SessionEnd');

    expect(markerReported('claude-2')).toBe(true);
  });

  /** Cursor's `sessionEnd` normalises to the same event and takes the same path. */
  it('treats Cursor sessionEnd as a close', () => {
    seedMarker('cursor-1');
    runHook('cursor-1', 'sessionEnd');

    expect(reports()[0]).toMatchObject({ citedOrdinals: [3] });
    expect(markerReported('cursor-1')).toBe(true);
  });

  /**
   * A number a `harbor_get_knowledge` block
   * rendered leaves `citedOrdinals` and rides under the key that block printed.
   * The hook's own number stays exactly where it was.
   */
  it('files tool-served numbers under the key the tool block printed', () => {
    const block =
      '<knowledge_graph>\nharbor-served: mcp-sess-9\n- [#5] a fact\n</knowledge_graph>';
    writeFileSync(
      transcriptPath,
      [
        {
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_k',
                name: 'mcp__harbor__harbor_get_knowledge',
                input: {},
              },
            ],
          },
        },
        {
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_k',
                content: [{ type: 'text', text: block }],
              },
            ],
          },
        },
        {
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'done. harbor-applied: #3 #5' }],
          },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
      'utf8'
    );
    seedMarker('claude-3');
    runHook('claude-3', 'SessionEnd');

    expect(reports()[0]).toMatchObject({
      citedOrdinals: [3],
      mcpServed: [{ sessionKey: 'mcp-sess-9', ordinals: [5] }],
    });
  });

  /** Like `learningRefs`: a list to file, not a rate, so an empty one is not sent. */
  it('omits mcpServed when no tool block owns a cited number', () => {
    seedMarker('claude-4');
    runHook('claude-4', 'SessionEnd');

    expect(reports()[0]).toMatchObject({ citedOrdinals: [3] });
    expect(reports()[0]).not.toHaveProperty('mcpServed');
  });
});

describe('the noise and wrong parts of the sign-off', () => {
  it('sends them beside the citation at the end of the turn', () => {
    appendAssistant('harbor-applied: #3 · noise: #1 · wrong: #2 (moved to Redis 7)');
    seedMarker('verdict-1');
    endTurn('verdict-1');

    expect(reports()[0]).toMatchObject({
      citedOrdinals: [3],
      noiseOrdinals: [1],
      wrongFlags: [{ ordinal: 2, reason: 'moved to Redis 7' }],
    });
  });

  /** A list to file, like `mcpServed`: none given, none sent, and the report key is unchanged. */
  it('omits both when the agent gave neither', () => {
    seedMarker('verdict-2');
    endTurn('verdict-2');

    expect(reports()[0]).not.toHaveProperty('noiseOrdinals');
    expect(reports()[0]).not.toHaveProperty('wrongFlags');
  });
});
