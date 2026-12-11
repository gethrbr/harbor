/**
 * The Graph page's reads, `/v1/kg/*`, end to end on the test database: the
 * Space list with its atom counts, a Space's manifest and the workspace's,
 * from Postgres and from the store path, and the 404 for a missing Space.
 * Request-shape refusals are left to the route validation's own tests.
 */
import { randomUUID } from 'node:crypto';

import { runContextOutboxTick } from '@/jobs/context-outbox.worker';

import { signedInApp, type SignedInApp } from '../helpers/signed-in-app';

interface ManifestBody {
  manifest: { atoms: Array<{ id: string }> } | null;
}

let app: SignedInApp;

beforeAll(async () => {
  app = await signedInApp('kg-graph');
  const created = await app.post(
    `/v1/workspaces/${app.workspaceId}/context/conventions`,
    {
      body: 'Every graph node links back to the rule that made it.',
      category: 'WORKFLOW',
      status: 'ACTIVE',
      scopeLevel: 'PROJECT',
      spaceId: app.spaceId,
    }
  );
  expect(created.status).toBe(201);
  // Write the rule into the knowledge graph, as the outbox worker does.
  for (let tick = 0; tick < 200; tick++) {
    if ((await runContextOutboxTick()).claimed === 0) break;
  }
});

afterAll(async () => {
  delete process.env.KG_PG_SOURCE_OF_TRUTH;
  await app.close();
});

afterEach(() => {
  delete process.env.KG_PG_SOURCE_OF_TRUTH;
});

describe('the Graph page reads', () => {
  it("lists the person's Spaces with how many atoms each holds", async () => {
    const res = await app.get('/v1/kg/spaces');

    expect(res.status).toBe(200);
    const mine = (
      res.body.spaces as Array<{
        id: string;
        hasManifest: boolean;
        atomCount: number | null;
      }>
    ).find((space) => space.id === app.spaceId);
    expect(mine).toMatchObject({ hasManifest: true });
    expect(mine?.atomCount).toBeGreaterThan(0);
  });

  it("serves a Space's manifest, also under the old projects path", async () => {
    const res = await app.get(`/v1/kg/spaces/${app.spaceId}/manifest`);
    const alias = await app.get(`/v1/kg/projects/${app.spaceId}/manifest`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      spaceId: app.spaceId,
      workspaceId: app.workspaceId,
    });
    expect((res.body as ManifestBody).manifest?.atoms.length).toBeGreaterThan(
      0
    );
    expect(alias.status).toBe(200);
    expect(alias.body.spaceId).toBe(app.spaceId);
  });

  it('answers 404 for a Space that does not exist', async () => {
    const res = await app.get(`/v1/kg/spaces/${randomUUID()}/manifest`);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Space not found');
  });

  it("serves the workspace's manifest with the atoms of the Spaces it can read", async () => {
    const res = await app.get(`/v1/kg/workspaces/${app.workspaceId}/manifest`);

    expect(res.status).toBe(200);
    expect(res.body.workspaceId).toBe(app.workspaceId);
    expect(res.body.manifest.schemaVersion).toBe(1);
    expect(res.body.manifest.atoms.length).toBeGreaterThan(0);
  });

  it('builds both manifests from the store when Postgres is not the source of truth', async () => {
    process.env.KG_PG_SOURCE_OF_TRUTH = 'false';

    const space = await app.get(`/v1/kg/spaces/${app.spaceId}/manifest`);
    const workspace = await app.get(
      `/v1/kg/workspaces/${app.workspaceId}/manifest`
    );

    expect(space.status).toBe(200);
    expect(space.body.spaceId).toBe(app.spaceId);
    expect(workspace.status).toBe(200);
    expect(workspace.body.workspaceId).toBe(app.workspaceId);
  });
});
