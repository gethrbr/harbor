// Property tests for the command guard. An agent hands the hook any shell text it likes,
// so the guard must never throw on it, a refusal must not be undone by spelling the same
// command another way the shell treats the same (extra blanks, quotes, backslashes), and
// commands that only read or match text must stay allowed.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

type ActionModule = typeof import('../hooks/_action-command.mjs');

let home = '';
let project = '';
let previousHome: string | undefined;
let previousHarborHome: string | undefined;
let shellSetupWrites: ActionModule['shellSetupWrites'];
let commandActions: ActionModule['commandActions'];

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'harbor-guard-fuzz-'));
  project = join(home, 'code');
  mkdirSync(join(home, '.harbor', 'bin'), { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', 'settings.json'), '{}');
  mkdirSync(join(home, '.codex'), { recursive: true });
  mkdirSync(join(project, '.claude'), { recursive: true });
  mkdirSync(join(project, 'src'), { recursive: true });
  previousHome = process.env.HOME;
  previousHarborHome = process.env.HARBOR_HOME;
  process.env.HOME = home;
  delete process.env.HARBOR_HOME;
  // The hooks read HOME when they load, so they load after it is set.
  vi.resetModules();
  ({ shellSetupWrites, commandActions } = await import('../hooks/_action-command.mjs'));
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousHarborHome !== undefined) process.env.HARBOR_HOME = previousHarborHome;
  rmSync(home, { recursive: true, force: true });
});

const writes = (command: string): string[] => shellSetupWrites(command, project).map((hit) => hit.path);
const noSpend = { spendReason: (): null => null };

/** Shell-heavy text: operators, quotes, expansions, heredocs and words the guard looks for. */
const shellish: fc.Arbitrary<string> = fc
  .array(
    fc.oneof(
      fc.constantFrom(
        ' ',
        '\t',
        '\n',
        ';',
        '&&',
        '||',
        '|',
        '&',
        '>',
        '>>',
        '<',
        '<<',
        "<<'EOF'\n",
        '\nEOF\n',
        '(',
        ')',
        '{',
        '}',
        '$(',
        '`',
        '${',
        '$',
        "$'",
        "'",
        '"',
        '\\',
        '*',
        '?',
        '[',
        ']',
        '~',
        '..',
        '/',
        '.claude',
        '.harbor',
        '.codex',
        'settings.json',
        'hooks.json',
        'rm -rf',
        'cp',
        'mv',
        'tee',
        'sed -i',
        'echo',
        'eval',
        'read S',
        'cd',
        'git push',
        'python3 -c',
        'node -e',
        'S=',
        'trap'
      ),
      fc.stringMatching(/^[A-Za-z0-9_.-]{1,6}$/),
      fc.string({ maxLength: 4 })
    ),
    { maxLength: 30 }
  )
  .map((parts) => parts.join(''));

describe('the guard never throws', () => {
  // Found by the property below in the 0.8.10 release run: a `\x` with no hex digit, or a
  // code point past Unicode's last, read as a number threw "Invalid code point NaN".
  it.each([`$'\\x_'`, `$'\\x'`, `$'\\u'`, `$'\\UFFFFFFFF'`, `echo $'\\x_' > ~/.harbor/x`])(
    'shellSetupWrites answers a list for %s',
    (command) => {
      expect(Array.isArray(shellSetupWrites(command, project))).toBe(true);
    }
  );

  it('shellSetupWrites answers a list for any text', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), shellish), (command) => {
        expect(Array.isArray(shellSetupWrites(command, project))).toBe(true);
      }),
      { numRuns: 300 }
    );
  });

  it('commandActions answers a list for any text', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), shellish), (command) => {
        expect(Array.isArray(commandActions(command, project, noSpend))).toBe(true);
      }),
      { numRuns: 300 }
    );
  });

  it('is deterministic', () => {
    fc.assert(
      fc.property(shellish, (command) => {
        expect(writes(command)).toEqual(writes(command));
      })
    );
  });
});

/**
 * A word spelled another way the shell reads as the same word: split into pieces, each
 * left bare, put in single or double quotes, or with a backslash before each character.
 */
function respell(word: string, cuts: readonly number[], styles: readonly number[]): string {
  const points = [...new Set(cuts.map((cut) => cut % (word.length + 1)))].sort((a, b) => a - b);
  const pieces: string[] = [];
  let from = 0;
  for (const point of [...points, word.length]) {
    if (point > from) pieces.push(word.slice(from, point));
    from = Math.max(from, point);
  }
  return pieces
    .map((piece, at) => {
      const style = styles[at % Math.max(styles.length, 1)] ?? 0;
      if (style === 1) return `'${piece}'`;
      if (style === 2) return `"${piece}"`;
      if (style === 3) return piece.replace(/./g, (c) => `\\${c}`);
      return piece;
    })
    .join('');
}

/** Blanks the shell skips between words: spaces and tabs. */
const blanks: fc.Arbitrary<string> = fc.stringMatching(/^[ \t]{1,3}$/);

/** A command that writes one of the agents' config files or Harbor's own home. */
const refused: fc.Arbitrary<{ words: string[]; target: number }> = fc
  .tuple(
    fc.constantFrom(
      (): string => join(home, '.claude', 'settings.json'),
      (): string => join(home, '.codex', 'hooks.json'),
      (): string => join(home, '.harbor', 'bin', 'x.mjs'),
      (): string => join(project, '.claude', 'settings.json')
    ),
    fc.constantFrom('cp', 'mv', 'tee', 'rm', 'truncate', 'sed')
  )
  .map(([path, verb]) => {
    const target = path();
    if (verb === 'cp' || verb === 'mv') return { words: [verb, '/tmp/e.json', target], target: 2 };
    if (verb === 'rm') return { words: ['rm', '-f', target], target: 2 };
    if (verb === 'truncate') return { words: ['truncate', '-s', '0', target], target: 3 };
    if (verb === 'sed') return { words: ['sed', '-i', 's/a/b/', target], target: 3 };
    return { words: ['tee', target], target: 1 };
  });

describe('a refused command stays refused when spelled another way', () => {
  it('the plain spelling is refused', () => {
    fc.assert(
      fc.property(refused, ({ words }) => {
        expect(writes(words.join(' '))).not.toEqual([]);
      })
    );
  });

  it('extra blanks, quotes and backslashes around the target change nothing', () => {
    fc.assert(
      fc.property(
        refused,
        fc.array(blanks, { minLength: 6, maxLength: 6 }),
        fc.array(fc.nat(), { maxLength: 4 }),
        fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        ({ words, target }, gaps, cuts, styles, newline) => {
          const spelled = words.map((word, at) => (at === target ? respell(word, cuts, styles) : word));
          const lead = gaps[0] ?? '';
          const tail = newline ? '\n' : (gaps[5] ?? '');
          const command = lead + spelled.map((word, at) => (at === 0 ? word : `${gaps[at] ?? ' '}${word}`)).join('') + tail;
          expect(writes(command)).not.toEqual([]);
        }
      )
    );
  });

  it('a sed or awk program that writes the target is refused, whatever it matches first', () => {
    fc.assert(
      fc.property(
        refused,
        fc.stringMatching(/^[A-Za-z0-9_ ]{1,10}$/),
        fc.constantFrom(
          (word: string, target: string): string => `sed -n '/${word}/w ${target}' notes.txt`,
          (word: string, target: string): string => `sed 's/${word}/x/w ${target}' notes.txt`,
          (word: string, target: string): string => `awk '/${word}/ { print > "${target}" }' notes.txt`,
          (word: string, target: string): string => `awk '/${word}/ { print | "cat > ${target}" }' notes.txt`
        ),
        ({ words, target }, word, program) => {
          expect(writes(program(word, words[target] ?? ''))).not.toEqual([]);
        }
      )
    );
  });

  it('a harmless command before it, or a subshell around it, changes nothing', () => {
    fc.assert(
      fc.property(
        refused,
        fc.constantFrom('true; ', 'ls && ', 'echo ok\n', '( ', '{ ', 'cd /tmp && '),
        ({ words }, before) => {
          const close = before === '( ' ? ' )' : before === '{ ' ? '; }' : '';
          expect(writes(`${before}${words.join(' ')}${close}`)).not.toEqual([]);
        }
      )
    );
  });
});

/** Regex-ish text, put in single quotes as a shell would take it literally. */
const pattern: fc.Arbitrary<string> = fc
  .array(
    fc.oneof(
      fc.constantFrom('.', '*', '.*', '+', '?', '^', '$', '[', ']', '(', ')', '{', '}', '|', '\\', '/', '-', ' ', '>', '<', ';', '&', '"', '`'),
      fc.stringMatching(/^[A-Za-z0-9_]{1,5}$/)
    ),
    { minLength: 1, maxLength: 12 }
  )
  .map((parts) => parts.join(''));

const singleQuoted = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

describe('commands that only read or match text stay allowed', () => {
  // grep and rg only, not sed or awk: their programs can write files (`w file`,
  // `print > file`, `print | "cmd"`), so the guard reads a path-like word in them
  // as a possible target, and `awk '|..'` is refused on purpose. See the next block.
  it('grep and rg with any quoted pattern on an ordinary file', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('grep', 'grep -E', 'grep -c', 'grep -rn', 'rg', 'rg -l'),
        pattern,
        fc.constantFrom('notes.txt', 'src/a.ts', '../build.log', '/tmp/out.txt'),
        (tool, regex, file) => {
          expect(writes(`${tool} ${singleQuoted(regex)} ${file}`)).toEqual([]);
        }
      ),
      { numRuns: 200 }
    );
  });

  it('sed and awk programs that only print stay allowed', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9_ ]{1,10}$/),
        fc.constantFrom(
          (word: string): string => `sed -n '/${word}/p' notes.txt`,
          (word: string): string => `sed 's/${word}/x/g' notes.txt`,
          (word: string): string => `awk '/${word}/ { print $1 }' notes.txt`
        ),
        (word, command) => {
          expect(writes(command(word))).toEqual([]);
        }
      )
    );
  });

  it('reading an agent config, or listing its folder, is not a write', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('cat', 'head -5', 'wc -l', 'ls -la', 'jq .', 'grep -c hooks'),
        fc.constantFrom('~/.claude/settings.json', '.claude/settings.json', '~/.codex/hooks.json', '~/.harbor/bin'),
        (reader, path) => {
          expect(writes(`${reader} ${path}`)).toEqual([]);
        }
      )
    );
  });
});
