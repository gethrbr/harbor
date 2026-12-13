import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const CONTEXT_HOOK = fileURLToPath(
  new URL('../../hooks/session-context.mjs', import.meta.url)
);
const STOP_HOOK = fileURLToPath(new URL('../../hooks/session-capture.mjs', import.meta.url));
const TOOL_HOOK = fileURLToPath(new URL('../../hooks/session-toolcontext.mjs', import.meta.url));

const ORIGIN = 'https://github.com/acme/repo';
const CURSOR_VERSION = '2026.04.16';
const BLOCK =
  '<knowledge_graph>\n- [#1][conv] never db push, always migrate dev\n</knowledge_graph>';
const RECEIPT = [
  {
    n: 1,
    title: 'never db push against the shared dev database, use a migration',
    kind: 'GOTCHA',
    source: 'via GitHub · acme/api#312',
  },
];

let home: string;
let repo: string;
let harborDir: string;
let server: ChildProcess;
let apiBase: string;

const STUB_SOURCE = `
import { createServer } from 'node:http';
const block = process.argv[1];
const receipt = process.argv[2];
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url.endsWith('/context/session-bundle')) {
      if (block === 'EMPTY') { res.writeHead(204); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(receipt === 'NONE'
        ? { block }
        : { block, receipt: JSON.parse(receipt) }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
}).listen(0, '127.0.0.1', function () {
  process.stdout.write('PORT ' + this.address().port + '\\n');
});
`;

async function startServer(block: string, receipt: string): Promise<void> {
  server = spawn(
    process.execPath,
    ['--input-type=module', '-e', STUB_SOURCE, block, receipt],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );
  const port = await new Promise<string>((done) => {
    server.stdout?.on('data', (chunk: Buffer) => {
      const match = /PORT (\d+)/.exec(chunk.toString());
      if (match) done(match[1]!);
    });
  });
  apiBase = `http://127.0.0.1:${port}/v1`;
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase, origins: [ORIGIN] })
  );
  // Cursor picks its bearer off its own file; Claude and Codex fall back to
  // file order. Writing both means one harness serves all three hosts.
  mkdirSync(join(home, '.cursor'), { recursive: true });
  writeFileSync(
    join(home, '.cursor', 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        harbor: { url: `${apiBase}/mcp`, headers: { Authorization: 'Bearer cursor-token' } },
      },
    })
  );
  writeFileSync(
    join(home, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        harbor: { url: `${apiBase}/mcp`, headers: { Authorization: 'Bearer claude-token' } },
      },
    })
  );
}

/**
 * `harbor off --receipt`: the literal `false`, which is all that turns it off
 * since 0.6.12.
 */
function optOut(): void {
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase, origins: [ORIGIN], receipt: false })
  );
}

/**
 * A machine past its first three sessions. The hook counts sessions in
 * `sessions-seen` and treats the first three of an install as new (the receipt
 * on, a line on an empty answer), so every test about the opt-in default runs
 * on a settled machine, and `newInstall()` below is the one place that resets it.
 */
function settled(): void {
  writeFileSync(join(harborDir, 'sessions-seen'), '3\n');
}

function newInstall(): void {
  rmSync(join(harborDir, 'sessions-seen'), { force: true });
}

const sessionsSeen = (): string =>
  readFileSync(join(harborDir, 'sessions-seen'), 'utf8').trim();

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-receipt-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-receipt-repo-'));
  harborDir = join(home, '.harbor');
  mkdirSync(harborDir, { recursive: true });
  settled();
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
});

afterEach(async () => {
  server?.kill();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

function run(payload: Record<string, unknown>, hook: string = CONTEXT_HOOK): string {
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    // Each test starts several chats in one folder; the "where you left off" line
    // (left-off*.test.ts) is not what these tests read.
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir, HARBOR_LEFT_OFF: '0' },
  });
  return result.stdout ?? '';
}

/** Claude Code and Codex: `UserPromptSubmit`, PascalCase, a real prompt. */
const claudeTurn = (sessionId: string) =>
  run({
    session_id: sessionId,
    cwd: repo,
    hook_event_name: 'UserPromptSubmit',
    prompt: 'add a migration for the workspace users table',
  });

/** Cursor: recall rides `sessionStart`, and there is no prompt yet. */
const cursorTurn = (sessionId: string) =>
  run({
    session_id: sessionId,
    workspace_roots: [repo],
    hook_event_name: 'sessionStart',
    cursor_version: CURSOR_VERSION,
  });

const parse = (stdout: string): Record<string, unknown> =>
  stdout.trim() === '' ? {} : (JSON.parse(stdout) as Record<string, unknown>);

/** The end of a Claude Code or Codex turn, with the answer's final message. */
const claudeStop = (sessionId: string, answer: string) =>
  run(
    {
      session_id: sessionId,
      cwd: repo,
      hook_event_name: 'Stop',
      stop_hook_active: false,
      last_assistant_message: answer,
    },
    STOP_HOOK
  );

/** A `harbor_record_learning` call, finished, with the tool's reply. */
const saved = (reply: string, content = 'The payments sandbox sends every event twice.') =>
  run(
    {
      session_id: 's-save',
      cwd: repo,
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__harbor__harbor_record_learning',
      tool_input: { content, kind: 'GOTCHA' },
      tool_response: [{ type: 'text', text: reply }],
    },
    TOOL_HOOK
  );

const LIVE_REPLY =
  'Recorded as #lrn_ab12 (GOTCHA): auto-added to Harbor (live now, recalled in its Space). No approval needed.';

const stripAnsi = (text: unknown): string => String(text).replace(/\u001b\[[0-9;]*m/g, '');

describe('the receipt on the wire', () => {
  it('sends no rule list under the prompt, and the rules still reach the agent', async () => {
    await startServer(BLOCK, JSON.stringify(RECEIPT));
    const out = parse(claudeTurn('s-claude-1'));

    expect(out).not.toHaveProperty('systemMessage');
    expect(
      (out.hookSpecificOutput as { additionalContext?: string }).additionalContext
    ).toContain('never db push');
  });

  it('names the rule the answer cites at the end of the turn, on by default', async () => {
    await startServer(BLOCK, JSON.stringify(RECEIPT));
    claudeTurn('s-claude-2');
    const out = parse(claudeStop('s-claude-2', 'Added the migration.\n\nharbor-applied: #1'));

    const message = stripAnsi(out.systemMessage);
    expect(message).toContain('⚓ Harbor');
    expect(message).toContain('your agent used 1 rule');
    expect(message).toContain('#1 never db push');
    // The provenance is the payoff line: it is what says this rule came out of
    // work the reader never saw.
    expect(message).toContain('gotcha · via GitHub · acme/api#312');
    // Nothing else on this Stop: the capture pass did not fire, so no block.
    expect(out).not.toHaveProperty('decision');
  });

  // A real first task: "invoice total" missed a rule about money at the prompt
  // (cosine 0.284 against a floor of 0.35) and the file being written found it (0.553).
  // The agent used it and cited it, and the person was shown nothing.
  it('names a rule first handed over beside a file, which the prompt missed', async () => {
    await startServer(BLOCK, JSON.stringify(RECEIPT));
    run(
      {
        session_id: 's-claude-file',
        cwd: repo,
        hook_event_name: 'PostToolUse',
        tool_name: 'Write',
        tool_input: { file_path: join(repo, 'src/invoice.ts'), content: 'export const total = 1;\n' },
        tool_response: { type: 'create', filePath: join(repo, 'src/invoice.ts') },
      },
      TOOL_HOOK
    );
    const message = stripAnsi(parse(claudeStop('s-claude-file', 'Added it.\n\nharbor-applied: #1')).systemMessage);
    expect(message).toContain('your agent used 1 rule');
    expect(message).toContain('#1 never db push');
  });

  it('says nothing at the end of a turn that cited nothing', async () => {
    await startServer(BLOCK, JSON.stringify(RECEIPT));
    claudeTurn('s-claude-3');
    expect(parse(claudeStop('s-claude-3', 'Hi! What would you like to work on?'))).not.toHaveProperty(
      'systemMessage'
    );
  });

  it('leaves out a number this session was never sent, rather than guessing at it', async () => {
    // #9 could be from a `harbor_get_knowledge` result, which the hook never saw.
    await startServer(BLOCK, JSON.stringify(RECEIPT));
    claudeTurn('s-claude-4');
    expect(parse(claudeStop('s-claude-4', 'Done.\n\nharbor-applied: #9'))).not.toHaveProperty(
      'systemMessage'
    );
  });

  it('is silenced by `receipt: false`, and recall is not', async () => {
    await startServer(BLOCK, JSON.stringify(RECEIPT));
    optOut();
    const turn = parse(claudeTurn('s-claude-5'));
    expect(
      (turn.hookSpecificOutput as { additionalContext?: string }).additionalContext
    ).toContain('<prior_knowledge>');
    expect(parse(claudeStop('s-claude-5', 'Done.\n\nharbor-applied: #1'))).not.toHaveProperty(
      'systemMessage'
    );
  });

  it('sends Cursor NO systemMessage, because its sessionStart discards it', async () => {
    await startServer(BLOCK, JSON.stringify(RECEIPT));
    const out = parse(cursorTurn('s-cursor-1'));

    expect(out).not.toHaveProperty('systemMessage');
    // …and the context itself still arrives, under Cursor's own spelling.
    expect(out.additional_context).toContain('<prior_knowledge>');
    // Nothing is kept for an end of turn that has nowhere to show it.
    expect(existsSync(join(harborDir, 'cli-sessions', 's-cursor-1.served'))).toBe(false);
  });

  it('keeps nothing when the server served nothing', async () => {
    await startServer('EMPTY', 'NONE');
    claudeTurn('s-claude-6');
    expect(existsSync(join(harborDir, 'cli-sessions', 's-claude-6.served'))).toBe(false);
  });
});

describe('the chip under a save', () => {
  it('says what was saved and where it goes', async () => {
    await startServer(BLOCK, 'NONE');
    const out = parse(saved(LIVE_REPLY));

    const message = stripAnsi(out.systemMessage);
    expect(message).toContain('⚓ Harbor saved a gotcha');
    expect(message).toContain('The payments sandbox sends every event twice.');
    expect(message).toContain("Your agents get it from their next session.");
    // Only the person's line: nothing goes to the agent from this call.
    expect(out).not.toHaveProperty('hookSpecificOutput');
  });

  it('says a held learning is held, not saved', async () => {
    await startServer(BLOCK, 'NONE');
    const out = parse(
      saved('Recorded as #lrn_ab12 (CONVENTION): staged for review on the /review page of the Harbor web app.')
    );
    expect(stripAnsi(out.systemMessage)).toContain('⚓ Harbor held a rule for review');
  });

  it('says nothing for a duplicate or a failed save', async () => {
    await startServer(BLOCK, 'NONE');
    expect(parse(saved('Already in Harbor: reinforced the existing rule.'))).not.toHaveProperty(
      'systemMessage'
    );
    expect(parse(saved('Failed to record learning: 500'))).not.toHaveProperty('systemMessage');
  });

  it('is silenced by `receipt: false`', async () => {
    await startServer(BLOCK, 'NONE');
    optOut();
    expect(parse(saved(LIVE_REPLY))).not.toHaveProperty('systemMessage');
  });
});

describe('the update notice on the wire', () => {
  const BEHIND = {
    latest: '9.9.9',
    current: '0.1.2',
    behind: true,
    command: 'npx harborloop@latest init',
    checkedAt: '2026-08-28T10:00:00.000Z',
  };

  const behind = (): void => {
    writeFileSync(join(harborDir, 'cli-release.json'), JSON.stringify(BEHIND));
  };

  it('rides the payload the context is on, with no rule list beside it', async () => {
    await startServer(BLOCK, JSON.stringify(RECEIPT));
    behind();
    const out = parse(claudeTurn('s-update-1'));

    const message = out.systemMessage as string;
    // The colour is pinned by the notice's own test; this asserts the words arrive.
    expect(stripAnsi(message)).toBe('⚓ harbor 9.9.9 is available. Run: npx harborloop@latest init');
    expect(
      (out.hookSpecificOutput as { additionalContext?: string }).additionalContext
    ).toContain('never db push');
  });

  it('arrives even when the bundle served nothing', async () => {
    await startServer('EMPTY', 'NONE');
    behind();
    const out = parse(claudeTurn('s-update-2'));

    expect(out.systemMessage).toContain('9.9.9');
    const context = (out.hookSpecificOutput as { additionalContext?: string })
      .additionalContext;
    expect(context).not.toContain('<prior_knowledge>');
  });

  it('goes out alone when the payload would otherwise be empty', async () => {
    await startServer('EMPTY', 'NONE');
    writeFileSync(
      join(harborDir, 'synced-origins.json'),
      JSON.stringify({
        apiBase,
        origins: [ORIGIN],
        pause: { global: 'capture', repos: {} },
      })
    );
    behind();
    const out = parse(claudeTurn('s-update-2b'));

    expect(out.systemMessage).toContain('9.9.9');
    expect(out).not.toHaveProperty('hookSpecificOutput');
  });

  it('survives the receipt being off, which is about rules and not this', async () => {
    await startServer(BLOCK, JSON.stringify(RECEIPT));
    optOut();
    behind();
    const out = parse(claudeTurn('s-update-3'));

    expect(out.systemMessage).toContain('9.9.9');
    expect(out.systemMessage).not.toContain(', named next session');
  });

  it('is not sent to Cursor, which would discard it', async () => {
    await startServer(BLOCK, JSON.stringify(RECEIPT));
    behind();
    const out = parse(cursorTurn('s-update-4'));
    expect(out).not.toHaveProperty('systemMessage');
    expect(out.additional_context).toContain('<prior_knowledge>');
  });

  it('says nothing when the machine is up to date', async () => {
    await startServer(BLOCK, JSON.stringify(RECEIPT));
    writeFileSync(
      join(harborDir, 'cli-release.json'),
      JSON.stringify({ ...BEHIND, behind: false })
    );
    const out = parse(claudeTurn('s-update-5'));
    expect(out).not.toHaveProperty('systemMessage');
  });

  it('tells every session until the machine updates', async () => {
    await startServer(BLOCK, JSON.stringify(RECEIPT));
    behind();
    expect(parse(claudeTurn('s-update-6')).systemMessage).toContain('9.9.9');
    expect(parse(claudeTurn('s-update-7')).systemMessage).toContain('9.9.9');
  });
});

describe('a new install, for its first three sessions', () => {
  it('says Harbor is there when the first answer is empty', async () => {
    await startServer('EMPTY', 'NONE');
    newInstall();
    const out = parse(claudeTurn('s-new-empty'));

    expect(out.systemMessage).toContain('⚓ Harbor is connected to your workspace');
    expect(out.systemMessage).toContain('and on in this repo.');
    expect(out.systemMessage).toContain('Nothing to hand your agent for this prompt yet: when it finishes a task, it saves what it learned');
    expect(out.systemMessage).toContain('Ready-made guardrails for risky commands are off until you turn one on.');
    // No count: the CLI ships Prisma built-ins that /guardrails does not offer.
    expect(out.systemMessage).not.toMatch(/\d+ ready-made/i);
    expect(out.systemMessage).not.toMatch(/guardrails are on/);
    expect(out.systemMessage).not.toMatch(/guardrails count/);
  });

  it('names the workspace `init` signed into', async () => {
    await startServer('EMPTY', 'NONE');
    newInstall();
    writeFileSync(
      join(harborDir, 'auth.json'),
      JSON.stringify({ workspaceName: 'Acme Robotics' })
    );
    expect(parse(claudeTurn('s-new-named')).systemMessage).toContain(
      'connected to "Acme Robotics"'
    );
  });

  it('says nothing under a served prompt: the end of the turn names what was used', async () => {
    await startServer(BLOCK, JSON.stringify(RECEIPT));
    newInstall();
    for (const id of ['s-new-1', 's-new-2', 's-new-3']) {
      expect(parse(claudeTurn(id))).not.toHaveProperty('systemMessage');
    }
    expect(sessionsSeen()).toBe('3');
  });

  it('counts sessions, not prompts', async () => {
    await startServer(BLOCK, JSON.stringify(RECEIPT));
    newInstall();
    claudeTurn('s-new-two-prompts');
    claudeTurn('s-new-two-prompts');
    expect(sessionsSeen()).toBe('1');
  });

  it('sends Cursor nothing, as with every systemMessage', async () => {
    await startServer('EMPTY', 'NONE');
    newInstall();
    expect(parse(cursorTurn('s-new-cursor'))).not.toHaveProperty('systemMessage');
  });
});

describe('a guardrail turned on in the workspace', () => {
  function turnedOn(): void {
    writeFileSync(
      join(harborDir, 'guardrails.synced.json'),
      JSON.stringify({
        rules: [{ id: 'git-reset-hard', mode: 'block', why: 'Uncommitted work does not come back.' }],
      })
    );
  }

  it('is named on the first turn, beside the context, and not in the next session', async () => {
    await startServer(BLOCK, 'NONE');
    turnedOn();
    const out = parse(claudeTurn('s-announce-1'));
    expect(out.hookSpecificOutput).toMatchObject({ hookEventName: 'UserPromptSubmit' });
    expect(out.systemMessage).toBe(
      '⚓ Harbor now stops `git reset --hard` in this repo. Why: Uncommitted work does not come back.'
    );
    expect(parse(claudeTurn('s-announce-2'))).not.toHaveProperty('systemMessage');
  });

  it('is not used up by Cursor, which has nowhere to show it', async () => {
    await startServer(BLOCK, 'NONE');
    turnedOn();
    expect(parse(cursorTurn('s-announce-cursor'))).not.toHaveProperty('systemMessage');
    expect(parse(claudeTurn('s-announce-3')).systemMessage).toContain('`git reset --hard`');
  });
});
