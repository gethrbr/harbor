/**
 * Memories, `/v1/workspaces/:id/context/memories`, end to end on the test
 * database: create, list, edit, archive, the bulk status and scope moves, and
 * the refusal to activate a draft that still waits in Review.
 */
import { prisma } from '@/lib/utils/db';

import { signedInApp, type SignedInApp } from '../helpers/signed-in-app';

let app: SignedInApp;
let base: string;

beforeAll(async () => {
  app = await signedInApp('memories');
  base = `/v1/workspaces/${app.workspaceId}/context/memories`;
});

afterAll(async () => {
  await app.close();
});

interface MemoryRow {
  id: string;
  name: string;
  status: string;
  scopeLevel: string;
  spaceId: string | null;
}

async function create(name: string, extra: object = {}): Promise<MemoryRow> {
  const res = await app.post(base, {
    name,
    description: `About ${name}`,
    content: `The full text of ${name}, long enough to store.`,
    type: 'PROJECT',
    category: 'ARCHITECTURE',
    ...extra,
  });
  expect(res.status).toBe(201);
  return res.body.data as MemoryRow;
}

const MISSING = 'clmissingmemory00000000000';

describe('memories', () => {
  it('creates a workspace memory and lists it', async () => {
    const memory = await create('Billing service owner');

    // A memory with no status given starts as a draft.
    expect(memory).toMatchObject({
      status: 'DRAFT',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
    });
    const list = await app.get(base);
    expect(list.status).toBe(200);
    expect((list.body.data as MemoryRow[]).map((m) => m.id)).toContain(
      memory.id
    );
  });

  it('creates a memory inside a Space and filters the list by it', async () => {
    const memory = await create('Space-only memory', {
      scopeLevel: 'PROJECT',
      spaceId: app.spaceId,
    });

    expect(memory.spaceId).toBe(app.spaceId);
    const list = await app.get(
      `${base}?scopeLevel=PROJECT&spaceId=${app.spaceId}`
    );
    expect((list.body.data as MemoryRow[]).map((m) => m.id)).toEqual([
      memory.id,
    ]);
  });

  it('edits a memory and records the edit', async () => {
    const memory = await create('Deploy window');

    const res = await app.patch(`${base}/${memory.id}`, {
      name: 'Deploy window (Tuesdays)',
    });

    expect(res.status).toBe(200);
    const row = await prisma.fact.findUniqueOrThrow({
      where: { id: memory.id },
    });
    expect(row.name).toBe('Deploy window (Tuesdays)');
  });

  it('refuses to activate a draft whose proposal still waits in Review', async () => {
    const memory = await create('Pending proposal memory', { status: 'DRAFT' });
    const proposal = await prisma.recommendation.create({
      data: {
        workspaceId: app.workspaceId,
        body: 'Pending proposal memory',
        status: 'PENDING',
      },
    });
    await prisma.fact.update({
      where: { id: memory.id },
      data: { recommendationId: proposal.id },
    });

    const res = await app.patch(`${base}/${memory.id}`, { status: 'ACTIVE' });

    expect(res.status).toBe(409);
    expect(res.body.message).toContain('still waiting in the review queue');
  });

  it('archives a memory', async () => {
    const memory = await create('Old on-call rota');

    const res = await app.del(`${base}/${memory.id}`);

    expect(res.status).toBe(200);
    const row = await prisma.fact.findUniqueOrThrow({
      where: { id: memory.id },
    });
    expect(row.status).toBe('ARCHIVED');
  });

  it('archives several memories and moves several into a Space', async () => {
    const one = await create('Bulk one memory');
    const two = await create('Bulk two memory');

    const archived = await app.patch(`${base}/bulk-status`, {
      ids: [one.id, two.id],
      status: 'ARCHIVED',
    });
    expect(archived.status).toBe(200);
    expect(archived.body.data.updated).toBe(2);

    const moved = await app.patch(`${base}/bulk-rescope`, {
      ids: [one.id, two.id],
      scopeLevel: 'PROJECT',
      spaceId: app.spaceId,
    });
    expect(moved.status).toBe(200);
    const rows = await prisma.fact.findMany({
      where: { id: { in: [one.id, two.id] } },
    });
    expect(rows.every((r) => r.spaceId === app.spaceId)).toBe(true);
  });

  it('answers 404 for writes to a memory that does not exist', async () => {
    expect(
      (await app.patch(`${base}/${MISSING}`, { name: 'Nothing here' })).status
    ).toBe(404);
    expect((await app.del(`${base}/${MISSING}`)).status).toBe(404);
    expect(
      (
        await app.patch(`${base}/bulk-status`, {
          ids: [MISSING],
          status: 'ACTIVE',
        })
      ).status
    ).toBe(404);
    expect(
      (
        await app.patch(`${base}/bulk-rescope`, {
          ids: [MISSING],
          scopeLevel: 'WORKSPACE',
        })
      ).status
    ).toBe(404);
  });
});
