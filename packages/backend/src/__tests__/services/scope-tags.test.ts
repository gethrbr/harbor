const loggerWarn = jest.fn();
jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: loggerWarn,
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import {
  deriveScopeTags,
  evaluateScopeTags,
  readAtomReach,
} from '@/services/scope-tags';

/** The retired fail-closed sentinel. Real atoms in the object store still carry it. */
const LEGACY_NO_ORIGINATOR_TAG = 'scope:user:__no_originator__';

const ALICE = 'usr_alice';
const BOB = 'usr_bob';
const ENGINEERING = 'proj_engineering';
const DESIGN = 'proj_design';
const SALES = 'proj_sales';

beforeEach(() => jest.clearAllMocks());

describe('deriveScopeTags: the write half', () => {
  it('tags a workspace atom with exactly one tag', () => {
    expect(deriveScopeTags({ scopeLevel: 'WORKSPACE' })).toEqual([
      'scope:workspace',
    ]);
  });

  it('tags a single-target space atom exactly as the single-target writer did', () => {
    expect(
      deriveScopeTags({ scopeLevel: 'PROJECT', spaceId: ENGINEERING })
    ).toEqual([`scope:project:${ENGINEERING}`]);
  });

  it('emits ONE tag PER TARGET for a multi-target atom', () => {
    expect(
      deriveScopeTags({
        scopeLevel: 'PROJECT',
        spaceIds: [ENGINEERING, DESIGN],
        spaceId: ENGINEERING,
      })
    ).toEqual([`scope:project:${ENGINEERING}`, `scope:project:${DESIGN}`]);
  });

  it('unions the legacy mirror column in, so a single-target row keeps its reach', () => {
    // `spaceIds = []` + `spaceId` set is the shape a single-target row has.
    expect(
      deriveScopeTags({
        scopeLevel: 'PROJECT',
        spaceIds: [],
        spaceId: DESIGN,
      })
    ).toEqual([`scope:project:${DESIGN}`]);
  });

  it('does not duplicate a target named by both columns', () => {
    expect(
      deriveScopeTags({
        scopeLevel: 'PROJECT',
        spaceIds: [ENGINEERING, DESIGN],
        spaceId: DESIGN,
      })
    ).toEqual([`scope:project:${ENGINEERING}`, `scope:project:${DESIGN}`]);
  });

  it('does not cap the target list: forty Spaces means forty tags', () => {
    const forty = Array.from({ length: 40 }, (_, i) => `proj_${i}`);
    expect(
      deriveScopeTags({ scopeLevel: 'PROJECT', spaceIds: forty })
    ).toHaveLength(40);
  });

  it('falls back to workspace for a PROJECT row that names no space', () => {
    expect(deriveScopeTags({ scopeLevel: 'PROJECT', spaceIds: [] })).toEqual([
      'scope:workspace',
    ]);
  });

  describe('there is no personal rung left to write', () => {
    it('no kind narrows an atom to a user', () => {
      for (const kind of ['CONVENTION', 'PATTERN', 'GOTCHA', undefined]) {
        expect(deriveScopeTags({ scopeLevel: 'WORKSPACE', kind })).toEqual([
          'scope:workspace',
        ]);
      }
    });

    it('a space target survives: nothing outranks it any more', () => {
      expect(
        deriveScopeTags({
          scopeLevel: 'PROJECT',
          spaceIds: [ENGINEERING, DESIGN],
          kind: 'CONVENTION',
        })
      ).toEqual([`scope:project:${ENGINEERING}`, `scope:project:${DESIGN}`]);
      expect(loggerWarn).not.toHaveBeenCalled();
    });
  });
});

describe('evaluateScopeTags: the read half', () => {
  it('allows an atom with no scope tag at all', () => {
    expect(evaluateScopeTags(['code'], {}).allowed).toBe(true);
  });

  it('allows a workspace atom regardless of chain', () => {
    expect(evaluateScopeTags(['scope:workspace'], {}).allowed).toBe(true);
  });

  it('matches a single-target space atom on the chain space', () => {
    const tags = [`scope:project:${ENGINEERING}`];
    expect(evaluateScopeTags(tags, { spaceId: ENGINEERING }).allowed).toBe(
      true
    );
    expect(evaluateScopeTags(tags, { spaceId: DESIGN }).allowed).toBe(false);
    expect(evaluateScopeTags(tags, {}).allowed).toBe(false);
  });

  it('matches a single-target space atom through the plural chain (Everything ask)', () => {
    expect(
      evaluateScopeTags([`scope:project:${DESIGN}`], {
        spaceIds: [ENGINEERING, DESIGN],
      }).allowed
    ).toBe(true);
  });

  describe('space tags are ADDITIVE, the point of a list', () => {
    const tags = [`scope:project:${ENGINEERING}`, `scope:project:${DESIGN}`];

    it('serves a multi-target atom in EVERY target', () => {
      expect(evaluateScopeTags(tags, { spaceId: ENGINEERING }).allowed).toBe(
        true
      );
      expect(evaluateScopeTags(tags, { spaceId: DESIGN }).allowed).toBe(true);
    });

    it('does NOT serve it in a space it does not name', () => {
      expect(evaluateScopeTags(tags, { spaceId: SALES }).allowed).toBe(false);
    });

    it('reaches the SECOND target too: the tag a `.find()` would have hidden', () => {
      // The single-tag reader returned false here: `.find()` took `scope:project:ENGINEERING`
      // and the Design tag was invisible. That silence is why the filter
      // and the tags changed in one step.
      expect(evaluateScopeTags(tags, { spaceId: DESIGN }).allowed).toBe(true);
    });
  });

  describe('fails closed on an unrecognized tag', () => {
    it.each([['scope:tenant:acme'], ['scope:'], ['scope:project:']])(
      'drops %s and hands the tag back for logging',
      (tag) => {
        const decision = evaluateScopeTags([tag], {
          spaceId: ENGINEERING,
          userId: ALICE,
        });
        expect(decision.allowed).toBe(false);
        expect(decision.unrecognizedTag).toBe(tag);
      }
    );

    it('drops an atom whose OTHER tags are fine: one bad tag poisons the atom', () => {
      // Strictly more conservative than the single-tag `.find()`, which would have
      // taken whichever tag came first. An unknown narrowing signal we cannot
      // interpret is not a licence to serve.
      const decision = evaluateScopeTags(
        [`scope:project:${ENGINEERING}`, 'scope:tenant:acme'],
        { spaceId: ENGINEERING }
      );
      expect(decision.allowed).toBe(false);
      expect(decision.unrecognizedTag).toBe('scope:tenant:acme');
    });
  });
});

describe('the legacy personal tag publishes rather than hides', () => {
  const legacyPersonal = [`scope:user:${ALICE}`];
  const coTagged = [`scope:user:${ALICE}`, `scope:project:${ENGINEERING}`];

  it('serves a legacy personal atom to any caller', () => {
    expect(
      evaluateScopeTags(legacyPersonal, { spaceId: ENGINEERING }).allowed
    ).toBe(true);
  });

  it('serves it to an unattributed session too: never dropped', () => {
    const decision = evaluateScopeTags(legacyPersonal, {});
    expect(decision.allowed).toBe(true);
    expect(decision.unrecognizedTag).toBeNull();
  });

  it('serves a co-tagged atom in a space it does not name', () => {
    expect(evaluateScopeTags(coTagged, { spaceId: DESIGN }).allowed).toBe(true);
  });

  it('serves the retired no-originator sentinel, which hid from everyone', () => {
    for (const chain of [{}, { spaceId: ENGINEERING }]) {
      expect(evaluateScopeTags([LEGACY_NO_ORIGINATOR_TAG], chain).allowed).toBe(
        true
      );
    }
  });
});

describe('readAtomReach', () => {
  it('reads no scope tags as workspace-wide, exactly as the filter allows them', () => {
    expect(readAtomReach([])).toEqual({ kind: 'workspace' });
    expect(readAtomReach(['typescript', 'testing'])).toEqual({
      kind: 'workspace',
    });
    expect(readAtomReach(['scope:workspace'])).toEqual({ kind: 'workspace' });
  });

  it('reads several space tags as the SET a target can be dropped from', () => {
    expect(
      readAtomReach([
        `scope:project:${ENGINEERING}`,
        `scope:project:${DESIGN}`,
        'unrelated',
      ])
    ).toEqual({ kind: 'spaces', spaceIds: [ENGINEERING, DESIGN] });
  });

  it('reads a legacy user scope as workspace, agreeing with the filter', () => {
    expect(
      readAtomReach([`scope:user:${ALICE}`, `scope:project:${ENGINEERING}`])
    ).toEqual({ kind: 'workspace' });
    expect(
      readAtomReach([LEGACY_NO_ORIGINATOR_TAG, 'scope:workspace'])
    ).toEqual({ kind: 'workspace' });
  });

  it('reports an unrecognised tag rather than falling through to workspace', () => {
    // The filter fails CLOSED on these; reading them as workspace-wide would be
    // the widest possible answer to the narrowest possible signal.
    expect(readAtomReach(['scope:galaxy:1'])).toEqual({
      kind: 'unrecognized',
      tag: 'scope:galaxy:1',
    });
  });

  it('agrees with the filter on every shape it classifies', () => {
    const chain = { spaceId: ENGINEERING };
    const cases: string[][] = [
      [],
      ['scope:workspace'],
      [`scope:project:${ENGINEERING}`],
      [`scope:project:${SALES}`],
      [`scope:project:${SALES}`, `scope:project:${ENGINEERING}`],
      [`scope:user:${BOB}`],
      [`scope:user:${ALICE}`],
      [`scope:user:${ALICE}`, `scope:project:${ENGINEERING}`],
      [LEGACY_NO_ORIGINATOR_TAG],
      ['scope:galaxy:1'],
    ];
    for (const tags of cases) {
      const reach = readAtomReach(tags);
      const allowed = evaluateScopeTags(tags, chain).allowed;
      const predicted =
        reach.kind === 'workspace'
          ? true
          : reach.kind === 'spaces'
            ? reach.spaceIds.includes(ENGINEERING)
            : false;
      expect({ tags, predicted }).toEqual({ tags, predicted: allowed });
    }
  });
});
