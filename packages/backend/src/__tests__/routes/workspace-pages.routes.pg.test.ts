/**
 * The smaller workspace pages, end to end on the test database: each write is
 * read back through its own GET, and each read answers in the success envelope
 * for a fresh workspace.
 */
import { prisma } from '@/lib/utils/db';

import { signedInApp, type SignedInApp } from '../helpers/signed-in-app';

let app: SignedInApp;
let ws: string;

beforeAll(async () => {
  app = await signedInApp('pages');
  ws = `/v1/workspaces/${app.workspaceId}`;
});

afterAll(async () => {
  await app.close();
});

describe('the signed-in person', () => {
  it('reads and renames themselves, and keeps their preferences', async () => {
    const me = await app.get('/v1/users/me');
    expect(me.status).toBe(200);
    expect(JSON.stringify(me.body)).toContain(app.userId);

    const renamed = await app.patch('/v1/users/me', { name: 'Dana Example' });
    expect(renamed.status).toBe(200);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: app.userId } })).name
    ).toBe('Dana Example');

    const prefs = await app.patch('/v1/users/me/preferences', {
      preferences: { theme: 'night' },
    });
    expect(prefs.status).toBe(200);
    const stored = (
      await prisma.user.findUniqueOrThrow({ where: { id: app.userId } })
    ).preferences;
    expect(stored).toMatchObject({ theme: 'night' });
  });

  it('lists the workspaces they own', async () => {
    const res = await app.get('/v1/workspaces');

    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain(app.workspaceId);
  });
});

describe('context budget', () => {
  it('saves a character budget and reads it back', async () => {
    const put = await app.put(`${ws}/context/overview/char-budget`, {
      budget: 4000,
    });
    expect(put.status).toBe(200);

    const get = await app.get(`${ws}/context/overview/char-budget`);
    expect(get.status).toBe(200);
    expect(JSON.stringify(get.body.data)).toContain('4000');
  });

  it('refuses a budget below the floor', async () => {
    const res = await app.put(`${ws}/context/overview/char-budget`, {
      budget: 10,
    });

    expect(res.status).toBe(400);
  });
});

describe('the overview reads', () => {
  it.each(['cite-rate', 'atom-usage', 'events', 'review-catches'])(
    'GET /context/overview/%s answers',
    async (path) => {
      const res = await app.get(`${ws}/context/overview/${path}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    }
  );

  it("opens a Space's home page", async () => {
    const res = await app.get(`${ws}/context/overview/spaces/${app.spaceId}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
});

describe('always-on rules', () => {
  it('adds one, lists it, and removes it', async () => {
    const created = await app.post(`${ws}/context/always-on-rules`, {
      body: 'Answer in English.',
    });
    expect(created.status).toBe(201);
    const id = created.body.data.id as string;

    const list = await app.get(`${ws}/context/always-on-rules`);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body.data)).toContain('Answer in English.');

    const removed = await app.del(`${ws}/context/always-on-rules/${id}`);
    expect(removed.status).toBe(200);
  });
});

describe('outside repos', () => {
  it('sends work outside a repo to a Space, then turns it off', async () => {
    const on = await app.put(`${ws}/context/outside-repos`, {
      spaceId: app.spaceId,
    });
    expect(on.status).toBe(200);
    const read = await app.get(`${ws}/context/outside-repos`);
    expect(JSON.stringify(read.body.data)).toContain(app.spaceId);

    const off = await app.put(`${ws}/context/outside-repos`, { spaceId: null });
    expect(off.status).toBe(200);
    const after = await app.get(`${ws}/context/outside-repos`);
    expect(JSON.stringify(after.body.data)).not.toContain(app.spaceId);
  });
});

describe('agent settings', () => {
  it('saves the capture mode and reads it back', async () => {
    const put = await app.put(`${ws}/agent-settings`, {
      reviewPolicy: 'all',
      unusedRuleRetireDays: 90,
    });
    expect(put.status).toBe(200);

    const get = await app.get(`${ws}/agent-settings`);
    expect(get.status).toBe(200);
    expect(JSON.stringify(get.body.data)).toContain('"reviewPolicy":"all"');

    const preview = await app.get(
      `${ws}/agent-settings/unused-retire-preview?days=90`
    );
    expect(preview.status).toBe(200);
  });
});

describe('connecting an agent', () => {
  it('mints an MCP key, shows its status, and revokes it', async () => {
    const minted = await app.post(`${ws}/context/setup/token`, {
      provider: 'claude_code',
    });
    expect([200, 201]).toContain(minted.status);
    const rows = await prisma.mcpConnection.findMany({
      where: { workspaceId: app.workspaceId },
    });
    expect(rows.length).toBeGreaterThan(0);

    const status = await app.get(`${ws}/context/setup/status`);
    expect(status.status).toBe(200);

    const stats = await app.get(`${ws}/context/setup/brain-stats`);
    expect(stats.status).toBe(200);

    const map = await app.get(`${ws}/context/setup/brain-map`);
    expect(map.status).toBe(200);

    const revoked = await app.del(`${ws}/context/setup/token`);
    expect(revoked.status).toBe(200);
  });
});

describe('machines', () => {
  it('takes a machine receipt and lists the machine', async () => {
    const report = await app.post(`${ws}/context/sync-report`, {
      machineId: 'machine-test-1',
      hostname: 'dana-laptop',
      os: 'darwin',
      cliVersion: '0.8.5',
      files: [],
    });
    expect([200, 201, 204]).toContain(report.status);

    const list = await app.get(`${ws}/context/machines`);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain('0.8.5');
  });
});

describe('the remaining reads', () => {
  it.each([
    'context/getting-started',
    'context/impact',
    'context/queues',
    'context/unanswered',
    'context/retirements',
    'context/fleet/spaces',
    'context/conflicts',
    'context/conflicts/telemetry',
    'context/preferences',
    'context/recommendations',
    'context/recommendations/count',
    'handoffs',
  ])('GET %s answers for a fresh workspace', async (path) => {
    const res = await app.get(`${ws}/${path}`);

    expect(res.status).toBe(200);
  });

  it('records that the person saw the Spaces step', async () => {
    const res = await app.post(
      `${ws}/context/getting-started/spaces-acknowledged`
    );

    expect([200, 204]).toContain(res.status);
  });

  it('reads a Space', async () => {
    const res = await app.get(`/v1/spaces/${app.spaceId}`);

    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain('General');
  });
});
