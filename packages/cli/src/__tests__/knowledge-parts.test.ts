// The scanner's parts, one at a time: the splitter, the loading table, the
// forbidden-command reader and the stale checks. Pure functions, plus a scratch
// folder for the path checks.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { askedCommands, forbiddenCommands, forbiddenPattern, forbiddenPatterns, forbids } from '../knowledge/broken.js';
import { AGENT_IDS, SOURCE_KINDS } from '../knowledge/contract.js';
import { claudeProjectSlug } from '../knowledge/discover.js';
import { LOADED_BY, loadedBy, openCodeReadsClaudeMd, repoFileLoaders, skillLoaders } from '../knowledge/loads.js';
import { globalFileRefusal, repoKind } from '../knowledge/sources.js';
import { itemId, noteTitle, splitRules } from '../knowledge/split.js';
import { namedNodeMajor, namedPaths } from '../knowledge/stale.js';
import { AGENTS_MD_LINE } from '../legacy-repo-files.js';

describe('the splitter', () => {
  it('makes one item per bullet, with its line and nearest heading', () => {
    const rules = splitRules('# Repo\n\n## Tooling\n- Use pnpm\n- Never run npm install\n\n## Tests\n* Run vitest\n');
    expect(rules).toEqual([
      { text: 'Use pnpm', line: 4, heading: 'Tooling' },
      { text: 'Never run npm install', line: 5, heading: 'Tooling' },
      { text: 'Run vitest', line: 8, heading: 'Tests' },
    ]);
  });

  it('joins a wrapped bullet and a paragraph into one item each', () => {
    const rules = splitRules('- Money is stored\n  in cents\n\nA short paragraph\nthat wraps\nover three lines.\n- One line\n');
    expect(rules.map((r) => [r.text, r.line, r.endLine])).toEqual([
      ['Money is stored in cents', 1, 2],
      ['A short paragraph that wraps over three lines.', 4, 6],
      // One line has no endLine at all.
      ['One line', 7, undefined],
    ]);
    expect('endLine' in (rules[2] ?? {})).toBe(false);
  });

  it('keeps nested bullets and numbered steps as their own items', () => {
    const rules = splitRules('1. Plan first\n   - Write the plan down\n2. Then build\n');
    expect(rules.map((r) => r.text)).toEqual(['Plan first', 'Write the plan down', 'Then build']);
  });

  it('skips frontmatter, code, comments, imports and Harbor\'s own line', () => {
    const text = [
      '---',
      'name: note',
      '---',
      '<!-- a comment -->',
      '@AGENTS.md',
      '```',
      '- not a rule',
      '```',
      `- ${AGENTS_MD_LINE}`,
      '- The only rule',
    ].join('\n');
    expect(splitRules(text)).toEqual([{ text: 'The only rule', line: 10, heading: null }]);
  });

  it('never joins import lines into a rule', () => {
    expect(splitRules('@style.md\n@../notes.md\nA rule\n')).toEqual([{ text: 'A rule', line: 3, heading: null }]);
  });

  it('reads a table row by row, without its header', () => {
    const rules = splitRules('| Command | Does |\n|---|---|\n| pnpm test | runs vitest |\n');
    expect(rules).toEqual([{ text: 'pnpm test | runs vitest', line: 3, heading: null }]);
  });

  it('drops a memory index row that only links to another note in the same folder, when asked', () => {
    const text = [
      '- [Flaky checkout](flaky.md) - run in band',
      '- [Search cache](./search-cache.md) \u2014 keyed by locale',
      '- [Elsewhere](../other/notes.md) - a note in another folder',
      '- A fact kept in the index',
    ].join('\n');
    expect(splitRules(text, { skipLinkRows: true }).map((r) => r.text)).toEqual([
      '[Elsewhere](../other/notes.md) - a note in another folder',
      'A fact kept in the index',
    ]);
    expect(splitRules(text)).toHaveLength(4);
  });

  it('reads a memory note as one rule: its title', () => {
    const note = (body: string, frontmatter = 'name: a-note\ndescription: Checkout test is flaky in parallel'): string =>
      `---\n${frontmatter}\nmetadata:\n  type: project\n---\n${body}`;
    // The frontmatter description is the note's one-line summary, on its own
    // line (3): an edit rewrites that line, never the `---` fence above it.
    expect(noteTitle(note('Run it with --runInBand.\n\n- one\n- two\n'))).toEqual({
      text: 'Checkout test is flaky in parallel',
      line: 3,
      heading: null,
    });
    // A heading the body opens with is its title.
    expect(noteTitle(note('\n# Flaky checkout\n\n- one\n'))?.text).toBe('Flaky checkout');
    // No frontmatter: the first line.
    expect(noteTitle('\n- Search cache is keyed by query\n- and locale\n')).toEqual({
      text: 'Search cache is keyed by query',
      line: 2,
      heading: null,
    });
    expect(noteTitle('---\nname: empty\n---\n\n')).toBeNull();
  });

  it('builds the id from the path and the normalized text', () => {
    expect(itemId('/a/CLAUDE.md', '  Use   PNPM ')).toBe(itemId('/a/CLAUDE.md', 'use pnpm'));
    expect(itemId('/a/CLAUDE.md', 'use pnpm')).not.toBe(itemId('/b/CLAUDE.md', 'use pnpm'));
  });
});

describe('the loading table', () => {
  it('has a row for every source kind', () => {
    for (const kind of SOURCE_KINDS) expect(LOADED_BY[kind]).toBeDefined();
  });

  it("gives Claude Code's own two CLAUDE.md files to Claude alone", () => {
    expect(repoFileLoaders('.claude/CLAUDE.md', 'claude-md')).toEqual(['claude']);
    expect(repoFileLoaders('CLAUDE.local.md', 'claude-md')).toEqual(['claude']);
    expect(repoFileLoaders('packages/api/CLAUDE.md', 'claude-md')).toEqual(['claude', 'cursor']);
  });

  it('says who reads each file, as the plan lists it', () => {
    expect(LOADED_BY['claude-md']).toEqual(['claude', 'cursor']);
    expect(LOADED_BY['agents-md']).toEqual(['codex', 'cursor', 'copilot', 'opencode', 'antigravity']);
    expect(LOADED_BY['cursor-rule']).toEqual(['cursor']);
    expect(LOADED_BY.cursorrules).toEqual(['cursor']);
    expect(LOADED_BY['copilot-instructions']).toEqual(['copilot']);
    expect(LOADED_BY['copilot-path-instructions']).toEqual(['copilot']);
    expect(LOADED_BY['global-claude-md']).toEqual(['claude']);
    expect(LOADED_BY['global-agents-md']).toEqual(['codex']);
    expect(LOADED_BY['claude-memory']).toEqual(['claude']);
    expect(LOADED_BY['codex-memory']).toEqual(['codex']);
    expect(LOADED_BY['gemini-md']).toEqual(['gemini', 'antigravity']);
    expect(LOADED_BY['antigravity-rule']).toEqual(['antigravity']);
  });

  it('keeps only the agents found on this Mac', () => {
    expect(loadedBy('agents-md', ['claude'])).toEqual([]);
    expect(loadedBy('agents-md', ['copilot', 'codex'])).toEqual(['codex', 'copilot']);
    expect(loadedBy('harbor', AGENT_IDS)).toEqual([...AGENT_IDS]);
  });

  it('gives a skill to the agent whose folder it is in', () => {
    // OpenCode also reads Claude's skill folders and the shared one.
    expect(skillLoaders('claude')).toEqual(['claude', 'opencode']);
    expect(skillLoaders('agents')).toEqual(['codex', 'cursor', 'opencode', 'gemini', 'antigravity']);
    expect(skillLoaders('opencode')).toEqual(['opencode']);
  });

  it("gives OpenCode a CLAUDE.md only where its folder has no AGENTS.md", () => {
    const files = new Set(['CLAUDE.md', 'AGENTS.md', 'web/CLAUDE.md', '.claude/CLAUDE.md']);
    expect(openCodeReadsClaudeMd('CLAUDE.md', files)).toBe(false);
    expect(openCodeReadsClaudeMd('web/CLAUDE.md', files)).toBe(true);
    expect(openCodeReadsClaudeMd('.claude/CLAUDE.md', files)).toBe(false);
    expect(openCodeReadsClaudeMd('AGENTS.md', files)).toBe(false);
  });
});

describe('which files are rules files', () => {
  it('knows every kind the scanner reads', () => {
    expect(repoKind('CLAUDE.md')).toBe('claude-md');
    expect(repoKind('packages/api/AGENTS.md')).toBe('agents-md');
    expect(repoKind('.cursor/rules/a/b.mdc')).toBe('cursor-rule');
    expect(repoKind('.cursorrules')).toBe('cursorrules');
    expect(repoKind('.github/copilot-instructions.md')).toBe('copilot-instructions');
    expect(repoKind('.github/instructions/api.instructions.md')).toBe('copilot-path-instructions');
    expect(repoKind('GEMINI.md')).toBe('gemini-md');
    expect(repoKind('.windsurfrules')).toBe('windsurf-rules');
  });

  it('leaves vendored and look-alike files out', () => {
    expect(repoKind('node_modules/x/CLAUDE.md')).toBeNull();
    expect(repoKind('dist/AGENTS.md')).toBeNull();
    expect(repoKind('docs/claude.md')).toBeNull();
    expect(repoKind('README.md')).toBeNull();
  });
});

describe('where a global file may point', () => {
  const home = '/Users/dev';
  it('allows markdown anywhere in the home outside the credential folders', () => {
    expect(globalFileRefusal('/Users/dev/dotfiles/CLAUDE.md', home)).toBeNull();
    expect(globalFileRefusal('/Users/dev/notes/rules.mdc', home)).toBeNull();
  });

  it('refuses the credential folders and anything that is not markdown', () => {
    for (const place of ['.ssh/x.md', '.aws/notes.md', '.gnupg/a.md', '.config/gh/hosts.md', '.docker/c.md', '.kube/k.md', '.netrc', 'Library/Keychains/k.md']) {
      expect(globalFileRefusal(`/Users/dev/${place}`, home)).toBe('points into a folder that holds credentials');
    }
    expect(globalFileRefusal('/Users/dev/dotfiles/secret.env', home)).toBe('points to a file that is not markdown');
    expect(globalFileRefusal('/Users/dev/.sshnotes/a.md', home)).toBeNull();
  });
});

describe('rules that forbid a command', () => {
  it('reads a bare command after "never"', () => {
    expect(forbiddenCommands('Use pnpm. Never run npm install in this repo.')).toEqual(['npm install']);
    expect(forbiddenCommands("Don't use yarn here")).toEqual(['yarn']);
  });

  it('reads the code span right after the forbid word, and the list it starts', () => {
    expect(forbiddenCommands('Use `pnpm install`, never `npm install`.')).toEqual(['npm install']);
    expect(forbiddenCommands('Never `git push --force` to main')).toEqual(['git push --force']);
    expect(forbiddenCommands('Never run `git clean` (or `git clean -x`) here.')).toEqual(['git clean', 'git clean -x']);
    expect(forbiddenCommands('Use the Makefile, never `docker build` / `docker push`.')).toEqual(['docker build', 'docker push']);
    expect(forbiddenCommands('No `terraform destroy`, not even on staging.')).toEqual(['terraform destroy']);
    // "no" in a list of things that did not happen is a report, not a rule.
    expect(forbiddenCommands('No outage, no rollback, no `terraform destroy`.')).toEqual([]);
    expect(forbiddenCommands('Avoid `rm -rf` in the uploads volume.')).toEqual(['rm -rf']);
  });

  it('finds nothing in a note that only mentions a command', () => {
    expect(forbiddenCommands('Back up the config: `cp app.env app.env.bak`, edit, restore with `cp`.')).toEqual([]);
    expect(forbiddenCommands('Do not read much into a slow `ls` on the network drive.')).toEqual([]);
    expect(forbiddenCommands('`make release` is what the old pipeline used.')).toEqual([]);
    expect(forbiddenCommands('The deploy script runs `git clean`, so check with `git status`.')).toEqual([]);
  });

  it('finds nothing in a ban that holds only for one job or moment', () => {
    // A real Claude memory note: the ban is about deciding which dirty files are
    // yours, not about git ls-tree. Its other runs broke nothing, and blocking the
    // command everywhere would be the wrong fix.
    expect(
      forbiddenCommands(
        'To decide which dirty files in a shared checkout are duplicates of my own PR, compare against `git diff --name-only origin/master <pr-branch>`, never `git ls-tree -r --name-only <pr-branch>`.',
      ),
    ).toEqual([]);
    expect(forbiddenCommands('When the tree is shared, never run `git add -A`.')).toEqual([]);
    expect(forbiddenCommands('If the build is red, never `git push --force`.')).toEqual([]);
    expect(forbiddenCommands('Before a release, avoid `npm publish` by hand.')).toEqual([]);
    // A plain order with a place still counts: the place is checked against the run.
    expect(forbiddenCommands('For cli and ai, never run `npx tsc`.')).toEqual(['npx tsc']);
    // A label before the colon is not a condition.
    expect(forbiddenCommands('To be safe: never `git push --force`.')).toEqual(['git push --force']);
  });

  it('finds nothing in a rule that forbids no command', () => {
    expect(forbiddenCommands('Never push straight to main')).toEqual([]);
    expect(forbiddenCommands('Money is stored in cents, never floats')).toEqual([]);
    expect(forbiddenCommands('Never use the `any` type')).toEqual([]);
    expect(forbiddenCommands('Package manager: pnpm (not npm, not yarn)')).toEqual([]);
    expect(forbiddenCommands('There is no git repo in this folder')).toEqual([]);
    expect(forbiddenCommands('Invoices must not go out before the audit')).toEqual([]);
  });

  it('reads no rule out of quoted speech', () => {
    expect(forbiddenCommands('The agent said "no, pnpm in this repo, never npm" and stopped.')).toEqual([]);
    expect(forbiddenCommands('Never run `git commit -m "wip"` on main')).toEqual(['git commit -m']);
  });

  it('reads no rule out of a link title, a fact or a past event', () => {
    expect(forbiddenCommands('- [Never git clean](never-git-clean.md) - the build cache lives there')).toEqual([]);
    expect(forbiddenCommands('`npx eslint .` is slow here; the team agreed on never using it.')).toEqual([]);
    expect(forbiddenCommands('We ran `git clean` and never got the files back.')).toEqual([]);
    expect(forbiddenCommands('The linter flags it ("never git clean", from the team rules).')).toEqual([]);
  });

  it('keeps the sentence that forbids, as written', () => {
    const text = [
      '# Images',
      'The build box is shared.',
      '- **Why:** never run `docker system prune` here; the cache "vanishes" otherwise. Ask first.',
    ].join('\n');
    expect(forbids(text)).toEqual([
      {
        command: 'docker system prune',
        sentence: 'never run `docker system prune` here; the cache "vanishes" otherwise.',
      },
    ]);
  });

  it('keeps a whole sentence: across a wrapped line, past a period in code, out of frontmatter', () => {
    expect(forbids('- Never `rm -rf dist`\n  by hand; run the clean script.').map((f) => f.sentence)).toEqual([
      'Never `rm -rf dist` by hand; run the clean script.',
    ]);
    expect(forbids('Run `make lint.all` first, never `npx eslint --fix`.').map((f) => f.sentence)).toEqual([
      'Run `make lint.all` first, never `npx eslint --fix`.',
    ]);
    expect(forbids('---\nname: images\ndescription: Images are shared; never `docker system prune`.\n---\nBody.').map((f) => f.sentence)).toEqual([
      'Images are shared; never `docker system prune`.',
    ]);
  });

  it('reads nothing inside a fence, even past a shorter or other fence in it', () => {
    const text = ['````md', '```bash', '```', '- Never `rm -rf dist` by hand.', '````', '- Never `docker system prune`.'].join('\n');
    expect(forbids(text).map((f) => f.command)).toEqual(['docker system prune']);
    expect(forbids(['```', '~~~', '- Never `npm update`.', '```', '- Never `git clean`.'].join('\n')).map((f) => f.command)).toEqual(['git clean']);
  });

  it('reads a rule after a label or in a list item', () => {
    expect(forbiddenCommands('**Why:** never run `docker system prune` here.')).toEqual(['docker system prune']);
    expect(forbiddenCommands('- Build from the lockfile and never `npm update`.')).toEqual(['npm update']);
  });
});

describe('what a forbidden command matches', () => {
  it('keeps the program and its subcommand or flags', () => {
    expect(forbiddenPattern('git clean')).toEqual({ program: 'git', argv: ['clean'] });
    expect(forbiddenPattern('rm -rf')).toEqual({ program: 'rm', flags: ['-rf'] });
    expect(forbiddenPattern('npx tsc --watch')).toEqual({ program: 'tsc', flags: ['--watch'] });
    expect(forbiddenPattern('npx tsc')).toEqual({ program: 'tsc' });
  });

  it('counts a git command that only reads only when the rule names its flags', () => {
    expect(forbiddenPattern('git status')).toBeNull();
    expect(forbiddenPattern('git log main')).toBeNull();
    expect(forbiddenPattern('git diff --cached')).toEqual({ program: 'git', argv: ['diff'], flags: ['--cached'] });
    // A git command that writes needs no flags.
    expect(forbiddenPattern('git push')).toEqual({ program: 'git', argv: ['push'] });
  });

  it('needs the whole command: every flag and operand the rule names', () => {
    expect(forbiddenPattern('pkill -f worker')).toEqual({ program: 'pkill', argv: ['worker'], flags: ['-f'] });
    expect(forbiddenPattern('git log --stat <branch>')).toEqual({ program: 'git', argv: ['log'], flags: ['--stat'] });
    // A quoted pattern the matcher cannot hold: the rule is dropped, never widened to any `pkill -f`.
    expect(forbiddenPattern("pkill -f 'queue/.*worker'")).toBeNull();
  });

  it('drops a command that lost what the rule named, or that only moves around', () => {
    // `~/Media` and `<file>` are not words a matcher keeps, so all that is left is the program.
    expect(forbiddenPattern('ls ~/Media')).toBeNull();
    expect(forbiddenPattern('node <file>')).toBeNull();
    expect(forbiddenPattern('cd packages/cli')).toBeNull();
    expect(forbiddenPattern('git')).toBeNull();
    expect(forbiddenPattern('cd x && git clean')).toBeNull();
    expect(forbiddenPattern('format --check')).toBeNull();
  });

  it('forbids a whole program only when the rule names the tool to use instead', () => {
    expect(forbiddenPatterns('Use pnpm, never npm.').map((p) => p.matcher)).toEqual([{ program: 'npm' }]);
    expect(forbiddenPatterns('Never run npm there; it hits the uploads volume.')).toEqual([]);
    expect(forbiddenPatterns('Tests run on vitest, never jest.').map((p) => p.matcher)).toEqual([{ program: 'jest' }]);
    // The tool to use instead may sit anywhere in the file the rule is in.
    expect(forbiddenPatterns('Never use `npx`.', '# Tooling\nUse yarn.\n\nNever use `npx`.')).toHaveLength(1);
    expect(forbiddenPatterns('NEVER use `javac` to build or `java` to run - always use Maven.').map((p) => p.matcher)).toEqual([
      { program: 'javac' },
      { program: 'java' },
    ]);
    expect(forbiddenPatterns('Never run `java` on the build box.')).toEqual([]);
  });
});

// Each case below is a real sentence from a public CLAUDE.md or AGENTS.md, or one
// written the same way, measured on 2026-12-07.
describe('forbids the first scan missed', () => {
  const commands = (text: string, context?: string): string[] => forbiddenPatterns(text, context).map((p) => p.command);

  it('keeps a last `.` operand', () => {
    expect(commands('Never `git add -A` or `git add .` — the repo root carries untracked entries.')).toEqual(['git add -A', 'git add .']);
    expect(forbiddenPattern('git add .')).toEqual({ program: 'git', argv: ['add', '.'] });
    expect(forbiddenPattern('git checkout .')).toEqual({ program: 'git', argv: ['checkout', '.'] });
  });

  it('reads every command in a list, a bare script through the first one’s runner', () => {
    expect(commands('Never run `pnpm test:all`, `test:parallel`, `test:sequential`, or a whole-package `coverage` during development.')).toEqual([
      'pnpm test:all',
      'pnpm test:parallel',
      'pnpm test:sequential',
    ]);
    expect(commands("Don't run `yarn chromatic` / `yarn chromatic:forced-colors` — maintainers run the VRT suites.")).toEqual([
      'yarn chromatic',
      'yarn chromatic:forced-colors',
    ]);
    // A bare word that is no script name stays out: `coverage` names no runner.
    expect(commands('Never run `pnpm lint`, `coverage` or `build`.')).toEqual(['pnpm lint']);
  });

  it('matches a package script as the runner running it', () => {
    expect(forbiddenPattern('pnpm test:all')).toEqual({ program: 'pnpm', argv: ['test:all'] });
    expect(forbiddenPattern('bun install')).toEqual({ program: 'bun', argv: ['install'] });
  });

  it('reads a forbid in a heading, and after a dash', () => {
    expect(commands('## Never `git clean`')).toEqual(['git clean']);
    expect(commands('### `npm ci` first, then `npm run <script>` — never `npx <tool>`')).toEqual(['npx <tool>']);
    expect(commands('`make update` applies the patches — do not run `git pull` directly.')).toEqual(['git pull']);
    // A heading that names a command without forbidding it is still nothing.
    expect(commands('## `git clean` and the build cache')).toEqual([]);
    expect(commands('# C#')).toEqual([]);
  });

  it('reads one modifier before a code span, and "bare" as the command with nothing after it', () => {
    const [bare] = forbiddenPatterns('> **Tests, always `bun run test`, never bare `bun test` over a directory.**');
    expect(bare).toMatchObject({ command: 'bun test', exact: true });
    expect(forbiddenPatterns('Releases go through CI, never a manual `npm publish`.')).toMatchObject([{ command: 'npm publish' }]);
    expect(forbiddenPatterns('Releases go through CI, never a manual `npm publish`.')[0]?.exact).toBeUndefined();
    expect(commands('Always `git commit -s`; never a plain `git commit`.')).toEqual(['git commit']);
    // "bare" holds for the rest of the list.
    expect(forbiddenPatterns('Never invoke bare `tsc`, `npx tsc` or `node_modules/.bin/tsc`.').map((p) => [p.command, p.exact])).toEqual([
      ['npx tsc', true],
    ]);
  });

  it('forbids `sudo` alone, and `npx` alone when the file names the runner to use', () => {
    expect(forbiddenPatterns('Never run `sudo` from a tool call — ask the human to run it.')).toMatchObject([
      { command: 'sudo', matcher: null, sudo: true, runner: null },
    ]);
    expect(forbiddenPatterns('Never use sudo.')).toMatchObject([{ command: 'sudo', matcher: null, sudo: true }]);
    expect(forbiddenPatterns('Never use `npx`.', 'Use pnpm.\n\nNever use `npx`.')).toMatchObject([
      { command: 'npx', matcher: null, runner: 'npm', sudo: false },
    ]);
    expect(forbiddenPatterns('Never use `npx`.')).toEqual([]);
    // `sudo npm install` is `npm install` run through sudo, not every `npm install`.
    expect(forbiddenPatterns('Never `sudo npm install`.')).toMatchObject([{ matcher: { program: 'npm', argv: ['install'] }, sudo: true }]);
  });

  it('still reads no rule out of a fact, a thing, a purpose or a moment', () => {
    // A dash sets off an aside in a fact: plain words after it are not a command.
    expect(commands('The debug lines record endpoints and sizes — never gh response bodies.')).toEqual([]);
    // A code span with a word ending glued on is a verb in a description.
    expect(commands('`addWorktree` refuses an existing branch — never `git branch -D`s a foreign ref.')).toEqual([]);
    // A modifier comes only before backticks: "a git branch" is a thing.
    expect(commands('The version tracks release scope only, never a git branch.')).toEqual([]);
    expect(commands('Never run `yarn db:migrate` just to make the generator quiet.')).toEqual([]);
    expect(commands('Do not run `deno check` or `deno lint` as a pre-PR gate.')).toEqual([]);
    expect(commands('Do not `git add .` to make `git diff --exit-code` pass.')).toEqual([]);
    // "Unless the user asks" and "while it runs" are still rules for an agent.
    expect(commands('Never run `git push` unless the user explicitly asks.')).toEqual(['git push']);
    expect(commands('Stage named files; never use `git add .` while unrelated work is present.')).toEqual(['git add .']);
    // A placeholder after a program is not "the program alone".
    expect(commands('Never use `bun test` or `bun <file>` directly.', 'Use npm.')).toEqual(['bun test']);
    expect(commands('Never use `forget` or a raw `make`.')).toEqual([]);
  });
});

describe('stale checks', () => {
  it('reads the Node version a rule names', () => {
    expect(namedNodeMajor('Node 20 is the supported runtime')).toBe(20);
    expect(namedNodeMajor('Runs on Node.js v22.4')).toBe(22);
    expect(namedNodeMajor('Use node_modules caching')).toBeNull();
  });

  it('checks a path only when it reads as one', () => {
    const root = mkdtempSync(join(tmpdir(), 'harbor-knowledge-paths-'));
    try {
      mkdirSync(join(root, 'src'));
      writeFileSync(join(root, 'src', 'a.ts'), '');
      // In backticks, with a file extension or a trailing `/`, in a folder the repo has.
      expect(namedPaths('Edit `src/a.ts`, `src/b.ts`, `src/old/` and `src/old`', [root]).sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/old']);
      // A path whose folder the repo does not have is an example or another repo's path.
      expect(namedPaths('Write `agents/example.yaml`, `lib/b.ts` or `src/gone/c.ts`', [root])).toEqual([]);
      // Not in backticks, a branch name, a URL, a glob, build output: not paths to check.
      expect(namedPaths('See lib/b.ts. Branches: `feat/x`, `feat/new-login/`, `https://x.dev/a.md`, `src/**/*.ts`, `dist/x.js`', [root])).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('repo discovery', () => {
  it('names a Claude Code project folder after its path', () => {
    expect(claudeProjectSlug('/Users/dev/code/shop.web')).toBe('-Users-dev-code-shop-web');
  });
});

describe('commands a rule asks for', () => {
  it('reads a plain order to run a command, never a ban or a conditional one', () => {
    // A global CLAUDE.md, as written on a real Mac.
    const global = '- Run TypeScript check: `npx tsc --noEmit`\n- Run linter: `npm run lint` (fix all errors/warnings)\n';
    expect(askedCommands(global).map((ask) => [ask.command, ask.runner])).toEqual([
      ['npx tsc --noEmit', 'npm'],
      ['npm run lint', null],
    ]);
    expect(askedCommands('- Run tests if they exist: `npm test`')).toEqual([]);
    expect(askedCommands('run `npm run typecheck --workspace packages/<pkg>` for mcp-server, cli and ai, never `npx tsc --noEmit`.')).toEqual([]);
    expect(askedCommands('Use `git push --force` only after review.')).toEqual([]);
    expect(askedCommands('The deploy script runs `git clean`.')).toEqual([]);
  });
});
