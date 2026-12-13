import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CAPTURE_TRIGGER,
  MAX_CAPTURE_HINTS,
  captureHints,
  capturePassOutcome,
  isCaptureTriggerPrompt,
  renderCaptureTrigger,
  // @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the
  // point is to exercise the FILE the hook actually executes.
} from '../../hooks/_shared.mjs';
// @ts-expect-error: same reason, the rule detector the prompt hook runs.
import { ruleStatedLines } from '../../hooks/_spoken-rule.mjs';

type Hints = (transcript: string, root: string, cwd: string, sinceMs?: number) => string[];
const hintsOf = captureHints as Hints;
const render = renderCaptureTrigger as (hints: readonly string[]) => string;
const trigger = CAPTURE_TRIGGER as string;
/** The trigger's last sentence: the reply it asks for, which no hint may follow. */
const REPLY = ' Reply only Done., or Harbor: saved "<title>".';
const ask = trigger.slice(0, trigger.length - REPLY.length);
const maxHints = MAX_CAPTURE_HINTS as number;
const outcomeOf = capturePassOutcome as (path: string, sinceMs?: number) => string;
const isTriggerPrompt = isCaptureTriggerPrompt as (text: string) => boolean;

const HOOK_PATH = fileURLToPath(new URL('../../hooks/session-capture.mjs', import.meta.url));
const ORIGIN = 'https://github.com/acme/repo';

let dir: string;
let repo: string;
let transcript: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'capture-hints-'));
  repo = join(dir, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  transcript = join(dir, 'session.jsonl');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.now();
const stamp = (ms: number = NOW): string => new Date(ms).toISOString();

// ── Claude Code's shapes ────────────────────────────────────────────────────

const said = (text: string, extra: Record<string, unknown> = {}): object => ({
  type: 'user',
  timestamp: stamp(),
  message: { role: 'user', content: text },
  ...extra,
});

const ran = (id: string, command: string, at?: number): object => ({
  type: 'assistant',
  timestamp: stamp(at),
  message: {
    role: 'assistant',
    content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }],
  },
});

const result = (id: string, text: string, isError: boolean, at?: number): object => ({
  type: 'user',
  timestamp: stamp(at),
  message: {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }],
  },
});

const edited = (file: string, at?: number): object => ({
  type: 'assistant',
  timestamp: stamp(at),
  message: {
    role: 'assistant',
    content: [{ type: 'tool_use', id: `e-${Math.random()}`, name: 'Edit', input: { file_path: file } }],
  },
});

const write = (...records: object[]): void => {
  writeFileSync(transcript, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
};

const hints = (sinceMs?: number): string[] => hintsOf(transcript, repo, repo, sinceMs);

describe('no hints', () => {
  it('leaves the reason byte-for-byte the trigger it was before hints existed', () => {
    write(said('add a health check route'), edited(join(repo, 'src/a.ts')));
    expect(hints()).toEqual([]);
    expect(render([])).toBe(trigger);
  });

  it('returns nothing for a transcript it cannot read, and never throws', () => {
    expect(hintsOf(join(dir, 'missing.jsonl'), repo, repo)).toEqual([]);
    expect(hintsOf('', repo, repo)).toEqual([]);
    writeFileSync(transcript, 'not json\n{"half":');
    expect(hints()).toEqual([]);
  });
});

/** A message sent while Claude Code worked, folded into the turn: Claude Code 2.1.337's `queued_command` attachment. */
const folded = (prompt: unknown, attachment: Record<string, unknown> = {}): object => ({
  type: 'attachment',
  uuid: 'a1',
  timestamp: stamp(),
  attachment: { type: 'queued_command', prompt, source_uuid: 's1', ...attachment },
});

describe('a message sent while the agent worked', () => {
  it('is quoted like a typed line: it is the person correcting the agent mid-turn', () => {
    write(said('fix the flaky login test'), folded('use pnpm not npm, we never use npm here'));
    expect(hints()).toEqual([`you said "use pnpm not npm, we never use npm here"`]);
    write(said('fix it'), folded([{ type: 'text', text: 'from now on migrations get a descriptive name' }], { origin: { kind: 'human' } }));
    expect(hints()).toEqual([`you said "from now on migrations get a descriptive name"`]);
  });

  it('is not quoted when Claude Code queued it, not the person', () => {
    write(said('fix it'), folded('use pnpm not npm, we never use npm here', { origin: { kind: 'peer' } }));
    expect(hints()).toEqual([]);
    write(said('fix it'), folded('use pnpm not npm, we never use npm here', { commandMode: 'task-notification' }));
    expect(hints()).toEqual([]);
    write(said('fix it'), folded('use pnpm not npm, we never use npm here', { isMeta: true }));
    expect(hints()).toEqual([]);
  });
});

describe('a line the person typed that reads like a rule', () => {
  it('quotes it', () => {
    write(said('fix the flaky login test'), said("use pnpm not npm, we never use npm here"));
    expect(hints()).toEqual([`you said "use pnpm not npm, we never use npm here"`]);
  });

  it('quotes the LAST such line of the leg', () => {
    write(said('dont push to master directly'), said('from now on migrations get a descriptive name'));
    expect(hints()).toEqual([`you said "from now on migrations get a descriptive name"`]);
  });

  it.each([
    ['a question', 'should we never use npm here?'],
    ['task feedback', 'i dont like the plans card spacing'],
    ['a plain request', 'rename the button to Save'],
    ['a pasted brief', `Never use any in TypeScript. ${'context '.repeat(60)}`],
    ['a host tag', '<command-name>/model</command-name> never use this'],
    ['a mode banner', '[Plan mode] Do NOT edit files or run any mutating commands.'],
    ['an interruption', '[Request interrupted by user] dont push'],
    ['our own trigger', `${trigger} dont push`],
  ])('does not quote %s', (_label, text) => {
    write(said(text));
    expect(hints()).toEqual([]);
  });

  it('reads a pasted image marker as the person talking', () => {
    write(said('[Image #1] guardrails shouldnt be merged'));
    expect(hints()).toEqual([`you said "[Image #1] guardrails shouldnt be merged"`]);
  });

  it('ignores meta, sidechain and compaction records, and tool results', () => {
    write(
      said('we never deploy on fridays', { isMeta: true }),
      said('we never deploy on fridays', { isSidechain: true }),
      said('we never deploy on fridays', { isCompactSummary: true }),
      result('x', 'we never deploy on fridays', false)
    );
    expect(hints()).toEqual([]);
  });

  it('keeps the quote to one line, with no backtick or double quote to break it', () => {
    write(
      said('never use `rm -rf` on "shared"\nworktrees, ask first because peers edit them live and lose work')
    );
    const [hint] = hints();
    expect(hint).toBeDefined();
    const quoted = hint!.slice('you said "'.length, -1);
    expect(quoted).not.toMatch(/[`"\n]/);
    expect(quoted.length).toBeLessThanOrEqual(80);
    expect(quoted.endsWith('…')).toBe(true);
    expect(quoted.startsWith("never use rm -rf on 'shared' worktrees")).toBe(true);
  });

  it('reads Cursor, which wraps the prompt in <user_query>', () => {
    write({
      role: 'user',
      message: {
        content: [
          {
            type: 'text',
            text: '<timestamp>Monday</timestamp>\n<user_query>\nwe always squash merge\n</user_query>',
          },
        ],
      },
    });
    expect(hints()).toEqual([`you said "we always squash merge"`]);
  });

  it('reads Codex, and not the AGENTS.md it hands the model as a user turn', () => {
    const codexUser = (text: string): object => ({
      timestamp: stamp(),
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
    });
    write(codexUser('# AGENTS.md instructions for /repo\nnever use yarn'), codexUser('we never use yarn'));
    expect(hints()).toEqual([`you said "we never use yarn"`]);
  });
});

describe('a task command that failed, then passed after a change', () => {
  it('names it', () => {
    write(
      ran('t1', 'cd packages/api && npm test 2>&1 | tail -20'),
      result('t1', 'Exit code 1\n1 failing', true),
      edited(join(repo, 'src/a.ts')),
      ran('t2', 'npm test'),
      result('t2', '12 passing', false)
    );
    expect(hints()).toEqual(['`npm test` failed, then passed']);
  });

  it('treats a writing shell command in between as the change', () => {
    write(
      ran('t1', 'npx vitest run src/a.test.ts'),
      result('t1', 'Exit code 1', true),
      ran('w', "sed -i '' 's/a/b/' src/a.ts"),
      result('w', '', false),
      ran('t2', 'npx vitest run src/b.test.ts'),
      result('t2', 'ok', false)
    );
    expect(hints()).toEqual(['`npx vitest run` failed, then passed']);
  });

  it('says nothing about a retry with nothing changed: that is a flake', () => {
    write(
      ran('t1', 'npm test'),
      result('t1', 'Exit code 1', true),
      ran('t2', 'npm test'),
      result('t2', 'ok', false)
    );
    expect(hints()).toEqual([]);
  });

  it('says nothing about a task command that retried itself: its own write is not a fix', () => {
    write(
      ran('t1', 'npm install'),
      result('t1', 'Exit code 1', true),
      ran('t2', 'npm install'),
      result('t2', 'added 3 packages', false)
    );
    expect(hints()).toEqual([]);
  });

  it.each([
    ['a search that found nothing', 'grep -rn needle src'],
    ['a directory listing', 'ls missing/'],
    ['an inline script', 'node -e "process.exit(1)"'],
    ['a scratch script', 'python3 /tmp/probe.py'],
    ['a formatter check', 'npx prettier --check src'],
    ['a read of remote state', 'gh pr view 12'],
  ])('ignores %s', (_label, command) => {
    write(
      ran('t1', command),
      result('t1', 'Exit code 1', true),
      edited(join(repo, 'src/a.ts')),
      ran('t2', command),
      result('t2', 'ok', false)
    );
    expect(hints()).toEqual([]);
  });

  it('does not count a call the person declined as a failure', () => {
    write(
      ran('t1', 'npm test'),
      result('t1', "The user doesn't want to proceed with this tool use.", true),
      edited(join(repo, 'src/a.ts')),
      ran('t2', 'npm test'),
      result('t2', 'ok', false)
    );
    expect(hints()).toEqual([]);
  });
});

describe('a repo file edited over and over', () => {
  const times = (n: number, file: string): object[] => Array.from({ length: n }, () => edited(file));

  it('names the most edited one, repo-relative, from five edits', () => {
    write(...times(5, join(repo, 'src/a.ts')), ...times(7, 'src/b.ts'));
    expect(hints()).toEqual(['`src/b.ts` edited 7 times']);
  });

  it('says nothing under five, about prose, or outside the repo', () => {
    write(
      ...times(4, join(repo, 'src/a.ts')),
      ...times(9, join(repo, 'docs/PLAN.md')),
      ...times(9, join(repo, 'node_modules/x/index.js')),
      ...times(9, join(dir, 'scratch.ts'))
    );
    expect(hints()).toEqual([]);
  });

  // A file is one repo file whichever working tree it was edited in, and the hint
  // names it by its repo path, not by the scratchpad folder the worktree lives in.
  it('counts edits in a linked worktree as the same repo file', () => {
    execFileSync('git', ['-C', repo, '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'seed']);
    const wt = join(dir, 'wt');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', wt], { stdio: 'ignore' });
    write(...times(3, join(repo, 'src/a.ts')), ...times(3, join(wt, 'src/a.ts')));
    expect(hints()).toEqual(['`src/a.ts` edited 6 times']);
  });

  it('counts Codex patches, which record what changed rather than what was asked', () => {
    const patched = (): object => ({
      timestamp: stamp(),
      type: 'event_msg',
      payload: { type: 'patch_apply_end', success: true, changes: { [join(repo, 'src/c.ts')]: {} } },
    });
    write(...Array.from({ length: 6 }, patched));
    expect(hints()).toEqual(['`src/c.ts` edited 6 times']);
  });
});

describe('the leg', () => {
  it('judges a re-armed leg on the work since the compaction only', () => {
    const before = NOW - 3_600_000;
    const since = NOW - 60_000;
    write(
      { ...said('we never use npm here'), timestamp: stamp(before) },
      ran('t1', 'npm test', before),
      result('t1', 'Exit code 1', true, before),
      ...Array.from({ length: 6 }, () => edited(join(repo, 'src/a.ts'), before)),
      ran('t2', 'npm test', before),
      result('t2', 'ok', false, before)
    );
    expect(hints()).toHaveLength(3);
    expect(hints(since)).toEqual([]);
  });

  it('keeps one hint per kind, in the order rule, command, file', () => {
    write(
      ran('t1', 'npx tsc --noEmit'),
      result('t1', 'Exit code 2', true),
      ...Array.from({ length: 5 }, () => edited(join(repo, 'src/a.ts'))),
      ran('t2', 'npx tsc --noEmit'),
      result('t2', '', false),
      said('stop adding default exports')
    );
    expect(hints()).toEqual([
      'you said "stop adding default exports"',
      '`npx tsc` failed, then passed',
      '`src/a.ts` edited 5 times',
    ]);
    expect(maxHints).toBe(3);
  });
});

describe('the reason the Stop hook sends', () => {
  const withHints = (): string => render(['you said "a"', 'b', 'c', 'd']);

  // The reply line is what keeps the pass's answer to one line, so it has to be the
  // last thing read. After it, the hints read as one more thing to answer.
  it('puts at most three hints before the reply line, which stays last', () => {
    expect(trigger.endsWith(REPLY)).toBe(true);
    expect(withHints()).toBe(`${ask} Worth a look: you said "a"; b; c.${REPLY}`);
    expect(render(['x']).endsWith(REPLY)).toBe(true);
  });

  it('is still recognised as the capture pass, by every detector that looks for it', () => {
    expect(isTriggerPrompt(withHints())).toBe(true);
    // Claude Code writes the block reason back as a meta user turn.
    writeFileSync(
      transcript,
      `${JSON.stringify({ type: 'user', isMeta: true, message: { content: `Stop hook feedback:\n${withHints()}` } })}\n`
    );
    expect(outcomeOf(transcript)).toBe('none');
  });

  // The bar may be compacted away by the end of a session, and
  // this line is what the agent reads last, so it names the how-to tool itself.
  it('names both write tools, the learning one first', () => {
    expect(trigger).toMatch(/^Harbor capture pass: call harbor_record_learning /);
    expect(trigger).toContain('harbor_save_how_to for a job that recurs');
    expect(isTriggerPrompt(trigger)).toBe(true);
  });

  // The pass's reply is the turn's last message, so it must not bury the answer
  // above it: one fixed line either way. Not an empty reply, which Claude Code
  // answers with a second turn asking for visible output.
  it('fixes the reply to Done. or one saved line, and stays short', () => {
    expect(trigger).toMatch(/ Reply only Done\., or Harbor: saved "<title>"\.$/);
    expect(trigger).not.toContain('just finish');
    // Claude Code prints the whole line to the person on every pass.
    expect(trigger.length).toBeLessThan(250);
  });

  // Cursor and Copilot hand the trigger back as a prompt, and the prompt hook
  // runs the rule detector on it. Read as the person's rule, it would come back
  // as its own Stop block.
  it('does not read as a rule the person stated', () => {
    expect(ruleStatedLines(trigger)).toEqual([]);
    expect(ruleStatedLines(render(['you said "we never commit generated files"']))).toEqual([]);
  });
});

describe('the Stop hook, spawned as Claude Code spawns it', () => {
  let home: string;

  beforeEach(() => {
    home = join(dir, 'home');
    execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ mcpServers: { harbor: { type: 'http', headers: { Authorization: 'Bearer t' } } } })
    );
    mkdirSync(join(home, '.harbor'), { recursive: true });
    writeFileSync(
      join(home, '.harbor', 'synced-origins.json'),
      JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN] })
    );
  });

  const reasonOf = (sessionId: string): string | null => {
    const run = spawnSync(process.execPath, [HOOK_PATH], {
      input: JSON.stringify({ session_id: sessionId, cwd: repo, transcript_path: transcript }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, HARBOR_HOME: join(home, '.harbor') },
    });
    const out = (run.stdout ?? '').trim();
    return out === '' ? null : (JSON.parse(out) as { reason: string }).reason;
  };

  it('blocks with the hints before the reply line', () => {
    write(said('we never commit generated files'), edited(join(repo, 'src/a.ts')));
    expect(reasonOf('hinted')).toBe(`${ask} Worth a look: you said "we never commit generated files".${REPLY}`);
  });

  it('blocks with the bare trigger when the leg has nothing to point at', () => {
    write(said('add a route'), edited(join(repo, 'src/a.ts')));
    expect(reasonOf('bare')).toBe(trigger);
  });
});
