// The rules about a guarded action (`hooks/_action-rules.mjs`): fetched once a day per action,
// credential and repo, shown once per session, judged per call by the fit check, and worded
// for the person or the agent. Imported in process from the source file. The fetch and post
// are stand-ins; the cache files live in the test's own HOME.

import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ACTION_ASKED_PATH,
  ACTION_FIT_TIMEOUT_MS,
  ACTION_RULES_FRESH_MS,
  ACTION_RULES_PATH,
  ACTION_RULES_TIMEOUT_MS,
  type ActionRule,
  type HttpAnswer,
  actionNotice,
  actionRulesFor,
  alreadyAsked,
  fitCommandText,
  fitRules,
  noteAsked,
  rulesNotShown,
} from '../hooks/_action-rules.mjs';

const API = 'http://127.0.0.1:1/v1/';
const AUTH = 'Bearer token-for-the-test-0123456789';
const NOW = Date.parse('2026-12-01T00:00:00Z');

interface GetCall {
  url: string;
  auth: string;
  timeout: number;
}

function stubGet(answer: HttpAnswer | null): { calls: GetCall[]; impl: (url: string, auth: string, timeout: number) => Promise<HttpAnswer | null> } {
  const calls: GetCall[] = [];
  return {
    calls,
    impl: async (url, auth, timeout) => {
      calls.push({ url, auth, timeout });
      return answer;
    },
  };
}

const rule = (id: string, mode: ActionRule['mode'] = 'ask', text = `rule ${id}`): ActionRule => ({ id, text, mode, names: [] });

beforeEach(() => {
  rmSync(ACTION_RULES_PATH, { force: true });
  rmSync(ACTION_ASKED_PATH, { force: true });
});

afterEach(() => {
  rmSync(ACTION_RULES_PATH, { force: true });
  rmSync(ACTION_ASKED_PATH, { force: true });
});

describe('actionRulesFor', () => {
  it('asks the backend once, cleans the rules, and serves the cache for a day', async () => {
    const get = stubGet({
      status: 200,
      body: {
        data: [
          { id: 'r1', text: '  Ask before deploying  ', mode: 'never', names: ['prod', '', 3, 'a', 'b', 'c', 'd', 'e'] },
          { id: 'r2', text: 'Spend ask' },
          { id: 'r3', text: '   ' },
          { id: 7, text: 'bad id' },
          null,
        ],
      },
    });
    const first = await actionRulesFor('deploy', { apiBase: API, authHeader: AUTH, originUrl: 'https://github.com/a/b', now: NOW, getImpl: get.impl });
    expect(first).toEqual([
      { id: 'r1', text: 'Ask before deploying', mode: 'never', names: ['prod', 'a', 'b', 'c', 'd', 'e'] },
      { id: 'r2', text: 'Spend ask', mode: 'ask', names: [] },
    ]);
    expect(get.calls).toHaveLength(1);
    expect(get.calls[0]?.url).toBe('http://127.0.0.1:1/v1/context/action-rules?action=deploy&originUrl=https%3A%2F%2Fgithub.com%2Fa%2Fb');
    expect(get.calls[0]?.timeout).toBe(ACTION_RULES_TIMEOUT_MS);

    const cached = await actionRulesFor('deploy', { apiBase: API, authHeader: AUTH, originUrl: 'https://github.com/a/b', now: NOW + 1000, getImpl: get.impl });
    expect(cached).toEqual(first);
    expect(get.calls).toHaveLength(1);

    await actionRulesFor('deploy', { apiBase: API, authHeader: AUTH, originUrl: 'https://github.com/a/b', now: NOW + ACTION_RULES_FRESH_MS, getImpl: get.impl });
    expect(get.calls).toHaveLength(2);
  });

  it('asks again for a clock that went backwards, another repo or another action', async () => {
    const get = stubGet({ status: 200, body: { data: [] } });
    const base = { apiBase: API, authHeader: AUTH, getImpl: get.impl };
    expect(await actionRulesFor('deploy', { ...base, now: NOW })).toEqual([]);
    await actionRulesFor('deploy', { ...base, now: NOW - 5 });
    await actionRulesFor('deploy', { ...base, now: NOW, originUrl: 'https://x/y' });
    await actionRulesFor('spend', { ...base, now: NOW });
    expect(get.calls).toHaveLength(4);
    expect(get.calls[0]?.url).toBe('http://127.0.0.1:1/v1/context/action-rules?action=deploy');
  });

  it('learns nothing without a server, or from a bad answer', async () => {
    const get = stubGet({ status: 500, body: {} });
    expect(await actionRulesFor('deploy', { apiBase: '', authHeader: AUTH, getImpl: get.impl })).toBeNull();
    expect(await actionRulesFor('deploy', { apiBase: API, authHeader: '', getImpl: get.impl })).toBeNull();
    expect(get.calls).toHaveLength(0);
    expect(await actionRulesFor('deploy', { apiBase: API, authHeader: AUTH, getImpl: get.impl })).toBeNull();
    const notList = stubGet({ status: 200, body: { data: 'x' } });
    expect(await actionRulesFor('deploy', { apiBase: API, authHeader: AUTH, getImpl: notList.impl })).toBeNull();
    expect(existsSync(ACTION_RULES_PATH)).toBe(false);
  });

  it('fails open when the fetch throws', async () => {
    const impl = async (): Promise<HttpAnswer | null> => {
      throw new Error('socket hang up');
    };
    expect(await actionRulesFor('deploy', { apiBase: API, authHeader: AUTH, getImpl: impl })).toBeNull();
  });
});

describe('shown once per session', () => {
  it('remembers what a session was shown and forgets sessions older than three days', () => {
    expect(alreadyAsked('s1', 'r1')).toBe(false);
    noteAsked('s1', ['r1', 'r2'], NOW);
    noteAsked('s2', 'r9', NOW + 1);
    expect(alreadyAsked('s1', 'r1')).toBe(true);
    expect(alreadyAsked('s1', 'r3')).toBe(false);
    expect(alreadyAsked('', 'r1')).toBe(false);
    expect(rulesNotShown([rule('r1'), rule('r3')], 's1').map((r) => r.id)).toEqual(['r3']);

    noteAsked('s3', 'r1', NOW + 4 * 24 * 60 * 60 * 1000);
    const kept = JSON.parse(readFileSync(ACTION_ASKED_PATH, 'utf8')) as Record<string, number>;
    expect(Object.keys(kept)).toEqual(['r1|s3']);
  });

  it('writes nothing for a session with no id', () => {
    noteAsked('', ['r1'], NOW);
    expect(existsSync(ACTION_ASKED_PATH)).toBe(false);
  });

  it('drops entries that are not times', () => {
    mkdirSync(dirname(ACTION_ASKED_PATH), { recursive: true });
    writeFileSync(ACTION_ASKED_PATH, JSON.stringify({ 'r1|old': 'yesterday' }));
    expect(alreadyAsked('old', 'r1')).toBe(false);
    noteAsked('s', 'r2', NOW);
    expect(JSON.parse(readFileSync(ACTION_ASKED_PATH, 'utf8'))).toEqual({ 'r2|s': NOW });
  });
});

describe('fitCommandText', () => {
  it('cuts the command to 2,000 characters', () => {
    expect(fitCommandText('deploy', `echo ${'a'.repeat(3000)}`)).toHaveLength(2000);
  });

  it('keeps quoted values when no action reads secrets', () => {
    expect(fitCommandText(['deploy'], `git commit -m "release notes"`)).toBe('git commit -m "release notes"');
    expect(fitCommandText(['deploy', 'secrets'], `git commit -m "release notes"`)).toBe(`git commit -m '[REDACTED]'`);
  });
});

describe('fitRules', () => {
  interface PostCall {
    url: string;
    body: unknown;
    timeout: number;
  }

  function stubPost(answer: HttpAnswer | null): {
    calls: PostCall[];
    impl: (url: string, auth: string, body: unknown, timeout: number) => Promise<HttpAnswer | null>;
  } {
    const calls: PostCall[] = [];
    return {
      calls,
      impl: async (url, _auth, body, timeout) => {
        calls.push({ url, body, timeout });
        return answer;
      },
    };
  }

  it('keeps the rules the server says fit, in their own order', async () => {
    const post = stubPost({ status: 200, body: { data: ['r3', 'r1', 5] } });
    const kept = await fitRules('deploy', [rule('r1'), rule('r2'), rule('r3')], {
      command: 'TOKEN=abc123 npm run deploy',
      cwd: '/repo',
      apiBase: API,
      authHeader: AUTH,
      originUrl: 'https://github.com/a/b',
      postImpl: post.impl,
    });
    expect(kept?.map((r) => r.id)).toEqual(['r1', 'r3']);
    expect(post.calls[0]).toEqual({
      url: 'http://127.0.0.1:1/v1/context/action-fit',
      body: {
        action: 'deploy',
        command: 'TOKEN=[REDACTED] npm run deploy',
        ruleIds: ['r1', 'r2', 'r3'],
        cwd: '/repo',
        originUrl: 'https://github.com/a/b',
      },
      timeout: ACTION_FIT_TIMEOUT_MS,
    });
  });

  it('leaves out cwd and origin when there are none', async () => {
    const post = stubPost({ status: 200, body: { data: [] } });
    expect(await fitRules('deploy', [rule('r1')], { command: 'x', apiBase: API, authHeader: AUTH, postImpl: post.impl })).toEqual([]);
    expect(post.calls[0]?.body).toEqual({ action: 'deploy', command: 'x', ruleIds: ['r1'] });
  });

  it('says nothing when it cannot ask, or the server cannot say', async () => {
    const post = stubPost({ status: 404, body: {} });
    const base = { apiBase: API, authHeader: AUTH, postImpl: post.impl };
    expect(await fitRules('deploy', [], { ...base, command: 'x' })).toBeNull();
    expect(await fitRules('deploy', [rule('r1')], { ...base, command: '  ' })).toBeNull();
    expect(await fitRules('deploy', [rule('r1')], { ...base, command: 5 })).toBeNull();
    expect(await fitRules('deploy', [rule('r1')], { ...base, apiBase: '', command: 'x' })).toBeNull();
    expect(post.calls).toHaveLength(0);
    expect(await fitRules('deploy', [rule('r1')], { ...base, command: 'x' })).toBeNull();
    const throwing = async (): Promise<HttpAnswer | null> => {
      throw new Error('timeout');
    };
    expect(await fitRules('deploy', [rule('r1')], { ...base, command: 'x', postImpl: throwing })).toBeNull();
  });
});

describe('actionNotice', () => {
  it('asks the person to approve only with their earlier OK for an ask rule', () => {
    const text = actionNotice([{ action: 'deploy', why: 'terraform apply', rules: [rule('r1', 'ask', 'Ask Roei first')] }], { asksPerson: true });
    expect(text).toBe(
      'Harbor: this call changes a live environment: `terraform apply`.\nYour rule: "Ask Roei first"\nApprove only if the person already agreed to this.',
    );
  });

  it('asks the person to check a step rule against the call', () => {
    const text = actionNotice([{ action: 'push-merge', why: '', rules: [rule('r1', 'step')] }], { asksPerson: true });
    expect(text).toContain('this call pushes or merges: this call.');
    expect(text.endsWith('Approve only if this call follows the rule.')).toBe(true);
  });

  it('tells the agent to ask the person for an ask rule, else to follow the rule', () => {
    expect(actionNotice([{ action: 'secrets', why: 'cat .env', rules: [rule('r1')] }], { asksPerson: false })).toContain(
      "This rule needs the person's OK: ask them first",
    );
    expect(actionNotice([{ action: 'secrets', why: 'cat .env', rules: [rule('r1', 'never')] }], { asksPerson: false })).toContain(
      'If the call follows the rule, run it again unchanged.',
    );
  });

  it('shows at most three rules, each cut to one glance', () => {
    const long = 'x'.repeat(500);
    const text = actionNotice(
      [
        { action: 'delete-data', why: 'rm -rf', rules: [rule('a', 'step', long), rule('b', 'step')] },
        { action: 'deploy', why: 'x', rules: [rule('c', 'step'), rule('d', 'step')] },
      ],
      { asksPerson: true },
    );
    const shown = text.split('\n').filter((line) => line.startsWith('Your rule:'));
    expect(shown).toHaveLength(3);
    expect(shown[0]).toBe(`Your rule: "${'x'.repeat(399)}…"`);
    expect(text).not.toContain('rule d');
  });

  it('names an unknown action plainly', () => {
    expect(actionNotice([{ action: 'mystery', why: 'w', rules: [] }], { asksPerson: true })).toContain('this call takes a guarded action: `w`.');
  });

  it.each([
    ['agent-run:claude -p', 'it starts an AI agent run (`claude -p`)'],
    ['agent-flag', 'it starts an AI agent run'],
    ['model:gpt-5', 'it names a pay-per-use model (`gpt-5`)'],
    ['endpoint:api.openai.com', 'it calls a pay-per-use AI API (`api.openai.com`)'],
    ['file:bench.mjs', 'it runs `bench.mjs`, which calls a pay-per-use model'],
    ['written-then-run:x.py', 'it runs `x.py`, which calls a pay-per-use model'],
    ['other', 'it runs code that calls a pay-per-use model'],
  ])('words the spend reason %s', (why, words) => {
    expect(actionNotice([{ action: 'spend', why, rules: [] }], { asksPerson: true })).toContain(`spends AI model budget: ${words}.`);
  });
});
