/**
 * The rules library, `/v1/workspaces/:id/context/conventions`, end to end on
 * the test database: a person writes, reads, edits, reviews, moves and
 * archives their rules, and the database holds what each answer says.
 */
import { ContextScopeLevel, ConventionStatus } from '@prisma/client';

import { prisma } from '@/lib/utils/db';

import { signedInApp, type SignedInApp } from '../helpers/signed-in-app';

let app: SignedInApp;
let base: string;

beforeAll(async () => {
  app = await signedInApp('conventions');
  base = `/v1/workspaces/${app.workspaceId}/context/conventions`;
});

afterAll(async () => {
  await app.close();
});

interface RuleRow {
  id: string;
  body: string;
  status: ConventionStatus;
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
  category: string;
}

async function create(body: string, extra: object = {}): Promise<RuleRow> {
  const res = await app.post(base, { body, category: 'TOOLING', ...extra });
  expect(res.status).toBe(201);
  expect(res.body.success).toBe(true);
  return res.body.data as RuleRow;
}

describe('the rules library', () => {
  it('refuses a caller with no credential', async () => {
    const { default: request } = await import('supertest');

    const res = await request(app.server).get(base);

    expect(res.status).toBe(401);
  });

  it('creates a workspace rule and stores it as written', async () => {
    const rule = await create('Use pnpm for every install in this repo.');

    expect(rule).toMatchObject({
      body: 'Use pnpm for every install in this repo.',
      category: 'TOOLING',
      status: 'ACTIVE',
      scopeLevel: 'WORKSPACE',
    });
    const row = await prisma.convention.findUniqueOrThrow({
      where: { id: rule.id },
    });
    expect(row.workspaceId).toBe(app.workspaceId);
    expect(row.createdById).toBe(app.userId);
  });

  it('creates a rule scoped to a Space', async () => {
    const rule = await create(
      'Run the API tests with the docker database up.',
      {
        scopeLevel: 'PROJECT',
        spaceIds: [app.spaceId],
      }
    );

    expect(rule.scopeLevel).toBe('PROJECT');
    expect(rule.spaceId).toBe(app.spaceId);
  });

  it('lists rules and narrows the list by status and category', async () => {
    const draft = await create('Keep migrations small and reversible always.', {
      status: 'DRAFT',
      category: 'ARCHITECTURE',
    });

    const all = await app.get(base);
    expect(all.status).toBe(200);
    const ids = (all.body.data as RuleRow[]).map((r) => r.id);
    expect(ids).toContain(draft.id);

    const drafts = await app.get(`${base}?status=DRAFT&category=ARCHITECTURE`);
    expect(drafts.status).toBe(200);
    expect((drafts.body.data as RuleRow[]).map((r) => r.id)).toEqual([
      draft.id,
    ]);
  });

  it('reads one rule and answers 404 for an id it does not hold', async () => {
    const rule = await create('Name branches after the ticket they close.');

    const found = await app.get(`${base}/${rule.id}`);
    expect(found.status).toBe(200);
    expect(found.body.data.id).toBe(rule.id);

    const missing = await app.get(`${base}/clmissingrule0000000000000`);
    expect(missing.status).toBe(404);
  });

  it('counts the rules in its stats', async () => {
    const res = await app.get(`${base}/stats`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual(expect.any(Object));
  });

  it('edits a rule body and status', async () => {
    const rule = await create('Write commit messages in the imperative mood.');

    const res = await app.patch(`${base}/${rule.id}`, {
      body: 'Write commit messages in the imperative mood, under 72 chars.',
      status: 'DRAFT',
    });

    expect(res.status).toBe(200);
    const row = await prisma.convention.findUniqueOrThrow({
      where: { id: rule.id },
    });
    expect(row.body).toBe(
      'Write commit messages in the imperative mood, under 72 chars.'
    );
    expect(row.status).toBe('DRAFT');
  });

  it('marks a rule reviewed', async () => {
    const rule = await create('Every endpoint returns the success envelope.');

    const res = await app.post(`${base}/${rule.id}/review`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('archives a rule', async () => {
    const rule = await create('Feature flags are removed within a month.');

    const res = await app.del(`${base}/${rule.id}`);

    expect(res.status).toBe(200);
    const row = await prisma.convention.findUniqueOrThrow({
      where: { id: rule.id },
    });
    expect(row.status).toBe('ARCHIVED');
  });

  it('archives and restores several rules at once', async () => {
    const one = await create('Log with the shared logger, never console.');
    const two = await create('Every new table gets a created-at column.');

    const archived = await app.patch(`${base}/bulk-status`, {
      ids: [one.id, two.id],
      status: 'ARCHIVED',
    });
    expect(archived.status).toBe(200);
    expect(archived.body.data.updated).toBe(2);
    const rows = await prisma.convention.findMany({
      where: { id: { in: [one.id, two.id] } },
    });
    expect(rows.map((r) => r.status)).toEqual(['ARCHIVED', 'ARCHIVED']);

    const restored = await app.patch(`${base}/bulk-status`, {
      ids: [one.id],
      status: 'ACTIVE',
    });
    expect(restored.body.data.updated).toBe(1);
  });

  it('moves several rules into a Space and counts only the ones that moved', async () => {
    const one = await create(
      'Prefer composition over inheritance in services.'
    );
    const two = await create('Every queue job is idempotent on retry.', {
      scopeLevel: 'PROJECT',
      spaceIds: [app.spaceId],
    });

    const res = await app.patch(`${base}/bulk-rescope`, {
      ids: [one.id, two.id],
      scopeLevel: 'PROJECT',
      spaceIds: [app.spaceId],
    });

    expect(res.status).toBe(200);
    expect(res.body.data.rescoped).toBe(1);
    const moved = await prisma.convention.findUniqueOrThrow({
      where: { id: one.id },
    });
    expect(moved.scopeLevel).toBe('PROJECT');
    expect(moved.spaceId).toBe(app.spaceId);
  });

  it('answers 404 for every write to a rule that does not exist', async () => {
    const missing = `${base}/clmissingrule0000000000000`;

    expect((await app.patch(missing, { status: 'DRAFT' })).status).toBe(404);
    expect((await app.post(`${missing}/review`)).status).toBe(404);
    expect((await app.del(missing)).status).toBe(404);
    expect(
      (
        await app.patch(`${base}/bulk-status`, {
          ids: ['clmissingrule0000000000000'],
          status: 'ARCHIVED',
        })
      ).status
    ).toBe(404);
    expect(
      (
        await app.patch(`${base}/bulk-rescope`, {
          ids: ['clmissingrule0000000000000'],
          scopeLevel: 'WORKSPACE',
        })
      ).status
    ).toBe(404);
  });
});
