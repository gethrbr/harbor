import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const HOOK_PATH = fileURLToPath(
  new URL('../../hooks/session-context.mjs', import.meta.url)
);
const ORIGIN = 'https://github.com/acme/stall';
const MCP_KEY = 'harbor';
const BLOCK = '<knowledge_graph>\n- [#1][conv] always update the plan docs\n</knowledge_graph>';

/** The full first-read budget, `FIRST_READ_TIMEOUT_MS` in `_shared.mjs`. */
const FULL_BUDGET_MS = 6500;
/*
 * The short budget, `STALLED_READ_TIMEOUT_MS`, is 1000 ms. It is not a constant
 * here because nothing asserts it directly: the bands below are what the timings
 * are judged against, and a second copy of the number would be free to drift.
 */
/**
 * The band each budget has to land in, chosen against the gap they have to be
 * told apart by (6500 vs 1000). Wide enough that a loaded CI box spawning
 * `node` does not flip a verdict, narrow enough that it cannot confuse the two.
 */
const PAID_FULL_MS = 5000;
const PAID_SHORT_MS = 3000;

let home: string;
let repo: string;
let harborDir: string;
let server: ChildProcess;
let apiBase: string;
/** While this file exists the stub accepts a bundle request and never answers. */
let hangFlag: string;
/** While this file exists the stub destroys the socket mid-flight. */
let resetFlag: string;

const STUB_SOURCE = `
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
// \`node -e\` leaves no script path in argv, so the extras start at [1].
const block = process.argv[1];
const hangFlag = process.argv[2];
const resetFlag = process.argv[3];
// Hung sockets are held in this array on purpose. Letting the request object
// fall out of scope is not the same as keeping the connection open, and a
// garbage-collected socket would close and reach the hook as a reset, which is
// the exact fault this file needs to keep separate.
const held = [];
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url.endsWith('/context/session-bundle')) {
      if (existsSync(hangFlag)) {
        held.push(res);
        return;
      }
      if (existsSync(resetFlag)) {
        req.socket.destroy();
        return;
      }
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
  home = await mkdtemp(join(tmpdir(), 'harbor-stall-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-stall-repo-'));
  harborDir = join(home, '.harbor');
  hangFlag = join(repo, 'hang-bundle-requests');
  resetFlag = join(repo, 'reset-bundle-requests');

  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });

  server = spawn(
    process.execPath,
    ['--input-type=module', '-e', STUB_SOURCE, BLOCK, hangFlag, resetFlag],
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

/** One prompt, as the host runs it. Returns what it cost and what it said. */
function prompt(sessionId: string, text: string): { ms: number; said: string } {
  const started = Date.now();
  const result = spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify({ session_id: sessionId, cwd: repo, prompt: text }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  const ms = Date.now() - started;
  const stdout = result.stdout ?? '';
  const said =
    stdout.trim() === ''
      ? ''
      : ((JSON.parse(stdout) as { systemMessage?: string }).systemMessage ?? '');
  return { ms, said };
}

const stallPath = (): string => join(harborDir, 'recall-stall.json');

const stallRecord = (): {
  apiBase?: string;
  stalls?: number;
  shortenedAt?: number;
  noticedAt?: string;
} | null =>
  existsSync(stallPath())
    ? (JSON.parse(readFileSync(stallPath(), 'utf8')) as {
        apiBase?: string;
        stalls?: number;
        shortenedAt?: number;
        noticedAt?: string;
      })
    : null;

/** This session's outcome rows with their `detail`, in order. */
function rows(sessionId: string): Array<{ outcome: string; detail?: string }> {
  const path = join(harborDir, 'recall-outcomes.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { sessionId: string; outcome: string; detail?: string })
    .filter((r) => r.sessionId === sessionId)
    .map(({ outcome, detail }) => ({ outcome, detail }));
}

function seedStall(base = apiBase, shortenedAt = Date.now()): void {
  writeFileSync(
    join(harborDir, 'recall-stall.json'),
    JSON.stringify({ apiBase: base, stalls: 2, shortenedAt }),
    'utf8'
  );
}

describe('a connection that hangs', () => {
  it(
    'stops charging every prompt the full budget',
    () => {
      writeFileSync(hangFlag, '', 'utf8');

      // The two that teach the machine. Both pay in full, and they must: one
      // slow round trip is not a network, and shortening on the first would
      // turn the server's own slow bundles into no bundle at all.
      const first = prompt('stall-1', 'set up the payments webhook');
      const second = prompt('stall-2', 'now the refund path');
      expect(first.ms).toBeGreaterThan(PAID_FULL_MS);
      expect(second.ms).toBeGreaterThan(PAID_FULL_MS);
      expect(first.ms).toBeLessThan(FULL_BUDGET_MS + 4000);

      const third = prompt('stall-3', 'and the retry emails');
      const fourth = prompt('stall-4', 'and the receipts');
      expect(third.ms).toBeLessThan(PAID_SHORT_MS);
      expect(fourth.ms).toBeLessThan(PAID_SHORT_MS);

      // The streak saturates rather than tallies: what the file holds is a
      // state, and `stalls: 47` would mean nothing more than `stalls: 2`.
      expect(stallRecord()).toMatchObject({ apiBase, stalls: 2 });

      // And the log can still tell the two events apart, which matters because
      // a burst of 1 s timeouts would otherwise read as a worsening outage at
      // exactly the moment the budget is short.
      expect(rows('stall-1')[0]?.detail).toBe('first:timeout');
      expect(rows('stall-3')[0]?.detail).toBe('first:timeout:short');
    },
    60_000
  );

  it(
    'tells the person it stopped waiting, rather than reporting an outage',
    () => {
      writeFileSync(hangFlag, '', 'utf8');
      seedStall();

      const { said } = prompt('say-1', 'set up the payments webhook');
      expect(said).toContain('No Harbor context this turn');
      expect(said).toContain('hung twice');
      expect(said).toContain('1s');
      expect(stallRecord()?.noticedAt).toEqual(expect.any(String));

      const next = prompt('say-2', 'keep going').said;
      expect(next).toContain('No Harbor context this turn');
      expect(next).not.toContain('hung twice');
    },
    30_000
  );

  it(
    'takes one full-budget probe again after the recheck interval',
    () => {
      writeFileSync(hangFlag, '', 'utf8');
      // Six minutes ago, past `STALL_RECHECK_INTERVAL_MS`.
      seedStall(apiBase, Date.now() - 6 * 60 * 1000);

      expect(prompt('probe-1', 'set up the payments webhook').ms).toBeGreaterThan(
        PAID_FULL_MS
      );
      // A probe that also stalls falls straight back to the short budget.
      expect(prompt('probe-2', 'now the refund path').ms).toBeLessThan(PAID_SHORT_MS);
    },
    60_000
  );
});

describe('what does not earn the short budget', () => {
  it(
    'forgets the streak as soon as the connection answers',
    () => {
      seedStall();
      prompt('mix-1', 'set up the payments webhook');
      expect(stallRecord()).toBeNull();
    },
    30_000
  );

  it(
    'does not count a socket that was destroyed, which was already cheap',
    () => {
      writeFileSync(resetFlag, '', 'utf8');
      const first = prompt('reset-1', 'set up the payments webhook');
      const second = prompt('reset-2', 'now the refund path');

      // A reset comes back in well under a second on its own. Shortening the
      // budget for it buys the person nothing and costs the next slow-but-real
      // bundle, so the streak stays empty however many of these arrive.
      expect(first.ms).toBeLessThan(PAID_SHORT_MS);
      expect(second.ms).toBeLessThan(PAID_SHORT_MS);
      expect(stallRecord()).toBeNull();
      expect(rows('reset-1')[0]?.outcome).toBe('request-failed');
    },
    30_000
  );

  it(
    'does not inherit another backend url',
    () => {
      writeFileSync(hangFlag, '', 'utf8');
      // A person who was on a stalled VPN must not carry it into the office,
      // and a local backend must not inherit production's outage.
      seedStall(`${apiBase}/somewhere-else`);

      expect(prompt('other-1', 'set up the payments webhook').ms).toBeGreaterThan(
        PAID_FULL_MS
      );
    },
    60_000
  );
});
