import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Every test here crosses hooks: the prompt hook writes a rule note and the Stop hook,
// a new Node process, reads it, so none can be decided in-process. Up to four spawns a
// test, each up to about 3 s on a loaded Mac (2026-12-07), against vitest's 5 s default.
vi.setConfig({ testTimeout: 12_000 });

const HOOK_PATH = fileURLToPath(new URL('../../hooks/session-context.mjs', import.meta.url));
const STOP_PATH = fileURLToPath(new URL('../../hooks/session-capture.mjs', import.meta.url));
const ORIGIN = 'https://github.com/acme/repo';
const BLOCK = '<knowledge_graph>\n- [#1][conv] migrations go in their own pr\n</knowledge_graph>';

const STUB_SOURCE = `
import { createServer } from 'node:http';
const block = process.argv[1];
createServer((req, res) => {
  req.on('data', () => {});
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.url.endsWith('/context/session-bundle') ? JSON.stringify({ block }) : '{}');
  });
}).listen(0, '127.0.0.1', function () {
  process.stdout.write('PORT ' + this.address().port + '\\n');
});
`;

let home: string;
let repo: string;
let harborDir: string;
let server: ChildProcess;
let apiBase: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-rule-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-rule-repo-'));
  harborDir = join(home, '.harbor');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });

  server = spawn(process.execPath, ['--input-type=module', '-e', STUB_SOURCE, BLOCK], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const port = await new Promise<string>((done) => {
    server.stdout?.on('data', (chunk: Buffer) => {
      const match = /PORT (\d+)/.exec(chunk.toString());
      if (match) done(match[1]!);
    });
  });
  apiBase = `http://127.0.0.1:${port}/v1`;

  const entry = JSON.stringify({
    mcpServers: { harbor: { type: 'http', url: `${apiBase}/mcp`, headers: { Authorization: 'Bearer test-token' } } },
  });
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.cursor'), { recursive: true });
  writeFileSync(join(home, '.claude', 'settings.json'), entry);
  writeFileSync(join(home, '.cursor', 'mcp.json'), entry);
  seedConfig();
});

afterEach(async () => {
  server.kill();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

function seedConfig(pause?: Record<string, unknown>): void {
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase, origins: [ORIGIN], ...(pause ? { pause } : {}) })
  );
}

/** One prompt through the hook; returns the parsed stdout, or null on silence. */
function prompt(sessionId: string, text: string, { cursor = false } = {}): Record<string, unknown> | null {
  const payload = cursor
    ? {
        session_id: sessionId,
        hook_event_name: 'beforeSubmitPrompt',
        cursor_version: '3.17.0',
        workspace_roots: [repo],
        prompt: text,
      }
    : { session_id: sessionId, hook_event_name: 'UserPromptSubmit', cwd: repo, prompt: text };
  const result = spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  const out = (result.stdout ?? '').trim();
  return out === '' ? null : (JSON.parse(out) as Record<string, unknown>);
}

/** The hidden context, whichever vocabulary the host speaks. */
function contextOf(out: Record<string, unknown> | null): string {
  if (out === null) return '';
  if (typeof out.additional_context === 'string') return out.additional_context;
  const specific = out.hookSpecificOutput as { additionalContext?: string } | undefined;
  return specific?.additionalContext ?? '';
}

interface RuleNote {
  pendingRule?: { quote: string; tier: string; at: string; proposed?: string; blockedAt?: string };
  askedRule?: { quote: string; at: string };
  unrecordedRule?: { quote: string; tier: string; at: string };
}
const ruleNotePath = (sessionId: string): string => join(harborDir, 'capture', `${sessionId}.rule.json`);
const ruleNote = (sessionId: string): RuleNote | null =>
  existsSync(ruleNotePath(sessionId)) ? (JSON.parse(readFileSync(ruleNotePath(sessionId), 'utf8')) as RuleNote) : null;
/** Leave the note the way the Stop hook leaves it. */
function seedRuleNote(sessionId: string, body: RuleNote): void {
  mkdirSync(join(harborDir, 'capture'), { recursive: true });
  writeFileSync(ruleNotePath(sessionId), JSON.stringify({ sessionId, createdAt: new Date().toISOString(), ...body }));
}

/** One Stop through the real hook, on a Claude transcript of these turns. */
function stopWith(sessionId: string, turns: unknown[]): { decision?: string; reason?: string } | null {
  const transcript = join(repo, `${sessionId}.jsonl`);
  writeFileSync(transcript, turns.map((turn) => JSON.stringify(turn)).join('\n') + '\n');
  const result = spawnSync(process.execPath, [STOP_PATH], {
    input: JSON.stringify({ session_id: sessionId, hook_event_name: 'Stop', cwd: repo, transcript_path: transcript }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  const out = (result.stdout ?? '').trim();
  return out === '' ? null : (JSON.parse(out) as { decision?: string; reason?: string });
}
const typed = (text: string): unknown => ({ type: 'user', message: { role: 'user', content: text } });
const said = (text: string): unknown => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
/** Codex's rollout: the person's line, and an MCP call as code mode logs it. */
const codexTyped = (text: string): unknown => ({
  timestamp: new Date().toISOString(),
  type: 'response_item',
  payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
});
const codexRecorded = (status: string, text: string): unknown => ({
  timestamp: new Date().toISOString(),
  type: 'event_msg',
  payload: {
    type: 'item_completed',
    item: {
      type: 'McpToolCall',
      server: 'harbor',
      tool: 'harbor_record_learning',
      arguments: {},
      status,
      result: { content: [{ type: 'text', text }] },
    },
  },
});

describe('door 1: the rule note on the turn a rule is said', () => {
  it('sits after the recalled rules and before the bar, and leaves a pending rule', () => {
    const context = contextOf(prompt('s-claude', 'we always run ./gradlew test before committing'));
    const rules = context.indexOf('<knowledge_graph>');
    const note = context.indexOf('<harbor_rule_note>');
    // Turn 1, so the bar rides this payload too.
    const bar = context.indexOf('<capture_bar>');
    expect(rules).toBeGreaterThanOrEqual(0);
    expect(note).toBeGreaterThan(rules);
    expect(bar).toBeGreaterThan(note);
    expect(context).toContain('"we always run ./gradlew test before committing"');

    const pending = ruleNote('s-claude')?.pendingRule;
    expect(pending?.quote).toBe('we always run ./gradlew test before committing');
    expect(pending?.tier).toBe('tight');
    expect(Number.isFinite(Date.parse(pending?.at ?? ''))).toBe(true);
  });

  it('reaches Cursor through its own key', () => {
    const out = prompt('s-cursor', 'commits need green tests', { cursor: true });
    expect(out).not.toBeNull();
    expect(out?.hookSpecificOutput).toBeUndefined();
    expect(contextOf(out)).toContain('<harbor_rule_note>');
    expect(ruleNote('s-cursor')?.pendingRule?.tier).toBe('loose');
  });

  // The note keeps the prompt's fingerprints for a yes on the next turn
  // (door 3); never its words, and no rule for the Stop hook to follow up.
  it('says nothing, leaves no rule and keeps no words on task steering', () => {
    expect(contextOf(prompt('s-task', 'make the save button blue'))).not.toContain('<harbor_rule_note>');
    const note = ruleNote('s-task') as (RuleNote & { lastTyped?: { hashes: string[] } }) | null;
    expect(note?.pendingRule).toBeUndefined();
    expect(note?.lastTyped?.hashes).toHaveLength(1);
    expect(readFileSync(ruleNotePath('s-task'), 'utf8')).not.toContain('button');
  });

  it('a quiet next turn keeps the pending rule for the Stop hook', () => {
    prompt('s-quiet', 'commits need green tests');
    const first = ruleNote('s-quiet')?.pendingRule;
    expect(contextOf(prompt('s-quiet', 'ok go'))).not.toContain('<harbor_rule_note>');
    expect(ruleNote('s-quiet')?.pendingRule).toEqual(first);
  });

  it('the tight line takes the pending slot when a message has both tiers', () => {
    prompt('s-both', 'commits need green tests\nwe never push to master');
    expect(ruleNote('s-both')?.pendingRule).toMatchObject({ quote: 'we never push to master', tier: 'tight' });
  });

  it('is off, and writes nothing, when the capture arm is off for the repo', () => {
    seedConfig({ repos: { [ORIGIN]: 'capture' } });
    const context = contextOf(prompt('s-paused', 'we always run ./gradlew test before committing'));
    expect(context).toContain('<knowledge_graph>');
    expect(context).not.toContain('<harbor_rule_note>');
    expect(ruleNote('s-paused')).toBeNull();
  });
});

describe('door 4: a rule nothing recorded, across the turn boundary', () => {
  it('a tight rule the agent ignored is blocked once at Stop, end to end', () => {
    const rule = 'we always run ./gradlew test before committing';
    expect(contextOf(prompt('s-loop', rule))).toContain('<harbor_rule_note>');
    const block = stopWith('s-loop', [typed(rule), said('Got it.')]);
    expect(block?.decision).toBe('block');
    expect(block?.reason).toContain(rule);
    expect(stopWith('s-loop', [typed(rule), said('Got it.'), said('Not a rule, only for this task.')])).toBeNull();
  });

  // In code mode the rollout logs the call as an `McpToolCall` item, which the
  // Stop hook must read as recorded.
  it('a rule a Codex agent recorded in code mode is not blocked; one whose call failed is', () => {
    const rule = 'we always run ./gradlew test before committing';
    expect(contextOf(prompt('s-codex', rule))).toContain('<harbor_rule_note>');
    expect(stopWith('s-codex', [codexTyped(rule), codexRecorded('completed', 'Recorded as #lrn_c0de (CONVENTION)')])).toBeNull();

    expect(contextOf(prompt('s-codex-failed', rule))).toContain('<harbor_rule_note>');
    const block = stopWith('s-codex-failed', [codexTyped(rule), codexRecorded('failed', 'connection reset')]);
    expect(block?.decision).toBe('block');
    expect(block?.reason).toContain(rule);
  });

  it('waits while the agent is asking the person something, then blocks at the next Stop', () => {
    const rule = 'we always run ./gradlew test before committing';
    expect(contextOf(prompt('s-ask', rule))).toContain('<harbor_rule_note>');
    expect(stopWith('s-ask', [typed(rule), said('Got it. Should I run it now?')])).toBeNull();
    expect(ruleNote('s-ask')?.pendingRule).toMatchObject({ quote: rule, tier: 'tight' });
    expect(ruleNote('s-ask')?.pendingRule?.blockedAt).toBeUndefined();
    const block = stopWith('s-ask', [typed(rule), said('Got it. Should I run it now?'), typed('yes'), said('Ran it, all green.')]);
    expect(block?.decision).toBe('block');
    expect(block?.reason).toContain(rule);
  });

  it('a loose rule nothing recorded is said once more on the next prompt, then dropped', () => {
    seedRuleNote('s-carry', { unrecordedRule: { quote: 'commits need green tests', tier: 'loose', at: new Date().toISOString() } });
    const context = contextOf(prompt('s-carry', 'ok go'));
    expect(context).toContain('nothing has recorded yet');
    expect(context).toContain('"commits need green tests"');
    expect(ruleNote('s-carry')?.unrecordedRule).toBeUndefined();
    expect(contextOf(prompt('s-carry', 'ok go'))).not.toContain('<harbor_rule_note>');
  });
});

// Below 3.17 Cursor drops the hidden note, so the Stop block is the
// first the person hears of the rule. The agent is asked to tell them why, once
// per machine.
describe('a Cursor too old for the hidden note', () => {
  // Wrapped the way Cursor wraps a typed prompt (`e2e/_harness.mjs`).
  const cursorTyped = (text: string): unknown => ({
    role: 'user',
    message: { content: [{ type: 'text', text: `<user_query>\n${text}\n</user_query>` }] },
  });
  const cursorSaid = (text: string): unknown => ({ role: 'assistant', message: { content: [{ type: 'text', text }] } });

  function cursorStop(sessionId: string, version: string, turns: unknown[]): { decision?: string; reason?: string } | null {
    const transcript = join(repo, `${sessionId}.jsonl`);
    writeFileSync(transcript, turns.map((turn) => JSON.stringify(turn)).join('\n') + '\n');
    const result = spawnSync(process.execPath, [STOP_PATH], {
      input: JSON.stringify({
        session_id: sessionId,
        conversation_id: sessionId,
        hook_event_name: 'stop',
        cursor_version: version,
        workspace_roots: [repo],
        transcript_path: transcript,
      }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
    });
    const out = (result.stdout ?? '').trim();
    return out === '' ? null : (JSON.parse(out) as { decision?: string; reason?: string });
  }

  const rule = 'we always run ./gradlew test before committing';
  const pending = (): RuleNote => ({ pendingRule: { quote: rule, tier: 'tight', at: new Date(Date.now() - 1000).toISOString() } });

  it('asks the agent to tell the person why, once per machine', () => {
    seedRuleNote('s-old-1', pending());
    const first = cursorStop('s-old-1', '3.9.4', [cursorTyped(rule), cursorSaid('Got it.')]);
    expect(first?.decision).toBe('block');
    expect(first?.reason).toContain('Cursor below 3.17 cannot take a hidden note');

    seedRuleNote('s-old-2', pending());
    const second = cursorStop('s-old-2', '3.9.4', [cursorTyped(rule), cursorSaid('Got it.')]);
    expect(second?.decision).toBe('block');
    expect(second?.reason).not.toContain('Cursor below 3.17');
  });

  it('says nothing about the version on a Cursor that takes the note', () => {
    seedRuleNote('s-new', pending());
    const block = cursorStop('s-new', '3.17.21', [cursorTyped(rule), cursorSaid('Got it.')]);
    expect(block?.decision).toBe('block');
    expect(block?.reason).not.toContain('Cursor below 3.17');
  });
});

describe('door 3: a yes to a rule the agent proposed', () => {
  const question = 'Want me to save "squash merge only" as a convention?';

  it('reads a bare yes as the rule it agrees to, and leaves a tight pending rule', () => {
    seedRuleNote('s-yes', { askedRule: { quote: question, at: new Date().toISOString() } });
    const context = contextOf(prompt('s-yes', 'yes'));
    expect(context).toContain('said yes to a standing rule you proposed');
    expect(context).toContain('squash merge only');
    const note = ruleNote('s-yes');
    expect(note?.askedRule).toBeUndefined();
    expect(note?.pendingRule).toMatchObject({ quote: 'yes', tier: 'tight', proposed: question });
  });

  it('a Hebrew yes counts too', () => {
    seedRuleNote('s-ken', { askedRule: { quote: question, at: new Date().toISOString() } });
    expect(contextOf(prompt('s-ken', 'כן, תשמור'))).toContain('said yes to a standing rule you proposed');
  });

  it('a yes with no question before it, a stale question, or a yes that goes on is not a confirmation', () => {
    expect(contextOf(prompt('s-bare', 'yes'))).not.toContain('<harbor_rule_note>');

    seedRuleNote('s-stale', { askedRule: { quote: question, at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() } });
    expect(contextOf(prompt('s-stale', 'yes'))).not.toContain('<harbor_rule_note>');
    expect(ruleNote('s-stale')?.askedRule).toBeUndefined();

    seedRuleNote('s-long', { askedRule: { quote: question, at: new Date().toISOString() } });
    const long = 'yes but first fix the header, then move the save button to the right and rerun the tests';
    expect(contextOf(prompt('s-long', long))).not.toContain('said yes to a standing rule');
  });
});
