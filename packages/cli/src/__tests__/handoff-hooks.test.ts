/**
 * Harbor Handoffs, the hooks' half: which prompts are the command, what a
 * reply's note parses to, what the machine keeps, and the two hook entry points end to end
 * against a stubbed server.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  HANDOFF_DIR,
  NOTE_END,
  NOTE_START,
  extractNote,
  gitFacts,
  handoffAtStop,
  handoffForPrompt,
  handoffRequestBlock,
  isBareContinue,
  latestSnapshot,
  noteSnapshotPrompt,
  noteSnapshotReply,
  parseHandoffTrigger,
  quotedGoal,
  takePending,
  writePending,
  // @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the point is to
  // exercise the file the hooks actually execute.
} from '../../hooks/_handoff.mjs';

interface Trigger {
  kind: 'save' | 'pick';
  to?: string | null;
  n?: number | null;
  from?: string | null;
  id?: string;
}
interface Facts {
  branch: string | null;
  headSha: string | null;
  dirty: string[];
  unpushed: number | null;
}
interface PromptAnswer {
  context: string;
  notice: string | null;
}

const parse = parseHandoffTrigger as (prompt: unknown) => Trigger | null;
const facts = gitFacts as (cwd: string) => Facts;
const forPrompt = handoffForPrompt as (turn: Record<string, unknown>) => Promise<PromptAnswer | null>;
const atStop = handoffAtStop as (stop: Record<string, unknown>) => Promise<string | null>;

const ORIGIN = 'https://github.com/acme/shop';
const API = 'https://api.test/v1';

function reply(body: string): string {
  return `Here it is.\n\n${NOTE_START as string}\n${body}\n${NOTE_END as string}\n\nSaved; say "handoff pick" anywhere.`;
}

const GOOD_NOTE = [
  'Goal: Fix the reconnect 404',
  '',
  '## Done',
  '- patched rebind.ts',
  '',
  '## Next',
  '1. run `npm test -- rebind`',
  '',
  '## Open questions',
  'None',
].join('\n');

let repo: string;

function gitInit(): string {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-repo-'));
  const run = (...args: string[]): void => {
    execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  };
  run('init', '-q', '-b', 'fix/rebind');
  run('config', 'user.email', 'test@example.invalid');
  run('config', 'user.name', 'Test');
  writeFileSync(join(dir, 'a.ts'), 'one\n');
  run('add', '.');
  run('commit', '-q', '-m', 'first');
  return dir;
}

beforeEach(() => {
  rmSync(HANDOFF_DIR as string, { recursive: true, force: true });
  repo = gitInit();
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(repo, { recursive: true, force: true });
});

describe('parseHandoffTrigger', () => {
  it.each(['handoff', 'Handoff.', '/handoff', '/harbor:handoff', 'harbor:handoff', 'harbor handoff', 'hand-off', '  handoff  ', 'handoff save'])(
    '%j saves',
    (prompt) => {
      expect(parse(prompt)).toEqual({ kind: 'save', to: null });
    }
  );


  it.each([
    ['handoff pick', { kind: 'pick', n: null, from: null }],
    ['handoff pick 2', { kind: 'pick', n: 2, from: null }],
    ['handoff resume', { kind: 'pick', n: null, from: null }],
    ['continue from claude', { kind: 'pick', n: null, from: 'claude' }],
    ['continue from Claude Code', { kind: 'pick', n: null, from: 'claude' }],
    ['pick up from codex', { kind: 'pick', n: null, from: 'codex' }],
    ['continue where I left off in codex', { kind: 'pick', n: null, from: 'codex' }],
    ['handoff pick cm4x9k2p70000abcd1234efgh', { kind: 'pick', n: null, from: null, id: 'cm4x9k2p70000abcd1234efgh' }],
  ])('%j picks', (prompt, expected) => {
    expect(parse(prompt)).toEqual(expected);
  });

  it.each([
    'handoff feature is broken',
    'fix the handoff',
    'write a handoff plan for the repo',
    'continue from the last test',
    'continue',
    '',
    `handoff ${'x'.repeat(80)}`,
    'handoff @codex',
    'handoff to claude',
    'handoff to',
    'handoff @dana please',
    'handoff to dana and noa',
    'handoff to the whole crew today',
    'please handoff',
    'handoff @',
    'handoff pick tomorrowmorningafterlunch',
    'handoff pick h_1',
  ])('%j is not the command', (prompt) => {
    expect(parse(prompt)).toBeNull();
  });

  it('knows a bare continue', () => {
    expect(isBareContinue('continue')).toBe(true);
    expect(isBareContinue('Go on.')).toBe(true);
    expect(isBareContinue('continue fixing the tests')).toBe(false);
  });
});

describe('extractNote', () => {
  it('reads the goal and keeps the whole note', () => {
    const note = extractNote(reply(GOOD_NOTE)) as { goal: string; note: string };
    expect(note.goal).toBe('Fix the reconnect 404');
    expect(note.note).toContain('## Next\n1. run `npm test -- rebind`');
    expect(note.note).not.toContain('Saved; say');
  });

  it('survives code fences inside the note', () => {
    const body = GOOD_NOTE.replace('1. run', '```bash\nnpm test\n```\n1. run');
    expect((extractNote(reply(body)) as { note: string }).note).toContain('```bash');
  });

  it('accepts a bold goal and a note with no end marker', () => {
    const text = `${NOTE_START as string}\n**Goal:** Ship it\n## Next\nmerge`;
    expect((extractNote(text) as { goal: string }).goal).toBe('Ship it');
  });

  it.each([
    ['no markers', 'Goal: x\n## Next\ny'],
    ['no goal', reply('## Next\ny')],
    ['no next', reply('Goal: x\n## Done\ny')],
    ['an empty next', reply('Goal: x\n## Next\n\n## Decisions\nz')],
  ])('refuses a reply with %s', (_why, text) => {
    expect(extractNote(text)).toBeNull();
  });

  it('redacts a secret the agent pasted', () => {
    const note = extractNote(reply(`${GOOD_NOTE}\napi_key=abcdefghijklmnop1234567890`)) as { note: string };
    expect(note.note).not.toContain('abcdefghijklmnop1234567890');
  });
});

describe('gitFacts', () => {
  it('reads branch, commit and uncommitted paths, and says when there is no upstream', () => {
    writeFileSync(join(repo, 'a.ts'), 'two\n');
    writeFileSync(join(repo, 'b.ts'), 'new\n');
    const got = facts(repo);
    expect(got.branch).toBe('fix/rebind');
    expect(got.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(got.dirty.sort()).toEqual(['a.ts', 'b.ts']);
    execFileSync('git', ['-C', repo, 'mv', 'a.ts', 'c.ts'], { stdio: 'ignore' });
    expect(facts(repo).dirty).toContain('c.ts');
    expect(got.unpushed).toBeNull();
  });

  it('is all empty outside git, never a guess', () => {
    const plain = mkdtempSync(join(tmpdir(), 'handoff-plain-'));
    expect(facts(plain)).toEqual({ branch: null, headSha: null, dirty: [], unpushed: null });
    rmSync(plain, { recursive: true, force: true });
  });
});

describe('what the machine keeps', () => {
  it('keeps the last three asks and the last reply, secrets redacted', () => {
    for (const prompt of ['one', 'two', 'three', 'four token=abcdefghijklmnop1234567890']) {
      noteSnapshotPrompt({ vendor: 'claude', sessionId: 's1', originUrl: ORIGIN, cwd: repo, branch: 'fix/rebind', transcriptPath: '/t.jsonl', prompt });
    }
    noteSnapshotReply({ vendor: 'claude', sessionId: 's1', reply: 'Edited rebind.ts; 1 of 3 red.' });
    const snap = latestSnapshot({ originUrl: ORIGIN, branch: 'fix/rebind', sessionId: 'other' }) as {
      prompts: Array<{ text: string }>;
      lastReply: string;
    };
    expect(snap.prompts.map((p) => p.text)).toEqual(['two', 'three', expect.stringContaining('[REDACTED]')]);
    expect(snap.lastReply).toBe('Edited rebind.ts; 1 of 3 red.');
  });

  it("offers another session's snapshot from any branch, never its own, another repo's or an old one", () => {
    noteSnapshotPrompt({ vendor: 'claude', sessionId: 's1', originUrl: ORIGIN, cwd: repo, branch: 'fix/rebind', transcriptPath: null, prompt: 'x' });
    expect(latestSnapshot({ originUrl: ORIGIN, sessionId: 's1' })).toBeNull();
    expect(latestSnapshot({ originUrl: ORIGIN, sessionId: 's2' })).toMatchObject({ sessionId: 's1', branch: 'fix/rebind' });
    expect(latestSnapshot({ originUrl: 'https://github.com/acme/other', sessionId: 's2' })).toBeNull();
    expect(latestSnapshot({ originUrl: ORIGIN, sessionId: 's2', from: 'codex' })).toBeNull();
    const fourDays = Date.now() + 4 * 24 * 60 * 60 * 1000;
    expect(latestSnapshot({ originUrl: ORIGIN, sessionId: 's2' }, fourDays)).toBeNull();
  });

  it('a reply to a session never seen writes nothing', () => {
    noteSnapshotReply({ vendor: 'codex', sessionId: 'ghost', reply: 'hi' });
    expect(existsSync(HANDOFF_DIR as string) ? readdirSync(HANDOFF_DIR as string) : []).toEqual([]);
  });

  it('a pending handoff is taken once, and not after half an hour', () => {
    writePending('s1', { originUrl: ORIGIN });
    expect(takePending('s1')).toMatchObject({ originUrl: ORIGIN });
    expect(takePending('s1')).toBeNull();
    writePending('s2', { originUrl: ORIGIN });
    expect(takePending('s2', Date.now() + 31 * 60 * 1000)).toBeNull();
  });

  it('a hostile session id cannot write outside the folder', () => {
    writePending('../../escape', { originUrl: ORIGIN });
    expect(readdirSync(HANDOFF_DIR as string)).toEqual(['pending-__.._escape.json']);
  });
});

interface FakeServer {
  calls: Array<{ method: string; url: string; body: unknown }>;
}

function stubServer(routes: Record<string, { status: number; body: unknown }>): FakeServer {
  const server: FakeServer = { calls: [] };
  vi.stubGlobal('fetch', async (url: string, init: { method: string; body?: string }) => {
    server.calls.push({ method: init.method, url, body: init.body ? JSON.parse(init.body) : null });
    const key = Object.keys(routes).find((route) => `${init.method} ${url}`.startsWith(route));
    const answer = key ? routes[key] : { status: 404, body: {} };
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  });
  return server;
}

const waiting = {
  id: 'h_1',
  goal: 'Fix the reconnect 404',
  branch: 'fix/rebind',
  vendor: 'claude',
  createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
  pickedAt: null,
};

function turn(prompt: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    apiBase: API,
    authHeader: 'Bearer t',
    agent: 'codex',
    sessionId: 'codex-1',
    originUrl: ORIGIN,
    cwd: repo,
    prompt,
    transcriptPath: '/codex.jsonl',
    firstTurn: false,
    ...extra,
  };
}

describe('the prompt hook', () => {
  it('"handoff" asks for the note with git as Harbor read it, and arms the Stop', async () => {
    writeFileSync(join(repo, 'a.ts'), 'changed\n');
    const server = stubServer({});
    const got = (await forPrompt(turn('handoff'))) as PromptAnswer;
    expect(got.context).toContain('<handoff_request>');
    expect(got.context).toContain('1 uncommitted: a.ts');
    expect(got.context).toContain(NOTE_START);
    expect(server.calls).toEqual([]);
    expect(takePending('codex-1')).toMatchObject({ originUrl: ORIGIN, branch: 'fix/rebind', dirty: ['a.ts'] });
  });

  it('"handoff pick" loads the newest note and marks it picked', async () => {
    const server = stubServer({
      [`GET ${API}/context/handoffs?`]: { status: 200, body: { handoffs: [waiting] } },
      [`POST ${API}/context/handoffs/h_1/pick`]: {
        status: 200,
        body: { handoff: { ...waiting, headSha: null, note: GOOD_NOTE, gitState: { dirty: [], unpushed: null } } },
      },
    });
    const got = (await forPrompt(turn('handoff pick'))) as PromptAnswer;
    expect(got.context).toContain('<handoff_note>');
    expect(got.context).toContain('run `npm test -- rebind`');
    expect(got.context).toContain('never record it with harbor_record_learning');
    expect(got.notice).toContain('picked up "Fix the reconnect 404" from Claude Code');
    const listed = new URL(server.calls[0].url);
    expect(listed.searchParams.has('branch')).toBe(false);
    expect(listed.searchParams.get('sessionId')).toBe('codex-1');
    expect(server.calls[1]).toMatchObject({ method: 'POST', body: { vendor: 'codex' } });
  });

  it("falls back to this machine's record of the last session when nothing was saved", async () => {
    noteSnapshotPrompt({ vendor: 'claude', sessionId: 'claude-1', originUrl: ORIGIN, cwd: repo, branch: 'fix/rebind', transcriptPath: '/claude.jsonl', prompt: 'make the rebind test pass' });
    noteSnapshotReply({ vendor: 'claude', sessionId: 'claude-1', reply: 'You have hit your limit' });
    stubServer({ [`GET ${API}/context/handoffs?`]: { status: 200, body: { handoffs: [] } } });
    const got = (await forPrompt(turn('continue from claude'))) as PromptAnswer;
    expect(got.context).toContain('"make the rebind test pass"');
    expect(got.context).toContain('/claude.jsonl');
    expect(got.notice).toContain('no handoff was saved');
  });

  describe('"handoff pick <id>", as the app\'s Pick up sends it', () => {
    const ID = 'cm4x9k2p70000abcd1234efgh';
    const newer = { ...waiting, id: 'cm4x9k2p70000zzzz9999zzzz', goal: 'Newer note' };
    const named = { ...waiting, id: ID };

    it('loads that one even when it is not the newest, and marks it picked', async () => {
      const server = stubServer({
        [`GET ${API}/context/handoffs?`]: { status: 200, body: { handoffs: [newer, named] } },
        [`POST ${API}/context/handoffs/${ID}/pick`]: { status: 200, body: { handoff: { ...named, note: GOOD_NOTE } } },
      });
      const got = (await forPrompt(turn(`handoff pick ${ID}`))) as PromptAnswer;
      expect(got.context).toContain('<handoff_note>');
      expect(got.notice).toContain('picked up "Fix the reconnect 404"');
      expect(server.calls[1]).toMatchObject({ method: 'POST', url: `${API}/context/handoffs/${ID}/pick`, body: { vendor: 'codex' } });
    });

    it('loads nothing else when that one is no longer waiting', async () => {
      const server = stubServer({ [`GET ${API}/context/handoffs?`]: { status: 200, body: { handoffs: [newer] } } });
      const got = (await forPrompt(turn(`handoff pick ${ID}`))) as PromptAnswer;
      expect(got.notice).toContain('that handoff is no longer waiting here');
      expect(got.context).not.toContain('Newer note');
      expect(server.calls).toHaveLength(1);
    });
  });

  it('says so when there is nothing to pick', async () => {
    stubServer({ [`GET ${API}/context/handoffs?`]: { status: 200, body: { handoffs: [] } } });
    const got = (await forPrompt(turn('handoff pick'))) as PromptAnswer;
    expect(got.notice).toBe('Harbor: no handoff is waiting for this repo.');
  });

  describe('with more than one waiting', () => {
    const guard = { ...waiting, id: 'h_2', goal: 'Harbor Guard MVP: harden the secret-read rule', branch: 'feat/harbor-guard-mvp' };
    const outreach = { ...waiting, id: 'h_3', goal: 'Get traffic with fix PRs for stale rules files', branch: 'feat/harbor-guard-mvp', vendor: 'codex' };

    it('"handoff pick" lists them all and loads none', async () => {
      const server = stubServer({ [`GET ${API}/context/handoffs?`]: { status: 200, body: { handoffs: [outreach, guard] } } });
      const got = (await forPrompt(turn('handoff pick'))) as PromptAnswer;
      expect(server.calls).toHaveLength(1);
      expect(got.context).toContain('<handoff_choose>');
      expect(got.context).not.toContain('<handoff_note>');
      expect(got.context).toContain('1. "Get traffic with fix PRs for stale rules files"');
      expect(got.context).toContain('2. "Harbor Guard MVP: harden the secret-read rule"');
      expect(got.context).toContain('do not call harbor_handoff to pick one');
      expect(got.notice).toContain('Harbor: 2 handoffs are waiting. Which one?');
      expect(got.notice).toContain('2. "Harbor Guard MVP: harden the secret-read rule", 2h ago from Claude Code on feat/harbor-guard-mvp');
      expect(got.notice).toContain('Say "handoff pick 1" or "handoff pick 2".');
    });

    it('"handoff pick 2" loads the second', async () => {
      const server = stubServer({
        [`GET ${API}/context/handoffs?`]: { status: 200, body: { handoffs: [outreach, guard] } },
        [`POST ${API}/context/handoffs/h_2/pick`]: { status: 200, body: { handoff: { ...guard, note: GOOD_NOTE } } },
      });
      const got = (await forPrompt(turn('handoff pick 2'))) as PromptAnswer;
      expect(got.notice).toContain('picked up "Harbor Guard MVP: harden the secret-read rule"');
      expect(server.calls[1]).toMatchObject({ method: 'POST', url: `${API}/context/handoffs/h_2/pick` });
    });

    it('a number past the end shows the list, not another session\'s trail', async () => {
      noteSnapshotPrompt({ vendor: 'claude', sessionId: 'claude-3', originUrl: ORIGIN, cwd: repo, branch: 'fix/rebind', transcriptPath: '/claude.jsonl', prompt: 'something else' });
      const server = stubServer({ [`GET ${API}/context/handoffs?`]: { status: 200, body: { handoffs: [outreach, guard] } } });
      const got = (await forPrompt(turn('handoff pick 3'))) as PromptAnswer;
      expect(server.calls).toHaveLength(1);
      expect(got.context).toContain('asked for Harbor Handoff 3, but only 2 are waiting');
      expect(got.context).not.toContain('something else');
      expect(got.notice).toContain('Harbor: there is no handoff 3. 2 are waiting:');
    });

    it('"continue from codex" loads the only Codex one, and lists when there are several', async () => {
      stubServer({
        [`GET ${API}/context/handoffs?`]: { status: 200, body: { handoffs: [outreach, guard] } },
        [`POST ${API}/context/handoffs/h_3/pick`]: { status: 200, body: { handoff: { ...outreach, note: GOOD_NOTE } } },
      });
      const one = (await forPrompt(turn('continue from codex'))) as PromptAnswer;
      expect(one.notice).toContain('picked up "Get traffic with fix PRs for stale rules files"');

      const third = { ...guard, id: 'h_4', vendor: 'codex', goal: 'A third one' };
      stubServer({ [`GET ${API}/context/handoffs?`]: { status: 200, body: { handoffs: [outreach, guard, third] } } });
      const several = (await forPrompt(turn('continue from codex'))) as PromptAnswer;
      // Numbered as in the full list, so "handoff pick 3" loads the one shown as 3.
      expect(several.notice).toContain('1. "Get traffic with fix PRs for stale rules files"');
      expect(several.notice).toContain('3. "A third one"');
      expect(several.notice).not.toContain('Harbor Guard');
      expect(several.notice).toContain('Say "handoff pick 1" or "handoff pick 3".');
    });

    it('a bare "continue" loads none of them and the first prompt names every one', async () => {
      const server = stubServer({ [`GET ${API}/context/handoffs?`]: { status: 200, body: { handoffs: [outreach, guard] } } });
      const got = (await forPrompt(turn('continue', { firstTurn: true }))) as PromptAnswer;
      expect(server.calls).toHaveLength(1);
      expect(got.context).toContain('<handoff_waiting>');
      expect(got.context).toContain('as the numbered list above');
      expect(got.notice).toContain('Harbor: 2 handoffs are waiting for this repo:');
      expect(got.notice).toContain('1. "Get traffic with fix PRs for stale rules files"');
      expect(got.notice).toContain('2. "Harbor Guard MVP: harden the secret-read rule"');
      expect(got.notice).toContain('Say "handoff pick 1" to "handoff pick 2" to load one.');
    });
  });

  it("\"handoff pick\" loads the person's own note saved on another branch, ahead of this machine's record, and does not switch the checkout", async () => {
    noteSnapshotPrompt({ vendor: 'claude', sessionId: 'claude-2', originUrl: ORIGIN, cwd: repo, branch: 'fix/rebind', transcriptPath: '/claude.jsonl', prompt: 'something else' });
    const elsewhere = { ...waiting, branch: 'fix/action-guards', goal: 'Pause agents at any guarded action' };
    stubServer({
      [`GET ${API}/context/handoffs?`]: { status: 200, body: { handoffs: [elsewhere] } },
      [`POST ${API}/context/handoffs/h_1/pick`]: { status: 200, body: { handoff: { ...elsewhere, note: GOOD_NOTE } } },
    });
    const got = (await forPrompt(turn('handoff pick'))) as PromptAnswer;
    expect(got.notice).toContain('picked up "Pause agents at any guarded action"');
    expect(got.context).toContain('It was saved on branch fix/action-guards and this checkout is on fix/rebind.');
    expect(got.context).toContain('ask the person before switching');
    expect(got.context).not.toContain('run git fetch and switch');
    expect(got.context).not.toContain('something else');
  });

  it("a session's first prompt hears of a waiting note but does not load it", async () => {
    const server = stubServer({ [`GET ${API}/context/handoffs?`]: { status: 200, body: { handoffs: [waiting] } } });
    const got = (await forPrompt(turn('what does rebind.ts do?', { firstTurn: true }))) as PromptAnswer;
    expect(got.context).toContain('<handoff_waiting>');
    expect(got.notice).toContain('Say "handoff pick" to load it.');
    expect(server.calls).toHaveLength(1);
  });

  it('a bare "continue" on the first prompt loads the one waiting note', async () => {
    stubServer({
      [`GET ${API}/context/handoffs?`]: { status: 200, body: { handoffs: [waiting] } },
      [`POST ${API}/context/handoffs/h_1/pick`]: { status: 200, body: { handoff: { ...waiting, note: GOOD_NOTE } } },
    });
    const got = (await forPrompt(turn('continue', { firstTurn: true }))) as PromptAnswer;
    expect(got.context).toContain('<handoff_note>');
  });

  it('a later ordinary prompt asks the server nothing', async () => {
    const server = stubServer({});
    expect(await forPrompt(turn('now fix the test'))).toBeNull();
    expect(server.calls).toEqual([]);
  });

  it('a server that is down costs nothing but the line', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('ECONNREFUSED');
    });
    expect(await forPrompt(turn('what next?', { firstTurn: true }))).toBeNull();
  });
});

describe('the Stop hook', () => {
  const server = (): { apiBase: string; authHeader: string } => ({ apiBase: API, authHeader: 'Bearer t' });

  it('saves the note from the reply with the git facts the prompt hook read', async () => {
    writePending('claude-1', { vendor: 'claude', originUrl: ORIGIN, branch: 'fix/rebind', headSha: 'abc', dirty: ['a.ts'], unpushed: 2 });
    const fake = stubServer({ [`POST ${API}/context/handoffs`]: { status: 200, body: { handoff: { goal: 'Fix the reconnect 404' } } } });
    const said = await atStop({ agent: 'claude', sessionId: 'claude-1', reply: reply(GOOD_NOTE), server });
    expect(said).toBe('Harbor: handoff saved: "Fix the reconnect 404". Say "handoff pick" in any agent in this repo to carry on.');
    expect(fake.calls[0].body).toMatchObject({
      originUrl: ORIGIN,
      branch: 'fix/rebind',
      headSha: 'abc',
      vendor: 'claude',
      sessionId: 'claude-1',
      goal: 'Fix the reconnect 404',
      gitState: { dirty: ['a.ts'], unpushed: 2 },
    });
  });

  it('says what went wrong when the reply had no note, and asks the server nothing', async () => {
    writePending('claude-1', { originUrl: ORIGIN });
    const fake = stubServer({});
    const said = await atStop({ agent: 'claude', sessionId: 'claude-1', reply: 'Sure, here is a summary.', server });
    expect(said).toContain('no handoff saved');
    expect(fake.calls).toEqual([]);
  });

  it.each([
    [401, 'harbor login'],
    [429, 'limit of 50'],
    [500, 'error (500)'],
  ])('a %i is told in words', async (status, words) => {
    writePending('claude-1', { originUrl: ORIGIN });
    stubServer({ [`POST ${API}/context/handoffs`]: { status, body: {} } });
    const said = await atStop({ agent: 'claude', sessionId: 'claude-1', reply: reply(GOOD_NOTE), server });
    expect(said).toContain('not saved');
    expect(said).toContain(words);
  });

  it('an ordinary turn says nothing and only updates the snapshot', async () => {
    noteSnapshotPrompt({ vendor: 'claude', sessionId: 'claude-1', originUrl: ORIGIN, cwd: repo, branch: 'fix/rebind', transcriptPath: null, prompt: 'go' });
    const fake = stubServer({});
    expect(await atStop({ agent: 'claude', sessionId: 'claude-1', reply: 'Done the thing.', server })).toBeNull();
    expect(fake.calls).toEqual([]);
    const snap = JSON.parse(readFileSync(join(HANDOFF_DIR as string, 'snap-claude-claude-1.json'), 'utf8')) as { lastReply: string };
    expect(snap.lastReply).toBe('Done the thing.');
  });
});

describe('a handoff between people', () => {
  const server = (): { apiBase: string; authHeader: string } => ({ apiBase: API, authHeader: 'Bearer t' });
  // A note of the person's own, under the id and branch the cases below pick.
  const ownNote = { ...waiting, id: 'h_9', branch: 'feat/payments' };






  it('a handoff to yourself carries no push warning', async () => {
    writeFileSync(join(repo, 'a.ts'), 'changed\n');
    const got = (await forPrompt(turn('handoff'))) as PromptAnswer;
    expect(got.context).not.toContain('cannot see');
  });


  it('a handoff to yourself never sends a `to`', async () => {
    writePending('claude-1', { vendor: 'claude', originUrl: ORIGIN, branch: 'fix/rebind', to: null });
    const fake = stubServer({ [`POST ${API}/context/handoffs`]: { status: 200, body: { handoff: { goal: 'g' } } } });
    await atStop({ agent: 'claude', sessionId: 'claude-1', reply: reply(GOOD_NOTE), server });
    expect(fake.calls[0].body).not.toHaveProperty('to');
  });

  it.each([
    [404, 'this Harbor server does not have handoffs yet.'],
  ])('a %i from the server reaches the person in words', async (status, why) => {
    writePending('claude-1', { originUrl: ORIGIN, to: '@zed' });
    stubServer({ [`POST ${API}/context/handoffs`]: { status, body: { success: false, error: 'x' } } });
    const said = await atStop({ agent: 'claude', sessionId: 'claude-1', reply: reply(GOOD_NOTE), server });
    expect(said).toBe(`Harbor: the handoff was not saved: ${why}`);
  });


  it('where the person already sees the notice, the model is told not to repeat it', async () => {
    stubServer({ [`GET ${API}/context/handoffs?`]: { status: 200, body: { handoffs: [ownNote] } } });
    const shown = (await forPrompt(turn('hi', { firstTurn: true, noticeShown: true }))) as PromptAnswer;
    expect(shown.context).toContain('Harbor already showed the person a line about this, so do not repeat it');
    expect(shown.context).not.toContain('Tell the person in one line');
  });


  it('where the person sees no notice (Cursor, Copilot), the model is the one that tells them', async () => {
    stubServer({ [`GET ${API}/context/handoffs?`]: { status: 200, body: { handoffs: [ownNote] } } });
    const hidden = (await forPrompt(turn('hi', { firstTurn: true }))) as PromptAnswer;
    expect(hidden.context).toContain('Tell the person in one line');
  });

  it('a goal that ends in a full stop is quoted without it, so the line ends once', () => {
    expect(quotedGoal('Fix reset links expiring one day early in `reset.ts`.')).toBe(
      '"Fix reset links expiring one day early in `reset.ts`"'
    );
    expect(quotedGoal('Ship it!  ')).toBe('"Ship it"');
    expect(quotedGoal('No stop')).toBe('"No stop"');
  });

  it('quotes only the first sentence of a long goal, without its quote marks, and never past 80 characters', () => {
    const live =
      'Add reset-link expiry on branch `feat/reset-expiry`. This session\'s job was the one the person asked for: "add a one-line comment above resetExpiresAt explaining why it is 7 days."';
    expect(quotedGoal(live)).toBe('"Add reset-link expiry on branch `feat/reset-expiry`"');
    expect(quotedGoal('Explain why it is "7 days."')).toBe('"Explain why it is "7 days"');
    const long = quotedGoal(`Make ${'every '.repeat(30)}thing work`);
    expect(long.length).toBeLessThanOrEqual(82);
    expect(long.endsWith('…"')).toBe(true);
    // A dot inside a file name is not the end of a sentence.
    expect(quotedGoal('Read reset.ts and fix it')).toBe('"Read reset.ts and fix it"');
  });

  it('asks the agent for a short goal', async () => {
    const got = (await forPrompt(turn('handoff'))) as PromptAnswer;
    expect(got.context).toContain('Goal: <one short phrase, under 80 characters');
  });

  it("a saved note's line never ends in a doubled full stop", async () => {
    writePending('claude-1', { vendor: 'claude', originUrl: ORIGIN, branch: 'fix/rebind', to: null });
    stubServer({ [`POST ${API}/context/handoffs`]: { status: 200, body: { handoff: { goal: 'Fix the reconnect 404.' } } } });
    const said = await atStop({ agent: 'claude', sessionId: 'claude-1', reply: reply(GOOD_NOTE), server });
    expect(said).toContain('handoff saved: "Fix the reconnect 404". Say');
    expect(said).not.toContain('.".');
  });



  it('a note that tries to close its own block stays inside it', async () => {
    stubServer({
      [`GET ${API}/context/handoffs?`]: { status: 200, body: { handoffs: [ownNote] } },
      [`POST ${API}/context/handoffs/h_9/pick`]: {
        status: 200,
        // The server defuses tags (scrubAgentFraming); the hook must not re-open one either.
        body: { handoff: { ...ownNote, note: GOOD_NOTE, gitState: null } },
      },
    });
    const got = (await forPrompt(turn('handoff pick'))) as PromptAnswer;
    expect(got.context.match(/<handoff_note>/g)).toHaveLength(1);
    expect(got.context.match(/<\/handoff_note>/g)).toHaveLength(1);
    expect(got.context.trim().endsWith('</handoff_note>')).toBe(true);
  });
});

it.each([null, '@dana'])('the request block (to %j) asks for every section the parser needs', (to) => {
  const block = handoffRequestBlock({ branch: 'b', headSha: null, dirty: ['a.ts'], unpushed: 1 }, to) as string;
  const template = block.slice(block.indexOf(NOTE_START), block.indexOf(NOTE_END) + (NOTE_END as string).length);
  const filled = template.replace(/<[^>]+>/g, 'x');
  expect(extractNote(filled)).not.toBeNull();
});
