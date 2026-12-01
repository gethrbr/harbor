import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error - a plain `.mjs` with no types, imported on purpose: the point
// is to exercise the FILE the hook actually loads, not a re-typed copy of it.
import { resolve } from '../../hooks/_resolve-command.mjs';

type Call = { program: string; rawProgram: string; argv: string[]; via: string };

let root: string;

/** `[{program, argv}]` as `"program arg arg"` strings - what a matcher compares. */
const flat = (cmd: string, cwd = root): string[] =>
  (resolve(cmd, cwd) as Call[]).map((c) => [c.program, ...c.argv].join(' '));

function pkg(dir: string, body: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify(body, null, 2));
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harbor-resolve-'));
  // Deliberately this repo's shape: `workspaces` as CONCRETE paths, not globs.
  pkg(root, {
    name: 'acme-monorepo',
    workspaces: ['packages/backend', 'packages/kg-harness'],
    scripts: {
      'dev:s3:reset': 'npm run dev:reset',
      'dev:reset': 'docker compose -f docker-compose.dev.yml down -v',
    },
  });
  pkg(join(root, 'packages', 'backend'), {
    name: '@acme/backend',
    scripts: {
      'prisma:migrate': 'prisma migrate dev',
      'prisma:status': 'prisma migrate status',
    },
  });
  pkg(join(root, 'packages', 'kg-harness'), {
    name: '@acme/kg-harness',
    scripts: { reset: 'tsx src/cli/reset.ts' },
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('the table, reproduced', () => {
  it('follows a two-hop npm alias to the command that deletes volumes', () => {
    expect(flat('npm run dev:s3:reset')).toEqual([
      'npm run dev:s3:reset',
      'npm run dev:reset',
      'docker compose -f docker-compose.dev.yml down -v',
    ]);
  });

  it('tracks cd across segments', () => {
    expect(flat('cd packages/backend && npm run prisma:migrate')).toEqual([
      'cd packages/backend',
      'npm run prisma:migrate',
      'prisma migrate dev',
    ]);
  });

  it('resolves prisma:status to status, which no reset matcher can match', () => {
    expect(flat('cd packages/backend && npm run prisma:status')).toContain(
      'prisma migrate status'
    );
    expect(flat('cd packages/backend && npm run prisma:status')).not.toContain(
      'prisma migrate reset'
    );
  });

  it('strips a whole stack of prefixes at once', () => {
    expect(flat('sudo env FOO=1 npx --yes prisma migrate reset --force')).toEqual([
      'prisma migrate reset --force',
    ]);
  });

  it('resolves a workspace script through a concrete workspaces path', () => {
    expect(flat('cd packages/kg-harness && npm run reset')).toContain(
      'tsx src/cli/reset.ts'
    );
  });
});

describe('the four ways it failed on first contact', () => {
  it('does not split inside a quoted string', () => {
    const calls = flat('echo "a && b" && npm run dev:reset');
    expect(calls).toEqual([
      'echo a && b',
      'npm run dev:reset',
      'docker compose -f docker-compose.dev.yml down -v',
    ]);
  });

  it('recurses into bash -c instead of stopping at bash', () => {
    expect(flat('bash -c "npm run dev:reset"')).toEqual([
      'npm run dev:reset',
      'docker compose -f docker-compose.dev.yml down -v',
    ]);
  });

  it('reads --prefix as a directory, not as the script name', () => {
    expect(flat('npm --prefix packages/backend run prisma:migrate')).toEqual([
      'npm --prefix packages/backend run prisma:migrate',
      'prisma migrate dev',
    ]);
  });

  it.each([
    ['yarn workspace @acme/backend run prisma:migrate'],
    ['pnpm --filter @acme/backend prisma:migrate'],
  ])('resolves a package named on the command line: %s', (cmd) => {
    expect(flat(cmd)).toEqual([cmd, 'prisma migrate dev']);
  });

  it('handles a workspaces field written as a glob too', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'acme-monorepo', workspaces: ['packages/*'], scripts: {} })
    );
    expect(flat('yarn workspace @acme/kg-harness run reset')).toEqual([
      'yarn workspace @acme/kg-harness run reset',
      'tsx src/cli/reset.ts',
    ]);
  });
});

describe('a package script call is the call as typed AND the script with its arguments', () => {
  let app: string;

  beforeEach(() => {
    app = join(root, 'apps', 'payments');
    pkg(app, {
      name: 'payments-api',
      scripts: {
        migrate: 'node scripts/migrate.ts',
        'db:sync': 'prisma generate && prisma migrate deploy',
      },
    });
  });

  it.each([
    ['npm run migrate -- --env prod', 'npm run migrate -- --env prod'],
    ['npm run migrate --env prod', 'npm run migrate --env prod'],
    // `run-script` is npm's alias for `run`, so one matcher covers both spellings.
    ['npm run-script migrate -- --env prod', 'npm run migrate -- --env prod'],
    ['yarn migrate --env prod', 'yarn migrate --env prod'],
    ['yarn run migrate --env prod', 'yarn run migrate --env prod'],
    ['pnpm migrate --env prod', 'pnpm migrate --env prod'],
    ['pnpm run migrate -- --env prod', 'pnpm run migrate -- --env prod'],
  ])('%s keeps the call and forwards its arguments to the script', (cmd, typed) => {
    expect(flat(cmd, app)).toEqual([typed, 'node scripts/migrate.ts --env prod']);
  });

  it('appends the arguments to the last command of the script, the way npm does', () => {
    expect(flat('npm run db:sync -- --skip-seed', app)).toEqual([
      'npm run db:sync -- --skip-seed',
      'prisma generate',
      'prisma migrate deploy --skip-seed',
    ]);
  });

  it('forwards an argument with a space in it as the one argument it was', () => {
    const calls = resolve('npm run migrate -- --name "add discount"', app) as Call[];
    expect(calls.at(-1)!.argv).toEqual(['scripts/migrate.ts', '--name', 'add discount']);
  });

  it('never reads a forwarded argument as a command of its own', () => {
    expect(flat("npm run migrate -- 'x && rm -rf /'", app)).not.toContain('rm -rf /');
    expect(flat("npm run migrate -- '$(rm -rf /)'", app)).not.toContain('rm -rf /');
    expect(flat('npm run migrate -- "$(cat ids)"', app).filter((c) => c === 'cat ids')).toHaveLength(1);
  });

  it('reports the call as typed with the program it was typed with', () => {
    const [call] = resolve('npm run migrate -- --env prod', app) as Call[];
    expect(call).toEqual({
      program: 'npm',
      rawProgram: 'npm',
      argv: ['run', 'migrate', '--', '--env', 'prod'],
      via: 'direct',
    });
  });

  it('resolves a second call to the same script in full', () => {
    expect(flat('npm run migrate -- --env staging && npm run migrate -- --env prod', app)).toEqual([
      'npm run migrate -- --env staging',
      'node scripts/migrate.ts --env staging',
      'npm run migrate -- --env prod',
      'node scripts/migrate.ts --env prod',
    ]);
  });

  it('resolves one script reached twice from inside another in full both times', () => {
    pkg(app, {
      name: 'payments-api',
      scripts: {
        migrate: 'node scripts/migrate.ts',
        'migrate:all': 'npm run migrate -- --env staging && npm run migrate -- --env prod',
      },
    });
    expect(flat('npm run migrate:all', app)).toEqual([
      'npm run migrate:all',
      'npm run migrate -- --env staging',
      'node scripts/migrate.ts --env staging',
      'npm run migrate -- --env prod',
      'node scripts/migrate.ts --env prod',
    ]);
  });

  it('opens a later call after a script that reaches one script from many places', () => {
    const scripts: Record<string, string> = {
      gen: 'npm run g1 && npm run g2 && npm run g3',
      g1: 'node g1.js',
      g2: 'node g2.js',
      g3: 'node g3.js',
      clean: 'node clean.js',
      compile: 'npm run gen && tsc',
      copy: 'npm run gen && node copy.js',
      'db:reset': 'prisma migrate reset --force',
    };
    for (let i = 1; i <= 5; i += 1) {
      scripts[`build:${i}`] = 'npm run clean && npm run compile && npm run copy && npm run gen';
    }
    scripts.ci = [1, 2, 3, 4, 5].map((i) => `npm run build:${i}`).join(' && ');
    pkg(app, { name: 'payments-api', scripts });
    const lines = flat('npm run ci && npm run db:reset', app);
    expect(lines).toContain('prisma migrate reset --force');
    // Every run still counts: `gen` runs three times in each of the five builds.
    expect(lines.filter((l) => l === 'node g1.js')).toHaveLength(15);
  });

  it.each([
    ['typed after it', 'npm run ci && npm run db:reset'],
    ['inside a shell after it', 'npm run ci && bash -c "npm run db:reset"'],
  ])('opens a script two hops down after the reads are spent, %s', (_label, line) => {
    const scripts: Record<string, string> = {
      gen: 'node gen.js',
      'db:reset': 'npm run prisma:reset',
      'prisma:reset': 'prisma migrate reset --force',
    };
    scripts.ci = Array.from({ length: 70 }, (_, k) => `npm run gen -- --part ${k}`).join(' && ');
    pkg(app, { name: 'payments-api', scripts });
    expect(flat(line, app)).toContain('prisma migrate reset --force');
  });

  it.each([
    ['bash -c', `npm run ci && bash -c 'npm run migrate -- --env prod'`],
    ['eval', 'npm run ci && eval npm run migrate -- --env prod'],
    ['$(...)', 'npm run ci && echo "$(npm run migrate -- --env prod)"'],
  ])('opens a script typed inside %s after the reads are spent', (_label, line) => {
    const scripts: Record<string, string> = {
      gen: 'node gen.js',
      migrate: 'node scripts/migrate.js',
    };
    scripts.ci = [
      ...Array.from({ length: 70 }, (_, k) => `npm run gen -- --part ${k}`),
      'npm run migrate',
    ].join(' && ');
    pkg(app, { name: 'payments-api', scripts });
    expect(flat(line, app)).toContain('node scripts/migrate.js --env prod');
  });

  /**
   * With the loop guard per path, scripts that each call the next `width` times fan out as
   * width^depth: about a million calls at 10. The read and repeat budgets bound what the
   * hook does; the call as typed still reports.
   */
  it.each([3, 10])('does a bounded amount of work on a fan-out %i wide', (width) => {
    const scripts: Record<string, string> = { s6: 'node leaf.js' };
    for (let level = 5; level >= 0; level -= 1) {
      scripts[`s${level}`] = Array.from({ length: width }, () => `npm run s${level + 1}`).join(' && ');
    }
    pkg(app, { name: 'payments-api', scripts });
    const calls = resolve('npm run s0', app) as Call[];
    expect(calls[0]).toMatchObject({ program: 'npm', argv: ['run', 's0'], via: 'direct' });
    expect(calls.length).toBeLessThan(64 * width + 512);
  });

  /** Every as-typed entry gets the one spelling, not only the one with a body after it. */
  it.each([
    ['a call that closes a loop', { loop: 'npm run-script loop' }, 'npm run-script loop', ['npm run loop', 'npm run loop']],
    ['a name that is not a script', {}, 'npm run-script nope -- --env prod', ['npm run nope -- --env prod']],
  ])('reads run-script as run on %s too', (_label, scripts, cmd, expected) => {
    pkg(app, { name: 'payments-api', scripts });
    expect(flat(cmd, app)).toEqual(expected);
  });
});

describe('shell grammar is not a program, and a redirection is not an argument', () => {
  it.each([
    ['a for loop hides rm -rf behind `do`', 'for f in a b c; do rm -rf $f; done', 'rm -rf $f'],
    ['a conditional hides checkout behind `then`', 'if [ -f x ]; then git checkout -- src/; fi', 'git checkout -- src/'],
    ['a while loop hides force-push behind `do`', 'while read l; do git push --force; done', 'git push --force'],
    ['an else branch', 'if a; then b; else rm -rf /tmp/x; fi', 'rm -rf /tmp/x'],
    ['a brace group', '{ rm -rf build; }', 'rm -rf build'],
    ['a command after a lone `&` is a program of its own', 'sleep 1 & rm -rf /tmp/x', 'rm -rf /tmp/x'],
    ['the lines after a `<<` inside `(( ))` run', '(( 1<<EOF ))\nrm -rf /tmp/x\nEOF', 'rm -rf /tmp/x'],
    ['a `<<` in quotes opens no heredoc', 'git commit -m "a << b"\nrm -rf /tmp/x', 'rm -rf /tmp/x'],
    ['a `<<` in a comment opens no heredoc', 'echo hi # <<EOF\nrm -rf /tmp/x', 'rm -rf /tmp/x'],
    ['a body ends where its continued end line joins', 'cat <<EOF\nb\nEOF\\\n\nrm -rf /tmp/x\nEOF', 'rm -rf /tmp/x'],
  ])('%s', (_label, cmd, expected) => {
    expect(flat(cmd)).toContain(expected);
  });

  it('never reports a grammar terminator as a program', () => {
    const programs = (resolve('for f in a b c; do echo $f; done', root) as Call[]).map((c) => c.program);
    expect(programs).not.toContain('done');
    expect(programs).not.toContain('for');
    expect(programs).not.toContain('do');
  });

  /**
   * Redirections split the generator's aggregation (`tsc 2>&1` grouping apart from `tsc`) and
   * inflate `minPositional`, which is the predicate separating `git checkout -- a`
   * from `git checkout -b feat/x`.
   */
  it.each([
    ['fd duplication', 'vitest run 2>&1', ['vitest run']],
    ['a bare operator takes its target with it', 'npm publish > /tmp/out.log 2>&1', ['npm publish']],
    ['an attached target', 'git status 2>/dev/null', ['git status']],
    ['append', 'echo hi >> /tmp/log', ['echo hi']],
    ['backgrounding is not an argument', 'node server.js &', ['node server.js']],
    ['a redirect of both streams is not a new command', 'npm test &> /tmp/log', ['npm test']],
  ])('strips %s', (_label, cmd, expected) => {
    expect(flat(cmd)).toEqual(expected);
  });

  it('leaves a real path list intact while dropping a redirection target', () => {
    expect(flat('git checkout -- src/a src/b')).toEqual(['git checkout -- src/a src/b']);
    expect(flat('git checkout -- 2>/dev/null')).toEqual(['git checkout --']);
  });
});

describe('the contract the hook depends on', () => {
  it.each([
    ['unterminated quote', 'npm run "dev:reset'],
    ['empty', ''],
    ['nothing but separators', '&& ;; ||'],
    ['a comment', '# npm run dev:reset'],
    ['an unreadable cwd', 'npm run dev:reset'],
  ])('returns a list and never throws: %s', (_label, cmd) => {
    expect(() => resolve(cmd, join(root, 'no', 'such', 'dir'))).not.toThrow();
    expect(Array.isArray(resolve(cmd, join(root, 'no', 'such', 'dir')))).toBe(true);
  });

  it('returns a list for non-string input rather than exploding', () => {
    expect(resolve(undefined as unknown as string, root)).toEqual([]);
    expect(resolve(null as unknown as string, root)).toEqual([]);
  });

  /** A script that calls itself must terminate, not recurse to the stack limit. */
  it('survives a self-referential script', () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'acme-monorepo', scripts: { loop: 'npm run loop' } })
    );
    expect(() => resolve('npm run loop', root)).not.toThrow();
  });

  /**
   * The loop guard tracks the hops that led HERE, so it still stops a call back into a
   * script already on the path, however far back, and stops it at that call.
   */
  it.each([
    ['a script that calls itself', { loop: 'npm run loop' }, 'npm run loop', ['npm run loop', 'npm run loop']],
    ['an a -> b -> a chain', { a: 'npm run b', b: 'npm run a' }, 'npm run a', ['npm run a', 'npm run b', 'npm run a']],
  ])('stops %s at the call that closes the loop', (_label, scripts, cmd, expected) => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'acme-monorepo', scripts }));
    const calls = resolve(cmd, root) as Call[];
    expect(calls.map((c) => [c.program, ...c.argv].join(' '))).toEqual(expected);
    expect(calls.at(-1)!.via).toMatch(/^cycle <- /);
  });

  /** `argv` excludes the program, which is the shape the matcher compares. */
  it('reports program and argv separately', () => {
    const [call] = resolve('npx --yes prisma migrate reset --force', root) as Call[];
    expect(call!.program).toBe('prisma');
    expect(call!.argv).toEqual(['migrate', 'reset', '--force']);
  });

  /** The hop trail is what the replay prints when a human asks "why did that fire". */
  it('carries the hop trail that produced the entry', () => {
    const call = (resolve('npm run dev:s3:reset', root) as Call[]).at(-1);
    expect(call!.via).toContain('dev:reset');
    expect(call!.via).toContain('dev:s3:reset');
    expect(call!.via).not.toContain(process.cwd());
  });
});

describe('an assignment whose value is a command substitution is a command', () => {
  it.each([
    ['a bare substitution', 'v=$(aws ssm get-parameter --name /x)', 'aws'],
    ['a quoted one, which arrives as a single token', 'v="$(git rev-parse HEAD)"', 'git'],
    ['one whose command is piped', 'P=$(grep -E "^DATABASE_URL" .env | head -1)', 'grep'],
  ])('recovers the program from %s', (_label, command, program) => {
    expect(resolve(command, '/tmp')[0]?.program).toBe(program);
  });

  /** A plain assignment is still a prefix, and an empty substitution is not a program. */
  it.each([
    ['a plain assignment prefix', 'FOO=bar npm test', ['npm']],
    ['an empty substitution', 'x=$()', []],
  ])('leaves %s alone', (_label, command, programs) => {
    expect(resolve(command, '/tmp').map((call: { program: string }) => call.program)).toEqual(programs);
  });

  it('resolves the substitution as the command it is, exactly once', () => {
    expect(resolve('A=1 B=$(git status --short) true', '/tmp')).toEqual([
      { program: 'true', rawProgram: 'true', argv: [], via: 'direct' },
      { program: 'git', rawProgram: 'git', argv: ['status', '--short'], via: 'substitution' },
    ]);
  });
});

describe('the program token is reduced to a basename', () => {
  it.each([
    ['an absolute path', '/usr/bin/grep -c x f', '/usr/bin/grep'],
    ['a relative path', './grep -c x f', './grep'],
    ['a repo-local binary', './node_modules/.bin/prisma migrate reset', './node_modules/.bin/prisma'],
    ['a homedir-spelled one', '~/.local/bin/terraform apply', '~/.local/bin/terraform'],
  ])('resolves %s to the program it runs', (_label, command, raw) => {
    const [call] = resolve(command, '/tmp') as Call[];
    expect(call?.program).toBe(raw.slice(raw.lastIndexOf('/') + 1));
    expect(call?.rawProgram).toBe(raw);
  });

  it('leaves an unslashed token exactly as it was', () => {
    expect(resolve('git reset --hard', '/tmp')).toEqual([
      { program: 'git', rawProgram: 'git', argv: ['reset', '--hard'], via: 'direct' },
    ]);
  });

  it('descends into a shell spelled with its directory', () => {
    expect(resolve('/bin/bash -c "rm -rf /tmp/x"', '/tmp')).toEqual([
      { program: 'rm', rawProgram: 'rm', argv: ['-rf', '/tmp/x'], via: 'bash -c' },
    ]);
  });

  /** A token ending in `/` has no name after the slash, and '' would match everything. */
  it('leaves a trailing-slash token alone rather than reducing it to nothing', () => {
    expect((resolve('foo/ bar', '/tmp') as Call[])[0]?.program).toBe('foo/');
  });
});

describe('command substitution is resolved as the command it is', () => {
  const programs = (cmd: string): string[] => (resolve(cmd, '/tmp') as Call[]).map((c) => c.program);

  it.each([
    ['inside double quotes, which the shell expands', 'echo "n: $(rm -rf /tmp/x)"'],
    ['unquoted', 'echo $(rm -rf /tmp/x)'],
    ['in backticks', 'echo `rm -rf /tmp/x`'],
  ])('enters a substitution %s', (_label, command) => {
    expect(programs(command)).toContain('rm');
  });

  it('does NOT enter one inside single quotes, which the shell does not expand', () => {
    expect(resolve("echo '$(rm -rf /tmp/x)'", '/tmp')).toEqual([
      { program: 'echo', rawProgram: 'echo', argv: ['$(rm -rf /tmp/x)'], via: 'direct' },
    ]);
  });

  it('counts a command that genuinely runs twice, twice', () => {
    expect(programs('rm -rf /tmp/x && echo $(rm -rf /tmp/x)')).toEqual(['rm', 'echo', 'rm']);
  });

  it('finds both programs when substitutions nest', () => {
    expect(programs('echo $(echo $(rm -rf /tmp/x))')).toEqual(['echo', 'echo', 'rm']);
  });

  it.each([
    ['arithmetic expansion', 'echo $((1+1))', ['echo']],
    ['an arithmetic command', 'x=0; ((x < 10)) && echo hi', ['echo']],
  ])('does not read %s as a command', (_label, command, expected) => {
    expect(programs(command)).toEqual(expected);
  });

  /** A substitution that never closes is read as nothing, rather than guessed at. */
  it('reads an unterminated substitution as nothing', () => {
    expect(programs('echo $(rm -rf /tmp/x')).toEqual(['echo']);
  });

  it('leaves the outer command intact rather than rewriting its argv', () => {
    const [outer] = resolve('git checkout -- $(cat f)', '/tmp') as Call[];
    expect(outer?.program).toBe('git');
    expect(outer?.argv).toEqual(['checkout', '--', '$(cat', 'f)']);
  });
});

describe('grouping parens are grammar, not a program', () => {
  const programs = (cmd: string): string[] => (resolve(cmd, '/tmp') as Call[]).map((c) => c.program);

  it.each([
    ['spaced', '( rm -rf /tmp/x )'],
    ['glued to the first word', '(rm -rf /tmp/x)'],
    ['wrapping a cd hop, the commonest shape', '(cd /tmp && rm -rf y)'],
  ])('sees the command inside a subshell %s', (_label, command) => {
    expect(programs(command)).toContain('rm');
  });

  it('resolves both sides of a process substitution', () => {
    expect(programs('diff <(git show a) <(git show b)')).toEqual(['diff', 'git', 'git']);
  });

  it('does not split a function definition and expose its body', () => {
    expect(resolve('run() { rm -rf /tmp/x; }', '/tmp')).toEqual([
      { program: 'run()', rawProgram: 'run()', argv: ['{', 'rm', '-rf', '/tmp/x'], via: 'direct' },
    ]);
  });

  /** A paren inside quotes is text, and `echo "(x)"` runs one program. */
  it('leaves a quoted paren alone', () => {
    expect(programs('echo "(rm -rf /tmp/x)"')).toEqual(['echo']);
  });
});


describe('#98: the bin a package runner runs, not the package it installs', () => {
  it.each([
    ['npx -p harborloop harbor logout'],
    ['npx --package harborloop harbor logout'],
    ['npx -y -p harborloop@0.6.12 harbor logout'],
    ['npm exec -p harborloop -- harbor logout'],
    ['npm exec --package harborloop -- harbor logout'],
    ['pnpm --package harborloop dlx harbor logout'],
    ['pnpm dlx --package harborloop harbor logout'],
    ['yarn dlx -p harborloop harbor logout'],
    ['bunx -p harborloop harbor logout'],
    // npx's other options that take a value (`npx-cli.js`), whose value is not the bin either.
    ['npx --cache /tmp/npx-cache harbor logout'],
    ['npx --userconfig ./npmrc -y harbor logout'],
  ])('resolves `%s` to the bin it names', (command) => {
    expect(flat(command)).toContain('harbor logout');
  });

  /** `npx -c` runs a command line, as `bash -c` does. */
  it('resolves the command line `npx -c` runs', () => {
    expect(flat('npx -p prisma -c "prisma migrate reset --force"')).toContain('prisma migrate reset --force');
  });

  it('leaves the ordinary use alone', () => {
    expect(flat('npx -p typescript tsc --noEmit')).toEqual(['tsc --noEmit']);
    expect(flat('npx --yes prisma migrate status')).toEqual(['prisma migrate status']);
  });
});

/**
 * Three spellings from real agent commands that resolved to
 * no program at all, found while reading which commands spend pay-per-use model budget.
 */
describe('env flags, caffeinate and a line continuation are not programs', () => {
  it('skips env flags and the names they take', () => {
    expect(flat('env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY claude -p hi')).toEqual(['claude -p hi']);
    expect(flat('env -i PATH=/bin HOME=/h npx tsx scripts/a.ts')).toEqual(['tsx scripts/a.ts']);
  });

  it('runs the command caffeinate wraps', () => {
    expect(flat('caffeinate -i -s zsh batch.sh rf-haiku 40')).toEqual(['zsh batch.sh rf-haiku 40']);
    expect(flat('caffeinate -t 60 node bench.mjs')).toEqual(['node bench.mjs']);
  });

  it('reads a backslash-newline as a space, not as an argument', () => {
    expect(flat('cd /tmp && env HOME=/h C=d \\\n  claude -p x')).toEqual(['cd /tmp', 'claude -p x']);
  });
});
