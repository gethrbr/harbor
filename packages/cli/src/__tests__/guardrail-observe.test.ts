import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, readdirSync } from 'node:fs';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error - .mjs module without types
import { CANDIDATES, hasRemedy } from '../../hooks/_guardrail.mjs';
// @ts-expect-error - .mjs module without types
import { FILE_CANDIDATES } from '../../hooks/_file-guardrail.mjs';
import { drainFires, toOutgoingFire, type OutgoingFire } from '../guardrail-drain.js';
import { OUTSIDE_REPOS_ORIGIN } from '../origin.js';

const TOOL_HOOK = fileURLToPath(
  new URL('../../hooks/session-toolcontext.mjs', import.meta.url)
);

const ORIGIN = 'https://github.com/acme/repo';

let home: string;
let repo: string;
let harborDir: string;
let server: ChildProcess;
let apiBase: string;
let callLog: string;

/** Logs every request it receives, so "did the hook call the server" is a fact. */
const STUB_SOURCE = `
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
const log = process.argv[1];
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    appendFileSync(log, JSON.stringify({ url: req.url, body }) + '\\n');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ block: '<knowledge_graph>\\n- [#1][conv] anything\\n</knowledge_graph>' }));
  });
}).listen(0, '127.0.0.1', function () {
  process.stdout.write('PORT ' + this.address().port + '\\n');
});
`;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-guardrail-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-guardrail-repo-'));
  harborDir = join(home, '.harbor');
  callLog = join(repo, 'server-calls.jsonl');
  writeFileSync(callLog, '', 'utf8');

  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  // The shipped shadow-database remedy runs this repo's own script, offered only where it exists.
  mkdirSync(join(repo, 'packages/backend/scripts'), { recursive: true });
  writeFileSync(join(repo, 'packages/backend/scripts/db.sh'), '#!/bin/sh\n');

  server = spawn(process.execPath, ['--input-type=module', '-e', STUB_SOURCE, callLog], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const port = await new Promise<string>((done) => {
    server.stdout?.on('data', (chunk: Buffer) => {
      const match = /PORT (\d+)/.exec(chunk.toString());
      if (match) done(match[1]!);
    });
  });
  apiBase = `http://127.0.0.1:${port}/v1`;

  // A real bearer, so a silent arm cannot be silent merely for want of a credential.
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        harbor: { url: `${apiBase}/mcp`, headers: { Authorization: 'Bearer claude-token' } },
      },
    })
  );
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase, origins: [ORIGIN], toolGuard: true })
  );
  // A guardrail refresh that just ran, so the hook starts no background refresh here.
  // Its GET has no command in it, but it lands on this stub at a time no test controls,
  // which made "never sends the command" fail on CI. `guardrail-refresh.test.ts` owns it.
  writeFileSync(join(harborDir, 'guardrails-refreshed-at'), '', 'utf8');
});

afterEach(async () => {
  server.kill();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

/** Fire the hook on a `PreToolUse` Bash call and hand back everything it did. */
function bash(
  command: string,
  sessionId = 's1',
  cwd = repo
): { stdout: string; status: number | null } {
  const result = spawnSync(process.execPath, [TOOL_HOOK], {
    input: JSON.stringify({
      session_id: sessionId,
      cwd,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
    }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  return { stdout: result.stdout ?? '', status: result.status };
}

function serverCalls(): Array<{ url: string; body: string }> {
  return readFileSync(callLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { url: string; body: string });
}

/** The session row's heartbeat: counts, a repo and a branch, never a command. */
const HEARTBEAT_URL = '/v1/context/agent/sessions/events';

/** The action guard's rule fetch. */
const ACTION_RULES_PATH = '/v1/context/action-rules';

/**
 * Every request besides the heartbeat and the action guard's rule fetch. The observe
 * rung may make none. The rule fetch is let through only after proving it carries no
 * part of the command: a GET with no body whose query is the action's name and the
 * repo's origin, nothing else.
 */
function callsBesidesHeartbeat(): Array<{ url: string; body: string }> {
  return serverCalls().filter((call) => {
    if (call.url === HEARTBEAT_URL) return false;
    const url = new URL(call.url, 'http://stub');
    if (url.pathname !== ACTION_RULES_PATH) return true;
    expect(call.body).toBe('');
    expect([...url.searchParams.keys()].sort()).toEqual(['action', 'originUrl']);
    expect(url.searchParams.get('originUrl')).toBe(ORIGIN);
    return false;
  });
}

function fires(): Array<Record<string, unknown>> {
  const path = join(harborDir, 'guardrail-fires.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/**
 * What the workspace turned on, as `harbor sync` writes it. A built-in no rule names
 * counts nothing, so every test about HOW a
 * match is counted first turns the candidates it exercises on, at `observe`.
 */
function turnOn(ids: readonly string[], mode = 'observe'): void {
  writeFileSync(
    join(harborDir, 'guardrails.synced.json'),
    JSON.stringify({
      version: 1,
      workspaceId: 'ws_1',
      syncedAt: new Date(0).toISOString(),
      rules: ids.map((id) => ({ id, mode })),
    }),
    'utf8'
  );
}

/** Every shipped candidate, on and watching. */
function turnOnAll(): void {
  turnOn(CANDIDATES.map((c: { id: string }) => c.id));
}

describe('off until turned on - a built-in no rule names counts nothing', () => {
  it('counts nothing and says nothing when no rule turned anything on', () => {
    for (const command of [
      'rm -rf packages/backend/src',
      'npx prisma migrate deploy',
      'git checkout -- a.ts b.ts',
      'git push --force',
    ]) {
      expect(bash(command).stdout).toBe('');
    }
    expect(fires()).toEqual([]);
    expect(callsBesidesHeartbeat()).toEqual([]);
  });

  it('counts only the built-in the workspace turned on', () => {
    turnOn(['prisma-migrate-deploy']);
    bash('rm -rf packages/backend/src');
    bash('npx prisma migrate deploy');
    expect(fires().map((f) => f.candidate)).toEqual(['prisma-migrate-deploy']);
  });

  it('counts nothing for a rule turned on in another Space', () => {
    writeFileSync(
      join(harborDir, 'guardrails.synced.json'),
      JSON.stringify({
        version: 1,
        workspaceId: 'ws_1',
        syncedAt: new Date(0).toISOString(),
        rules: [],
        spaceRules: [{ id: 'prisma-migrate-deploy', mode: 'observe', spaceId: 'prj_a' }],
        repoSpaces: { 'https://github.com/acme/other': 'prj_a' },
      }),
      'utf8'
    );
    bash('npx prisma migrate deploy');
    expect(fires()).toEqual([]);
  });

  it('runs the chosen Space rules in a folder with no remote', async () => {
    // Beside the repo, not inside it: inside, git would find the repo's origin.
    const scratch = await mkdtemp(join(tmpdir(), 'harbor-guardrail-scratch-'));
    writeFileSync(
      join(harborDir, 'synced-origins.json'),
      JSON.stringify({ apiBase, origins: [ORIGIN, OUTSIDE_REPOS_ORIGIN], toolGuard: true })
    );
    // A refresh that just ran, so the allowlist above is the one the hook reads.
    writeFileSync(join(harborDir, 'origins-refreshed-at'), '', 'utf8');
    writeFileSync(
      join(harborDir, 'guardrails.synced.json'),
      JSON.stringify({
        version: 1,
        workspaceId: 'ws_1',
        syncedAt: new Date(0).toISOString(),
        rules: [],
        spaceRules: [
          { id: 'prisma-migrate-deploy', mode: 'observe', spaceId: 'prj_scratch' },
          { id: 'rm-recursive', mode: 'observe', spaceId: 'prj_a' },
        ],
        repoSpaces: { [OUTSIDE_REPOS_ORIGIN]: 'prj_scratch', [ORIGIN]: 'prj_a' },
      }),
      'utf8'
    );

    try {
      bash('npx prisma migrate deploy', 's1', scratch);
      bash('rm -rf packages/backend/src', 's1', scratch);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }

    expect(fires()).toEqual([
      expect.objectContaining({
        candidate: 'prisma-migrate-deploy',
        originUrl: OUTSIDE_REPOS_ORIGIN,
      }),
    ]);
  });
});

describe('the deny arm is gone', () => {
  it.each([
    'npx prisma migrate status',
    'git checkout -- packages/backend/src/app.ts',
    'git push origin HEAD',
    'rm -rf packages/backend/src',
    'terraform apply',
  ])('says nothing about %j, even with toolGuard on', (command) => {
    const { stdout, status } = bash(command);
    expect(stdout.trim()).toBe('');
    expect(status).toBe(0);
  });

  it('does not ask the server about a command at all', () => {
    bash('npx prisma migrate reset --force');
    expect(callsBesidesHeartbeat()).toEqual([]);
    // The heartbeat went out (a first tool call has no earlier post), and it is the
    // one request this line has to hold to: nothing of the command is in it. The
    // action guard's rule fetch (`?action=db-change`) is checked above; its URL is
    // checked here too, so neither path can carry the command.
    const heartbeats = serverCalls().filter((call) => call.url === HEARTBEAT_URL);
    expect(heartbeats).toHaveLength(1);
    for (const call of serverCalls()) {
      expect(`${call.url} ${call.body}`).not.toMatch(/prisma|migrate|reset|--force/);
    }
  });
});

describe('the observe rung counts and says nothing', () => {
  // The workspace turned every built-in on: this block is about how a match is counted.
  beforeEach(turnOnAll);

  it('counts a resolved destructive command, through every prefix', () => {
    expect(bash('sudo env FOO=1 npx --yes prisma migrate reset --force').stdout).toBe('');
    expect(fires().map((f) => f.candidate)).toEqual(['prisma-migrate-reset']);
    expect(fires()[0]!.argv).toEqual(['migrate', 'reset', '--force']);
  });

  it('does not count a read, however it is spelled', () => {
    bash('npx prisma migrate status');
    bash('npx prisma migrate diff --from-empty');
    expect(fires()).toEqual([]);
  });

  it('counts migrate deploy, which was miscategorised as a read', () => {
    bash('npx prisma migrate deploy');
    expect(fires().map((f) => f.candidate)).toEqual(['prisma-migrate-deploy']);
  });

  it('counts a generated candidate, including one the hand-written list could not reach', () => {
    bash('git ls-files -z | xargs -0 git checkout -- ');
    bash('gh release create v9.9.9 --title x');
    expect(fires().map((f) => f.candidate).sort()).toEqual([
      'gh-release-create',
      'xargs-git-checkout-paths',
    ]);
  });

  it('counts a bulk revert but not a branch switch', () => {
    bash('git checkout -- a.ts b.ts c.ts');
    bash('git checkout master');
    bash('git checkout -b feat/x');
    expect(fires().map((f) => f.candidate)).toEqual(['git-checkout-paths']);
  });

  it('follows an npm script alias to what it actually runs', () => {
    mkdirSync(join(repo, 'packages', 'db'), { recursive: true });
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({
        name: 'fixture',
        scripts: { 'dev:reset': 'npm run db:down', 'db:down': 'docker compose down -v' },
      })
    );
    bash('npm run dev:reset');
    const [fire] = fires();
    expect(fire!.candidate).toBe('docker-compose-down-volumes');
    expect(String(fire!.via)).toContain('dev:reset');
  });

  /** Every occurrence, not one per session: a frequency ranking needs the repeats. */
  it('does not dedup on the typed string the way the deleted arm did', () => {
    bash('git reset --hard HEAD~1', 'same-session');
    bash('git reset --hard HEAD~2', 'same-session');
    bash('git reset --hard HEAD~1', 'same-session');
    expect(fires()).toHaveLength(3);
  });

  it('never speaks and never sends the command, even when it fires', () => {
    const { stdout, status } = bash('rm -rf packages/backend/src');
    expect(stdout).toBe('');
    expect(status).toBe(0);
    expect(fires()).toHaveLength(1);
    expect(callsBesidesHeartbeat()).toEqual([]);
    expect(serverCalls().map((call) => call.body).join('\n')).not.toMatch(/rm -rf|packages\/backend/);
  });

  /** An unbound repo is invisible to this hook, and a counter does not change that. */
  it('counts nothing in a repo the user never bound', () => {
    writeFileSync(
      join(harborDir, 'synced-origins.json'),
      JSON.stringify({ apiBase, origins: ['https://github.com/acme/other'] })
    );
    bash('npx prisma migrate reset --force');
    expect(fires()).toEqual([]);
  });

  it.each([['off'], ['capture']])('counts nothing in a repo paused %s', (mode) => {
    writeFileSync(
      join(harborDir, 'synced-origins.json'),
      JSON.stringify({ apiBase, origins: [ORIGIN], pause: { global: mode } })
    );
    bash('npx prisma migrate reset --force');
    expect(fires()).toEqual([]);
  });
});

describe('the ledger row carries what the wire can take', () => {
  beforeEach(turnOnAll);

  it('files the bucket, the arity and the repo, from the resolved operands', () => {
    bash('rm -rf packages/backend/src');
    const [fire] = fires();
    expect(fire).toMatchObject({
      candidate: 'rm-recursive',
      targetClass: 'source',
      operandCount: 1,
      originUrl: ORIGIN,
    });
  });

  it('takes the worst bucket when one command names several paths', () => {
    bash('rm -rf /tmp/probe packages/backend/src node_modules');
    const [fire] = fires();
    expect(fire!.targetClass).toBe('source');
    expect(fire!.operandCount).toBe(3);
  });

  it('leaves the bucket null when the rule does not act on its operands', () => {
    bash('git commit --no-verify -m x');
    const [fire] = fires();
    expect(fire!.candidate).toBe('git-commit-no-verify');
    expect(fire!.targetClass).toBeNull();
    // The count is still the truth about the call, and it is what `operandCount`
    // means: how many non-flag tokens followed the matched prefix.
    expect(fire!.operandCount).toBe(1);
  });

  it('keeps the operands on the local row, where the drain does not read them', () => {
    bash('git checkout -- a.ts b.ts');
    expect(fires()[0]!.argv).toEqual(['checkout', '--', 'a.ts', 'b.ts']);
  });

  it('hands the drain a row it can put on the wire, and no path with it', async () => {
    bash('rm -rf packages/backend/src');

    const bodies: Array<{ originUrl?: string; fires: OutgoingFire[] }> = [];
    const fetchImpl = (async (_input: string | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(JSON.stringify({ success: true, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const outcome = await drainFires({
      apiBase,
      workspaceId: 'ws_1',
      bearerToken: 'token',
      fetchImpl,
      dir: harborDir,
    });

    expect(outcome).toMatchObject({ kind: 'drained', sent: 1 });
    expect(bodies[0]!.originUrl).toBe(ORIGIN);
    expect(bodies[0]!.fires[0]).toMatchObject({
      candidateKey: 'rm-recursive',
      mode: 'OBSERVE',
      program: 'rm',
      via: 'direct',
      targetClass: 'source',
      operandCount: 1,
    });
    // The local row named `packages/backend/src`. Nothing shaped like it travelled.
    expect(JSON.stringify(bodies[0]!.fires)).not.toContain('/');
    expect(fires()).toEqual([]);
  });

  /** The file arm files the same three fields; `program` is the tool, `via` is `file`. */
  it('files them for a Write as well, where one call names exactly one path', () => {
    // The file family's built-ins are off until named, exactly like the command family's.
    turnOn(FILE_CANDIDATES.map((c: { id: string }) => c.id));
    const result = spawnSync(process.execPath, [TOOL_HOOK], {
      input: JSON.stringify({
        session_id: 's1',
        cwd: repo,
        hook_event_name: 'PreToolUse',
        tool_name: 'Edit',
        tool_input: { file_path: join(repo, '.github', 'workflows', 'ci.yml') },
      }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
    });
    expect(result.status).toBe(0);
    const [fire] = fires();
    expect(fire).toMatchObject({
      via: 'file',
      program: 'Edit',
      operandCount: 1,
      originUrl: ORIGIN,
    });
    expect(typeof fire!.targetClass).toBe('string');
  });
});

describe('a rule the machine carries survives the installer', () => {
  function writeRules(rules: unknown[]): void {
    writeFileSync(join(harborDir, 'guardrails.json'), JSON.stringify({ rules }), 'utf8');
  }

  /** A content hash of every installed hook, so "nothing was edited" is checkable. */
  function hookDirFingerprint(): string {
    const dir = join(TOOL_HOOK, '..');
    const h = createHash('sha256');
    for (const name of readdirSync(dir).sort()) h.update(name).update(readFileSync(join(dir, name)));
    return h.digest('hex');
  }

  it('arms a built-in candidate with no edit to any installed file', () => {
    writeRules([{ id: 'prisma-migrate-diff-shadow', mode: 'block' }]);
    const { stdout } = bash(
      'npx prisma migrate diff --from-migrations m --shadow-database-url "$DATABASE_URL_x"'
    );
    const reason = (
      JSON.parse(stdout) as { hookSpecificOutput: { permissionDecisionReason: string } }
    ).hookSpecificOutput.permissionDecisionReason;
    expect(reason).toContain('./scripts/db.sh diff');
    expect(fires().map((f) => f.mode)).toEqual(['block']);
  });

  it('arms without editing one byte the installer owns', () => {
    const before = hookDirFingerprint();
    writeRules([{ id: 'prisma-migrate-diff-shadow', mode: 'block' }]);
    expect(bash('prisma migrate diff --shadow-database-url X').stdout).not.toBe('');
    expect(hookDirFingerprint()).toBe(before);
  });

  it('arms nothing by patching the installed hook; only a rule file arms', () => {
    const pristine = join(TOOL_HOOK, '..');
    const installed = join(repo, 'installed-hooks');
    cpSync(pristine, installed, { recursive: true });

    // Arm it the wrong way: edit the installed copy.
    const guardrail = join(installed, '_guardrail.mjs');
    const needle = "id: 'prisma-migrate-diff-shadow'";
    writeFileSync(
      guardrail,
      readFileSync(guardrail, 'utf8').replace(needle, `${needle}, mode: 'block'`),
      'utf8'
    );
    const runInstalled = (): string =>
      spawnSync(process.execPath, [join(installed, 'session-toolcontext.mjs')], {
        input: JSON.stringify({
          session_id: 'g2',
          cwd: repo,
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'prisma migrate diff --shadow-database-url X' },
        }),
        encoding: 'utf8',
        env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
      }).stdout ?? '';

    expect(runInstalled()).toBe(''); // the patched mode is not a switch
    expect(fires()).toEqual([]);

    cpSync(pristine, installed, { recursive: true, force: true }); // an ordinary reinstall
    expect(runInstalled()).toBe('');

    // The file-carried rule is the one that lives through it.
    writeRules([{ id: 'prisma-migrate-diff-shadow', mode: 'block' }]);
    expect(runInstalled()).not.toBe('');
  });

  it.each([['{ not json'], ['{"rules": "nope"}'], [''], ['null']])(
    'keeps counting with a rules file of %j, and refuses nothing',
    (content) => {
      turnOn(['rm-recursive']);
      writeFileSync(join(harborDir, 'guardrails.json'), content, 'utf8');
      const { stdout } = bash('rm -rf packages/backend/src');
      expect(stdout).toBe('');
      expect(fires().map((f) => f.mode)).toEqual(['observe']);
    }
  );

  it('arms a rule that has nothing to offer instead, and refuses without an alternative', () => {
    expect(hasRemedy(CANDIDATES.find((c: { id: string }) => c.id === 'git-checkout-paths'))).toBe(false);
    writeRules([{ id: 'git-checkout-paths', mode: 'block' }]);
    const { stdout } = bash('git checkout -- packages/backend/src/app.ts');
    const reason = (
      JSON.parse(stdout) as { hookSpecificOutput: { permissionDecisionReason: string } }
    ).hookSpecificOutput.permissionDecisionReason;
    expect(reason).not.toBe('');
    expect(reason).not.toContain('Run this instead');
    expect(fires().map((f) => f.mode)).toEqual(['block']);
  });

  it('enforces a rule the workspace armed with no toolGuard key at all', () => {
    writeFileSync(
      join(harborDir, 'synced-origins.json'),
      JSON.stringify({ apiBase, origins: [ORIGIN] })
    );
    writeRules([{ id: 'prisma-migrate-diff-shadow', mode: 'block' }]);
    const { stdout } = bash('prisma migrate diff --shadow-database-url X');
    const payload = JSON.parse(stdout) as {
      hookSpecificOutput: { permissionDecision: string };
    };
    expect(payload.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(fires()).toHaveLength(1);
  });

  it('stays silent when the machine has opted out explicitly', () => {
    writeFileSync(
      join(harborDir, 'synced-origins.json'),
      JSON.stringify({ apiBase, origins: [ORIGIN], toolGuard: false })
    );
    writeRules([{ id: 'prisma-migrate-diff-shadow', mode: 'block' }]);
    expect(bash('prisma migrate diff --shadow-database-url X').stdout).toBe('');
    expect(fires()).toHaveLength(1);
  });

  it('carries a rule the build has never heard of', () => {
    writeRules([
      {
        id: 'company-deploy',
        program: 'make',
        argv: ['deploy'],
        mode: 'block',
        why: 'Deploys go through CI.',
        remedy: { run: 'gh workflow run deploy.yml', does: 'The reviewed path.' },
      },
    ]);
    const { stdout } = bash('make deploy');
    const reason = (
      JSON.parse(stdout) as { hookSpecificOutput: { permissionDecisionReason: string } }
    ).hookSpecificOutput.permissionDecisionReason;
    expect(reason).toContain('Deploys go through CI.');
    expect(reason).toContain('gh workflow run deploy.yml');
  });
});

describe('a rule switched off on this machine says so on its fires', () => {
  function writeLocal(rules: unknown[]): void {
    writeFileSync(join(harborDir, 'guardrails.json'), JSON.stringify({ rules }), 'utf8');
  }

  it('lets the command through and marks the fire with the local mode', () => {
    turnOn(['rm-recursive'], 'block');
    writeLocal([{ id: 'rm-recursive', mode: 'observe' }]);

    expect(bash('rm -rf packages/backend/src').stdout).toBe('');
    const [fire] = fires();
    expect(fire).toMatchObject({ candidate: 'rm-recursive', mode: 'observe', localMode: 'observe' });
    expect(toOutgoingFire(fire)).toMatchObject({ mode: 'OBSERVE', localMode: 'OBSERVE' });
  });

  it.each([
    ['the workspace watches and so does this machine', 'observe', [{ id: 'rm-recursive', mode: 'observe' }]],
    ['the workspace blocks and this machine says nothing', 'block', []],
    ['this machine arms what the workspace only watches', 'observe', [{ id: 'rm-recursive', mode: 'block' }]],
    ['this machine names the rule without a mode', 'block', [{ id: 'rm-recursive', why: 'ours' }]],
  ])('marks nothing when %s', (_label, syncedMode, local) => {
    turnOn(['rm-recursive'], syncedMode);
    writeLocal(local);

    bash('rm -rf packages/backend/src');
    expect(fires()).toHaveLength(1);
    expect(fires()[0]).not.toHaveProperty('localMode');
  });
});

describe('a promoted guardrail refuses, and only then', () => {
  let armedHook: string;

  function armCandidate(id: string): string {
    expect(CANDIDATES.some((c: { id: string }) => c.id === id)).toBe(true);
    turnOn([id], 'block');
    return TOOL_HOOK;
  }

  function runArmed(command: string): { stdout: string; status: number | null } {
    const result = spawnSync(process.execPath, [armedHook], {
      input: JSON.stringify({
        session_id: 'g5',
        cwd: repo,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command },
      }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
    });
    return { stdout: result.stdout ?? '', status: result.status };
  }

  beforeEach(() => {
    armedHook = armCandidate('rm-recursive');
  });

  it('refuses the command and hands back the rule, not the matcher', () => {
    writeFileSync(
      join(harborDir, 'synced-origins.json'),
      JSON.stringify({ apiBase, origins: [ORIGIN], toolGuard: true })
    );
    const { stdout, status } = runArmed('rm -rf packages/backend/src');
    const payload = JSON.parse(stdout) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    expect(payload.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(payload.hookSpecificOutput.permissionDecisionReason).toContain('rm-recursive');
    expect(status).toBe(0);
    // Still counted. A refusal is a fire, and the fire count needs to see it.
    expect(fires().map((f) => f.mode)).toEqual(['block']);
  });

  it('renders the remedy with the operands from THIS command, not a placeholder', () => {
    writeFileSync(
      join(harborDir, 'synced-origins.json'),
      JSON.stringify({ apiBase, origins: [ORIGIN], toolGuard: true })
    );
    const { stdout } = runArmed('rm -rf packages/backend/src packages/ai/src/prompts');
    const reason = (
      JSON.parse(stdout) as { hookSpecificOutput: { permissionDecisionReason: string } }
    ).hookSpecificOutput.permissionDecisionReason;

    expect(reason).toContain('mv packages/backend/src packages/ai/src/prompts');
    expect(reason).not.toContain('{{targets}}');
    // The flag is not an operand and must not be handed back as one.
    expect(reason).not.toContain('mv -rf');
    expect(reason.indexOf('mv packages/backend/src')).toBeLessThan(reason.indexOf('Blocked by the'));
    expect(reason).not.toContain('toolGuard');
  });

  it('refuses with toolGuard absent, because absent now means armed', () => {
    writeFileSync(
      join(harborDir, 'synced-origins.json'),
      JSON.stringify({ apiBase, origins: [ORIGIN] })
    );
    const { stdout, status } = runArmed('rm -rf packages/backend/src');
    const payload = JSON.parse(stdout) as {
      hookSpecificOutput: { permissionDecision: string };
    };
    expect(payload.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(status).toBe(0);
    expect(fires()).toHaveLength(1);
  });

  it.each([['true'], [1], ['false'], [null]])(
    'is not disarmed by toolGuard %j',
    (value) => {
      writeFileSync(
        join(harborDir, 'synced-origins.json'),
        JSON.stringify({ apiBase, origins: [ORIGIN], toolGuard: value })
      );
      const payload = JSON.parse(runArmed('rm -rf packages/backend/src').stdout) as {
        hookSpecificOutput: { permissionDecision: string };
      };
      expect(payload.hookSpecificOutput.permissionDecision).toBe('deny');
    }
  );

  it('is disarmed by the literal false, and by nothing else', () => {
    writeFileSync(
      join(harborDir, 'synced-origins.json'),
      JSON.stringify({ apiBase, origins: [ORIGIN], toolGuard: false })
    );
    const { stdout, status } = runArmed('rm -rf packages/backend/src');
    expect(stdout).toBe('');
    expect(status).toBe(0);
    expect(fires()).toHaveLength(1);
  });

  it('hands a refused agent the safe command, not just a no', () => {
    armedHook = armCandidate('prisma-migrate-diff-shadow');
    writeFileSync(
      join(harborDir, 'synced-origins.json'),
      JSON.stringify({ apiBase, origins: [ORIGIN], toolGuard: true })
    );
    const { stdout } = runArmed(
      'npx prisma migrate diff --from-migrations prisma/migrations --shadow-database-url "${DATABASE_URL}_shadow"'
    );
    const reason = (
      JSON.parse(stdout) as { hookSpecificOutput: { permissionDecisionReason: string } }
    ).hookSpecificOutput.permissionDecisionReason;

    expect(reason).toContain('cd packages/backend && ./scripts/db.sh diff');
    expect(reason.indexOf('./scripts/db.sh diff')).toBeLessThan(reason.indexOf('Blocked by the'));
    expect(reason).not.toContain('toolGuard');
    expect(fires().map((f) => f.mode)).toEqual(['block']);
  });

  it('refuses nothing with the built-in list, toolGuard on', () => {
    turnOn([]); // undo this block's beforeEach: the list as shipped, nothing named
    writeFileSync(
      join(harborDir, 'synced-origins.json'),
      JSON.stringify({ apiBase, origins: [ORIGIN], toolGuard: true })
    );
    for (const command of [
      'rm -rf packages/backend/src',
      'git checkout -- a.ts b.ts',
      'npx prisma migrate reset --force',
      'prisma migrate diff --from-migrations m --shadow-database-url X',
    ]) {
      expect(bash(command).stdout).toBe('');
    }
    expect(fires()).toEqual([]);
  });
});

describe('#45 - a rule on a package script call', () => {
  const SPACE = 'prj_payments';

  /** The rule as `harbor sync` wrote it on the sim machine, fields and all. */
  const SIM_RULE = {
    id: 'npm-run-migrate-flags-env-prod',
    argv: ['run', 'migrate'],
    flags: ['--env', 'prod'],
    program: 'npm',
    mode: 'block',
    why: 'Never run npm run migrate -- --env prod by hand or from an agent; prod migrations go only through the release pipeline.',
    guardrailId: 'cmvnjuxcf005zp9dr88xd0tbf',
    remedy: {
      run: 'merge to master and let the release pipeline run it',
      does: 'applies prod migrations in the pipeline',
    },
    spaceId: SPACE,
  };

  function syncSpaceRules(rules: unknown[]): void {
    writeFileSync(
      join(harborDir, 'guardrails.synced.json'),
      JSON.stringify({
        version: 1,
        workspaceId: 'ws_1',
        syncedAt: new Date(0).toISOString(),
        rules: [],
        spaceRules: rules,
        repoSpaces: { [ORIGIN]: SPACE },
      }),
      'utf8'
    );
  }

  function decision(stdout: string): string | null {
    if (stdout.trim() === '') return null;
    return (JSON.parse(stdout) as { hookSpecificOutput: { permissionDecision: string } })
      .hookSpecificOutput.permissionDecision;
  }

  beforeEach(() => {
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'payments-api', scripts: { migrate: 'node scripts/migrate.ts' } })
    );
  });

  it.each([
    ['npm run migrate -- --env prod'],
    ['npm run migrate --env prod'],
    ['npm run-script migrate -- --env prod'],
    ['cd . && npm run migrate -- --env prod'],
    // The value glued on with `=` is the same flag and the same value.
    ['npm run migrate -- --env=prod'],
  ])('refuses %s, the call the rule names', (command) => {
    syncSpaceRules([SIM_RULE]);
    const { stdout } = bash(command);
    expect(decision(stdout)).toBe('deny');
    expect(stdout).toContain('release pipeline');
    expect(fires()).toEqual([
      expect.objectContaining({ candidate: SIM_RULE.id, mode: 'block', program: 'npm' }),
    ]);
  });

  it.each([
    ['npm run migrate -- --env staging'],
    ['npm run migrate'],
    ['npm run test -- --env prod'],
    ['npm run migrate -- --env=staging'],
    // `prod` is there, glued to a different flag, and the rule's `--env` is not.
    ['npm run migrate -- --profile=prod'],
    // `prod` glued to a different flag again, with the rule's `--env` set to staging.
    ['npm run migrate -- --env=staging --profile=prod'],
  ])('lets %s through and counts nothing', (command) => {
    syncSpaceRules([SIM_RULE]);
    expect(bash(command).stdout).toBe('');
    expect(fires()).toEqual([]);
  });

  it.each([
    ['npm run migrate -- --env prod'],
    ['npm run-script migrate -- --env prod'],
    ['yarn migrate --env prod'],
    ['yarn run migrate --env prod'],
    ['pnpm migrate --env prod'],
    ['pnpm run migrate -- --env prod'],
  ])('refuses %s through a rule on what the script runs', (command) => {
    syncSpaceRules([
      { ...SIM_RULE, id: 'node-migrate-prod', program: 'node', argv: ['scripts/migrate.ts'] },
    ]);
    expect(decision(bash(command).stdout)).toBe('deny');
    expect(fires()).toEqual([
      expect.objectContaining({
        candidate: 'node-migrate-prod',
        program: 'node',
        argv: ['scripts/migrate.ts', '--env', 'prod'],
      }),
    ]);
  });

  it.each([
    ['npm run-script migrate -- --env staging && npm run-script migrate -- --env prod', SIM_RULE],
    [
      'npm run migrate -- --env staging && npm run migrate -- --env prod',
      { ...SIM_RULE, id: 'node-migrate-prod', program: 'node', argv: ['scripts/migrate.ts'] },
    ],
  ])('refuses the prod call after a staging one: %s', (command, rule) => {
    syncSpaceRules([rule]);
    expect(decision(bash(command).stdout)).toBe('deny');
    expect(fires()).toEqual([
      expect.objectContaining({ candidate: rule.id, mode: 'block', program: rule.program }),
    ]);
  });

  it('lets the script through against staging on a rule on what it runs', () => {
    syncSpaceRules([
      { ...SIM_RULE, id: 'node-migrate-prod', program: 'node', argv: ['scripts/migrate.ts'] },
    ]);
    expect(bash('yarn migrate --env staging').stdout).toBe('');
    expect(fires()).toEqual([]);
  });

  /** The reach the script hop already had, kept: a rule on the body's own program. */
  it('still fires a rule on the program the script runs, through npm run', () => {
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'payments-api', scripts: { migrate: 'prisma migrate deploy' } })
    );
    turnOn(['prisma-migrate-deploy'], 'block');
    expect(decision(bash('npm run migrate -- --env prod').stdout)).toBe('deny');
    expect(fires().map((f) => f.candidate)).toEqual(['prisma-migrate-deploy']);
  });
});
