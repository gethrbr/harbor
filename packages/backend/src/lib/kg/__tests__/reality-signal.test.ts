import {
  MIN_REFERENCE_SEGMENTS,
  extractPathReferences,
  foldChangedPaths,
  judgeAtomAgainstPush,
  matchChangedPaths,
} from '@/lib/kg/reality-signal';

describe('extractPathReferences', () => {
  it('reads the fragments people actually write', () => {
    const refs = extractPathReferences(
      'Always check `utils/access-control.ts` before touching middleware/session.ts.'
    );
    expect(refs).toEqual(['utils/access-control.ts', 'middleware/session.ts']);
  });

  it('keeps dotfile directories: `.claude/settings.json` is the most-named path in our own corpus', () => {
    expect(
      extractPathReferences('Never edit .claude/settings.json by hand')
    ).toEqual(['.claude/settings.json']);
  });

  // Rule 2. MUTATION: set MIN_REFERENCE_SEGMENTS to 1 and this goes red, and so
  // does the "a push touching nothing we name writes nothing" case below.
  it('drops bare filenames: a rule mentioning README.md is not checkable', () => {
    expect(MIN_REFERENCE_SEGMENTS).toBe(2);
    expect(
      extractPathReferences('Update README.md and package.json when you ship')
    ).toEqual([]);
  });

  it('drops URLs whole, so a docs link is never read as a repo file', () => {
    expect(
      extractPathReferences(
        'See https://raw.githubusercontent.com/o/r/main/src/index.ts for the shape'
      )
    ).toEqual([]);
  });

  it('drops our own storage keys', () => {
    expect(
      extractPathReferences(
        'stored at cmo2s5dle000jp9h6jckthr00/memory/codebases/acme--harbor/decisions.md ' +
          'and memory/kg/_workspace/atoms/ka_conv_abc.md'
      )
    ).toEqual([]);
  });

  it('strips the punctuation prose wraps a path in', () => {
    expect(
      extractPathReferences('use (`src/app/main.ts`), not the other one')
    ).toEqual(['src/app/main.ts']);
  });

  describe('references that cannot be a repo path', () => {
    it('drops a home-dir file: the rule is ABOUT the user machine', () => {
      // Measured: 12 such references live, every one in a rule whose subject IS
      // that file. It can never be in a repo, so its absence proves nothing.
      expect(
        extractPathReferences(
          'When writing into `~/.claude/settings.json` or `~/.codex/config.toml`, merge'
        )
      ).toEqual([]);
    });

    it('drops build output: and the rules naming it are about the bundle', () => {
      expect(
        extractPathReferences(
          'bundled into `out/main/main.js`, not `dist/index.js`'
        )
      ).toEqual([]);
    });

    it('drops an ellipsis the author wrote as elision, not as a directory', () => {
      expect(
        extractPathReferences('see `frontend/.../agent-assistant-message.tsx`')
      ).toEqual([]);
    });

    it('still keeps a real source path that merely LOOKS similar', () => {
      // The pair that stops the fences above passing for the wrong reason: a
      // fence that swallowed `src/out-of-band.ts` or `distribution/index.ts`
      // would be over-broad, and over-broad here means atoms silently unchecked.
      expect(
        extractPathReferences(
          'see `src/out-of-band.ts` and `distribution/index.ts` and `app/dist-helper.ts`'
        )
      ).toEqual([
        'src/out-of-band.ts',
        'distribution/index.ts',
        'app/dist-helper.ts',
      ]);
    });
  });
});

describe('matchChangedPaths: rule 1: a suffix, on a segment boundary', () => {
  const changed = [
    'packages/backend/src/middleware/session.ts',
    'packages/backend/src/middleware/user-session.ts',
    'packages/frontend/app/oauth/user.ts',
  ];

  it('matches a fragment against the repo-root-relative path', () => {
    expect(matchChangedPaths('middleware/session.ts', changed)).toEqual([
      'packages/backend/src/middleware/session.ts',
    ]);
  });

  // Rule 1. MUTATION: use `includes()` instead of the boundary-anchored suffix
  // so `session.ts` matches `user-session.ts` too and this goes red.
  it('never matches mid-segment: `session.ts` is not `user-session.ts`', () => {
    expect(matchChangedPaths('session.ts', changed)).toEqual([]);
    expect(matchChangedPaths('src/middleware/session.ts', changed)).toEqual([
      'packages/backend/src/middleware/session.ts',
    ]);
    expect(matchChangedPaths('auth/user.ts', changed)).toEqual([]);
  });

  it('matches an exact path', () => {
    expect(
      matchChangedPaths('packages/frontend/app/oauth/user.ts', changed)
    ).toEqual(['packages/frontend/app/oauth/user.ts']);
  });

  it('returns ALL matches, because the count is the verdict', () => {
    expect(
      matchChangedPaths('routes/index.ts', [
        'packages/backend/src/routes/index.ts',
        'packages/frontend/app/routes/index.ts',
      ])
    ).toHaveLength(2);
  });
});

describe('judgeAtomAgainstPush', () => {
  it('a named file that was removed is a contradiction, with the path as evidence', () => {
    const verdict = judgeAtomAgainstPush(
      'Auth rules live in lib/authz/can-manage-scope.ts — always extend that.',
      {
        removed: ['packages/backend/src/lib/authz/can-manage-scope.ts'],
        present: [],
      }
    );
    expect(verdict?.verdict).toBe('contradicted');
    expect(verdict?.evidence).toContain(
      'packages/backend/src/lib/authz/can-manage-scope.ts'
    );
    expect(verdict?.reference).toBe('lib/authz/can-manage-scope.ts');
  });

  it('a named file that was changed and still exists is a corroboration', () => {
    const verdict = judgeAtomAgainstPush(
      'Auth rules live in lib/authz/can-manage-scope.ts.',
      {
        removed: [],
        present: ['packages/backend/src/lib/authz/can-manage-scope.ts'],
      }
    );
    expect(verdict?.verdict).toBe('corroborated');
  });

  // Rule 3, and the one that protects subject-death from deleting a live rule.
  // MUTATION: return `contradicted` on the first match instead of counting and it goes red.
  it('an ambiguous reference is NEVER a contradiction', () => {
    const verdict = judgeAtomAgainstPush('Register it in routes/index.ts.', {
      removed: [
        'packages/backend/src/routes/index.ts',
        'packages/frontend/app/routes/index.ts',
      ],
      present: [],
    });
    expect(verdict?.verdict).toBe('ambiguous');
    expect(verdict?.matchedPaths).toHaveLength(2);
  });

  it('a reference that reads as both gone and present (a rename) is ambiguous', () => {
    const verdict = judgeAtomAgainstPush('See utils/thing.ts', {
      removed: ['old/utils/thing.ts'],
      present: ['new/utils/thing.ts'],
    });
    expect(verdict?.verdict).toBe('ambiguous');
  });

  it('a removal outranks a corroboration in the same push, but ambiguity outranks both', () => {
    const body = 'Read lib/a/one.ts and lib/b/two.ts before editing.';
    expect(
      judgeAtomAgainstPush(body, {
        removed: ['src/lib/a/one.ts'],
        present: ['src/lib/b/two.ts'],
      })?.verdict
    ).toBe('contradicted');
    expect(
      judgeAtomAgainstPush(body, {
        removed: ['x/lib/a/one.ts', 'y/lib/a/one.ts'],
        present: ['src/lib/b/two.ts'],
      })?.verdict
    ).toBe('ambiguous');
  });

  it('returns null: not a verdict: when the push touched nothing this atom names', () => {
    expect(
      judgeAtomAgainstPush('Always use named exports in lib/kg/atom-keys.ts', {
        removed: ['notes/somewhere/else.md'],
        present: ['README.md'],
      })
    ).toBeNull();
  });

  it('returns null for a rule that names no path at all', () => {
    expect(
      judgeAtomAgainstPush('Never use the any type.', {
        removed: ['a/b/c.ts'],
        present: [],
      })
    ).toBeNull();
  });
});

describe('foldChangedPaths: last word wins', () => {
  it('added then removed across two commits reads as REMOVED', () => {
    const folded = foldChangedPaths([
      { added: ['src/a.ts'] },
      { removed: ['src/a.ts'] },
    ]);
    expect(folded.removed).toEqual(['src/a.ts']);
    expect(folded.present).toEqual([]);
  });

  // MUTATION: union the arrays without ordering, so a file sitting in the tree is
  // reported deleted, and subject-death auto-retires on exactly that.
  it('removed then re-added across two commits reads as PRESENT', () => {
    const folded = foldChangedPaths([
      { removed: ['src/a.ts'] },
      { added: ['src/a.ts'] },
    ]);
    expect(folded.removed).toEqual([]);
    expect(folded.present).toEqual(['src/a.ts']);
  });

  it('folds modified into present and tolerates absent arrays', () => {
    const folded = foldChangedPaths([{ modified: ['src/b.ts'] }, {}]);
    expect(folded.present).toEqual(['src/b.ts']);
    expect(folded.removed).toEqual([]);
  });
});
