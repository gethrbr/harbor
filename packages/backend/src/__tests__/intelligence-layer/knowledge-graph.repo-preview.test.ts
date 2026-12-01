jest.mock('@/lib/utils/metrics.util', () => ({
  counter: jest.fn(),
  gauge: jest.fn(),
  histogram: jest.fn(),
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import type { WorkspaceManifestEntry } from '@/lib/types/knowledge-graph';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';
import {
  STORED_FACT_ATOM_TYPE,
  STORED_FACT_ID_KEY,
} from '@/lib/kg/stored-values';

const WS = 'ws_fleet';
const FRONTEND = 'proj_frontend';
const PLATFORM = 'proj_platform';
const USER = 'user_1';

type LoaderResult = {
  manifest: { atoms: WorkspaceManifestEntry[] };
  etag: string;
  redactedCount: number;
} | null;

let clock = 0;

function atom(
  id: string,
  tags: string[],
  extra: Partial<WorkspaceManifestEntry> = {}
): WorkspaceManifestEntry {
  clock += 1;
  return {
    id,
    tags,
    reverted: false,
    type: 'convention',
    body: `body of ${id}`,
    confidence: 0.9,
    // Distinct and increasing, so `selectAlwaysOnAtoms`'s oldest-first order is
    // deterministic rather than insertion order by accident.
    created: new Date(Date.UTC(2026, 0, 1, 0, 0, clock)).toISOString(),
    ...extra,
  } as WorkspaceManifestEntry;
}

/**
 * 3 workspace-wide · 2 Frontend · 1 Platform · 1 seed · 1 forged scope.
 * so in a Frontend repo: ① 3 · ② +2 = 5.
 */
const MANIFEST: WorkspaceManifestEntry[] = [
  atom('w1', ['scope:workspace']),
  atom('w2', ['scope:workspace']),
  atom('w3', []), // untagged reads as workspace-wide, per the filter
  atom('f1', [`scope:project:${FRONTEND}`]),
  atom('f2', [`scope:project:${FRONTEND}`], {
    type: STORED_FACT_ATOM_TYPE,
    [STORED_FACT_ID_KEY]: 'f2',
  } as Partial<WorkspaceManifestEntry>),
  atom('p1', [`scope:project:${PLATFORM}`]),
  atom('seed', ['scope:workspace'], { isSeed: true } as never),
  atom('forged', ['scope:galaxy:andromeda']),
];

function serviceWith(loaded: LoaderResult) {
  const kg = new KnowledgeGraphService({} as never);
  const calls = { loads: 0 };
  (
    kg as unknown as {
      loadWorkspaceManifestForRecall: () => Promise<LoaderResult>;
    }
  ).loadWorkspaceManifestForRecall = async () => {
    calls.loads += 1;
    return loaded;
  };
  return { kg, calls };
}

const PRINCIPAL = { userId: USER } as never;

function preview(atoms: WorkspaceManifestEntry[], spaceId: string | null) {
  const { kg, calls } = serviceWith({
    manifest: { atoms },
    etag: 'e',
    redactedCount: 0,
  });
  return {
    calls,
    result: kg.previewRepoContext({
      workspaceId: WS,
      principal: PRINCIPAL,
      spaceId,
    }),
  };
}

describe('previewRepoContext: the rungs', () => {
  it('splits reach into nested rungs that sum to the total', async () => {
    const { result } = preview(MANIFEST, FRONTEND);
    const { reach } = await result;

    expect(reach.workspaceOnly).toBe(3);
    expect(reach.space).toBe(2);
    expect(reach.total).toBe(5);
    // The page prints these four as an addition; if they stop adding up the
    // screen is lying about its own arithmetic.
    expect(reach.workspaceOnly + reach.space + reach.thisRepo).toBe(
      reach.total
    );
  });

  it('has no repo rung, and it is 0 because it CANNOT be anything else', async () => {
    const { result } = preview(MANIFEST, FRONTEND);
    // Not "nothing is scoped here yet": a Convention carries one spaceId and
    // there is no `scope:repo:` arm. Multi-target reach is what makes this writable.
    expect((await result).reach.thisRepo).toBe(0);
  });

  it('drops seeds and forged scopes, and reports the pool they came from', async () => {
    const { result } = preview(MANIFEST, FRONTEND);
    const p = await result;

    // `forged` carries an unrecognized `scope:` prefix and fails CLOSED.
    expect(p.reach.total).toBe(5);
    expect(p.workspaceAtoms).toBe(MANIFEST.length - 1);
  });

  it('gives an unbound repo the workspace rung', async () => {
    const { result } = preview(MANIFEST, null);
    const { reach } = await result;

    expect(reach.workspaceOnly).toBe(3);
    expect(reach.space).toBe(0);
    // A page, never an empty state.
    expect(reach.total).toBe(3);
  });

  it('reads the manifest ONCE for all three rungs', async () => {
    const { calls, result } = preview(MANIFEST, FRONTEND);
    await result;
    expect(calls.loads).toBe(1);
  });

  it('returns zeros for a cold workspace rather than throwing', async () => {
    const { kg } = serviceWith(null);
    const p = await kg.previewRepoContext({
      workspaceId: WS,
      principal: PRINCIPAL,
      spaceId: FRONTEND,
    });

    expect(p.reach.total).toBe(0);
    expect(p.alwaysOn.block).toBe('');
    expect(p.alwaysOn.injected).toBe(0);
  });

  it('passes the ACL redaction count through instead of swallowing it', async () => {
    const { kg } = serviceWith({
      manifest: { atoms: MANIFEST },
      etag: 'e',
      redactedCount: 7,
    });
    const p = await kg.previewRepoContext({
      workspaceId: WS,
      principal: PRINCIPAL,
      spaceId: FRONTEND,
    });
    expect(p.redactedAtoms).toBe(7);
  });
});

describe('previewRepoContext: the always-on block and its second ceiling', () => {
  const pinned = (id: string, tags: string[], body?: string) =>
    atom(id, tags, { alwaysInject: true, ...(body ? { body } : {}) } as never);

  it('renders the block through the real renderer, atoms and all', async () => {
    const atoms = [
      ...MANIFEST,
      pinned('a1', ['scope:workspace']),
      pinned('a2', [`scope:project:${FRONTEND}`]),
    ];
    const p = await preview(atoms, FRONTEND).result;

    expect(p.alwaysOn.injected).toBe(2);
    expect(p.alwaysOn.pinnedInScope).toBe(2);
    expect(p.alwaysOn.atoms.map((a) => a.id)).toEqual(['a1', 'a2']);
    expect(p.alwaysOn.block).toContain('<knowledge_graph>');
    expect(p.alwaysOn.block).toContain('Always-On Rules');
    expect(p.alwaysOn.block).toContain('body of a1');
    expect(p.alwaysOn.chars).toBeGreaterThan(0);
  });

  it('scopes always-on like everything else: another Space’s pin never injects', async () => {
    const atoms = [...MANIFEST, pinned('other', [`scope:project:${PLATFORM}`])];
    const p = await preview(atoms, FRONTEND).result;

    expect(p.alwaysOn.injected).toBe(0);
    expect(p.alwaysOn.block).toBe('');
  });

  it('truncates at the RULE cap and says how many it dropped', async () => {
    const atoms = [
      ...MANIFEST,
      ...Array.from({ length: 8 }, (_, i) =>
        pinned(`pin${i}`, ['scope:workspace'], 'short')
      ),
    ];
    const p = await preview(atoms, FRONTEND).result;

    expect(p.alwaysOn.capRules).toBe(5);
    expect(p.alwaysOn.injected).toBe(5);
    // The number that makes the loss visible. Without this pair the page shows
    // five rules and a workspace that pinned eight never finds out.
    expect(p.alwaysOn.pinnedInScope).toBe(8);
    expect(p.alwaysOn.pinnedInScope).toBeGreaterThan(p.alwaysOn.injected);
  });

  it('truncates at the CHAR cap too: a long rule costs its neighbours', async () => {
    const atoms = [
      ...MANIFEST,
      pinned('long1', ['scope:workspace'], 'x'.repeat(500)),
      pinned('long2', ['scope:workspace'], 'y'.repeat(500)),
      pinned('long3', ['scope:workspace'], 'z'.repeat(500)),
    ];
    const p = await preview(atoms, FRONTEND).result;

    expect(p.alwaysOn.capChars).toBe(800);
    expect(p.alwaysOn.injected).toBe(1);
    expect(p.alwaysOn.pinnedInScope).toBe(3);
    expect(p.alwaysOn.atoms.map((a) => a.id)).toEqual(['long1']);
  });

  it('ignores a reverted pin', async () => {
    const atoms = [
      ...MANIFEST,
      atom('dead', ['scope:workspace'], {
        alwaysInject: true,
        reverted: true,
      } as never),
    ];
    const p = await preview(atoms, FRONTEND).result;

    expect(p.alwaysOn.pinnedInScope).toBe(0);
    expect(p.alwaysOn.injected).toBe(0);
  });
});

describe('previewRepoContext: byType', () => {
  it('breaks the eligible set down by atom type', async () => {
    const p = await preview(MANIFEST, FRONTEND).result;
    // 4 conventions (w1 w2 w3 f1) + 1 fact (f2).
    expect(p.byType).toEqual({ convention: 4, [STORED_FACT_ATOM_TYPE]: 1 });
  });
});

describe('previewRepoContext: the uncited list', () => {
  const ids = (rows: { id: string }[]) => rows.map((r) => r.id).sort();

  it('returns nothing when the caller asks about nothing', async () => {
    const { result } = preview(MANIFEST, FRONTEND);
    expect((await result).uncited).toEqual([]);
  });

  it('drops a candidate that is no longer in scope for this repo', async () => {
    // `p1` is Platform-scoped; a Frontend repo was served it before someone
    // re-scoped it. The log still remembers, the filter does not.
    const { kg } = serviceWith({
      manifest: { atoms: MANIFEST },
      etag: 'e',
      redactedCount: 0,
    });
    const out = await kg.previewRepoContext({
      workspaceId: WS,
      principal: PRINCIPAL,
      spaceId: FRONTEND,
      uncitedCandidateIds: ['w1', 'f1', 'p1'],
    });
    expect(ids(out.uncited)).toEqual(['f1', 'w1']);
  });

  it('drops a forged scope and a seed even when the log names them', async () => {
    // The list is *what a session in this repo actually gets*, so an id the log
    // names but the filter drops must not be offered a verb.
    const { kg } = serviceWith({
      manifest: { atoms: MANIFEST },
      etag: 'e',
      redactedCount: 0,
    });
    const out = await kg.previewRepoContext({
      workspaceId: WS,
      principal: PRINCIPAL,
      spaceId: FRONTEND,
      uncitedCandidateIds: ['w1', 'forged', 'seed'],
    });
    expect(ids(out.uncited)).toEqual(['w1']);
  });

  it('carries the reach and the editable row each verb needs', async () => {
    const { kg } = serviceWith({
      manifest: { atoms: MANIFEST },
      etag: 'e',
      redactedCount: 0,
    });
    const out = await kg.previewRepoContext({
      workspaceId: WS,
      principal: PRINCIPAL,
      spaceId: FRONTEND,
      uncitedCandidateIds: ['w1', 'f1', 'f2'],
    });
    const byId = new Map(out.uncited.map((r) => [r.id, r]));
    // Workspace-wide: no target to drop, so the row will offer scoping.
    expect(byId.get('w1')!.reach).toEqual({ kind: 'workspace' });
    // Space-tagged: this is the set the verb subtracts from.
    expect(byId.get('f1')!.reach).toEqual({
      kind: 'spaces',
      spaceIds: [FRONTEND],
    });
    // The entity is what a re-scope writes to, and it is kind-specific.
    expect(byId.get('f2')!.entity?.kind).toBe(STORED_FACT_ATOM_TYPE);
    expect(byId.get('f1')!.entity?.kind).toBe('convention');
  });

  it('reads in the same order as the scoped set, not the caller’s order', async () => {
    const { kg } = serviceWith({
      manifest: { atoms: MANIFEST },
      etag: 'e',
      redactedCount: 0,
    });
    const out = await kg.previewRepoContext({
      workspaceId: WS,
      principal: PRINCIPAL,
      spaceId: FRONTEND,
      uncitedCandidateIds: ['f1', 'w3', 'w1'],
    });
    expect(out.uncited.map((r) => r.id)).toEqual(['w1', 'w3', 'f1']);
  });
});
