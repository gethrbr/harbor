import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error: a plain `.mjs` with no types, imported on purpose. The hooks ship as
// built JavaScript, and this is the parser they run.
import { shellReadPath } from '../../hooks/_shared.mjs';

const TOOL_HOOK = fileURLToPath(
  new URL('../../hooks/session-toolcontext.mjs', import.meta.url)
);
const ORIGIN = 'https://github.com/acme/repo';
const PLAN = 'docs/payments/REFUND_WEBHOOK_PLAN.md';
const PLAN_TEXT =
  '# Refund webhook plan\n\nVerify the PayPal signature before the refund ledger write, and replay duplicates safely.\n';
const BLOCK =
  '<knowledge_graph>\n- [#1][conv] Verify the PayPal signature on every refund webhook before the ledger write.\n</knowledge_graph>';

let home: string;
let repo: string;
let harborDir: string;
let server: ChildProcess;
let callLog: string;
/** What the stub answers a bundle with: `block` (the default), `empty` or `nearby`. */
let modeFile: string;

/** Same reason as `recall-redelivery.test.ts`: `spawnSync` blocks our loop. */
const STUB_SOURCE = `
import { createServer } from 'node:http';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const log = process.argv[1];
const block = process.argv[2];
const modeFile = process.argv[3];
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url.endsWith('/context/session-bundle')) {
      appendFileSync(log, body + '\\n');
      const mode = existsSync(modeFile) ? readFileSync(modeFile, 'utf8') : 'block';
      if (mode !== 'block') {
        res.writeHead(204, mode === 'nearby' ? { 'x-harbor-nearby': '1' } : {});
        res.end();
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
  home = await mkdtemp(join(tmpdir(), 'harbor-read-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-read-repo-'));
  harborDir = join(home, '.harbor');
  callLog = join(repo, 'bundle-calls.jsonl');
  writeFileSync(callLog, '', 'utf8');

  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });

  modeFile = join(repo, 'stub-mode');
  server = spawn(process.execPath, ['--input-type=module', '-e', STUB_SOURCE, callLog, BLOCK, modeFile], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const port = await new Promise<string>((done) => {
    server.stdout?.on('data', (chunk: Buffer) => {
      const match = /PORT (\d+)/.exec(chunk.toString());
      if (match) done(match[1]!);
    });
  });
  const apiBase = `http://127.0.0.1:${port}/v1`;

  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({
      mcpServers: { harbor: { type: 'http', headers: { Authorization: 'Bearer test-token' } } },
    })
  );
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase, origins: [ORIGIN] }));
});

afterEach(async () => {
  server.kill();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

function run(payload: Record<string, unknown>): string {
  const result = spawnSync(process.execPath, [TOOL_HOOK], {
    input: JSON.stringify({ cwd: repo, hook_event_name: 'PostToolUse', ...payload }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  return result.stdout ?? '';
}

/** Claude Code's PostToolUse for a `Read` of a text file. */
const read = (sessionId: string, file: string, content: string, type = 'text'): string =>
  run({
    session_id: sessionId,
    tool_name: 'Read',
    tool_input: { file_path: join(repo, file) },
    tool_response: { type, file: { filePath: join(repo, file), content, numLines: 3, startLine: 1, totalLines: 3 } },
  });

const edit = (sessionId: string, file: string, change: string): string =>
  run({
    session_id: sessionId,
    tool_name: 'Edit',
    tool_input: { file_path: join(repo, file), old_string: '', new_string: change },
    tool_response: {},
  });

const injected = (stdout: string): string => {
  if (stdout.trim() === '') return '';
  const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: string } };
  return parsed.hookSpecificOutput?.additionalContext ?? '';
};

function bundleCalls(): Array<Record<string, unknown>> {
  return readFileSync(callLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('the per-file pull on a read', () => {
  it('asks about a file the agent read, with the start of what it read', () => {
    const out = read('r1', PLAN, PLAN_TEXT);

    const calls = bundleCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ toolContext: true, includeAlwaysInject: false, charBudget: 700 });
    expect(String(calls[0]!.taskContext)).toMatch(/^Reading payments refund webhook plan\n/);
    expect(calls[0]!.toolPath).toBe(PLAN);
    expect(String(calls[0]!.taskContext)).toContain('Verify the PayPal signature');
    expect(injected(out)).toContain('Verify the PayPal signature on every refund webhook');
  });

  it("names the session's own get_knowledge serves the prompt hook kept", () => {
    mkdirSync(join(harborDir, 'cli-sessions'), { recursive: true });
    writeFileSync(
      join(harborDir, 'cli-sessions', 'r9.json'),
      JSON.stringify({ sessionId: 'r9', createdAt: new Date().toISOString(), reported: false, toolServedKeys: ['mcp-key-1'] })
    );
    read('r9', PLAN, PLAN_TEXT);
    read('r10', 'docs/other.md', PLAN_TEXT);

    const calls = bundleCalls();
    expect(calls[0]!.toolServedKeys).toEqual(['mcp-key-1']);
    expect(calls[1]).not.toHaveProperty('toolServedKeys');
  });

  it('asks once per file read, and an edit of it still asks with its change', () => {
    read('r2', PLAN, PLAN_TEXT);
    read('r2', PLAN, PLAN_TEXT);
    expect(bundleCalls()).toHaveLength(1);

    edit('r2', PLAN, 'Replay a duplicate PayPal refund webhook and check the ledger is written once.');

    const calls = bundleCalls();
    expect(calls).toHaveLength(2);
    expect(String(calls[1]!.taskContext)).toMatch(/^Editing /);
  });

  it('asks nothing for a read that returned no text', () => {
    read('r3', 'docs/payments/refund-flow.png', '', 'image');

    expect(bundleCalls()).toHaveLength(0);
  });

  it('asks nothing about a secret file the agent opened', () => {
    read('r4', '.env', 'STRIPE_SECRET_KEY=sk_live_example\n');

    expect(bundleCalls()).toHaveLength(0);
  });

  it('keeps an answer only when it matches the start of the file, not words further down', () => {
    const filler = 'Quarterly roadmap themes: onboarding polish, invoice exports, workspace theming. '.repeat(12);
    const out = read('r5', 'docs/ROADMAP.md', `${filler}\nVerify the PayPal signature before the refund ledger write.\n`);

    expect(bundleCalls()).toHaveLength(1);
    expect(injected(out)).toBe('');
  });
});

/**
 * TEAM_WEEK_ONE #11: a Read is answered with only what is tied to the file, so an
 * empty answer is common on a graph that knows the area. Three empties before any
 * answer pause the session for its next ten files, edits included; the server's
 * `X-Harbor-Nearby` says which empty a Read got.
 */
describe('the per-file pull on a read, answered with only what is tied to the file', () => {
  const files = ['docs/a.md', 'docs/b.md', 'docs/c.md'];

  it('asks for a read answered with only what is tied to the file', () => {
    read('n1', PLAN, PLAN_TEXT);

    expect(bundleCalls()[0]).toMatchObject({ fileOnlyReads: true });
  });

  it('a read answered with nothing tied to the file, by a graph that knows the area, is no miss', () => {
    writeFileSync(modeFile, 'nearby');
    for (const file of files) read('n2', file, PLAN_TEXT);
    edit('n2', 'src/refunds.ts', 'Replay a duplicate PayPal refund webhook and check the ledger is written once.');

    expect(bundleCalls()).toHaveLength(4);
  });

  it('CONTROL: three answers with nothing at all still pause the next file', () => {
    writeFileSync(modeFile, 'empty');
    for (const file of files) read('n3', file, PLAN_TEXT);
    edit('n3', 'src/refunds.ts', 'Replay a duplicate PayPal refund webhook and check the ledger is written once.');

    expect(bundleCalls()).toHaveLength(3);
  });

  it('injects nothing for the nearby answer', () => {
    writeFileSync(modeFile, 'nearby');

    expect(injected(read('n4', PLAN, PLAN_TEXT))).toBe('');
  });
});

describe('the per-file pull on files the host keeps for itself', () => {
  /** A temp tree shaped like the host's; `\d+` is all the hook reads of it. */
  let scratchRoot: string;

  beforeEach(() => {
    scratchRoot = `/tmp/claude-${String(Date.now()).slice(-9)}${process.pid}`;
    mkdirSync(scratchRoot, { recursive: true });
  });

  afterEach(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const readAt = (sessionId: string, path: string, content: string): string => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content);
    return run({
      session_id: sessionId,
      tool_name: 'Read',
      tool_input: { file_path: path },
      tool_response: { type: 'text', file: { filePath: path, content, numLines: 3, startLine: 1, totalLines: 3 } },
    });
  };

  it('asks nothing about tool output the host spilled to disk', () => {
    readAt('h1', join(home, '.claude', 'projects', '-repo', 'h1', 'tool-results', 'b1.txt'), PLAN_TEXT);

    expect(bundleCalls()).toHaveLength(0);
  });

  it('asks nothing about a scratch file in the host temp tree', () => {
    readAt('h2', join(scratchRoot, '-repo', 'h2', 'scratchpad', 'notes.md'), PLAN_TEXT);

    expect(bundleCalls()).toHaveLength(0);
  });

  it('still asks about a git checkout in the host temp tree, as a worktree is', () => {
    const worktree = join(scratchRoot, '-repo', 'h3', 'scratchpad', 'wt');
    mkdirSync(worktree, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: worktree });
    readAt('h3', join(worktree, PLAN), PLAN_TEXT);

    expect(bundleCalls()).toHaveLength(1);
  });

  it("asks nothing about the agent's own memory", () => {
    readAt('h4', join(home, '.claude', 'projects', '-repo', 'memory', 'refund-webhooks.md'), PLAN_TEXT);

    expect(bundleCalls()).toHaveLength(0);
  });

  it('still asks about the rest of ~/.claude/projects, a transcript a miner reads', () => {
    readAt('h5', join(home, '.claude', 'projects', '-repo', 'h5.jsonl'), PLAN_TEXT);

    expect(bundleCalls()).toHaveLength(1);
  });
});

describe("the per-file pull on a Codex shell read", () => {
  const shell = (sessionId: string, command: string, output: string, event = 'PostToolUse', turnId = 't1'): string =>
    run({
      session_id: sessionId,
      ...(turnId === '' ? {} : { turn_id: turnId }),
      hook_event_name: event,
      tool_name: 'Bash',
      tool_input: { command },
      tool_response: output,
    });

  it('asks about the one file a command prints, with what it printed', () => {
    const out = shell('c1', `sed -n '1,120p' ${PLAN}`, PLAN_TEXT);
    const calls = bundleCalls();
    expect(calls).toHaveLength(1);
    expect(String(calls[0]!.taskContext)).toMatch(/^Reading payments refund webhook plan\n/);
    expect(calls[0]!.toolPath).toBe(PLAN);
    expect(String(calls[0]!.taskContext)).toContain('Verify the PayPal signature');
    expect(injected(out)).toContain('Verify the PayPal signature on every refund webhook');
  });

  it('reads `nl -ba F | sed -n`, `cd D && cat F` and `cat F other` as F, once', () => {
    shell('c2', `nl -ba ${PLAN} | sed -n '1,80p'`, PLAN_TEXT);
    shell('c2', `cat ${PLAN} package.json`, PLAN_TEXT);
    shell('c2', `cd docs/payments && cat REFUND_WEBHOOK_PLAN.md`, PLAN_TEXT);
    const calls = bundleCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.toolPath).toBe(PLAN);
  });

  it('leaves everything else alone: other commands, nothing printed, the guardrail event, and Claude Code', () => {
    shell('c3', 'npm test', 'ok 1 adds\n');
    shell('c3', `cat ${PLAN} > copy.md`, '');
    shell('c3', `cat ${PLAN}`, PLAN_TEXT, 'PreToolUse');
    shell('c3', `cat ${PLAN}`, PLAN_TEXT, 'PostToolUse', '');
    shell('c3', `cat ${PLAN} .env`, `${PLAN_TEXT}STRIPE_KEY=sk_live_abc\n`);
    writeFileSync(join(repo, '.env'), 'STRIPE_KEY=sk_live_abc\n');
    symlinkSync(join(repo, '.env'), join(repo, 'notes.txt'));
    shell('c3', 'cat notes.txt', 'STRIPE_KEY=sk_live_abc\n');
    expect(bundleCalls()).toHaveLength(0);
  });
});

describe('shellReadPath', () => {
  it.each([
    ['cat src/a.js', '/r/src/a.js'],
    ["sed -n '1,200p' src/a.ts", '/r/src/a.ts'],
    ["sed -n -e '1,3p' a.js", '/r/a.js'],
    ["nl -ba src/a.ts | sed -n '1,120p'", '/r/src/a.ts'],
    ['cd pkg && cat a.js', '/r/pkg/a.js'],
    ['head -n 50 a.md', '/r/a.md'],
    ['cat src/a.js package.json', '/r/src/a.js'],
    ["cat > t.js <<'EOF'\nx\nEOF", ''],
    ["sed -i '' -n 1p a", ''],
    ["sed 's/a/b/' a", ''],
    ['cat a.js | grep foo', ''],
    ['cat -', ''],
    ["bash -c 'cat a'", ''],
    ['npm test', ''],
    ['cat src/*.js', ''],
    ['cat $HOME/.env', ''],
    ['cat ~/.ssh/id_rsa', ''],
    ["sed -n 'r .env' a.js", ''],
    ["sed -n -e '1p' -e 'w out' a.js", ''],
    ['sed -n -f script.sed a.js', ''],
    ["sed -n '1,5p;10,20p' a.js", '/r/a.js'],
    ["sed -n '$p' a.js", ''],
  ])('%s -> %s', (command, path) => {
    expect(shellReadPath(command, '/r')).toBe(path);
  });

  it('reads a print script with spaces around its addresses and parts', () => {
    expect(shellReadPath("sed -n ' 1 , 5 p ; 10p ; ' a.js", '/r')).toBe('/r/a.js');
    expect(shellReadPath("sed -n '1p 2p' a.js", '/r')).toBe('');
  });

  // CodeQL js/redos: two `\s*` around an optional address let each space of `p; p; p;...`
  // go either side, so a long script that then failed took exponential time in a hook.
  it('turns down a long sed script that fails at its end in linear time', () => {
    const start = performance.now();
    expect(shellReadPath(`sed -n 'p;${' p;'.repeat(5000)}x' a.js`, '/r')).toBe('');
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe('edits in one turn', () => {
  it('answers the first two from their text, then only with what is tied to the file', () => {
    const change = 'Verify the PayPal signature on the refund webhook, then the ledger write.';
    for (const name of ['refund-ledger', 'refund-webhook', 'refund-replay']) {
      edit('turn-1', `docs/2026-12-16-${name}.md`, `${change} Shipped 2026-12-16, 12 cases.`);
    }
    const calls = bundleCalls();
    expect(calls).toHaveLength(3);
    expect(calls.map((call) => call.fileOnly === true)).toEqual([false, false, true]);
    // The path's words without its numbers or its `md`, and none of the change's bare numbers.
    const query = String(calls[0]!.taskContext);
    expect(query.split('\n')[0]).toBe('Editing refund ledger');
    expect(query).not.toMatch(/\b(2026|12|16|md)\b/);
    expect(calls[0]!.toolPath).toBe('docs/2026-12-16-refund-ledger.md');
  });
});
