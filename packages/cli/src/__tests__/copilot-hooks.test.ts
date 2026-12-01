import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { backendProviderEnum } from './helpers/backend-enum.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(
  readFileSync(join(HERE, 'fixtures/copilot-1.0.98.json'), 'utf8')
) as {
  live_session_guardrail_mcp_subagent_capture: Array<{ event: string; payload: Record<string, unknown> }>;
  hook_env_keys: string[];
  transcript_records_trimmed: Array<Record<string, unknown>>;
};

/** The recorded payloads, by the event the logger was registered on, in order. */
const payloads = (event: string): Array<Record<string, unknown>> =>
  FIXTURE.live_session_guardrail_mcp_subagent_capture.filter((r) => r.event === event).map((r) => r.payload);
const RECORDS = FIXTURE.transcript_records_trimmed;
const PARENT = '335964e6-16ce-4c4b-abaf-c5435cca30da';
const SUBAGENT = '2f7527fd-e2f1-431d-a1a6-ceb936599a54';
const CWD = '/work/copilot-proj';

type Adopted = {
  agent: string | null;
  sessionId: string;
  cwd: string;
  event: string;
  toolName: string;
  transcriptPath: string;
  agentId: string;
};

type SharedModule = {
  adoptHookInput: (input: unknown) => Adopted;
  hookAgent: () => string | null;
  hostAgentName: () => string | null;
  hostIsCopilot: () => boolean;
  toolFilePaths: (toolInput: unknown) => string[];
  copilotRecordAsClaude: (record: unknown) => Record<string, unknown> | null;
  parseTranscriptLine: (line: string) => Record<string, unknown> | null;
  scrapeSessionTranscript: (
    path: string,
    finalMessage?: string
  ) => { ordinals: number[]; learningRefs: string[] } | null;
  capturePassOutcome: (path: string, sinceMs?: number) => string;
  sessionEditedRepoFiles: (path: string, root: string, cwd: string) => boolean;
  lastAgentText: (path: string) => string;
  readPreviousTurn: (path: string, currentPrompt: string) => string;
  readAuthHeader: () => string | null;
  resolveMintProvider: (a?: boolean, b?: boolean, c?: boolean, d?: boolean) => string;
  postJson: (url: string, authHeader: string, body: unknown) => Promise<{ status: number } | null>;
};

let home: string;
let copilotHome: string;
let shared: SharedModule;

/** Fresh modules under a throwaway HOME, so no real config on this machine is read. */
async function load(env: Record<string, string> = {}): Promise<void> {
  vi.stubEnv('HOME', home);
  vi.stubEnv('HARBOR_HOME', join(home, '.harbor'));
  vi.stubEnv('COPILOT_HOME', copilotHome);
  vi.stubEnv('CODEX_HOME', '');
  vi.stubEnv('DEVIN_PROJECT_DIR', '');
  vi.stubEnv('HARBOR_HOST_AGENT', '');
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.resetModules();
  // @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the hook's own file.
  shared = (await import('../../hooks/_shared.mjs')) as SharedModule;
}

/** A Copilot transcript on disk, where Copilot keeps it, from records in its own shape. */
async function writeTranscript(sessionId: string, records: unknown[]): Promise<string> {
  const dir = join(copilotHome, 'session-state', sessionId);
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'events.jsonl');
  await writeFile(path, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return path;
}

/** Copilot's `mcp-config.json` as `providers/copilot.ts` writes it, beside a foreign server. */
async function writeCopilotMcp(token: string, extra: Record<string, unknown> = {}): Promise<string> {
  await mkdir(copilotHome, { recursive: true });
  const path = join(copilotHome, 'mcp-config.json');
  await writeFile(
    path,
    `${JSON.stringify(
      {
        mcpServers: {
          context7: { type: 'http', url: 'https://mcp.context7.com/mcp', tools: ['*'] },
          ...extra,
          harbor: {
            tools: ['*'],
            type: 'http',
            url: 'http://localhost:8101/mcp',
            headers: { Authorization: `Bearer ${token}` },
          },
        },
      },
      null,
      2
    )}\n`
  );
  return path;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-copilot-hooks-'));
  copilotHome = join(home, '.copilot');
  await load({ HARBOR_HOST_AGENT: 'copilot' });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

describe('the host signal', () => {
  it('is the variable Harbor\'s own entry sets, and nothing else', async () => {
    expect(shared.hostIsCopilot()).toBe(true);
    expect(shared.adoptHookInput(payloads('UserPromptSubmit')[0]).agent).toBe('copilot');
    expect(shared.hookAgent()).toBe('copilot');
    expect(shared.hostAgentName()).toBe('copilot');
    // Copilot's own variables are on every hook too, but they are not ours to key on.
    expect(FIXTURE.hook_env_keys).toContain('HARBOR_HOST_AGENT');
    await load();
    expect(shared.hostIsCopilot()).toBe(false);
    expect(shared.adoptHookInput(payloads('UserPromptSubmit')[0]).agent).toBeNull();
  });

  it('leaves Cursor named Cursor even under the variable', () => {
    expect(shared.adoptHookInput({ session_id: 's', cursor_version: '2026.04.16', cwd: CWD }).agent).toBe('cursor');
  });
});

describe('adoptHookInput under Copilot', () => {
  it('reads a PascalCase event as Claude Code\'s', () => {
    const adopted = shared.adoptHookInput(payloads('UserPromptSubmit')[0]);
    expect(adopted).toMatchObject({ event: 'UserPromptSubmit', sessionId: PARENT, cwd: CWD, agentId: '' });
  });

  it('names the camelCase SubagentStart and keeps the parent as the session', () => {
    const payload = payloads('SubagentStart')[0];
    expect(payload).not.toHaveProperty('hook_event_name');
    const adopted = shared.adoptHookInput(payload);
    expect(adopted.event).toBe('SubagentStart');
    expect(adopted.sessionId).toBe(PARENT);
    expect(adopted.agentId).toBe(SUBAGENT);
    expect(adopted.transcriptPath).toBe(`/Users/dev/.copilot/session-state/${PARENT}/events.jsonl`);
  });

  it('files a subagent\'s tool call under its parent', () => {
    const fromSubagent = payloads('PreToolUse').find((p) => p.agent_id === SUBAGENT);
    expect(fromSubagent?.session_id).toBe(SUBAGENT);
    expect(shared.adoptHookInput(fromSubagent).sessionId).toBe(PARENT);
  });

  it('reads a subagent ending its turn as SubagentStop, never the session\'s Stop', () => {
    const stops = payloads('Stop');
    const subagentStop = stops.find((p) => p.agent_id === SUBAGENT);
    const sessionStop = stops.find((p) => p.agent_id === undefined);
    expect(shared.adoptHookInput(subagentStop)).toMatchObject({ event: 'SubagentStop', sessionId: PARENT });
    expect(shared.adoptHookInput(sessionStop)).toMatchObject({ event: 'Stop', sessionId: PARENT, agentId: '' });
  });

  it('finds the transcript where Copilot keeps it when the event sends none, and only if it is there', async () => {
    const prompt = payloads('UserPromptSubmit')[0];
    expect(prompt).not.toHaveProperty('transcript_path');
    expect(shared.adoptHookInput(prompt).transcriptPath).toBe('');
    const path = await writeTranscript(PARENT, RECORDS.slice(0, 2));
    expect(shared.adoptHookInput(prompt).transcriptPath).toBe(path);
  });

  it('is unchanged without the variable: no subagent reading, no rewrite', async () => {
    await load();
    const fromSubagent = payloads('PreToolUse').find((p) => p.agent_id === SUBAGENT);
    expect(shared.adoptHookInput(fromSubagent)).toMatchObject({ sessionId: SUBAGENT, agentId: '' });
    const patch = { ...payloads('PreToolUse')[0] };
    shared.adoptHookInput(patch);
    expect(typeof patch.tool_input).toBe('string');
  });
});

describe('Copilot\'s file tools, in Claude\'s input keys', () => {
  it('names every file an apply_patch touches, resolved against the session\'s folder', () => {
    const input = {
      hook_event_name: 'PreToolUse',
      session_id: PARENT,
      cwd: CWD,
      tool_name: 'Edit',
      tool_input:
        '*** Begin Patch\n*** Add File: notes.md\n+hello\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** Delete File: /abs/old.txt\n*** End Patch\n',
    };
    shared.adoptHookInput(input);
    expect(input.tool_input).toMatchObject({
      file_path: `${CWD}/notes.md`,
      file_paths: [`${CWD}/notes.md`, `${CWD}/src/a.ts`, '/abs/old.txt'],
      new_string: 'hello\ny',
    });
    expect(input.tool_input).not.toHaveProperty('old_string');
    expect(shared.toolFilePaths(input.tool_input)).toHaveLength(3);
  });

  it('reads the recorded patch payload the same way', () => {
    const input = structuredClone(payloads('PreToolUse')[0]);
    expect(input.tool_name).toBe('Edit');
    shared.adoptHookInput(input);
    expect(input.tool_input).toMatchObject({ file_path: `${CWD}/notes.md`, new_string: 'hello' });
  });

  it('maps create, edit and view inputs onto file_path, content and old/new_string', () => {
    const create = { hook_event_name: 'PreToolUse', session_id: 's', cwd: CWD, tool_name: 'Write', tool_input: { path: `${CWD}/a.md`, file_text: 'hi' } };
    const edit = { hook_event_name: 'PreToolUse', session_id: 's', cwd: CWD, tool_name: 'Edit', tool_input: { path: `${CWD}/a.md`, old_str: 'hi', new_str: 'bye' } };
    const view = structuredClone(payloads('PostToolUse').find((p) => p.tool_name === 'Read'));
    shared.adoptHookInput(create);
    shared.adoptHookInput(edit);
    shared.adoptHookInput(view);
    expect(create.tool_input).toMatchObject({ file_path: `${CWD}/a.md`, content: 'hi' });
    expect(edit.tool_input).toMatchObject({ file_path: `${CWD}/a.md`, old_string: 'hi', new_string: 'bye' });
    expect(view?.tool_input).toMatchObject({ file_path: CWD });
    expect(view?.tool_response).toMatchObject({ type: 'text', file: { content: expect.stringContaining('notes.md') } });
  });

  it('leaves a grep\'s folder alone: it names no file anyone wrote', () => {
    const grep = { hook_event_name: 'PostToolUse', session_id: 's', cwd: CWD, tool_name: 'Grep', tool_input: { pattern: 'x', path: CWD } };
    shared.adoptHookInput(grep);
    expect(grep.tool_input).not.toHaveProperty('file_path');
  });
});

describe('the transcript, read as Claude Code\'s', () => {
  it('translates each record Harbor reads', () => {
    const at = (type: string, pick: (r: Record<string, unknown>) => boolean = () => true) =>
      shared.copilotRecordAsClaude(RECORDS.find((r) => r.type === type && pick(r)));
    expect(at('user.message')).toMatchObject({ type: 'user', message: { role: 'user', content: expect.stringContaining('notes.md') } });
    expect(at('assistant.message', (r) => JSON.stringify(r).includes('apply_patch'))).toMatchObject({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            name: 'Edit',
            input: { patch: expect.stringContaining('*** Add File: notes.md'), file_paths: ['notes.md'], file_path: 'notes.md', new_string: expect.any(String) },
          },
        ],
      },
    });
    expect(at('assistant.message', (r) => JSON.stringify(r).includes('probe_echo'))).toMatchObject({
      message: { content: [{ type: 'tool_use', name: 'mcp__probe__probe_echo' }] },
    });
    expect(at('tool.execution_complete', (r) => (r.data as { success: boolean }).success === false)).toMatchObject({
      type: 'user',
      message: { content: [{ type: 'tool_result', is_error: true, content: expect.stringContaining('probe-echo-canary') }] },
    });
    expect(at('hook.end', (r) => (r.data as { hookType: string }).hookType === 'userPromptSubmitted')).toMatchObject({
      type: 'attachment',
      attachment: { type: 'hook_additional_context', content: [expect.stringContaining('<knowledge_graph>')] },
    });
  });

  it('marks a subagent\'s records as a sidechain, and drops the block a subagent was handed', () => {
    const fromSubagent = RECORDS.find((r) => r.agentId === SUBAGENT && r.type === 'assistant.message');
    expect(shared.copilotRecordAsClaude(fromSubagent)).toMatchObject({ isSidechain: true });
    const handed = RECORDS.find((r) => r.type === 'hook.end' && (r.data as { hookType: string }).hookType === 'subagentStart');
    expect(handed).toBeDefined();
    expect(shared.copilotRecordAsClaude(handed)).toBeNull();
  });

  it('passes every other host\'s record through untouched', () => {
    const claude = { type: 'user', message: { content: 'hi' } };
    const codex = { type: 'response_item', payload: { type: 'message', role: 'user', content: [] } };
    expect(shared.parseTranscriptLine(JSON.stringify(claude))).toEqual(claude);
    expect(shared.parseTranscriptLine(JSON.stringify(codex))).toEqual(codex);
    expect(() => shared.parseTranscriptLine('{"cut in ha')).toThrow();
  });

  /** The live session up to the capture pass, then a cite and a landed record, in Copilot's shape. */
  const citedAndRecorded = (): unknown[] => {
    const upToTrigger = RECORDS.slice(0, RECORDS.findIndex((r) => String((r.data as { content?: unknown }).content ?? '').startsWith('Harbor capture pass')) + 1);
    return [
      ...upToTrigger,
      {
        type: 'assistant.message',
        data: {
          content: '',
          toolRequests: [
            { toolCallId: 'call_rec', name: 'harbor-harbor_record_learning', arguments: { content: 'x' }, mcpServerName: 'harbor', mcpToolName: 'harbor_record_learning' },
          ],
        },
        timestamp: '2026-10-18T17:42:10.000Z',
      },
      {
        type: 'tool.execution_complete',
        data: { toolCallId: 'call_rec', success: true, result: { content: 'Recorded lrn_live01 (held for review).' } },
        timestamp: '2026-10-18T17:42:10.500Z',
      },
      {
        type: 'assistant.message',
        data: { content: 'Recorded one learning.\n\nharbor-applied: #1', toolRequests: [] },
        timestamp: '2026-10-18T17:42:11.000Z',
      },
    ];
  };

  it('gives the citation report a cite and a learning, not no information', async () => {
    const path = await writeTranscript(PARENT, citedAndRecorded());
    const scrape = shared.scrapeSessionTranscript(path);
    expect(scrape).not.toBeNull();
    expect(scrape?.ordinals).toEqual([1]);
    expect(scrape?.learningRefs).toEqual(['lrn_live01']);
  });

  it('tells the capture pass what became of its forced turn', async () => {
    const asIs = await writeTranscript(PARENT, RECORDS);
    expect(shared.capturePassOutcome(asIs)).toBe('none');
    const recorded = await writeTranscript('second', citedAndRecorded());
    expect(shared.capturePassOutcome(recorded)).toBe('landed');
  });

  it('sees the repo work a patch did, and the agent\'s last words', async () => {
    const path = await writeTranscript(PARENT, RECORDS);
    expect(shared.sessionEditedRepoFiles(path, CWD, CWD)).toBe(true);
    // The patch names `notes.md` relative to the session's folder, so a repo elsewhere
    // holds none of it.
    expect(shared.sessionEditedRepoFiles(path, '/elsewhere', CWD)).toBe(false);
    expect(shared.lastAgentText(path)).toContain('DURABLE + OURS + COSTLY');
    expect(shared.readPreviousTurn(path, 'next question')).toMatch(/^User: Harbor capture pass/);
  });
});

describe('the bearer, the mint and the write-back, as one decision', () => {
  const API_URL = 'http://localhost:8100/v1';

  async function writeClaudeSettings(token: string): Promise<void> {
    await mkdir(join(home, '.claude'), { recursive: true });
    await writeFile(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ mcpServers: { harbor: { type: 'http', url: 'http://localhost:8101/mcp', headers: { Authorization: `Bearer ${token}` } } } })
    );
  }

  it('prefers Copilot\'s bearer under Copilot, and Claude\'s otherwise', async () => {
    await writeClaudeSettings('claude-jwt');
    await writeCopilotMcp('copilot-jwt');
    shared.adoptHookInput(payloads('UserPromptSubmit')[0]);
    expect(shared.readAuthHeader()).toBe('Bearer copilot-jwt');
    await load();
    shared.adoptHookInput(payloads('UserPromptSubmit')[0]);
    expect(shared.readAuthHeader()).toBe('Bearer claude-jwt');
  });

  it('finds a bearer on a Copilot-only machine, last in the plain order', async () => {
    await load();
    await writeCopilotMcp('copilot-jwt');
    expect(shared.readAuthHeader()).toBe('Bearer copilot-jwt');
  });

  it('falls through when the variable says Copilot and no Copilot bearer exists', async () => {
    await writeClaudeSettings('claude-jwt');
    shared.adoptHookInput(payloads('UserPromptSubmit')[0]);
    expect(shared.readAuthHeader()).toBe('Bearer claude-jwt');
  });

  it('mints as copilot, a value the backend accepts, and only last', () => {
    expect(shared.resolveMintProvider(false, false, false, true)).toBe('copilot');
    expect(shared.resolveMintProvider(true, false, false, true)).toBe('claude_code');
    expect(backendProviderEnum()).toContain('copilot');
  });

  it('heals Copilot\'s bearer in its own file and touches no other', async () => {
    await writeClaudeSettings('claude-jwt');
    const path = await writeCopilotMcp('revoked-jwt');
    const claudeBefore = await readFile(join(home, '.claude', 'settings.json'), 'utf8');
    await mkdir(join(home, '.harbor'), { recursive: true });
    await writeFile(
      join(home, '.harbor', 'auth.json'),
      JSON.stringify({ runnerToken: 'runner-jwt', workspaceId: 'ws_1', workspaceName: 'acme', apiUrl: API_URL })
    );
    const mints: unknown[] = [];
    let first = true;
    vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
      if (url.endsWith('/auth/runner-token/refresh')) return { status: 200, json: async () => ({ token: 'rotated' }) };
      if (url.endsWith('/context/setup/token')) {
        mints.push((JSON.parse(init.body) as { provider: unknown }).provider);
        return { status: 201, json: async () => ({ data: { token: 'healed-jwt' } }) };
      }
      if (first) {
        first = false;
        return { status: 401, json: async () => ({}) };
      }
      return { status: 200, json: async () => ({}) };
    });

    shared.adoptHookInput(payloads('UserPromptSubmit')[0]);
    const result = await shared.postJson(`${API_URL}/context/session-bundle`, 'Bearer revoked-jwt', {});

    expect(result?.status).toBe(200);
    expect(mints).toEqual(['copilot']);
    const onDisk = JSON.parse(await readFile(path, 'utf8')) as { mcpServers: Record<string, { headers?: { Authorization?: string } }> };
    expect(onDisk.mcpServers.harbor?.headers?.Authorization).toBe('Bearer healed-jwt');
    expect(onDisk.mcpServers).toHaveProperty('context7');
    expect(await readFile(join(home, '.claude', 'settings.json'), 'utf8')).toBe(claudeBefore);
  });
});

describe('the outputs Copilot reads', () => {
  it('hands a subagent its context at both levels, Claude Code only the nested one', async () => {
    // @ts-expect-error: a plain `.mjs` with no types, imported on purpose.
    const { subagentStartPayload } = (await import('../../hooks/_subagent.mjs')) as {
      subagentStartPayload: (text: string) => string;
    };
    expect(JSON.parse(subagentStartPayload('rules'))).toEqual({
      additionalContext: 'rules',
      hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: 'rules' },
    });
    await load();
    // @ts-expect-error: as above.
    const again = (await import('../../hooks/_subagent.mjs')) as { subagentStartPayload: (text: string) => string };
    expect(JSON.parse(again.subagentStartPayload('rules'))).toEqual({
      hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: 'rules' },
    });
  });

  it('sends no receipt, since Copilot shows the person none', async () => {
    // @ts-expect-error: a plain `.mjs` with no types, imported on purpose.
    const { receiptCapable } = (await import('../../hooks/_receipt.mjs')) as { receiptCapable: (a: string | null) => boolean };
    expect(receiptCapable('copilot')).toBe(false);
    expect(receiptCapable(null)).toBe(true);
  });

  it('names Copilot as the session row\'s vendor, even from a Devin shell', async () => {
    // @ts-expect-error: a plain `.mjs` with no types, imported on purpose.
    const row = (await import('../../hooks/_session-row.mjs')) as { sessionVendor: (input: unknown) => string };
    expect(row.sessionVendor(payloads('PreToolUse')[0])).toBe('copilot');
    vi.stubEnv('DEVIN_PROJECT_DIR', '/repo');
    expect(row.sessionVendor(payloads('PreToolUse')[0])).toBe('copilot');
  });
});

describe('Copilot\'s MCP tool names', () => {
  type McpModule = { mcpCallOf: (name: unknown, input: unknown) => { server: string | null; tool: string } | null };
  const loadMcp = async (): Promise<McpModule> =>
    // @ts-expect-error: a plain `.mjs` with no types, imported on purpose.
    (await import('../../hooks/_mcp-guardrail.mjs')) as McpModule;

  it('reads the recorded `<server>-<tool>` call', async () => {
    const recorded = payloads('PreToolUse').find((p) => p.tool_name === 'probe-probe_echo');
    expect(recorded).toBeDefined();
    expect((await loadMcp()).mcpCallOf(recorded?.tool_name, recorded?.tool_input)).toMatchObject({ server: 'probe', tool: 'probe_echo' });
  });

  it('splits a hyphenated server at its own name, and Harbor\'s tools at theirs', async () => {
    const { mcpCallOf } = await loadMcp();
    expect(mcpCallOf('github-mcp-server-merge_pull_request', {})).toMatchObject({ server: 'github-mcp-server', tool: 'merge_pull_request' });
    expect(mcpCallOf('harbor-harbor_get_knowledge', {})).toMatchObject({ server: 'harbor', tool: 'harbor_get_knowledge' });
    expect(mcpCallOf('Bash', {})).toBeNull();
  });

  it('keeps a hyphenated TOOL whole on a server Copilot was told about', async () => {
    await writeCopilotMcp('t');
    const { mcpCallOf } = await loadMcp();
    expect(mcpCallOf('context7-resolve-library-id', {})).toMatchObject({ server: 'context7', tool: 'resolve-library-id' });
  });

  it('reads no hyphenated name as MCP from any other host', async () => {
    await load();
    const { mcpCallOf } = await loadMcp();
    expect(mcpCallOf('probe-probe_echo', {})).toBeNull();
    expect(mcpCallOf('mcp__probe__probe_echo', {})).toMatchObject({ server: 'probe', tool: 'probe_echo' });
  });
});
