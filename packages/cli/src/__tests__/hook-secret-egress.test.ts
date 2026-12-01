// Security: the
// hook's half. The hooks sent the prompt, the turn before it and the first
// 800 characters of every file the agent wrote, `.env` included, with nothing
// scrubbed. A key in any of them reached our server, the reader's model and
// the retrieval log.
//
// Runs the real built hooks against a stub that logs every request body, as
// `recall-redelivery.test.ts` does, and asserts on the bytes that left.

import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the
// point is to exercise the FILE the hook actually executes.
import * as shared from '../../hooks/_shared.mjs';

const hook = shared as {
  SECRET_PATTERNS: readonly RegExp[];
  redactSecrets: (text: string) => string;
  isSecretFile: (path: string) => boolean;
};

const CONTEXT_HOOK = fileURLToPath(new URL('../../hooks/session-context.mjs', import.meta.url));
const TOOL_HOOK = fileURLToPath(new URL('../../hooks/session-toolcontext.mjs', import.meta.url));
/** The catalog every other layer redacts with. Loaded by URL: it sits outside `rootDir`. */
const AI_PATTERNS = pathToFileURL(
  fileURLToPath(new URL('../../../ai/src/lib/secret-patterns.ts', import.meta.url))
).href;

const ORIGIN = 'https://github.com/acme/repo';
const CURSOR_VERSION = '2026.04.16';
const BLOCK = '<knowledge_graph>\n- [#1][conv] payments retry twice\n</knowledge_graph>';

/** Assembled at run time: a literal key would trip the commit's secret scan. */
const BODY = 'Ab1_Cd2-'.repeat(6);
const OPENAI = `sk-proj-${BODY}`;
const NPM = `npm_${'Zy9Xw8'.repeat(6)}`;
const PKCS8_MARKER = ['PRIVATE', 'KEY'].join(' ');
const PKCS8_BODY = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';
const PKCS8 = `-----BEGIN ${PKCS8_MARKER}-----\n${PKCS8_BODY}\n-----END ${PKCS8_MARKER}-----`;
/** Pieces of the keys that must not appear in any request. */
const FRAGMENTS = [BODY.slice(0, 16), 'Zy9Xw8Zy9Xw8'];

let home: string;
let repo: string;
let harborDir: string;
let server: ChildProcess;
let callLog: string;

const STUB_SOURCE = `
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
const log = process.argv[1];
const block = process.argv[2];
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    appendFileSync(log, JSON.stringify({ url: req.url, body }) + '\\n');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.url.endsWith('/context/session-bundle') ? JSON.stringify({ block }) : '{}');
  });
}).listen(0, '127.0.0.1', function () {
  process.stdout.write('PORT ' + this.address().port + '\\n');
});
`;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-egress-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-egress-repo-'));
  harborDir = join(home, '.harbor');
  callLog = join(repo, 'requests.jsonl');
  writeFileSync(callLog, '', 'utf8');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });

  server = spawn(process.execPath, ['--input-type=module', '-e', STUB_SOURCE, callLog, BLOCK], {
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
      mcpServers: { harbor: { type: 'http', headers: { Authorization: 'Bearer t' } } },
    })
  );
  mkdirSync(join(home, '.cursor'), { recursive: true });
  writeFileSync(
    join(home, '.cursor', 'mcp.json'),
    JSON.stringify({
      mcpServers: { harbor: { url: `${apiBase}/mcp`, headers: { Authorization: 'Bearer t' } } },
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

function run(hookPath: string, payload: Record<string, unknown>): void {
  spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
}

/** Every request body the hooks sent, as text. */
function sent(): string[] {
  return readFileSync(callLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { body: string }).body);
}

function expectNoKeyLeft(bodies: readonly string[]): void {
  for (const fragment of FRAGMENTS) {
    expect(bodies.filter((body) => body.includes(fragment))).toEqual([]);
  }
}

/** Cursor writes a file, after a session that already holds its bundle. */
function cursorWrite(sessionId: string, file: string, content: string): void {
  const base = { session_id: sessionId, workspace_roots: [repo], cursor_version: CURSOR_VERSION };
  run(CONTEXT_HOOK, { ...base, hook_event_name: 'sessionStart' });
  run(TOOL_HOOK, {
    ...base,
    cwd: repo,
    hook_event_name: 'postToolUse',
    tool_name: 'Write',
    tool_input: { file_path: join(repo, file), content },
  });
}

describe('the hooks send no secret', () => {
  it('scrubs the prompt and the turn before it', () => {
    const transcript = join(repo, 'session.jsonl');
    writeFileSync(
      transcript,
      [
        { type: 'user', message: { role: 'user', content: `the publish token is ${NPM}` } },
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: `Saved ${NPM} to .npmrc.` }] },
        },
      ]
        .map((record) => `${JSON.stringify(record)}\n`)
        .join(''),
      'utf8'
    );

    run(CONTEXT_HOOK, {
      session_id: 'p1',
      cwd: repo,
      prompt: `why does checkout reject ${OPENAI} on staging`,
      transcript_path: transcript,
    });

    const bodies = sent();
    // Positive control: the prompt and the turn did leave, minus the keys.
    expect(bodies.some((body) => body.includes('why does checkout reject'))).toBe(true);
    expect(bodies.some((body) => body.includes('the publish token is'))).toBe(true);
    expectNoKeyLeft(bodies);
  });

  it('scrubs the excerpt of a file the agent writes', () => {
    cursorWrite('e1', 'src/services/payments-client.ts', `export const client = new OpenAI({ apiKey: '${OPENAI}' });\n`);

    const bodies = sent();
    expect(bodies.some((body) => body.includes('new OpenAI'))).toBe(true);
    expectNoKeyLeft(bodies);
  });

  it.each(['.env', 'config/.env.production', 'deploy/server.pem', 'certs/api.key', 'home/.npmrc', 'ops/aws-credentials.json'])(
    'sends no excerpt at all of %s',
    (file) => {
      cursorWrite('s-' + file, file, 'BILLING_MODE=metered\nREGION_PIN=eu-west-1\n');
      expect(sent().filter((body) => body.includes('metered'))).toEqual([]);
    }
  );

  it('still sends the excerpt of an ordinary file (control for the case above)', () => {
    cursorWrite('c1', 'src/payments/settings.ts', 'PAYMENTS_MODE=metered\nREGION_PIN=eu-west-1\n');
    expect(sent().some((body) => body.includes('metered'))).toBe(true);
  });
});

describe('the hooks redact with the same catalog as everything else', () => {
  it('holds every pattern the catalog holds, in order', async () => {
    const ai = (await import(AI_PATTERNS)) as { SECRET_PATTERNS: readonly RegExp[] };
    expect(hook.SECRET_PATTERNS.map(String)).toEqual(ai.SECRET_PATTERNS.map(String));
  });

  it('redacts exactly what the catalog redacts', async () => {
    const ai = (await import(AI_PATTERNS)) as {
      redactSecretsInString: (text: string) => { text: string };
    };
    const samples = [
      `key ${OPENAI} here`,
      `token ${NPM}`,
      `AIza${'Ab1_Cd2-Ef3'.repeat(3)}Gh in the app`,
      'postgres://ops:sup3rs3cr3tpw@db.internal:5432/prod',
      'DATABASE_PASSWORD=hunter2hunter2hunter2 in the env file',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijKLMNOP',
      'We rotate the deploy key quarterly and store every token in 1Password.',
      PKCS8,
      // #104: the shapes the catalog missed, and prose beside them.
      `lin_api_${'aB3'.repeat(14)} and ntn_${'4'.repeat(11)}${'aB3'.repeat(12)}`,
      `legacy secret_${'aB3x'.repeat(10)}aB3, but secret_key stays`,
      `ATATT3xFfGF0${'aB3_-'.repeat(36)}=1A2B3C4D and ASIA${'IOSFODNN7EXAMPLQ'}`,
      `aws_secret_access_key = ${['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYEXAMPLEKEY'].join('/')}`,
      `dsn https://${'0123456789abcdef'.repeat(2)}@o123.ingest.sentry.io/456`,
      `pdl_live_apikey_01${'ab12'.repeat(8)} and sk-or-v1-${'ab12'.repeat(16)}`,
      `-----BEGIN ${PKCS8_MARKER}-----\n${PKCS8_BODY}`,
    ];
    for (const sample of samples) {
      expect(hook.redactSecrets(sample)).toBe(ai.redactSecretsInString(sample).text);
    }
  });

  // Review: the unlabelled header a GCP service-account JSON carries
  // needed a word before PRIVATE, so both copies of the catalog let it through.
  it('redacts an unlabelled PKCS#8 private key, raw and JSON-escaped', () => {
    for (const text of [PKCS8, JSON.stringify({ private_key: `${PKCS8}\n` })]) {
      expect(hook.redactSecrets(text)).not.toContain(PKCS8_BODY);
    }
  });

  it.each([
    ['.env.local', true],
    ['/home/dev/.ssh/id_ed25519', true],
    ['secrets/github-credentials', true],
    ['/home/dev/.netrc', true],
    ['src/env.ts', false],
    ['src/environment.ts', false],
    ['docs/keys.md', false],
    ['src/keyboard.ts', false],
  ] as const)('isSecretFile(%j) is %s', (file, secret) => {
    expect(hook.isSecretFile(file)).toBe(secret);
  });
});
