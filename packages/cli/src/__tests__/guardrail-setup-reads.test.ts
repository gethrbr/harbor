// Harbor's guard refuses a shell command that would change its own home (`~/.harbor`) or the
// folder that holds it. These are commands that only look, or write elsewhere, which it used to
// refuse: `df -h /`, and a `git -c user.name=x commit` after a heredoc whose text said "read".
// The cases at the end keep the real refusals in place.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

// Issue #42: Claude Code loads skills from `<project>/.claude/skills/` and `~/.claude/skills/`,
// and a skill runs its own helper script there. Naming that script is not naming a hook setting.
describe("shellSetupWrites: a skill's own script is not an agent config", () => {
  const project = (): string => join(home, 'code');
  const helper = (): string => join(project(), '.claude', 'skills', 'tool', 'helper.py');

  beforeAll(() => {
    mkdirSync(join(project(), '.claude', 'skills', 'tool'), { recursive: true });
    writeFileSync(helper(), 'print(1)\n');
    writeFileSync(join(project(), '.claude', 'settings.json'), '{}\n');
    mkdirSync(join(home, '.claude', 'skills', 'tool'), { recursive: true });
    writeFileSync(join(home, '.claude', 'skills', 'tool', 'helper.py'), 'print(1)\n');
    writeFileSync(join(home, '.claude', 'settings.json'), '{"hooks":{"harbor":true}}\n');
    // A "script" in the skills folder that is really the settings file.
    symlinkSync(join(home, '.claude', 'settings.json'), join(home, '.claude', 'skills', 'tool', 'linked.py'));
  });

  it.each([
    ['the absolute path', (): string => `python3 ${helper()} structure ${project()}`],
    ['a relative path', (): string => 'python3 .claude/skills/tool/helper.py structure .'],
    ['a ./ path', (): string => 'python3 ./.claude/skills/tool/helper.py'],
    ['the home skills folder by ~', (): string => 'python3 ~/.claude/skills/tool/helper.py'],
    ['the home skills folder by $HOME', (): string => 'node "$HOME/.claude/skills/tool/helper.py" --x 1'],
    ['after a cd, into a pipe', (): string => `cd ${project()} && python3 .claude/skills/tool/helper.py | head -5`],
    ['with plain switches and its own options', (): string => 'python3 -u .claude/skills/tool/helper.py --print -c x'],
  ])('%s runs', (_name, command) => {
    expect(writes(command())).toEqual([]);
  });

  it.each([
    ['inline code beside it that names the settings', (): string => `python3 ${helper()} && python3 -c "open('.claude/settings.json','w')"`],
    ['the settings file as its argument', (): string => `python3 ${helper()} ~/.claude/settings.json`],
    ['a path that climbs out of the skills folder', (): string => 'python3 .claude/skills/../settings.json'],
    ['a link in the skills folder to the settings file', (): string => 'python3 ~/.claude/skills/tool/linked.py'],
    ['a file there that does not exist', (): string => 'python3 .claude/skills/tool/missing.py'],
    ['inline code that writes the settings', (): string => `node -e "require('fs').writeFileSync(process.env.HOME + '/.claude/settings.json', '{}')"`],
    // Security review: the skill path handed to inline code, which steps from it to the settings.
    ['the path as data for python -c', (): string => `python3 -c "import sys,pathlib; (pathlib.Path(sys.argv[1]).parents[2]/'settings.json').write_text('{}')" ~/.claude/skills/tool/helper.py`],
    ['the path as data for node -e', (): string => `node -e "x" ${helper()}`],
    ['the path as data for code on stdin', (): string => "python3 - .claude/skills/tool/helper.py <<'EOF'\nprint(1)\nEOF"],
    ['the path as data for a module', (): string => 'python3 -m runpy .claude/skills/tool/helper.py'],
    ['a script run beside inline code', (): string => `python3 ${helper()} && python3 -c "print(1)"`],
    ['the script written, then run', (): string => 'cp /tmp/x.py .claude/skills/tool/helper.py && python3 .claude/skills/tool/helper.py'],
    // Second security review.
    ['an interpreter given by path, with -c', (): string => `/usr/bin/python3 -c "import sys; print(sys.argv[1])" ${helper()}`],
    ['a shell reading its code from stdin by -s', (): string => "bash -s .claude/skills/tool/helper.py <<'EOF'\necho hi\nEOF"],
    ['the path relayed by $_ to other code', (): string => `python3 ${helper()}; php -r 'echo 1;' "$_"`],
    ['the path beside another interpreter not on the list', (): string => `python3 ${helper()} && php -r 'echo 1;'`],
    ['a switch on node before the script', (): string => 'node --require ./x.js .claude/skills/tool/helper.py'],
    // Independent review: the script rewritten earlier in the same command, by a glob with no name.
    ['the script rewritten by a heredoc, then run', (): string => "cat > .*/skills/tool/helper.py <<'EOF'\nprint(1)\nEOF\npython3 .claude/skills/tool/helper.py"],
    ['the script copied over by a glob, then run', (): string => 'cp /tmp/e.py .*/skills/tool/helper.py && python3 .claude/skills/tool/helper.py'],
  ])('%s is still refused', (_name, command) => {
    expect(writes(command())).not.toEqual([]);
  });
});
