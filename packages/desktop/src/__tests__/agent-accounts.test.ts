// More than one account per agent (agent-accounts.ts): an added account is a folder in
// a scratch userData, linked back to a scratch default home; a run on it gets the
// agent's home variable, and its limit readings are kept apart from the default one's.
// Nothing here reads or writes the real HOME: every home is a temp folder, passed in
// as the env the code reads at call time, and `claude` is a fake on a scratch PATH.

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  ACCOUNT_AGENTS,
  accountSlug,
  AgentAccounts,
  DEFAULT_ACCOUNT,
  defaultHome,
  shellQuote,
  withHomeCommand,
} from '../agent-accounts.js';
import { AgentPlans, planKey } from '../agent-plan.js';
import { CHANNELS, mainCapabilities, type ThreadRunEvent, type ThreadSendRequest } from '../bridge.js';
import { runAccountOf, ThreadRuns } from '../thread-runs.js';
import { fakeClaude } from './_fake-claude.js';

let root = '';
let bin = '';
let cwd = '';

/**
 * The fake Claude Code: says the home it was given, a rate_limit_event (rejected when
 * the words are "out"), and ends; "out" ends as a usage limit.
 */
const FAKE_CLAUDE = fakeClaude(`
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
say({ type: 'system', subtype: 'init', session_id: 's1', apiKeySource: 'none' });
const out = text === 'out';
say({
  type: 'rate_limit_event',
  rate_limit_info: {
    status: out ? 'rejected' : 'allowed',
    rateLimitType: 'five_hour',
    utilization: out ? 1 : 0.3,
    resetsAt: 1765500000,
    unifiedWindows: { five_hour: { utilization: out ? 1 : 0.3, resetsAt: 1765500000 } },
  },
  session_id: 's1',
});
say({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'home=' + (process.env.CLAUDE_CONFIG_DIR || 'none') }] } });
say({ type: 'result', subtype: out ? 'error_during_execution' : 'success', is_error: out, result: out ? 'Claude AI usage limit reached|1765500000' : '' });
process.exit(0);
`);

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-accounts-')));
  bin = join(root, 'bin');
  cwd = join(root, 'shop');
  mkdirSync(bin);
  mkdirSync(cwd);
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}\n${FAKE_CLAUDE}`);
  chmodSync(join(bin, 'claude'), 0o755);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A scratch HOME with a default Claude Code and Codex home in it, and a userData beside it. */
function scratch(): { home: string; userData: string; env: NodeJS.ProcessEnv } {
  const base = mkdtempSync(join(root, 'case-'));
  const home = join(base, 'home');
  const claude = join(home, '.claude');
  const codex = join(home, '.codex');
  mkdirSync(join(claude, 'projects'), { recursive: true });
  writeFileSync(join(claude, 'settings.json'), '{"hooks":{}}\n');
  writeFileSync(join(claude, '.credentials.json'), '{"secret":true}\n');
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { email: 'me@example.com' }, mcpServers: { harbor: { command: 'harbor' } } }));
  mkdirSync(join(codex, 'sessions'), { recursive: true });
  writeFileSync(join(codex, 'config.toml'), 'model = "gpt-5"\n');
  writeFileSync(join(codex, 'auth.json'), '{"secret":true}\n');
  return { home, userData: join(base, 'userData'), env: { HOME: home, PATH: bin } };
}

/** Every path under `dir`, for "nothing changed in the default home". */
function tree(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort();
}

const store = (userData: string, platform: NodeJS.Platform = 'darwin'): AgentAccounts =>
  new AgentAccounts({ file: join(userData, 'agent-accounts.json'), root: join(userData, 'agent-accounts'), platform });

describe('the accounts list', () => {
  it('has the default account of Claude Code and Codex, and nothing else, at first', () => {
    const { userData } = scratch();
    expect(store(userData).list()).toEqual([
      { vendor: 'claude', id: 'default', name: 'Default', isDefault: true },
      { vendor: 'codex', id: 'default', name: 'Default', isDefault: true },
    ]);
  });

  it('adds a named account as a folder in userData, linked to the shared parts, and leaves the default home as it was', () => {
    const { home, userData, env } = scratch();
    const before = tree(home);
    const accounts = store(userData);
    const added = accounts.add({ vendor: 'claude', name: '  Work  ' }, env);
    expect(added).toMatchObject({ ok: true, account: { vendor: 'claude', id: 'work', name: 'Work', isDefault: false } });
    const folder = join(userData, 'agent-accounts', 'claude', 'work');
    // The chats and settings are one across accounts; the sign-in is not.
    expect(readlinkSync(join(folder, 'projects'))).toBe(join(home, '.claude', 'projects'));
    expect(readlinkSync(join(folder, 'settings.json'))).toBe(join(home, '.claude', 'settings.json'));
    expect(existsSync(join(folder, '.credentials.json'))).toBe(false);
    // Only the MCP servers of the default global file come along, never who is signed in.
    expect(JSON.parse(readFileSync(join(folder, '.claude.json'), 'utf8'))).toEqual({ mcpServers: { harbor: { command: 'harbor' } } });
    expect(tree(home)).toEqual(before);
    expect(readFileSync(join(home, '.claude.json'), 'utf8')).toContain('oauthAccount');
    // A new app reads the list back.
    expect(store(userData).list().map((account) => `${account.vendor}/${account.id}`)).toEqual(['claude/default', 'claude/work', 'codex/default']);
  });

  it('links Codex sessions and config but never auth.json', () => {
    const { home, userData, env } = scratch();
    const added = store(userData).add({ vendor: 'codex', name: 'Personal' }, env);
    expect(added.ok).toBe(true);
    const folder = join(userData, 'agent-accounts', 'codex', 'personal');
    expect(readlinkSync(join(folder, 'sessions'))).toBe(join(home, '.codex', 'sessions'));
    expect(readlinkSync(join(folder, 'config.toml'))).toBe(join(home, '.codex', 'config.toml'));
    expect(existsSync(join(folder, 'auth.json'))).toBe(false);
  });

  it('refuses a name twice, the name Default, an empty name, and agents with no accounts, in plain words', () => {
    const { userData, env } = scratch();
    const accounts = store(userData);
    expect(accounts.add({ vendor: 'claude', name: 'Work' }, env).ok).toBe(true);
    expect(accounts.add({ vendor: 'claude', name: 'work' }, env)).toEqual({
      ok: false,
      error: 'Claude Code already has an account called work. Pick another name.',
    });
    expect(accounts.add({ vendor: 'claude', name: 'Default' }, env)).toMatchObject({ ok: false });
    expect(accounts.add({ vendor: 'claude', name: '   ' }, env)).toEqual({ ok: false, error: 'Give the account a name, such as Work or Personal.' });
    expect(accounts.add({ vendor: 'cursor', name: 'Work' }, env)).toEqual({
      ok: false,
      error: 'Harbor could not add the account: only Claude Code and Codex can have more than one account.',
    });
    // The same name on another agent is fine.
    expect(accounts.add({ vendor: 'codex', name: 'Work' }, env).ok).toBe(true);
  });

  it('gives a name with no Latin letters an id of its own', () => {
    const { userData, env } = scratch();
    const accounts = store(userData);
    expect(accounts.add({ vendor: 'claude', name: 'עבודה' }, env)).toMatchObject({ ok: true, account: { id: 'account', name: 'עבודה' } });
    expect(accounts.add({ vendor: 'claude', name: 'בית' }, env)).toMatchObject({ ok: true, account: { id: 'account-2' } });
    expect(accountSlug('Work (Acme) 2')).toBe('work-acme-2');
  });

  it('removes an added account and its folder, not what its links point at, and never the default one', () => {
    const { home, userData, env } = scratch();
    const accounts = store(userData);
    accounts.add({ vendor: 'claude', name: 'Work' }, env);
    expect(accounts.remove({ vendor: 'claude', account: 'work' })).toEqual({ ok: true });
    expect(existsSync(join(userData, 'agent-accounts', 'claude', 'work'))).toBe(false);
    expect(lstatSync(join(home, '.claude', 'projects')).isDirectory()).toBe(true);
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(true);
    expect(store(userData).list()).toHaveLength(2);
    expect(accounts.remove({ vendor: 'claude', account: DEFAULT_ACCOUNT })).toMatchObject({ ok: false });
  });
});

describe('a run on an account', () => {
  it('sets the agent home variable for an added account, and nothing for the default one', () => {
    const { userData, env } = scratch();
    const accounts = store(userData);
    accounts.add({ vendor: 'claude', name: 'Work' }, env);
    accounts.add({ vendor: 'codex', name: 'Work' }, env);
    expect(accounts.envFor('claude', DEFAULT_ACCOUNT, env)).toEqual({ env });
    expect(accounts.envFor('claude', undefined, env)).toEqual({ env });
    expect(accounts.envFor('claude', 'work', env)).toEqual({ env: { ...env, CLAUDE_CONFIG_DIR: join(userData, 'agent-accounts', 'claude', 'work') } });
    expect(accounts.envFor('codex', 'work', env)).toEqual({ env: { ...env, CODEX_HOME: join(userData, 'agent-accounts', 'codex', 'work') } });
    expect(accounts.envFor('claude', 'gone', env)).toEqual({
      error: 'That Claude Code account is no longer in Harbor, so nothing was sent. Pick another account for this chat and send again.',
    });
  });

  it('makes a missing link again before a run, once the default home has the part', () => {
    const { home, userData, env } = scratch();
    const accounts = store(userData);
    accounts.add({ vendor: 'claude', name: 'Work' }, env);
    mkdirSync(join(home, '.claude', 'skills'));
    accounts.envFor('claude', 'work', env);
    expect(readlinkSync(join(userData, 'agent-accounts', 'claude', 'work', 'skills'))).toBe(join(home, '.claude', 'skills'));
  });

  it('reads the default home from the variable the person set, at call time', () => {
    expect(defaultHome('claude', { HOME: '/h' })).toBe(join('/h', '.claude'));
    expect(defaultHome('claude', { HOME: '/h', CLAUDE_CONFIG_DIR: '/elsewhere' })).toBe('/elsewhere');
    expect(defaultHome('codex', { HOME: '/h', CODEX_HOME: ' /x ' })).toBe('/x');
    expect(defaultHome('cursor', { HOME: '/h' })).toBeNull();
  });

  it('signs in with the agent own login command and the account folder, quoted for the shell', () => {
    const { userData, env } = scratch();
    const accounts = store(userData);
    const added = accounts.add({ vendor: 'claude', name: 'Work' }, env);
    const folder = join(userData, 'agent-accounts', 'claude', 'work');
    expect(added).toMatchObject({ signIn: `CLAUDE_CONFIG_DIR='${folder}' claude auth login` });
    expect(accounts.signIn({ vendor: 'claude', account: 'work' })).toEqual({ ok: true, command: `CLAUDE_CONFIG_DIR='${folder}' claude auth login` });
    expect(accounts.signIn({ vendor: 'codex', account: 'default' })).toEqual({ ok: true, command: 'codex login' });
    expect(accounts.signIn({ vendor: 'claude', account: 'nope' })).toMatchObject({ ok: false });
    expect(shellQuote("it's", 'darwin')).toBe(`'it'\\''s'`);
    expect(withHomeCommand(ACCOUNT_AGENTS['codex']?.envName ?? '', 'C:\\x', 'codex login', 'win32')).toBe("$env:CODEX_HOME='C:\\x'; codex login");
  });

  it('reads the account a send names, and only an account id', () => {
    expect(runAccountOf({ account: 'work' })).toBe('work');
    expect(runAccountOf({ account: 'default' })).toBeUndefined();
    expect(runAccountOf({ account: '../x' })).toBeUndefined();
    expect(runAccountOf({})).toBeUndefined();
  });
});

describe('readings per account', () => {
  it('keeps each account its own reading, and reads an old file as the default account', () => {
    const { userData } = scratch();
    const file = join(userData, 'agent-plans.json');
    mkdirSync(userData, { recursive: true });
    const old = { vendor: 'claude', billing: 'subscription', limits: [{ label: '5-hour limit', usedPercent: 40, windowMinutes: 300, resetsAt: null }], at: '2026-12-14T10:00:00.000Z' };
    writeFileSync(file, JSON.stringify([old]));
    const plans = new AgentPlans(file, () => new Date('2026-12-15T10:00:00.000Z'));
    expect(plans.get('claude')).toEqual(old);
    expect(plans.get('claude', 'work')).toBeNull();
    const work = plans.noteRateLimit('claude', { unifiedWindows: { five_hour: { utilization: 1, resetsAt: 1765500000 } } }, 'work');
    expect(work).toMatchObject({ vendor: 'claude', account: 'work', limits: [{ label: '5-hour limit', usedPercent: 100 }] });
    // The default one is as it was.
    expect(plans.get('claude')).toEqual(old);
    expect(plans.get('claude', DEFAULT_ACCOUNT)).toEqual(old);
    const again = new AgentPlans(file);
    expect(again.get('claude', 'work')).toEqual(work);
    expect(again.get('claude')).toEqual(old);
    expect(again.all()).toHaveLength(2);
    expect(planKey('claude', 'work')).toBe('claude:work');
    expect(planKey('claude', 'default')).toBe('claude');
  });

  it('runs Claude Code on the added account, keeps the reading under it, and says the account that ran out', async () => {
    const { userData, env } = scratch();
    const accounts = store(userData);
    accounts.add({ vendor: 'claude', name: 'Work' }, env);
    const plans = new AgentPlans(null);
    const runs = new ThreadRuns({ env, plans, accounts });
    const request: ThreadSendRequest = { id: 's1', vendor: 'claude', cwd, text: 'out', mode: 'full', newChat: false, model: null, account: 'work' };
    const events = await new Promise<ThreadRunEvent[]>((resolve, reject) => {
      const seen: ThreadRunEvent[] = [];
      const reply = runs.send(request, (event) => {
        seen.push(event);
        if (event.kind === 'done') resolve(seen);
      });
      if (!reply.ok) reject(new Error(reply.error));
    });
    const words = events.flatMap((event) => (event.kind === 'text' ? [event.text] : []));
    expect(words).toEqual([`home=${join(userData, 'agent-accounts', 'claude', 'work')}`]);
    const done = events.find((event) => event.kind === 'done');
    expect(done).toMatchObject({ ok: false, limit: { vendor: 'claude', account: 'work', label: '5-hour limit' } });
    expect(plans.get('claude', 'work')).toMatchObject({ account: 'work', limits: [{ usedPercent: 100 }] });
    expect(plans.get('claude')).toBeNull();
  });

  it('refuses a send on an account Harbor does not have, in plain words, without starting the agent', () => {
    const { userData, env } = scratch();
    const runs = new ThreadRuns({ env, plans: new AgentPlans(null), accounts: store(userData) });
    const reply = runs.send({ id: 's1', vendor: 'claude', cwd, text: 'hi', mode: 'full', newChat: false, model: null, account: 'gone' }, () => undefined);
    expect(reply).toEqual({
      ok: false,
      error: 'That Claude Code account is no longer in Harbor, so nothing was sent. Pick another account for this chat and send again.',
    });
  });
});

describe('the bridge', () => {
  it('has a channel for the accounts, and main answers them', () => {
    expect(CHANNELS.agentAccounts).toBe('harbor:agent-accounts');
    expect(mainCapabilities()).toEqual(expect.arrayContaining(['agentAccounts', 'addAgentAccount', 'removeAgentAccount', 'agentSignIn']));
  });
});
