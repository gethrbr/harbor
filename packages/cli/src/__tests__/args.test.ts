import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { parseArgs, spaceFlag } from '../index.js';

describe('value flags parse in both forms', () => {
  it('accepts --workspace <id>, the form the error message asks for', () => {
    const { verb, flags } = parseArgs(['init', '--workspace', 'cmex4a1b200003x99zqzabc12']);
    expect(verb).toBe('init');
    expect(flags.workspace).toBe('cmex4a1b200003x99zqzabc12');
  });

  it('still accepts --workspace=<id>', () => {
    const { flags } = parseArgs(['login', '--workspace=ws_1']);
    expect(flags.workspace).toBe('ws_1');
  });

  it('handles --space, --cwd and --days the same way', () => {
    const { flags } = parseArgs(['doctor', '--days', '30', '--cwd', '/tmp/repo']);
    expect(flags.days).toBe('30');
    expect(flags.cwd).toBe('/tmp/repo');
    expect(spaceFlag(parseArgs(['bind', '--space', 'Brain']).flags)).toBe('Brain');
  });

  it('still reads --project, the name the flag had before 0.7.0', () => {
    expect(spaceFlag(parseArgs(['bind', '--project', 'Brain']).flags)).toBe('Brain');
    expect(spaceFlag(parseArgs(['rules', 'add', 'x', '--project=Brain']).flags)).toBe('Brain');
    // Both typed: the new name wins.
    expect(spaceFlag(parseArgs(['bind', '--space', 'New', '--project', 'Old']).flags)).toBe('New');
    // The bare form does not override an old flag a script still types.
    expect(spaceFlag(parseArgs(['bind', 'Other', '--project', 'Brain']).flags)).toBe('Brain');
  });
});

describe('booleans stay booleans: the reason the list is explicit', () => {
  it('does not let a boolean flag swallow the next word', () => {
    const { verb, flags } = parseArgs(['bind', '--json', 'my-project']);
    expect(verb).toBe('bind');
    expect(flags.json).toBe(true);
    // The bare positional form still reaches `space`.
    expect(spaceFlag(flags)).toBe('my-project');
  });

  it('keeps every boolean flag boolean', () => {
    const { flags } = parseArgs(['off', '--capture', '--global', '--json']);
    expect(flags).toMatchObject({ capture: true, global: true, json: true });
  });

  it('does not consume the following flag as a value', () => {
    const { flags } = parseArgs(['init', '--workspace', '--no-browser']);
    expect(flags.workspace).toBe(true);
    expect(flags['no-browser']).toBe(true);
  });

  it('does not consume nothing at the end of argv', () => {
    expect(parseArgs(['init', '--workspace']).flags.workspace).toBe(true);
  });
});

describe('verbs', () => {
  it('defaults to help with no argv', () => {
    expect(parseArgs([]).verb).toBe('help');
  });

  it('carries an unknown verb through so main can exit non-zero', () => {
    const { verb, flags } = parseArgs(['instal']);
    expect(verb).toBe('help');
    expect(flags.unknownVerb).toBe('instal');
  });

  it('reads a verb that follows a value flag', () => {
    // `--cwd /x doctor` is unusual but unambiguous: the value is consumed, so
    // `doctor` must still be seen as the verb rather than as the flag's value.
    const { verb, flags } = parseArgs(['--cwd', '/x', 'doctor']);
    expect(verb).toBe('doctor');
    expect(flags.cwd).toBe('/x');
  });

  // The universal two, which every other CLI on the machine answers. Printing
  // the usage text in reply to `--version` reads as *the tool ignored me*, and
  // it is the very first thing somebody types at a binary they just installed.
  it.each([['--version'], ['-v']])('%s answers with the version', (flag) => {
    expect(parseArgs([flag]).verb).toBe('version');
  });

  it.each([['--help'], ['-h']])('%s answers with the usage', (flag) => {
    const { verb, flags } = parseArgs([flag]);
    expect(verb).toBe('help');
    expect(flags.unknownVerb).toBeUndefined();
  });

  it('leaves the flags to the subcommand when a verb IS present', () => {
    // A verb wins outright, so a future per-command `--version` stays available
    // and `doctor --json` is never re-read as a top-level request.
    expect(parseArgs(['doctor', '--version']).verb).toBe('doctor');
    expect(parseArgs(['status', '--json']).verb).toBe('status');
  });
});

describe('`--help` asks a question; it must never BE the command', () => {
  const COMMANDS = ['init', 'login', 'logout', 'bind', 'status', 'doctor', 'on', 'off'] as const;
  for (const verb of COMMANDS) {
    it(`\`harbor ${verb} --help\` resolves to help, not ${verb}`, () => {
      expect(parseArgs([verb, '--help']).verb).toBe('help');
      expect(parseArgs([verb, '-h']).verb).toBe('help');
    });
  }

  it('reports no unknown verb, so help still exits 0', () => {
    expect(parseArgs(['init', '--help']).flags.unknownVerb).toBeUndefined();
  });

  // The counterpart rule, kept deliberately narrow: nobody types
  // `harbor doctor --version` meaning "print the version", and leaving the flag
  // free keeps it available per-subcommand later.
  it('`--version` stays gated on the bare form', () => {
    expect(parseArgs(['--version']).verb).toBe('version');
    expect(parseArgs(['doctor', '--version']).verb).toBe('doctor');
  });
});


describe('isProgramEntry: the check that made the packed CLI silently do nothing', () => {
  it('matches when the module IS the invoked path', async () => {
    const { isProgramEntry } = await import('../index.js');
    const url = pathToFileURL('/pkg/dist/index.js').href;
    expect(isProgramEntry('/pkg/dist/index.js', url, (p) => p)).toBe(true);
  });

  it('matches through a symlink: how npm installs every bin', async () => {
    const { isProgramEntry } = await import('../index.js');
    const real = '/pkg/node_modules/harborloop/dist/index.js';
    const link = '/pkg/node_modules/.bin/harbor';
    // A plain string compare fails here: argv[1] is the link, the module URL
    // is what Node resolved it to.
    expect(isProgramEntry(link, pathToFileURL(real).href, (p) => (p === link ? real : p))).toBe(
      true
    );
  });

  it('resolves a real symlink on disk, not just a stubbed one', async () => {
    const { isProgramEntry } = await import('../index.js');
    const dir = await mkdtemp(join(tmpdir(), 'harbor-entry-'));
    const real = join(dir, 'index.js');
    const link = join(dir, 'harbor');
    await writeFile(real, '// entry\n');
    await symlink(real, link);
    expect(isProgramEntry(link, pathToFileURL(real).href)).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });

  it('does not match a different module', async () => {
    const { isProgramEntry } = await import('../index.js');
    expect(
      isProgramEntry('/pkg/other.js', pathToFileURL('/pkg/dist/index.js').href, (p) => p)
    ).toBe(false);
  });

  it('is false when there is no argv[1]: an import, not a program', async () => {
    const { isProgramEntry } = await import('../index.js');
    expect(isProgramEntry(undefined, pathToFileURL('/pkg/dist/index.js').href)).toBe(false);
  });

  it('never throws on an unresolvable path', async () => {
    const { isProgramEntry } = await import('../index.js');
    expect(isProgramEntry('/no/such/file', pathToFileURL('/pkg/dist/index.js').href)).toBe(false);
  });

  it('handles a path with a space, which a raw `file://` template cannot encode', async () => {
    const { isProgramEntry } = await import('../index.js');
    const real = '/Users/someone/My Projects/cli/dist/index.js';
    // `file://${real}` leaves the space raw; pathToFileURL percent-encodes it,
    // and that mismatch alone was enough to disable the binary.
    expect(pathToFileURL(real).href).not.toBe(`file://${real}`);
    expect(isProgramEntry(real, pathToFileURL(real).href, (p) => p)).toBe(true);
  });

  const bunfsRealpath = (p: string): string => {
    if (p.startsWith('/$bunfs/')) throw new Error(`ENOENT: no such file or directory, lstat '${p}'`);
    return p;
  };

  it('recognises the compiled binary, whose paths realpath cannot resolve', async () => {
    const { isProgramEntry } = await import('../index.js');
    const inside = '/$bunfs/root/harbor';
    expect(isProgramEntry(inside, pathToFileURL(inside).href, bunfsRealpath)).toBe(true);
  });

  it('still says no when resolution fails AND the paths differ', async () => {
    const { isProgramEntry } = await import('../index.js');
    // The fallback is a literal comparison, not a surrender: an unresolvable
    // path that is not this module must still be rejected, or the guard stops
    // guarding anything.
    expect(
      isProgramEntry('/$bunfs/root/something-else', pathToFileURL('/$bunfs/root/harbor').href, bunfsRealpath)
    ).toBe(false);
  });
});
