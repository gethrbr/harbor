import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ANNOUNCE = fileURLToPath(new URL('../../hooks/_guardrail-announce.mjs', import.meta.url));
const ORIGIN = 'https://github.com/acme/api';

let dir: string;

interface Announced {
  readonly message: string | null;
}

/** One session's first turn: what it says, and (unless told not to) remembering it. */
function firstTurn(
  opts: { toolGuard?: boolean; capture?: boolean; commit?: boolean; origin?: string } = {}
): Announced {
  const script = `
    const m = await import(${JSON.stringify(ANNOUNCE)});
    const a = m.guardrailAnnouncement(${JSON.stringify(opts.origin ?? ORIGIN)}, ${JSON.stringify({
      toolGuard: opts.toolGuard ?? true,
      capture: opts.capture ?? true,
    })});
    process.stdout.write(JSON.stringify({ message: a.message }));
    if (${JSON.stringify(opts.commit ?? true)}) a.commit();
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: dir, HARBOR_HOME: dir },
  });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout) as Announced;
}

function syncTeamRules(rules: unknown[], extra: Record<string, unknown> = {}): void {
  writeFileSync(join(dir, 'guardrails.synced.json'), JSON.stringify({ rules, ...extra }));
}

const RESET_HARD = { id: 'git-reset-hard', mode: 'block', why: 'Uncommitted work does not come back.' };
const PUBLISH = { id: 'npm-publish', mode: 'observe', why: 'Releases go through CI.' };
const VERCEL = {
  id: 'vercel-prod-1a2b3c',
  mode: 'block',
  why: 'Never deploy to production from a laptop.',
  program: 'vercel',
  flags: ['--prod'],
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'harbor-announce-'));
  mkdirSync(dir, { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('guardrailAnnouncement', () => {
  it('says nothing, and writes nothing, when the workspace has no guardrails', () => {
    expect(firstTurn().message).toBeNull();
    expect(existsSync(join(dir, 'guardrails-announced.json'))).toBe(false);
  });

  it('names what is now stopped and why, built-ins and synced rules alike', () => {
    syncTeamRules([RESET_HARD, VERCEL]);
    const { message } = firstTurn();
    expect(message).toBe(
      [
        '⚓ Harbor now stops `git reset --hard` in this repo. Why: Uncommitted work does not come back.',
        '⚓ Harbor now stops `vercel --prod` in this repo. Why: Never deploy to production from a laptop.',
      ].join('\n')
    );
  });

  // Live test of 0.6.37 on prod: the read rule said "stops edits to `**/.env`".
  it('says a read rule stops reads and a file rule stops edits', () => {
    syncTeamRules([
      { id: 'read-dotenv', tool: 'Read', pathGlob: ['**/.env'], mode: 'block', why: 'Secrets.' },
      { id: 'edit-migrations-1a2b3c', pathGlob: ['migrations/**'], mode: 'block', why: 'Applied.' },
    ]);
    expect(firstTurn().message).toBe(
      [
        '⚓ Harbor now stops reads of `**/.env` in this repo. Why: Secrets.',
        '⚓ Harbor now stops edits to `migrations/**` in this repo. Why: Applied.',
      ].join('\n')
    );
  });

  it('says a counting guardrail is counted and reported, not stopped', () => {
    syncTeamRules([PUBLISH]);
    expect(firstTurn().message).toBe(
      '⚓ Harbor now counts `npm publish` in this repo: it still runs, and each run is counted. Why: Releases go through CI.'
    );
  });

  it('says it once', () => {
    syncTeamRules([RESET_HARD]);
    expect(firstTurn().message).not.toBeNull();
    expect(firstTurn().message).toBeNull();
  });

  it('says it again when a counting guardrail starts stopping', () => {
    syncTeamRules([PUBLISH]);
    firstTurn();
    syncTeamRules([{ ...PUBLISH, mode: 'block' }]);
    expect(firstTurn().message).toContain('Harbor now stops `npm publish`');
  });

  it('says it again when a removed guardrail comes back', () => {
    syncTeamRules([RESET_HARD]);
    firstTurn();
    syncTeamRules([]);
    expect(firstTurn().message).toBeNull();
    syncTeamRules([RESET_HARD]);
    expect(firstTurn().message).toContain('git reset --hard');
  });

  it('is not used up by a session that could not show it', () => {
    syncTeamRules([RESET_HARD]);
    firstTurn({ commit: false });
    expect(firstTurn().message).toContain('git reset --hard');
  });

  it('never announces a rule the developer wrote for themselves', () => {
    writeFileSync(
      join(dir, 'guardrails.json'),
      JSON.stringify({ rules: [{ id: 'mine', program: 'make', argv: ['nuke'], mode: 'block' }] })
    );
    expect(firstTurn().message).toBeNull();
  });

  it('says what happens on THIS machine when guardrails are off here', () => {
    syncTeamRules([RESET_HARD]);
    expect(firstTurn({ toolGuard: false }).message).toBe(
      '⚓ Harbor asks to stop `git reset --hard`, but guardrails are off on this machine (`toolGuard: false`), so here it is only counted. Why: Uncommitted work does not come back.'
    );
  });

  it('says nothing of a guardrail that does nothing here, and says it once it does', () => {
    syncTeamRules([PUBLISH]);
    expect(firstTurn({ capture: false }).message).toBeNull();
    expect(firstTurn().message).toContain('`npm publish`');
  });

  it('only names a Space’s guardrail in a repo of that Space', () => {
    syncTeamRules([], {
      spaceRules: [{ ...RESET_HARD, spaceId: 'prj_other' }],
      repoSpaces: { [ORIGIN]: 'prj_alpha' },
    });
    expect(firstTurn().message).toBeNull();
    syncTeamRules([], {
      spaceRules: [{ ...RESET_HARD, spaceId: 'prj_alpha' }],
      repoSpaces: { [ORIGIN]: 'prj_alpha' },
    });
    expect(firstTurn().message).toContain('git reset --hard');
  });

  it('does not say a Space guardrail again after a session in a repo outside that Space', () => {
    const spaces = {
      spaceRules: [{ ...RESET_HARD, spaceId: 'prj_alpha' }],
      repoSpaces: { [ORIGIN]: 'prj_alpha', 'https://github.com/acme/web': 'prj_beta' },
    };
    syncTeamRules([], spaces);
    expect(firstTurn().message).toContain('git reset --hard');
    expect(firstTurn({ origin: 'https://github.com/acme/web' }).message).toBeNull();
    expect(firstTurn().message).toBeNull();
  });

  it('stops at three lines, stopping before counting, and names the rest next session', () => {
    syncTeamRules([
      PUBLISH,
      RESET_HARD,
      VERCEL,
      { id: 'git-clean-force', mode: 'block', why: 'Untracked files are gone for good.' },
      { id: 'git-push-force', mode: 'block', why: 'It rewrites what others pulled.' },
    ]);
    const lines = (firstTurn().message ?? '').split('\n');
    expect(lines).toHaveLength(4);
    expect(lines.slice(0, 3).every((l) => l.includes('now stops'))).toBe(true);
    expect(lines[3]).toBe('⚓ …and 2 more guardrails, named next session.');
    const told = JSON.parse(readFileSync(join(dir, 'guardrails-announced.json'), 'utf8'));
    expect(Object.keys(told)).toHaveLength(3);

    // The two it did not name are named next time, and then it is quiet.
    const next = (firstTurn().message ?? '').split('\n');
    expect(next).toHaveLength(2);
    expect(next[1]).toContain('now counts `npm publish`');
    expect(firstTurn().message).toBeNull();
  });
});
