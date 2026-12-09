// `harbor fix`, `harbor blocked` and `harbor changes`: the app's page names (To
// fix, Blocked commands, Changes) as second names for `needs`, `guardrails` and
// `history`. Each must do exactly what its original does, and the original must
// not change. The commands' own work is mocked: what is compared is what `main`
// hands them and what it prints and returns.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const seam = vi.hoisted(() => ({
  runNeeds: vi.fn(),
  runHistory: vi.fn(),
  runGuardrails: vi.fn(),
}));

// Signed out, so no real sign-in is read; each command echoes what it was asked.
vi.mock('../auth/store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/store.js')>()),
  readAuth: vi.fn(async () => null),
}));
vi.mock('../commands/needs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../commands/needs.js')>()),
  runNeeds: seam.runNeeds,
  renderNeeds: (result: unknown) => `needs page: ${JSON.stringify(result)}`,
  needsExitCode: () => 3,
}));
vi.mock('../commands/history.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../commands/history.js')>()),
  runHistory: seam.runHistory,
  renderHistory: (result: unknown, opts: unknown) => `history page: ${JSON.stringify({ result, opts })}`,
  historyExitCode: () => 4,
}));
vi.mock('../commands/guardrails.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../commands/guardrails.js')>()),
  runGuardrails: seam.runGuardrails,
  renderGuardrails: (result: unknown) => `guardrails page: ${JSON.stringify(result)}`,
}));

/** What one run printed and returned, and what it asked of the command. */
interface Run {
  code: number;
  out: string;
  err: string;
  asked: unknown[];
}

let home: string;
let savedHome: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'harbor-aliases-'));
  savedHome = process.env['HARBOR_HOME'];
  process.env['HARBOR_HOME'] = join(home, '.harbor');
  for (const fn of Object.values(seam)) {
    fn.mockReset();
    // The options minus the endpoints, which every run shares.
    fn.mockImplementation(async (opts: Record<string, unknown>) => {
      const { endpoints: _endpoints, ...rest } = opts;
      return { asked: rest };
    });
  }
});

afterEach(() => {
  if (savedHome === undefined) delete process.env['HARBOR_HOME'];
  else process.env['HARBOR_HOME'] = savedHome;
  rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function run(argv: string[]): Promise<Run> {
  const { main } = await import('../index.js');
  let out = '';
  let err = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    err += String(chunk);
    return true;
  });
  vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    out += `${parts.map(String).join(' ')}\n`;
  });
  const asked: unknown[] = [];
  for (const fn of Object.values(seam)) fn.mockClear();
  const code = await main(argv);
  for (const fn of Object.values(seam)) asked.push(...fn.mock.calls.map((call) => call[0]));
  vi.restoreAllMocks();
  return { code, out, err, asked };
}

const CASES: ReadonlyArray<{ alias: string; original: string; argvs: string[][] }> = [
  {
    alias: 'fix',
    original: 'needs',
    argvs: [[], ['list'], ['show', '2'], ['fix', '2', 'remove', '--yes'], ['fix', '1', 'keep', '1,3'], ['--json'], ['show', '1', '--json'], ['nonsense']],
  },
  {
    alias: 'blocked',
    original: 'guardrails',
    argvs: [[], ['list'], ['library'], ['mode', 'abc123', 'block'], ['add', 'git push --force', 'hold', '--because', 'ask me'], ['--json'], ['servers', '--json'], ['nonsense']],
  },
  {
    alias: 'changes',
    original: 'history',
    argvs: [[], ['list'], ['undo', 'abc123'], ['undo', '--last'], ['--all'], ['--json'], ['undo', 'abc123', '--yes', '--json'], ['nonsense']],
  },
];

describe('the app page names run their original commands', () => {
  for (const { alias, original, argvs } of CASES) {
    for (const argv of argvs) {
      const words = argv.join(' ');
      it(`harbor ${alias} ${words} is harbor ${original} ${words}`, async () => {
        const viaOriginal = await run([original, ...argv]);
        const viaAlias = await run([alias, ...argv]);
        expect(viaAlias).toEqual(viaOriginal);
        // It really ran the command (or, for a made-up subcommand, refused
        // with the original's usage and a non-zero exit).
        if (argv[0] === 'nonsense') {
          expect(viaAlias.asked).toHaveLength(0);
          expect(viaAlias.code).not.toBe(0);
          expect(viaAlias.err).toContain(`harbor ${original}`);
        } else {
          expect(viaAlias.asked).toHaveLength(1);
          expect(viaAlias.out).not.toBe('');
        }
      });
    }
  }

  it('the originals still reach their own command, and each alias reaches the same one', async () => {
    expect((await run(['needs', 'list'])).asked).toHaveLength(1);
    expect(seam.runNeeds).toHaveBeenCalledTimes(1);
    for (const { alias, original } of CASES) {
      const parsed = (await import('../index.js')).parseArgs([alias, 'list', '--json']);
      expect(parsed).toEqual((await import('../index.js')).parseArgs([original, 'list', '--json']));
      expect(parsed.verb).toBe(original);
    }
  });

  it('--help on an alias prints its original part of the help, naming both', async () => {
    for (const { alias, original } of CASES) {
      const viaAlias = await run([alias, '--help']);
      expect(viaAlias).toEqual(await run([original, '--help']));
      expect(viaAlias.out).toContain(`harbor ${original} (or harbor ${alias})`);
    }
  });

  it('the full help puts each alias on its original line, in the app words', async () => {
    const { out, code } = await run(['help']);
    expect(code).toBe(0);
    expect(out).toContain("harbor needs (or harbor fix)\n                        what needs a decision, as on the app's To fix page");
    expect(out).toContain('harbor history (or harbor changes)');
    expect(out).toContain('Changes page');
    expect(out).toContain('harbor guardrails (or harbor blocked)');
    expect(out).toContain('Blocked commands page');
    // No alias for the Rules page: `harbor rules` stays Harbor's own rules.
    expect(out).not.toMatch(/\(or harbor rules\)/);
  });
});
