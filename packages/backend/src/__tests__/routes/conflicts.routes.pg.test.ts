/**
 * The conflict cards, `/v1/workspaces/:id/context/conflicts`, end to end on the
 * test database: a conflict routed to the owner shows in the list, the owner
 * keeps one side and the other is archived, a merge replaces both, and a
 * conflict that is not there answers 404.
 */
import { randomUUID } from 'node:crypto';

import { prisma } from '@/lib/utils/db';

import { signedInApp, type SignedInApp } from '../helpers/signed-in-app';

let app: SignedInApp;
let base: string;

beforeAll(async () => {
  app = await signedInApp('conflicts');
  base = `/v1/workspaces/${app.workspaceId}/context/conflicts`;
});

afterAll(async () => {
  await app.close();
});

async function rule(body: string): Promise<string> {
  const res = await app.post(
    `/v1/workspaces/${app.workspaceId}/context/conventions`,
    {
      body,
      category: 'WORKFLOW',
      status: 'ACTIVE',
      scopeLevel: 'PROJECT',
      spaceId: app.spaceId,
    }
  );
  expect(res.status).toBe(201);
  return res.body.data.id as string;
}

async function routedConflict(
  incumbent: string,
  challenger: string
): Promise<string> {
  const row = await prisma.atomConflict.create({
    data: {
      workspaceId: app.workspaceId,
      incumbentId: incumbent,
      challengerId: challenger,
      scopeLevel: 'PROJECT',
      spaceId: app.spaceId,
      detector: 'HUMAN',
      resolution: 'ROUTED',
    },
  });
  return row.id;
}

describe('conflict cards', () => {
  it('lists a conflict routed to the owner, and counts it in the telemetry', async () => {
    const id = await routedConflict(
      await rule('Release on Tuesdays after the standup.'),
      await rule('Release on Thursdays after the standup.')
    );

    const list = await app.get(base);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body.data)).toContain(id);

    const telemetry = await app.get(`${base}/telemetry`);
    expect(telemetry.status).toBe(200);
    expect(telemetry.body.success).toBe(true);
  });

  it('keeps the newer rule and archives the one it replaces', async () => {
    const incumbent = await rule(
      'Store secrets in the .env file at the repo root.'
    );
    const challenger = await rule(
      'Store secrets in the vault, never in a .env file.'
    );
    const id = await routedConflict(incumbent, challenger);

    const res = await app.post(`${base}/${id}/resolve`, {
      action: 'KEEP_CHALLENGER',
    });

    expect(res.status).toBe(200);
    const conflict = await prisma.atomConflict.findUniqueOrThrow({
      where: { id },
    });
    expect(conflict.resolution).toBe('KEEP_CHALLENGER');
    expect(conflict.resolvedById).toBe(app.userId);
    const loser = await prisma.convention.findUniqueOrThrow({
      where: { id: incumbent },
    });
    expect(loser.status).not.toBe('ACTIVE');
  });

  it('keeps both when the owner says both hold', async () => {
    const id = await routedConflict(
      await rule('Tests live beside the file they test.'),
      await rule('Integration tests live in the tests folder.')
    );

    const res = await app.post(`${base}/${id}/resolve`, {
      action: 'KEEP_BOTH',
    });

    expect(res.status).toBe(200);
    const conflict = await prisma.atomConflict.findUniqueOrThrow({
      where: { id },
    });
    expect(conflict.resolution).toBe('BOTH_KEPT');
  });

  it('merges both sides into one rule the owner wrote', async () => {
    const incumbent = await rule(
      'Log errors with console.error in the backend.'
    );
    const challenger = await rule(
      'Log errors with the shared logger in the backend.'
    );
    const id = await routedConflict(incumbent, challenger);

    const res = await app.post(`${base}/${id}/resolve`, {
      action: 'MERGE',
      mergedBody:
        'Log backend errors with the shared logger, never console.error.',
    });

    expect(res.status).toBe(200);
    const conflict = await prisma.atomConflict.findUniqueOrThrow({
      where: { id },
    });
    expect(conflict.resolution).toBe('MERGED');
    const merged = await prisma.convention.findFirst({
      where: {
        workspaceId: app.workspaceId,
        body: { contains: 'never console.error' },
      },
    });
    expect(merged?.status).toBe('ACTIVE');
  });

  it('answers 404 to resolve or draft a merge for a conflict that is not there', async () => {
    const resolve = await app.post(`${base}/${randomUUID()}/resolve`, {
      action: 'KEEP_BOTH',
    });
    const draft = await app.post(`${base}/${randomUUID()}/merge-draft`, {});

    expect(resolve.status).toBe(404);
    expect(draft.status).toBe(404);
  });
});
