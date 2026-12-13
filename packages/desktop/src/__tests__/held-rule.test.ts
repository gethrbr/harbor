// The rule behind an approval card: read from the guard's stop log, and only when
// it is certainly about this call. Every file here is in a scratch folder.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { guardStopFiles, HELD_WINDOW_MS, heldRule, heldRuleIn, liftedGrant, liftedGrantIn, MAX_RULE_TEXT } from '../held-rule.js';

const NOW = Date.parse('2026-12-11T10:00:00.000Z');
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

interface Row {
  at?: string;
  sessionId?: string;
  outcome?: string;
  mode?: string;
  via?: string;
  subject?: string;
  ruleId?: string;
  rule?: string;
}

const row = (over: Row = {}): string =>
  JSON.stringify({
    at: ago(500),
    sessionId: 's1',
    outcome: 'asked',
    mode: 'hold',
    via: 'command',
    subject: 'npm publish',
    ruleId: 'no-publish',
    rule: 'Publishing ships to every user.',
    ...over,
  });

const bash = (command: string): { toolName: string; input: Record<string, unknown> } => ({ toolName: 'Bash', input: { command } });

describe('the rule behind an ask', () => {
  it('names the hold that stopped this exact command in this chat', () => {
    expect(heldRuleIn(row(), 's1', '/w', bash('npm publish'), { now: NOW })).toEqual({ id: 'no-publish', text: 'Publishing ships to every user.' });
  });

  it('names the hold when the hook masked a secret in the command, and only for that command', () => {
    const logged = row({ subject: 'curl -H "Authorization: Bearer [REDACTED]" https://api.x.io' });
    const real = 'curl -H "Authorization: Bearer sk-live-abc123" https://api.x.io';
    expect(heldRuleIn(logged, 's1', '/w', bash(real), { now: NOW })?.id).toBe('no-publish');
    // Another host, or nothing where the secret was: not this call.
    expect(heldRuleIn(logged, 's1', '/w', bash(real.replace('api.x.io', 'evil.io')), { now: NOW })).toBeNull();
    expect(heldRuleIn(logged, 's1', '/w', bash('curl -H "Authorization: Bearer " https://api.x.io'), { now: NOW })).toBeNull();
  });

  it('names no rule for another chat, another command, a refusal, an old stop or a row with no words', () => {
    const cases = [
      row({ sessionId: 's2' }),
      row({ subject: 'npm publish --dry-run' }),
      row({ outcome: 'denied', mode: 'block' }),
      row({ at: ago(HELD_WINDOW_MS + 1) }),
      row({ rule: '   ' }),
      'not json',
    ];
    for (const logs of cases) expect(heldRuleIn(logs, 's1', '/w', bash('npm publish'), { now: NOW })).toBeNull();
    expect(heldRuleIn(row(), '', '/w', bash('npm publish'), { now: NOW })).toBeNull();
    // The agent's own permission prompt: nothing in the log at all.
    expect(heldRuleIn('', 's1', '/w', bash('npm publish'), { now: NOW })).toBeNull();
  });

  it('takes the newest matching stop, and never the same stop for two asks', () => {
    const logs = [row({ at: ago(5_000), rule: 'Older words.' }), row({ at: ago(100), rule: 'Newer words.' })].join('\n');
    const used = new Set<string>();
    expect(heldRuleIn(logs, 's1', '/w', bash('npm publish'), { now: NOW, used })?.text).toBe('Newer words.');
    expect(heldRuleIn(logs, 's1', '/w', bash('npm publish'), { now: NOW, used })?.text).toBe('Older words.');
    expect(heldRuleIn(logs, 's1', '/w', bash('npm publish'), { now: NOW, used })).toBeNull();
  });

  it('matches a file by its path, relative or not, and an MCP tool by its name', () => {
    const file = row({ via: 'file', subject: 'Write src/.env', rule: 'Secrets stay out of the repo.' });
    expect(heldRuleIn(file, 's1', '/w', { toolName: 'Write', input: { file_path: '/w/src/.env' } }, { now: NOW })?.text).toBe(
      'Secrets stay out of the repo.'
    );
    expect(heldRuleIn(file, 's1', '/w', { toolName: 'Write', input: { file_path: '/w/src/.env.example' } }, { now: NOW })).toBeNull();
    const mcp = row({ via: 'mcp', subject: 'mcp__github__merge_pr on github', rule: 'Merges wait for review.' });
    expect(heldRuleIn(mcp, 's1', '/w', { toolName: 'mcp__github__merge_pr', input: {} }, { now: NOW })?.text).toBe('Merges wait for review.');
    expect(heldRuleIn(mcp, 's1', '/w', { toolName: 'mcp__github__merge', input: {} }, { now: NOW })).toBeNull();
    // A command stop never names a file ask.
    expect(heldRuleIn(row(), 's1', '/w', { toolName: 'Write', input: { file_path: 'npm publish' } }, { now: NOW })).toBeNull();
  });

  it('folds the rule to one line and clips it', () => {
    const long = `${'word '.repeat(100)}\n\nend`;
    const rule = heldRuleIn(row({ rule: long }), 's1', '/w', bash('npm publish'), { now: NOW });
    expect(rule?.text.length).toBe(MAX_RULE_TEXT);
    expect(rule?.text).not.toContain('\n');
    expect(rule?.text.endsWith('...')).toBe(true);
  });
});

describe("a person's allow-once behind an ask", () => {
  const lifted = (over: Row & { reason?: string } = {}): string => row({ outcome: 'lifted', mode: 'block', reason: 'release day', ...over } as Row);

  it('finds the lift of this exact command in this chat, with the rule and the reason, under Block or Hold', () => {
    expect(liftedGrantIn(lifted(), 's1', '/w', bash('npm publish'), { now: NOW })).toEqual({
      rule: { id: 'no-publish', text: 'Publishing ships to every user.' },
      reason: 'release day',
    });
    expect(liftedGrantIn(lifted({ mode: 'hold', reason: '' } as Row), 's1', '/w', bash('npm publish'), { now: NOW })?.reason).toBeNull();
  });

  it('never reads a stop as a yes, nor a lift as a held rule', () => {
    const logs = [row(), row({ outcome: 'denied', mode: 'block' })].join('\n');
    expect(liftedGrantIn(logs, 's1', '/w', bash('npm publish'), { now: NOW })).toBeNull();
    expect(heldRuleIn(lifted(), 's1', '/w', bash('npm publish'), { now: NOW })).toBeNull();
    // An observe-only row is never a lift either.
    expect(liftedGrantIn(lifted({ mode: 'observe' }), 's1', '/w', bash('npm publish'), { now: NOW })).toBeNull();
  });

  it('never lifts a different command through a masked secret or a cut subject', () => {
    const masked = lifted({ subject: 'curl -H "Authorization: Bearer [REDACTED]" https://api.x.io' } as Row);
    const smuggled = 'curl -H "Authorization: Bearer x"; rm -rf ~; echo "" https://api.x.io';
    expect(liftedGrantIn(masked, 's1', '/w', bash(smuggled), { now: NOW })).toBeNull();
    const long = `npm publish ${'x'.repeat(600)}`;
    const cut = lifted({ subject: long.slice(0, 500) } as Row);
    expect(liftedGrantIn(cut, 's1', '/w', bash(`${long.slice(0, 500)}; rm -rf ~`), { now: NOW })).toBeNull();
  });

  it('answers only this chat, this exact command, moments ago, and once', () => {
    expect(liftedGrantIn(lifted({ sessionId: 's2' }), 's1', '/w', bash('npm publish'), { now: NOW })).toBeNull();
    expect(liftedGrantIn(lifted(), 's1', '/w', bash('npm publish --tag next'), { now: NOW })).toBeNull();
    expect(liftedGrantIn(lifted({ at: ago(HELD_WINDOW_MS + 1) }), 's1', '/w', bash('npm publish'), { now: NOW })).toBeNull();
    const used = new Set<string>();
    expect(liftedGrantIn(lifted(), 's1', '/w', bash('npm publish'), { now: NOW, used })).not.toBeNull();
    expect(liftedGrantIn(lifted(), 's1', '/w', bash('npm publish'), { now: NOW, used })).toBeNull();
  });

  it('reads the logs on disk, and a missing file is no grant', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harbor-lifted-'));
    try {
      const [, live = ''] = guardStopFiles({ HARBOR_HOME: dir });
      writeFileSync(live, `${lifted({ at: new Date().toISOString() })}\n`);
      expect(liftedGrant([live], 's1', '/w', bash('npm publish'))?.rule.id).toBe('no-publish');
      expect(liftedGrant([join(dir, 'missing.jsonl')], 's1', '/w', bash('npm publish'))).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the stop logs on disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harbor-held-rule-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('are under HARBOR_HOME when set, else under HOME', () => {
    expect(guardStopFiles({ HARBOR_HOME: dir, HOME: '/nowhere' })).toEqual([join(dir, 'guard-stops.1.jsonl'), join(dir, 'guard-stops.jsonl')]);
    const own = join(dir, 'home');
    expect(guardStopFiles({ HOME: own })[1]?.startsWith(own)).toBe(true);
  });

  it('are read across the moved-aside file and the live one, and a missing file is no rule', () => {
    const [old = '', live = ''] = guardStopFiles({ HARBOR_HOME: dir });
    writeFileSync(old, `${row({ rule: 'From the old file.' })}\n`);
    expect(heldRule([old, live], 's1', '/w', bash('npm publish'), { now: NOW })?.text).toBe('From the old file.');
    expect(heldRule([join(dir, 'missing.jsonl')], 's1', '/w', bash('npm publish'), { now: NOW })).toBeNull();
  });
});
