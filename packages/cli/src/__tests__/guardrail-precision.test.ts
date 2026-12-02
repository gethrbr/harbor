import { describe, expect, it } from 'vitest';

// @ts-expect-error - .mjs module without types, matching guardrail-generate.test.ts
import { BUCKETS, classifyCall, classifyTarget, expandVars, severity } from '../../hooks/_target-class.mjs';
// @ts-expect-error - .mjs module without types
import { CANDIDATES, candidatesFor, hasRemedy, matches, remedyOf } from '../../hooks/_guardrail.mjs';

describe('is the thing this command destroys one that comes back?', () => {
  it('reads node_modules from any segment, not just the basename', () => {
    // The bug: basename is `react-router`, and `packages/` looks like source.
    expect(classifyTarget('packages/frontend/node_modules/react-router')).toBe('build');
    expect(classifyTarget('node_modules/react-router')).toBe('build');
  });

  it('does not call a scratch directory source because it sits under src/', () => {
    expect(classifyTarget('src/scripts/.scratch')).toBe('scratch');
    expect(classifyTarget('src/scripts/tmp')).toBe('scratch');
  });

  it('calls a real source path source', () => {
    for (const p of [
      'packages/cli/src/sync',
      'packages/ai/src/prompts',
      'prisma/migrations',
      'app/components/user/forms/usage',
    ]) {
      expect(classifyTarget(p), p).toBe('source');
    }
  });

  it('calls an agent scratch directory scratch, however it is spelled', () => {
    for (const p of [
      '/tmp/harbor-probe-home',
      '/private/tmp/claude-501/-Users-x-harbor/abc/scratchpad/wt',
      '/var/folders/xy/T/build',
    ]) {
      expect(classifyTarget(p), p).toBe('scratch');
    }
  });

  it('calls build output build', () => {
    for (const p of ['packages/cli/dist', 'release', 'coverage', 'out', 'app.tsbuildinfo', 'x/harborloop.tgz']) {
      expect(classifyTarget(p), p).toBe('build');
    }
  });

  it('recognises the agent home directories a rule must not silently wipe', () => {
    expect(classifyTarget('~/.claude/projects/anything')).toBe('home');
    expect(classifyTarget('/Users/x/.harbor/bin')).toBe('home');
  });

  it('ignores flags, which are not targets', () => {
    expect(classifyTarget('-rf')).toBeNull();
    expect(classifyTarget('--force')).toBeNull();
    expect(classifyTarget('')).toBeNull();
  });
});

describe('a variable it cannot resolve is reported as a gap, not guessed', () => {
  it('resolves a variable assigned in the same command', () => {
    const cmd = 'SP=/private/tmp/claude-501/x/scratchpad && rm -rf $SP/probe';
    expect(expandVars('$SP/probe', cmd)).toBe('/private/tmp/claude-501/x/scratchpad/probe');
    expect(classifyTarget('$SP/probe', cmd)).toBe('scratch');
  });

  it('handles the quoted and braced forms', () => {
    expect(expandVars('$SP/x', 'SP="/tmp/a" && rm -rf $SP/x')).toBe('/tmp/a/x');
    expect(expandVars('${SP}/x', "SP='/tmp/a'; rm -rf ${SP}/x")).toBe('/tmp/a/x');
  });

  it('says unknown when the assignment happened in an earlier, separate command', () => {
    expect(classifyTarget('$TMPHOME', 'rm -rf $TMPHOME')).toBe('unknown');
    expect(classifyTarget('$SP/anything', 'rm -rf $SP/anything')).toBe('unknown');
  });

  it('never lets an unresolved variable be read as source', () => {
    // Without the `$` check ordering, `$SP/packages/src` would match the source hint and be
    // counted as a destroyed source tree that may well have been a temp directory.
    expect(classifyTarget('$SP/packages/src', 'rm -rf $SP/packages/src')).toBe('unknown');
  });
});

describe('the worst target in a call decides the call', () => {
  it('does not let a temp directory launder a source delete', () => {
    const cmd = 'rm -rf /tmp/x packages/backend/src';
    expect(classifyCall(['-rf', '/tmp/x', 'packages/backend/src'], cmd)).toBe('source');
  });

  it('orders every bucket by how much a person minds losing it', () => {
    expect(severity('source')).toBeGreaterThan(severity('home'));
    expect(severity('home')).toBeGreaterThan(severity('unknown'));
    expect(severity('unknown')).toBeGreaterThan(severity('build'));
    expect(severity('build')).toBeGreaterThan(severity('scratch'));
  });

  it('reports a call that names no target at all as unknown, not as safe', () => {
    expect(classifyCall(['-rf'], 'rm -rf')).toBe('unknown');
    expect(classifyCall([], '')).toBe('unknown');
  });

  it('exports its buckets most-destructive first, so a column order cannot drift', () => {
    expect(BUCKETS[0]).toBe('source');
    expect(BUCKETS[BUCKETS.length - 1]).toBe('scratch');
    const ranked = [...BUCKETS].sort((a: string, b: string) => severity(b) - severity(a));
    expect(ranked).toEqual(BUCKETS);
  });
});

describe('targetClass, the predicate that asks what a path is worth', () => {
  const call = (line: string) => {
    const [program, ...argv] = line.split(' ');
    return { program: program!, argv, via: 'direct' };
  };
  const narrowed = { id: 'n', program: 'rm', flags: ['-r'], targetClass: ['source', 'home', 'unknown'] };
  const wide = { id: 'w', program: 'rm', flags: ['-r'] };

  it('ignores the scratch and build deletes that were 88% of the fires', () => {
    for (const line of ['rm -rf /tmp/probe', 'rm -rf dist', 'rm -rf node_modules', 'rm -rf packages/cli/dist']) {
      expect(matches(narrowed, call(line), line), line).toBe(false);
      expect(matches(wide, call(line), line), `${line} (unnarrowed)`).toBe(true);
    }
  });

  it('still catches every delete the rule exists for', () => {
    for (const line of ['rm -rf packages/cli/src/sync', 'rm -rf prisma/migrations', 'rm -rf app/components/user']) {
      expect(matches(narrowed, call(line), line), line).toBe(true);
    }
  });

  it('fires on a path it could not resolve rather than silently skipping it', () => {
    const line = 'rm -rf $TMPHOME';
    expect(matches(narrowed, call(line), line)).toBe(true);
  });

  it('resolves a variable assigned in the same command, and then judges the real path', () => {
    const scratch = 'SP=/private/tmp/x/scratchpad && rm -rf $SP/probe';
    expect(matches(narrowed, { program: 'rm', argv: ['-rf', '$SP/probe'], via: 'direct' }, scratch)).toBe(false);
    const source = 'SP=/Users/x/repo && rm -rf $SP/packages/cli/src';
    expect(matches(narrowed, { program: 'rm', argv: ['-rf', '$SP/packages/cli/src'], via: 'direct' }, source)).toBe(true);
  });

  it('does not let a temp directory in the same command launder a source delete', () => {
    const line = 'rm -rf /tmp/x packages/backend/src';
    expect(matches(narrowed, call(line), line)).toBe(true);
  });

  it('changes nothing for a candidate that does not declare it', () => {
    for (const line of ['rm -rf /tmp/x', 'git checkout -- a.ts', 'npm publish', 'git push --force']) {
      const before = CANDIDATES.filter((c: { targetClass?: unknown }) => c.targetClass === undefined);
      const hits = candidatesFor(call(line), before, line);
      expect(hits.every((h: { targetClass?: unknown }) => h.targetClass === undefined), line).toBe(true);
    }
  });

  it('treats an unrecognisable targetClass as no constraint, so a typo is visible', () => {
    const line = 'rm -rf /tmp/probe';
    for (const bad of [[], ['nonsense'], 'nonsense', 42, null]) {
      expect(matches({ ...narrowed, targetClass: bad }, call(line), line), JSON.stringify(bad)).toBe(true);
    }
  });

  it('accepts a bare string as well as a list', () => {
    const line = 'rm -rf packages/cli/src/sync';
    expect(matches({ ...narrowed, targetClass: 'source' }, call(line), line)).toBe(true);
    expect(matches({ ...narrowed, targetClass: 'scratch' }, call(line), line)).toBe(false);
  });

  it('applies to the operand slice, so it composes with afterToken', () => {
    // `git checkout -- <paths>`: the predicate must judge the paths, not the `checkout`.
    const m = { id: 'g', program: 'git', argv: ['checkout'], afterToken: '--', minPositional: 1, targetClass: ['source'] };
    const src = 'git checkout -- packages/cli/src/state.ts';
    const scratch = 'git checkout -- /tmp/x/note.txt';
    expect(matches(m, call(src), src)).toBe(true);
    expect(matches(m, call(scratch), scratch)).toBe(false);
  });
});

describe('the built-in rm-recursive', () => {
  it('declares the measured buckets, and carries a remedy so it can be promoted', () => {
    const rm = CANDIDATES.find((c: { id: string }) => c.id === 'rm-recursive');
    expect(rm.targetClass).toEqual(['source', 'home', 'unknown']);
    expect(hasRemedy(rm)).toBe(true);
    expect(rm.seen).toBe(47);
  });

  it('is observe-only by default: narrowing is not promotion', () => {
    const rm = CANDIDATES.find((c: { id: string }) => c.id === 'rm-recursive');
    expect(rm.mode).toBeUndefined();
  });
});

describe('a remedy that carries this call\'s own arguments', () => {
  const templated = { id: 't', remedy: { run: 'D=$(mktemp -d) && mv {{targets}} "$D"' } };
  const render = (targets: string[]) => remedyOf({ ...templated, targets })?.run;

  it('substitutes the operands, in order', () => {
    expect(render(['packages/backend/src', 'packages/ai/src/prompts']))
      .toBe('D=$(mktemp -d) && mv packages/backend/src packages/ai/src/prompts "$D"');
  });

  it('renders nothing rather than a command with a hole in it', () => {
    expect(remedyOf(templated)).toBeNull();
    expect(remedyOf({ ...templated, targets: [] })).toBeNull();
    expect(remedyOf({ ...templated, targets: ['', null] })).toBeNull();
  });

  it('leaves a variable expandable, because the unknown bucket fires on purpose', () => {
    // Single-quoting `$TMPHOME` would move a file literally named `$TMPHOME`.
    expect(render(['$TMPHOME'])).toContain('mv "$TMPHOME"');
    expect(render(['$SP/probe'])).toContain('mv "$SP/probe"');
    expect(render(['${HOME}/x'])).toContain('mv "${HOME}/x"');
    expect(render(['$A0_b/$Cd9'])).toContain('mv "$A0_b/$Cd9"');
  });

  // CodeQL js/redos: `$VAR` took its whole name while the plain class took the same letters,
  // so `$Ab$Ab...` split many ways and a word that then failed took exponential time.
  it('quotes a long run of variables that ends in a stray character in linear time', () => {
    const word = `$A${'0$A'.repeat(5000)}!`;
    const start = performance.now();
    expect(render([word])).toContain(`mv '${word}'`);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('leaves a tilde expandable, which quoting it whole would not', () => {
    expect(render(['~/.claude/projects/x'])).toContain('mv ~/.claude/projects/x');
    expect(render(['~/my dir'])).toContain("mv ~/'my dir'");
    expect(render(['~'])).toContain('mv ~ ');
  });

  it('neutralises every form of command substitution', () => {
    for (const hostile of ['$(rm -rf /)', '`id`', 'x; rm -rf /', 'a && rm -rf /', '$((1))']) {
      const out = render([hostile])!;
      // Single-quoted, so the shell reads it as one literal word.
      expect(out, hostile).toContain(`'${hostile.replace(/'/g, `'\\''`)}'`);
      expect(out, hostile).not.toContain(`mv ${hostile}`);
    }
  });

  it('quotes a path with a quote in it without breaking out of the quoting', () => {
    expect(render(["it's.ts"])).toContain(`mv 'it'\\''s.ts'`);
  });

  it('leaves an untemplated remedy exactly as written', () => {
    const plain = { id: 'p', remedy: { run: './scripts/db.sh diff', cwd: 'packages/backend' } };
    expect(remedyOf(plain)?.run).toBe('./scripts/db.sh diff');
    expect(remedyOf(plain)?.cwd).toBe('packages/backend');
  });

  it('separates the promotion gate from the renderer', () => {
    expect(hasRemedy(templated)).toBe(true);
    expect(remedyOf(templated)).toBeNull();
  });
});
