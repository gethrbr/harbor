// The Harbor plugin for OpenCode, run as OpenCode runs it: the written file
// imported, its 2.x `setup` handed a fake context and its 1.x `server` a fake
// client, with fake hook scripts that record the payload they got and answer as
// Harbor's hooks do. Nothing outside a scratch folder is touched.

import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  isOurPluginFile,
  pluginConfig,
  pluginFileContent,
  readPluginConfig,
} from '../providers/opencode-plugin-source.js';

type Hook = (event: Record<string, unknown>) => Promise<void>;

interface PluginModule {
  readonly default: {
    readonly id: string;
    readonly setup: (ctx: unknown) => Promise<() => Promise<void>>;
    readonly server: (input: unknown) => Promise<Record<string, (...args: unknown[]) => Promise<void>>>;
  };
  readonly asClaudeTool: (
    name: string,
    input: unknown,
    cwd: string,
    namespace: string,
    servers: readonly string[]
  ) => { name: string; input: Record<string, unknown> };
  readonly refusal: (result: { code: number; stdout: string; stderr: string }) => string;
  readonly addedContext: (result: { code: number; stdout: string; stderr: string }) => string;
  readonly transcriptLines: (
    messages: unknown[],
    sessionId: string,
    cwd: string,
    served: string[],
    servers: string[]
  ) => Record<string, unknown>[];
}

const posixOnly = process.platform === 'win32' ? describe.skip : describe;

let dir: string;
let log: string;
let mod: PluginModule;

/**
 * One fake hook: appends `{script, payload}` to the log and answers by event, the
 * way Harbor's scripts answer Claude Code. Behaviour is steered by the payload
 * (a command containing BLOCKME is refused), so one script serves every test.
 */
function fakeHook(name: string): string {
  return `#!/usr/bin/env node
import fs from 'node:fs';
let raw = '';
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', () => {
  const p = JSON.parse(raw);
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ script: ${JSON.stringify(name)}, payload: p, host: process.env.HARBOR_HOST_AGENT }) + '\\n');
  const e = p.hook_event_name;
  if (e === 'UserPromptSubmit') process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: e, additionalContext: '<prior_knowledge>use vitest</prior_knowledge>' } }));
  if (e === 'SubagentStart') process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: e, additionalContext: 'subagent bundle' } }));
  if (e === 'PreToolUse' && JSON.stringify(p.tool_input).includes('BLOCKME')) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: e, permissionDecision: 'deny', permissionDecisionReason: 'Harbor blocked: no force push' } }));
  if (e === 'PreToolUse' && JSON.stringify(p.tool_input).includes('HOLDME')) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: e, permissionDecision: 'ask', permissionDecisionReason: 'Harbor holds this' } }));
  if (e === 'PreToolUse' && JSON.stringify(p.tool_input).includes('CRASHME')) process.exit(1);
  if (e === 'PostToolUse') process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: e, additionalContext: 'rules for this file' } }));
  if (e === 'Stop' && !p.stop_hook_active) process.stdout.write(JSON.stringify({ decision: 'block', reason: 'Record what you learned.' }));
});
`;
}

async function entries(): Promise<{ script: string; payload: Record<string, unknown>; host: string }[]> {
  const text = await readFile(log, 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { script: string; payload: Record<string, unknown>; host: string });
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'harbor-opencode-plugin-'));
  log = join(dir, 'calls.jsonl');
  process.env['FAKE_LOG'] = log;
  const hooks = {
    contextHookPath: join(dir, 'session-context.mjs'),
    reportHookPath: join(dir, 'session-report.mjs'),
    captureHookPath: join(dir, 'session-capture.mjs'),
    toolContextHookPath: join(dir, 'session-toolcontext.mjs'),
    compactHookPath: join(dir, 'session-compact.mjs'),
  };
  for (const [key, path] of Object.entries(hooks)) {
    await writeFile(path, fakeHook(key).replace('#!/usr/bin/env node', `#!${process.execPath}`));
    await chmod(path, 0o755);
  }
  await writeFile(join(dir, 'harbor.mjs'), pluginFileContent(pluginConfig(hooks, join(dir, 'sessions'), 'darwin')));
  mod = (await import(pathToFileURL(join(dir, 'harbor.mjs')).href)) as PluginModule;
});

afterAll(async () => {
  delete process.env['FAKE_LOG'];
  await rm(dir, { recursive: true, force: true });
});

describe('the written file', () => {
  it('is marked, carries its config, and holds no template syntax', () => {
    const hooks = {
      contextHookPath: '/h/bin/session-context.mjs',
      reportHookPath: '/h/bin/session-report.mjs',
      captureHookPath: '/h/bin/session-capture.mjs',
      toolContextHookPath: '/h/bin/session-toolcontext.mjs',
      compactHookPath: '/h/bin/session-compact.mjs',
    };
    const text = pluginFileContent(pluginConfig(hooks, '/h/opencode/sessions', 'darwin'));
    expect(isOurPluginFile(text)).toBe(true);
    expect(readPluginConfig(text)?.hooks.contextHookPath).toBe('/h/bin/session-context.mjs');
    expect(isOurPluginFile('export default {}')).toBe(false);
  });

  it('names the .exe twins on Windows', () => {
    const hooks = {
      contextHookPath: 'C:\\Users\\a\\.harbor\\bin\\session-context.mjs',
      reportHookPath: 'C:\\Users\\a\\.harbor\\bin\\session-report.mjs',
      captureHookPath: 'C:\\Users\\a\\.harbor\\bin\\session-capture.mjs',
      toolContextHookPath: 'C:\\Users\\a\\.harbor\\bin\\session-toolcontext.mjs',
      compactHookPath: 'C:\\Users\\a\\.harbor\\bin\\session-compact.mjs',
    };
    const config = pluginConfig(hooks, 'C:\\Users\\a\\.harbor\\opencode\\sessions', 'win32');
    expect(config.hooks.toolContextHookPath).toBe('C:\\Users\\a\\.harbor\\bin\\session-toolcontext.exe');
    // A Windows path survives the round trip through the file.
    expect(readPluginConfig(pluginFileContent(config))?.hooks.contextHookPath).toBe(
      'C:\\Users\\a\\.harbor\\bin\\session-context.exe'
    );
  });

  it('serves both OpenCode lines from one default export', () => {
    expect(mod.default.id).toBe('harbor');
    expect(typeof mod.default.setup).toBe('function');
    expect(typeof mod.default.server).toBe('function');
  });
});

describe('OpenCode tools in Claude Code terms', () => {
  it('maps the shell, file tools, patches and MCP tools', () => {
    expect(mod.asClaudeTool('shell', { command: 'git push' }, '/r', '', [])).toEqual({
      name: 'Bash',
      input: { command: 'git push' },
    });
    expect(mod.asClaudeTool('bash', { command: 'ls' }, '/r', '', []).name).toBe('Bash');
    expect(mod.asClaudeTool('edit', { path: 'src/a.ts', oldString: 'a', newString: 'b' }, '/r', '', [])).toEqual({
      name: 'Edit',
      input: { file_path: '/r/src/a.ts', old_string: 'a', new_string: 'b' },
    });
    // 1.x spells it filePath, absolute already.
    expect(mod.asClaudeTool('write', { filePath: '/abs/x.md', content: 'hi' }, '/r', '', [])).toEqual({
      name: 'Write',
      input: { file_path: '/abs/x.md', content: 'hi' },
    });
    expect(mod.asClaudeTool('read', { path: 'CLAUDE.md' }, '/r', '', []).input).toEqual({ file_path: '/r/CLAUDE.md' });
    const patch = '*** Begin Patch\n*** Add File: new.ts\n+export const a = 1;\n*** Update File: old.ts\n-x\n+y\n*** End Patch';
    const edit = mod.asClaudeTool('patch', { patchText: patch }, '/r', '', []);
    expect(edit.name).toBe('Edit');
    expect(edit.input['file_paths']).toEqual(['/r/new.ts', '/r/old.ts']);
    expect(edit.input['file_path']).toBe('/r/new.ts');
    expect(edit.input['new_file_paths']).toEqual(['/r/new.ts']);
    expect(edit.input['new_string']).toBe('export const a = 1;\ny');
    // MCP: by 2.x namespace, or by a 1.x server name, the longest one winning.
    expect(mod.asClaudeTool('harbor_harbor_get_knowledge', { q: 1 }, '/r', 'harbor', []).name).toBe(
      'mcp__harbor__harbor_get_knowledge'
    );
    expect(mod.asClaudeTool('my_db_query', {}, '/r', '', ['my', 'my_db']).name).toBe('mcp__my_db__query');
    expect(mod.asClaudeTool('todowrite', {}, '/r', '', ['harbor']).name).toBe('todowrite');
  });

  it('reads refusals and context in every shape the hooks answer', () => {
    const ok = (stdout: string): { code: number; stdout: string; stderr: string } => ({ code: 0, stdout, stderr: '' });
    expect(mod.refusal(ok(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'no' } })))).toBe('no');
    // A hold cannot pause OpenCode, so it refuses.
    expect(mod.refusal(ok(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'ask', permissionDecisionReason: 'hold' } })))).toBe('hold');
    expect(mod.refusal({ code: 2, stdout: '', stderr: 'blocked\n' })).toBe('blocked');
    // A crash, a timeout or an allow lets the call through.
    expect(mod.refusal({ code: 1, stdout: '', stderr: 'boom' })).toBe('');
    expect(mod.refusal({ code: -1, stdout: '', stderr: '' })).toBe('');
    expect(mod.refusal(ok('not json'))).toBe('');
    expect(mod.addedContext(ok('plain text'))).toBe('plain text');
    expect(mod.addedContext(ok(JSON.stringify({ additionalContext: 'top' })))).toBe('top');
    expect(mod.addedContext({ code: 1, stdout: 'x', stderr: '' })).toBe('');
  });

  it('writes a 2.x session as a Claude Code transcript', () => {
    const lines = mod.transcriptLines(
      [
        { type: 'user', id: 'm1', time: { created: 1_700_000_000_000 }, text: 'fix the build' },
        { type: 'synthetic', id: 'm2', time: { created: 1 }, text: 'Record what you learned.' },
        {
          type: 'assistant',
          id: 'm3',
          time: { created: 1_700_000_001_000 },
          content: [
            { type: 'text', text: 'Running the tests.' },
            { type: 'tool', id: 'c1', name: 'shell', state: { status: 'completed', input: { command: 'npm test' }, content: [{ type: 'text', text: 'ok' }] } },
          ],
        },
      ],
      'ses_1',
      '/r',
      ['<prior_knowledge>x</prior_knowledge>'],
      []
    );
    expect(lines.map((line) => line['type'])).toEqual(['user', 'assistant', 'user', 'attachment']);
    expect(lines[0]).toMatchObject({ message: { role: 'user', content: 'fix the build' }, cwd: '/r', sessionId: 'ses_1' });
    expect(lines[1]).toMatchObject({ message: { content: [{ type: 'text' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } });
    expect(lines[2]).toMatchObject({ message: { content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] } });
  });
});

/** A fake 2.x context: records every hook and what the plugin did through it. */
function fakeV2(directory: string, sessions: Record<string, Record<string, unknown>> = {}) {
  const hooks = new Map<string, Hook>();
  const synthetic: Record<string, unknown>[] = [];
  const messages: Record<string, unknown[]> = {};
  const register = (domain: string) => async (name: string, callback: Hook) => {
    hooks.set(`${domain}.${name}`, callback);
    return { dispose: async () => undefined };
  };
  const ctx = {
    location: { directory },
    session: {
      hook: register('session'),
      get: async ({ sessionID }: { sessionID: string }) => ({ data: sessions[sessionID] ?? { id: sessionID, location: { directory } } }),
      context: async ({ sessionID }: { sessionID: string }) => ({ data: messages[sessionID] ?? [] }),
      synthetic: async (input: Record<string, unknown>) => {
        synthetic.push(input);
      },
    },
    tool: { hook: register('tool') },
    permission: { hook: register('permission') },
  };
  return { ctx, hooks, synthetic, messages };
}

posixOnly('under OpenCode 2.x', () => {
  it('recalls on a prompt and puts it in front of every model call', async () => {
    const v2 = fakeV2('/repo');
    await mod.default.setup(v2.ctx);
    await v2.hooks.get('session.prompt')!({ sessionID: 'ses_a', prompt: { text: 'add a test' } });
    const sent = (await entries()).find((e) => e.payload['session_id'] === 'ses_a');
    expect(sent?.script).toBe('contextHookPath');
    expect(sent?.host).toBe('opencode');
    expect(sent?.payload).toMatchObject({ hook_event_name: 'UserPromptSubmit', prompt: 'add a test', cwd: '/repo' });
    // The session went to the hooks as a transcript they can read.
    const transcript = await readFile(String(sent?.payload['transcript_path']), 'utf8');
    expect(transcript).toContain('add a test');

    for (let call = 0; call < 2; call += 1) {
      const event = { sessionID: 'ses_a', system: [] as { type: string; text: string }[] };
      await v2.hooks.get('session.context')!(event);
      expect(event.system).toEqual([{ type: 'text', text: '<prior_knowledge>use vitest</prior_knowledge>' }]);
    }
  });

  it('refuses a blocked call with the rule, and lets a crash through', async () => {
    const v2 = fakeV2('/repo');
    await mod.default.setup(v2.ctx);
    const before = v2.hooks.get('tool.execute.before')!;
    await expect(before({ sessionID: 'ses_b', tool: 'shell', input: { command: 'git push --force BLOCKME' } })).rejects.toThrow(
      'Harbor blocked: no force push'
    );
    await expect(before({ sessionID: 'ses_b', tool: 'shell', input: { command: 'HOLDME' } })).rejects.toThrow('Harbor holds this');
    await expect(before({ sessionID: 'ses_b', tool: 'shell', input: { command: 'CRASHME' } })).resolves.toBeUndefined();
    await expect(before({ sessionID: 'ses_b', tool: 'shell', input: { command: 'ls' } })).resolves.toBeUndefined();
    // An MCP call reaches the hooks in Claude Code's name.
    await before({ sessionID: 'ses_b', tool: 'github_create_issue', input: {}, info: { options: { namespace: 'github' } } });
    const mcp = (await entries()).find((e) => e.payload['tool_name'] === 'mcp__github__create_issue');
    expect(mcp?.payload['hook_event_name']).toBe('PreToolUse');
  });

  it('adds tool context to a finished call', async () => {
    const v2 = fakeV2('/repo');
    await mod.default.setup(v2.ctx);
    const event = {
      sessionID: 'ses_c',
      tool: 'read',
      input: { path: 'src/a.ts' },
      status: 'completed',
      result: { content: 'file text' },
    };
    await v2.hooks.get('tool.execute.after')!(event);
    expect(event.result.content).toBe('file text\n\nrules for this file');
    const sent = (await entries()).find((e) => e.payload['session_id'] === 'ses_c' && e.payload['hook_event_name'] === 'PostToolUse');
    expect(sent?.payload).toMatchObject({ tool_name: 'Read', tool_input: { file_path: '/repo/src/a.ts' }, tool_response: 'file text' });
  });

  it('asks once to record at the end of a turn, then lets the reply end it', async () => {
    const v2 = fakeV2('/repo');
    await mod.default.setup(v2.ctx);
    v2.messages['ses_d'] = [{ type: 'assistant', id: 'm1', time: { created: 1 }, content: [{ type: 'text', text: 'Done: the build is green.' }] }];
    const idle = v2.hooks.get('session.experimental.idle')!;
    await idle({ sessionID: 'ses_d', background: [] });
    expect(v2.synthetic).toEqual([
      { sessionID: 'ses_d', text: 'Record what you learned.', description: 'Harbor', delivery: 'queue', resume: true },
    ]);
    const stop = (await entries()).find((e) => e.payload['session_id'] === 'ses_d' && e.payload['hook_event_name'] === 'Stop');
    expect(stop?.payload).toMatchObject({ last_assistant_message: 'Done: the build is green.', stop_hook_active: false });
    await idle({ sessionID: 'ses_d', background: [] });
    expect(v2.synthetic).toHaveLength(1);
  });

  it('keeps the recall in front of every call after a compaction, and latches it for the next prompt', async () => {
    // The real OpenCode 2.4.6 and 1.19.6 in the agents proof: the plugin dropped the recall
    // at a compaction and asked session-context for a SessionStart bundle, which that hook
    // never serves without a prompt, so the session went on with no Harbor context at all.
    const v2 = fakeV2('/repo');
    await mod.default.setup(v2.ctx);
    await v2.hooks.get('session.prompt')!({ sessionID: 'ses_e', prompt: { text: 'go' } });
    await v2.hooks.get('session.compaction')!({ sessionID: 'ses_e', system: [] });
    const event = { sessionID: 'ses_e', system: [] as { text: string }[] };
    await v2.hooks.get('session.context')!(event);
    expect(event.system.map((part) => part.text)).toEqual(['<prior_knowledge>use vitest</prior_knowledge>']);
    const calls = (await entries()).filter((e) => e.payload['session_id'] === 'ses_e').map((e) => e.payload['hook_event_name']);
    expect(calls).toEqual(['UserPromptSubmit', 'PreCompact']);
  });

  it('counts a subagent to its parent and gives it the subagent bundle', async () => {
    const v2 = fakeV2('/repo', { ses_child: { id: 'ses_child', parentID: 'ses_parent', location: { directory: '/repo' } } });
    await mod.default.setup(v2.ctx);
    await v2.hooks.get('session.prompt')!({ sessionID: 'ses_child', prompt: { text: 'search the code' } });
    const start = (await entries()).find((e) => e.payload['agent_id'] === 'ses_child');
    expect(start?.payload).toMatchObject({ hook_event_name: 'SubagentStart', session_id: 'ses_parent' });
    await v2.hooks.get('tool.execute.before')!({ sessionID: 'ses_child', tool: 'shell', input: { command: 'rg foo' } });
    const call = (await entries()).find((e) => e.payload['tool_input'] && JSON.stringify(e.payload['tool_input']).includes('rg foo'));
    expect(call?.payload['session_id']).toBe('ses_parent');
    // A subagent's turn end is not the session's: no capture ask.
    await v2.hooks.get('session.experimental.idle')!({ sessionID: 'ses_child', background: [] });
    expect(v2.synthetic).toHaveLength(0);
  });

  it('never breaks the session when the API fails', async () => {
    const v2 = fakeV2('/repo');
    v2.ctx.session.context = async () => {
      throw new Error('server down');
    };
    v2.ctx.session.get = async () => {
      throw new Error('server down');
    };
    await mod.default.setup(v2.ctx);
    await expect(v2.hooks.get('session.prompt')!({ sessionID: 'ses_f', prompt: { text: 'x' } })).resolves.toBeUndefined();
    await expect(v2.hooks.get('session.experimental.idle')!({ sessionID: 'ses_f', background: [] })).resolves.toBeUndefined();
  });
});

posixOnly('under OpenCode 1.x', () => {
  it('recalls, guards, adds context and asks to record through the 1.x hooks', async () => {
    const prompts: unknown[] = [];
    const client = {
      config: { get: async () => ({ data: { mcp: { harbor: {}, github: {} } } }) },
      session: {
        get: async () => ({ data: { id: 'v1s', directory: '/repo1' } }),
        messages: async () => ({
          data: [
            { info: { id: 'u1', role: 'user', time: { created: 1 } }, parts: [{ type: 'text', text: 'hello' }] },
            { info: { id: 'a1', role: 'assistant', time: { created: 2 } }, parts: [{ type: 'text', text: 'All done.' }] },
          ],
        }),
        prompt: async (input: unknown) => {
          prompts.push(input);
          return {};
        },
      },
    };
    const hooks = await mod.default.server({ client, directory: '/repo1', worktree: '/repo1' });
    await hooks['chat.message']!({ sessionID: 'v1s' }, { message: {}, parts: [{ type: 'text', text: 'hello' }] });
    const output = { system: [] as string[] };
    await hooks['experimental.chat.system.transform']!({ sessionID: 'v1s' }, output);
    expect(output.system).toEqual(['<prior_knowledge>use vitest</prior_knowledge>']);

    await expect(hooks['tool.execute.before']!({ tool: 'bash', sessionID: 'v1s', callID: 'c' }, { args: { command: 'BLOCKME' } })).rejects.toThrow(
      'no force push'
    );
    await hooks['tool.execute.before']!({ tool: 'github_list_prs', sessionID: 'v1s', callID: 'c2' }, { args: {} });
    expect((await entries()).some((e) => e.payload['tool_name'] === 'mcp__github__list_prs')).toBe(true);

    const after = { title: '', output: 'contents', metadata: {} };
    await hooks['tool.execute.after']!({ tool: 'read', sessionID: 'v1s', callID: 'c3', args: { filePath: '/repo1/a.ts' } }, after);
    expect(after.output).toBe('contents\n\nrules for this file');

    await hooks['event']!({ event: { type: 'session.idle', properties: { sessionID: 'v1s' } } });
    expect(prompts).toEqual([{ path: { id: 'v1s' }, body: { parts: [{ type: 'text', text: 'Record what you learned.' }] } }]);
    const stop = (await entries()).find((e) => e.payload['session_id'] === 'v1s' && e.payload['hook_event_name'] === 'Stop');
    expect(stop?.payload['last_assistant_message']).toBe('All done.');
  });

  it('loads without asking OpenCode anything: 1.x answers the client from the server loading the plugin', async () => {
    // The real 1.19.6 hung at start for good: the plugin awaited `client.config.get()` while
    // loading, and that call waits on the very load it is part of. Here it never answers.
    let asked = 0;
    const client = {
      config: {
        get: (): Promise<never> => {
          asked += 1;
          return new Promise<never>(() => {});
        },
      },
      session: { get: async () => ({ data: {} }), messages: async () => ({ data: [] }), prompt: async () => ({}) },
    };
    const loaded = await Promise.race([
      mod.default.server({ client, directory: '/repo1', worktree: '/repo1' }).then(() => 'loaded'),
      new Promise<string>((done) => setTimeout(() => done('hung'), 1000)),
    ]);
    expect(loaded).toBe('loaded');
    expect(asked).toBe(0);
  });
});
