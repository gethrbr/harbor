jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));
jest.mock('@/lib/utils/metrics.util', () => ({
  counter: jest.fn(),
  gauge: jest.fn(),
  histogram: jest.fn(),
}));

import {
  anonymousPrincipal,
  systemPrincipal,
  type RecallPrincipal,
} from '@/lib/kg/atom-acl';
import type { ManifestEntry } from '@/lib/types/knowledge-graph';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';

describe('principal constructors carry an audience', () => {
  it('systemPrincipal is internal machinery, never an egress', () => {
    const p = systemPrincipal('nightly-decay');
    expect(p.audience).toBe('internal');
  });

  it('anonymousPrincipal cannot be built without naming its audience', () => {
    expect(anonymousPrincipal('model').audience).toBe('model');
    expect(anonymousPrincipal('human').audience).toBe('human');
  });
});

interface RedactAccessor {
  redactForPrincipal<T extends ManifestEntry>(
    atoms: readonly T[],
    principal: RecallPrincipal
  ): { atoms: T[]; redactedCount: number };
}

function redact(
  atoms: ManifestEntry[],
  principal: RecallPrincipal
): { atoms: ManifestEntry[]; redactedCount: number } {
  const svc = new KnowledgeGraphService({} as never);
  return (svc as unknown as RedactAccessor).redactForPrincipal(
    atoms,
    principal
  );
}

function atom(id: string, extra: Record<string, unknown> = {}): ManifestEntry {
  return {
    id,
    type: 'convention',
    body: 'b',
    tags: [],
    ...extra,
  } as unknown as ManifestEntry;
}

function userPrincipal(audience: 'human' | 'model'): RecallPrincipal {
  return {
    kind: 'user',
    audience,
    userId: 'u1',
    workspaceIds: ['w1'],
    spaceIds: ['p1'],
  };
}

describe('redactForPrincipal: nothing is withheld for where it came from', () => {
  const corpus = [
    atom('in-product'),
    atom('github-unstamped', {
      provenance: {
        origin: 'connector',
        connectorId: 'github',
        pr: 'gethrbr/harbor#85',
      },
    }),
    atom('slack-restricted', {
      provenance: { origin: 'slack', connectorId: 'slack' },
      sourceVisibility: 'RESTRICTED',
    }),
    atom('linear-public', {
      provenance: { origin: 'linear', connectorId: 'linear' },
      sourceVisibility: 'PUBLIC',
    }),
  ];
  const ids = corpus.map((a) => a.id);

  it.each(['model', 'human'] as const)(
    'serves every atom to a %s audience and counts none as redacted',
    (audience) => {
      const out = redact(corpus, userPrincipal(audience));
      expect(out.atoms.map((a) => a.id)).toEqual(ids);
      expect(out.redactedCount).toBe(0);
    }
  );

  it('serves every atom to internal machinery', () => {
    const out = redact(corpus, systemPrincipal('reconcile'));
    expect(out.atoms.map((a) => a.id)).toEqual(ids);
    expect(out.redactedCount).toBe(0);
  });
});
