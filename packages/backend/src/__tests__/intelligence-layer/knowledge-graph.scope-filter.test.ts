/**
 * `filterWorkspaceAtomsByScope` must fail CLOSED on an unrecognized scope tag.
 *
 * The bug these lock down: the filter recognized `scope:workspace` and
 * `scope:project:*`, but returned `true` (inject) for any other `scope:`
 * prefix it didn't understand, failing OPEN. Scope tags are
 * server-generated, so an unknown prefix is a bug or a forged atom; the safe
 * default is to drop it and warn. The recognized cases are pinned here too so a
 * future refactor can't silently re-open the door.
 */

jest.mock('@/lib/utils/metrics.util', () => ({
  counter: jest.fn(),
  gauge: jest.fn(),
  histogram: jest.fn(),
}));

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

import type { WorkspaceManifestEntry } from '@/lib/types/knowledge-graph';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';

type ScopeChain = {
  workspaceId: string;
  spaceId?: string;
  spaceIds?: string[];
  userId?: string;
};
type ScopeFilter = (
  atoms: WorkspaceManifestEntry[],
  scopeChain: ScopeChain
) => WorkspaceManifestEntry[];

const WS = 'ws_scope';
const PROJ = 'proj_scope';

function atom(id: string, tags: string[]): WorkspaceManifestEntry {
  return {
    id,
    tags,
    reverted: false,
  } as unknown as WorkspaceManifestEntry;
}

function filterFor(chain: ScopeChain) {
  // filterWorkspaceAtomsByScope is private; reach it through a typed cast so we
  // test the guard in isolation rather than threading a full buildContextForRun.
  const kg = new KnowledgeGraphService({} as never);
  const filter = (
    kg as unknown as { filterWorkspaceAtomsByScope: ScopeFilter }
  ).filterWorkspaceAtomsByScope.bind(kg);
  return (atoms: WorkspaceManifestEntry[]): string[] =>
    filter(atoms, chain).map((a) => a.id);
}

beforeEach(() => jest.clearAllMocks());

describe('filterWorkspaceAtomsByScope: recognized scopes', () => {
  it('keeps untagged and scope:workspace atoms', () => {
    const ids = filterFor({ workspaceId: WS, spaceId: PROJ })([
      atom('a_untagged', ['code']),
      atom('a_workspace', ['scope:workspace', 'code']),
    ]);
    expect(ids).toEqual(['a_untagged', 'a_workspace']);
  });

  it('keeps a space-scoped atom only when the space matches', () => {
    const atoms = [
      atom('a_match', [`scope:project:${PROJ}`]),
      atom('a_other', ['scope:project:proj_other']),
    ];
    expect(filterFor({ workspaceId: WS, spaceId: PROJ })(atoms)).toEqual([
      'a_match',
    ]);
    // No space in the chain → the space-scoped atom is excluded.
    expect(filterFor({ workspaceId: WS })(atoms)).toEqual([]);
  });

  it('always drops reverted atoms regardless of scope', () => {
    const reverted = {
      id: 'a_reverted',
      tags: ['scope:workspace'],
      reverted: true,
    } as unknown as WorkspaceManifestEntry;
    expect(filterFor({ workspaceId: WS })([reverted])).toEqual([]);
  });
});

/**
 * The same precedence, exercised through the REAL filter rather than
 * the module it delegates to. `scope-tags.test.ts` pins the rule; this pins the
 * WIRING, which is the half that would silently regress if a future edit went
 * back to reading one tag.
 */
describe('multi-target reach through the real filter', () => {
  const OTHER = 'proj_other';

  it('serves a multi-target atom in every target and nowhere else', () => {
    const multi = atom('a_multi', [
      `scope:project:${PROJ}`,
      `scope:project:${OTHER}`,
    ]);

    expect(filterFor({ workspaceId: WS, spaceId: PROJ })([multi])).toEqual([
      'a_multi',
    ]);
    expect(filterFor({ workspaceId: WS, spaceId: OTHER })([multi])).toEqual([
      'a_multi',
    ]);
    expect(
      filterFor({ workspaceId: WS, spaceId: 'proj_third' })([multi])
    ).toEqual([]);
  });

  it('reaches the SECOND tag, the one a first-tag `.find()` would hide', () => {
    // The whole silent-reach-loss failure mode in one assertion: a filter that
    // took the first `scope:` tag would return false here.
    expect(
      filterFor({ workspaceId: WS, spaceId: OTHER })([
        atom('a_multi', [`scope:project:${PROJ}`, `scope:project:${OTHER}`]),
      ])
    ).toEqual(['a_multi']);
  });
});

describe('fail closed on an unrecognized scope tag', () => {
  it('DROPS an atom whose scope prefix is not recognized and warns', () => {
    const ids = filterFor({ workspaceId: WS, spaceId: PROJ })([
      atom('a_bogus', ['scope:tenant:acme']),
      atom('a_garbled', ['scope:']),
      atom('a_ok', ['scope:workspace']),
    ]);

    // Only the recognized workspace atom survives; the two malformed-scope
    // atoms fail CLOSED.
    expect(ids).toEqual(['a_ok']);
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('unrecognized scope tag'),
      expect.objectContaining({
        atomId: 'a_bogus',
        scopeTag: 'scope:tenant:acme',
      })
    );
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('unrecognized scope tag'),
      expect.objectContaining({ atomId: 'a_garbled', scopeTag: 'scope:' })
    );
  });
});
