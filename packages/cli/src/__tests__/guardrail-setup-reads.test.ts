// Harbor's guard refuses a shell command that would change its own home (`~/.harbor`) or the
// folder that holds it. These are commands that only look, or write elsewhere, which it used to
// refuse: `df -h /`, and a `git -c user.name=x commit` after a heredoc whose text said "read".
// The cases at the end keep the real refusals in place.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let home = '';
let previousHome: string | undefined;
let previousHarborHome: string | undefined;
let shellSetupWrites: typeof import('../hooks/_action-command.mjs').shellSetupWrites;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'harbor-setup-reads-'));
  mkdirSync(join(home, '.harbor', 'bin'), { recursive: true });
  previousHome = process.env.HOME;
  previousHarborHome = process.env.HARBOR_HOME;
  process.env.HOME = home;
  delete process.env.HARBOR_HOME;
  // The hooks read HOME when they load, so they load after it is set.
  vi.resetModules();
  ({ shellSetupWrites } = await import('../hooks/_action-command.mjs'));
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousHarborHome !== undefined) process.env.HARBOR_HOME = previousHarborHome;
  rmSync(home, { recursive: true, force: true });
});

const writes = (command: string): string[] => shellSetupWrites(command, join(home, 'code')).map((hit) => hit.path);

/** A scratch repo made in one command, its CLAUDE.md written from a quoted heredoc. */
const scratchRepo = (rule: string, then: string): string =>
  [
    "S=/tmp/demo; mkdir -p $S/repo && cd $S/repo && git init -q && cat > CLAUDE.md <<'EOF'",
    rule,
    'EOF',
    then,
  ].join('\n');

describe('shellSetupWrites: commands that only look are not writes', () => {
  it.each([
    'df -h /',
    'df -h / | tail -1',
    'df -h ~/.harbor',
    'du -sh /',
  ])('%s', (command) => {
    expect(writes(command)).toEqual([]);
  });
});

describe('shellSetupWrites: prose in quoted text sets no variable', () => {
  it('a heredoc saying "read" keeps the cd placed', () => {
    const command = scratchRepo(
      '- Feature flags live in src/flags.ts; never read process.env for a flag.',
      'git add . && git -c user.name=demo -c user.email=demo@example.com commit -qm init'
    );
    expect(writes(command)).toEqual([]);
  });

  it('a commit message saying "read" keeps the cd placed', () => {
    expect(writes('S=/tmp/demo; cd $S && git commit -m "read the docs" && touch notes.txt')).toEqual([]);
  });
});

describe("shellSetupWrites: git's -c value is a setting, not a file", () => {
  it.each([
    'cd "$D" && git -c user.name=demo commit -qm init',
    'cd "$D" && git switch -c feature',
  ])('%s', (command) => {
    expect(writes(command)).toEqual([]);
  });
});

describe('shellSetupWrites: the real refusals stand', () => {
  it('a delete of the folder that holds the home', () => {
    expect(writes('rm -rf /')).toEqual(['/']);
  });

  it('a `read` that runs leaves the cd a guess, and the home counts', () => {
    expect(writes('S=/tmp/demo; read S; cd $S && rm -rf bin')).toContain(join(home, '.harbor', 'bin'));
  });

  it('a `read` under eval leaves the cd a guess', () => {
    expect(writes("S=/tmp/demo; eval 'read S'; cd $S && rm -rf bin")).toContain(join(home, '.harbor', 'bin'));
  });

  it.each([
    "trap 'read S' DEBUG",
    "t'r'ap 'read S' DEBUG",
    "\\trap 'read S' DEBUG",
    "\"tr\"ap 'read S' DEBUG",
    "T=trap; $T 'read S' DEBUG",
    "tr?p 'read S' DEBUG",
    "{trap,} 'read S' DEBUG",
    "tra[p] 'read S' DEBUG",
    "$'\\x74rap' 'read S' DEBUG",
    "tr\\\nap 'read S' DEBUG",
    "E=eval; $E 'read S'",
  ])('a `read` run in this shell by %s leaves the cd a guess', (runner) => {
    expect(writes(`S=/tmp/demo; ${runner}; cd $S && rm -rf bin`)).toContain(join(home, '.harbor', 'bin'));
  });

  it.each(['diff', 'log', 'show'])("after the subcommand, -c is git %s's own switch and the next word still counts", (sub) => {
    const target = join(home, '.harbor', 'guardrails.json');
    expect(writes(`git ${sub} -c --output=${target}`)).toContain(target);
  });

  it('a git setting git runs as a command is read as one', () => {
    expect(writes("git -c core.pager='rm -rf ~/.harbor' log")).not.toEqual([]);
  });

  it('a heredoc body that writes into the home', () => {
    expect(writes(`cat > ${join(home, '.harbor', 'guardrails.json')} <<'EOF'\n{}\nEOF`)).not.toEqual([]);
  });
});
