// The programs a shell command line runs (`resolve` in `hooks/_resolve-command.mjs`), imported
// from the source: package scripts followed through npm, pnpm and yarn and their workspace
// flags, the wrappers stripped in front of a program, the shells and launchers that hide a
// line in an argument, and the heredocs, comments and substitutions that decide which text
// is a command at all.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

interface Call {
  program: string;
  rawProgram: string;
  argv: string[];
  via: string;
}

interface ResolveModule {
  resolve(command: string, cwd: string): Call[];
  insideArithmetic(before: string): boolean;
  basename(token: unknown, windows?: boolean): unknown;
}

// `src/guardrail-rules.ts` imports this file untyped, so it carries no `.d.mts`; the
// module is typed here by the functions this test calls.
const HOOK = new URL('../hooks/_resolve-command.mjs', import.meta.url).href;
const { resolve, insideArithmetic, basename } = (await import(HOOK)) as ResolveModule;

let root = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'harbor-resolve-'));
  mkdirSync(join(root, 'packages', 'api'), { recursive: true });
  mkdirSync(join(root, 'apps', 'web'), { recursive: true });
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'root',
      workspaces: ['packages/*', 'apps/web'],
      scripts: {
        reset: 'docker compose down -v',
        loop: 'npm run loop',
        a: 'npm run b',
        b: 'git push',
        both: 'npm run reset && npm run reset',
        args: 'node x.js',
      },
    }),
  );
  writeFileSync(join(root, 'packages', 'api', 'package.json'), JSON.stringify({ name: '@acme/api', scripts: { migrate: 'prisma migrate deploy' } }));
  writeFileSync(join(root, 'apps', 'web', 'package.json'), JSON.stringify({ name: 'web', scripts: { deploy: 'vercel --prod' } }));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Each call as `program argv [via]`, with the scratch folder written `R`. */
const calls = (command: string): string[] =>
  resolve(command, root).map((call) => `${call.program} ${call.argv.join(' ')} [${call.via.split(root).join('R')}]`.replace('  [', ' ['));
const programs = (command: string): string[] => resolve(command, root).map((call) => `${call.program} ${call.argv.join(' ')}`.trim());

describe('package scripts', () => {
  it('reads a script as typed and as the body it runs', () => {
    expect(calls('npm run reset')).toEqual(['npm run reset [direct]', 'docker compose down -v [npm run reset (R/package.json)]']);
    expect(calls('yarn reset')).toEqual(['yarn reset [direct]', 'docker compose down -v [yarn run reset (R/package.json)]']);
  });

  it('reads run-script as run, so one rule covers both spellings', () => {
    expect(calls('npm run-script reset')[0]).toBe('npm run reset [direct]');
  });

  it.each([
    ['pnpm --filter @acme/api migrate', 'prisma migrate deploy'],
    ['npm -w @acme/api run migrate', 'prisma migrate deploy'],
    ['npm --prefix packages/api run migrate', 'prisma migrate deploy'],
    ['yarn workspace web deploy', 'vercel --prod'],
    ['pnpm -C apps/web run deploy', 'vercel --prod'],
  ])('follows %s into its workspace', (command, body) => {
    expect(programs(command)).toContain(body);
  });

  it('follows a script that calls another, and stops at a cycle', () => {
    expect(programs('npm run a')).toEqual(['npm run a', 'npm run b', 'git push']);
    expect(calls('npm run loop')[1]).toBe('npm run loop [cycle <- npm run loop (R/package.json)]');
  });

  it('reads a script called twice in a row both times, not as a cycle', () => {
    expect(programs('npm run both').filter((call) => call === 'docker compose down -v')).toHaveLength(2);
  });

  it('passes the arguments after -- on to the body, quoted as one word each', () => {
    expect(programs('npm run args -- --x "a b"')).toContain('node x.js --x a b');
  });

  it('reads a name that is not a script as a binary, except for npm', () => {
    expect(calls('npm run nope')).toEqual(['npm run nope [unresolved-script]']);
    expect(programs('pnpm prisma migrate reset')).toContain('prisma migrate reset');
    expect(programs('npm publish')).toEqual(['npm publish']);
  });

  it('runs the line npm exec hands over with -c or --call', () => {
    expect(calls('npm exec -c "git push"')).toContain('git push [npm exec -c]');
    expect(calls('npm exec --call="rm -rf x"')).toContain('rm -rf x [npm exec -c]');
  });

  it('skips the package a dlx installs to find the bin it runs', () => {
    expect(calls('pnpm dlx --package foo bar')).toContain('bar [pnpm dlx]');
  });
});

describe('wrappers in front of a program', () => {
  it.each([
    ['env -u HOME -C /tmp git push', 'git push'],
    ['env A=1 -- git push', 'git push'],
    ['caffeinate -i -t 5 node bench.mjs', 'node bench.mjs'],
    ['sudo -u deploy git push', 'git push'],
    ['sudo -- rm x', 'rm x'],
    ['timeout -s KILL 5s git push', 'git push'],
    ['nohup nice git push', 'git push'],
    ['npx -y prisma@5 migrate reset', 'prisma migrate reset'],
    ['npx -p harborloop harbor logout', 'harbor logout'],
    ['npx @scope/pkg@1 run', 'pkg run'],
    ['docker-compose down -v', 'docker compose down -v'],
  ])('%s runs %s', (command, expected) => {
    expect(programs(command)).toEqual([expected]);
  });

  it('keeps a wrapper that wraps nothing as the program', () => {
    expect(programs('caffeinate -i')).toEqual(['caffeinate -i']);
    expect(programs('timeout git push')).toEqual(['timeout git push']);
  });

  it('reads an assignment from a substitution as the command it runs', () => {
    expect(calls('v=$(aws ssm get-parameter --name x) git push')).toEqual([
      'git push [direct]',
      'aws ssm get-parameter --name x [substitution]',
    ]);
  });

  it("runs npx's -c and --call line through a shell, and not bunx's", () => {
    expect(calls('npx -c "git push"')).toEqual(['git push [sh -c]']);
    expect(calls('npx --call=ls')).toEqual(['ls [sh -c]']);
    expect(programs('bunx -c x')).toEqual(['x']);
  });
});

describe('lines hidden in an argument', () => {
  it('reads eval and bash -c, and a -c inside a flag cluster', () => {
    expect(calls('eval "git push --force"')).toEqual(['git push --force [eval]']);
    expect(calls('bash -lc "git push"')).toEqual(['git push [bash -c]']);
    expect(programs('/bin/bash --color x')).toEqual(['bash --color x']);
  });

  it('keeps xargs and adds the program it feeds', () => {
    expect(calls('xargs -n 1 -I{} git checkout {}')).toEqual(['xargs -n 1 -I{} git checkout {} [direct]', 'git checkout {} [xargs]']);
    expect(calls('xargs -- rm')).toContain('rm [xargs]');
  });
});

describe('which text is a command', () => {
  it('skips shell grammar and splits a group', () => {
    expect(programs('for f in a b; do rm -rf $f; done')).toEqual(['rm -rf $f']);
    expect(programs('if true; then git push; fi')).toEqual(['true', 'git push']);
    expect(programs('( cd x && rm -rf y )')).toEqual(['cd x', 'rm -rf y']);
  });

  it('enters a substitution in double quotes or backticks, never in single quotes or arithmetic', () => {
    expect(calls('echo "$(git push)"')).toContain('git push [substitution]');
    expect(calls('echo `git push`')).toContain('git push [substitution]');
    expect(programs("echo '$(git push)'")).toEqual(['echo $(git push)']);
    expect(programs('echo $(( 1 + 2 ))')).toEqual(['echo $(( 1 + 2 ))']);
    expect(programs('echo $(git push')).toEqual(['echo $(git push']);
  });

  it('reads the line after a comment', () => {
    expect(programs('git push # rm -rf /\nls')).toEqual(['git push', 'ls']);
  });

  it.each([
    "cat <<EOF\nrm -rf /\nEOF\nls",
    "cat <<-'EOF'\n\trm -rf /\n\tEOF\nls",
    // A body line ending in a backslash joins the next: `line\` then `EOF` is not the end.
    'cat <<EOF\nline\\\nEOF\nEOF\nls',
  ])('drops a heredoc body: %j', (command) => {
    expect(programs(command)).toEqual(['cat', 'ls']);
  });

  it.each([
    ['inside quotes', 'echo "a << b"; ls', ['echo a << b', 'ls']],
    ['inside ${...}', 'echo ${x:0:1<<EOF}\nls', ['echo ${x:0:1<<EOF}', 'ls']],
    ['inside $[...]', 'echo $[1<<EOF]\nls', ['echo $[1<<EOF]', 'ls']],
    ['inside (( ))', '(( x = 1<<EOF ))\nrm -rf y', ['rm -rf y']],
    ["inside $'...'", "printf $'<<EOF'\nls", ['printf $<<EOF', 'ls']],
  ])('opens no heredoc %s', (_name, command, expected) => {
    expect(programs(command)).toEqual(expected);
  });

  it('drops redirections and backgrounding from argv', () => {
    expect(programs('git push 2>&1 >out.log &')).toEqual(['git push']);
    expect(programs('tsc 2> /dev/null')).toEqual(['tsc']);
    expect(programs('git checkout -- 2>/dev/null')).toEqual(['git checkout --']);
  });
});

describe('insideArithmetic', () => {
  it('tracks nesting and leaves quoted spans out', () => {
    expect(insideArithmetic('(( (1+(2))')).toBe(true);
    expect(insideArithmetic("sed 's/map((x/y/'")).toBe(false);
    expect(insideArithmetic('$[ 1')).toBe(true);
    expect(insideArithmetic('$(( 1 )) ')).toBe(false);
  });
});

describe('basename', () => {
  it('cuts a path to the program, and leaves what has no name after the slash', () => {
    expect(basename('/usr/bin/grep')).toBe('grep');
    expect(basename('dir/')).toBe('dir/');
    expect(basename(5)).toBe(5);
  });

  it('reads a Windows program without its launch suffix or case', () => {
    expect(basename('C:\\Git\\cmd\\GIT.EXE', true)).toBe('git');
    expect(basename('\\', true)).toBe('\\');
    expect(basename('.exe', true)).toBe('.exe');
  });
});
