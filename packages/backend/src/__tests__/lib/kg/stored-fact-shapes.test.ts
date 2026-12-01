/**
 * A fact keeps the names existing data holds (`lib/kg/stored-values.ts`): its
 * atom type and its id key in every atom entry, file and outbox payload. These
 * cases read data written before the code called the kind "Fact", and write
 * new data the same way, so nothing stored needs a migration.
 */
jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { ContextScopeLevel } from '@prisma/client';

import {
  STORED_FACT_ATOM_TYPE,
  STORED_FACT_ID_KEY,
} from '@/lib/kg/stored-values';
import { isFactAtom, type ManifestEntry } from '@/lib/types/knowledge-graph';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';
import { factUpsertPayload } from '@/services/recommendation/types';

/** An atom file as the object-store copy holds it today: written before the rename. */
const EXISTING_ATOM_FILE = `---
{
  "schemaVersion": 1,
  "type": "team-memory",
  "id": "ka_tmem_tm_1",
  "teamMemoryId": "tm_1",
  "workspaceId": "ws_1",
  "tags": ["scope:workspace"],
  "confidence": 0.85,
  "reverted": false,
  "edges": [],
  "created": "2026-10-01T00:00:00.000Z",
  "lastAccessedAt": "2026-10-01T00:00:00.000Z"
}
---
Deploys freeze on Fridays.`;

/** One manifest entry as an object-store manifest and `kg_atoms.body` hold it today. */
const EXISTING_MANIFEST = JSON.stringify({
  atoms: [
    {
      schemaVersion: 1,
      type: 'team-memory',
      id: 'ka_tmem_tm_2',
      teamMemoryId: 'tm_2',
      workspaceId: 'ws_1',
      tags: [],
      body: 'The orders service owns invoices.',
      confidence: 0.85,
      reverted: false,
      edges: [],
      created: '2026-10-01T00:00:00.000Z',
      lastAccessedAt: '2026-10-01T00:00:00.000Z',
    },
  ],
});

const kg = new KnowledgeGraphService({} as never);

describe('a fact in data written before the rename', () => {
  it('reads an existing atom file: a fact, with its id', () => {
    const entry = kg.parseAtomFile(EXISTING_ATOM_FILE);
    expect(isFactAtom(entry)).toBe(true);
    if (!isFactAtom(entry)) return;
    expect(entry[STORED_FACT_ID_KEY]).toBe('tm_1');
    expect(entry.body).toBe('Deploys freeze on Fridays.');
  });

  it('reads an existing manifest entry: a fact, with its id', () => {
    const [entry] = (
      JSON.parse(EXISTING_MANIFEST) as { atoms: ManifestEntry[] }
    ).atoms;
    expect(isFactAtom(entry)).toBe(true);
    if (!isFactAtom(entry)) return;
    expect(entry[STORED_FACT_ID_KEY]).toBe('tm_2');
  });
});

describe('a fact written now', () => {
  it('writes the atom file under the names existing files use, and reads it back', () => {
    const entry = kg.parseAtomFile(EXISTING_ATOM_FILE);
    const written = kg.serializeAtomFile(entry);
    expect(written).toContain(`"type": "${STORED_FACT_ATOM_TYPE}"`);
    expect(written).toContain(`"${STORED_FACT_ID_KEY}": "tm_1"`);
    expect(written).not.toContain('"factId"');
    const again = kg.parseAtomFile(written);
    expect(isFactAtom(again) && again[STORED_FACT_ID_KEY]).toBe('tm_1');
  });

  it('puts the id in the outbox payload under the stored key', () => {
    const payload = factUpsertPayload(
      { workspaceId: 'ws_1', provenance: null, expiresAt: null },
      {
        id: 'tm_3',
        name: 'Orders',
        content: 'Owns invoices.',
        type: 'REFERENCE',
        category: 'OTHER',
      } as never,
      { scopeLevel: ContextScopeLevel.WORKSPACE, spaceId: null } as never,
      false
    );
    expect(payload[STORED_FACT_ID_KEY]).toBe('tm_3');
    expect(payload).not.toHaveProperty('factId');
  });
});
