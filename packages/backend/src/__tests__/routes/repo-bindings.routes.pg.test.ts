/**
 * Repo bindings, `/v1/workspaces/:id/context/repo-bindings`, end to end on the
 * test database: bind one repo or many, resolve by origin, pause sync, re-scope,
 * unbind, the memories bundle a bound repo reads, and the rules import.
 */
import { prisma } from '@/lib/utils/db';

import { signedInApp, type SignedInApp } from '../helpers/signed-in-app';

let app: SignedInApp;
let base: string;

beforeAll(async () => {
  app = await signedInApp('bindings');
  base = `/v1/workspaces/${app.workspaceId}/context/repo-bindings`;
});

afterAll(async () => {
  await app.close();
});

interface BindingRow {
  id: string;
  originUrl: string;
  spaceId: string | null;
  syncEnabled: boolean;
  displayName: string | null;
}

const MISSING = 'clmissingbinding0000000000';

async function bind(
  originUrl: string,
  extra: object = {}
): Promise<BindingRow> {
  const res = await app.post(base, { originUrl, ...extra });
  expect(res.status).toBe(201);
  return res.body.data as BindingRow;
}

describe('repo bindings', () => {
  it('binds a repo, storing its origin in normal form, and lists it', async () => {
    const binding = await bind('git@github.com:example/shop-api.git', {
      spaceId: app.spaceId,
    });

    expect(binding.originUrl).toBe('https://github.com/example/shop-api');
    expect(binding.spaceId).toBe(app.spaceId);
    const list = await app.get(base);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body.data)).toContain(binding.id);
  });

  it('resolves a binding from any spelling of its origin, and null for an unbound one', async () => {
    const binding = await bind('https://github.com/example/resolve-me');

    const found = await app.get(
      `${base}/resolve?originUrl=${encodeURIComponent('git@github.com:example/resolve-me.git')}`
    );
    expect(found.status).toBe(200);
    expect(found.body.data.id).toBe(binding.id);

    const none = await app.get(
      `${base}/resolve?originUrl=${encodeURIComponent('https://github.com/example/nobody')}`
    );
    expect(none.body).toEqual({ success: true, data: null });
  });

  it('binds many repos at once', async () => {
    const res = await app.post(`${base}/bulk`, {
      items: [
        { originUrl: 'https://github.com/example/bulk-one' },
        {
          originUrl: 'https://github.com/example/bulk-two',
          spaceId: app.spaceId,
        },
      ],
    });

    expect([200, 201]).toContain(res.status);
    const rows = await prisma.repoBinding.findMany({
      where: {
        workspaceId: app.workspaceId,
        originUrl: { startsWith: 'https://github.com/example/bulk-' },
      },
    });
    expect(rows).toHaveLength(2);
  });

  it('renames a binding, pauses its sync, and unbinds it', async () => {
    const binding = await bind('https://github.com/example/lifecycle');

    const renamed = await app.put(`${base}/${binding.id}`, {
      displayName: 'Lifecycle repo',
      spaceId: app.spaceId,
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.displayName).toBe('Lifecycle repo');

    const paused = await app.patch(`${base}/${binding.id}/sync`, {
      syncEnabled: false,
    });
    expect(paused.status).toBe(200);
    expect(
      (
        await prisma.repoBinding.findUniqueOrThrow({
          where: { id: binding.id },
        })
      ).syncEnabled
    ).toBe(false);

    const removed = await app.del(`${base}/${binding.id}`);
    expect(removed.status).toBe(200);
    expect(
      await prisma.repoBinding.findUnique({ where: { id: binding.id } })
    ).toBeNull();
  });

  it('answers 404 for writes to a binding that does not exist', async () => {
    expect(
      (await app.put(`${base}/${MISSING}`, { displayName: 'x' })).status
    ).toBe(404);
    expect(
      (await app.patch(`${base}/${MISSING}/sync`, { syncEnabled: true })).status
    ).toBe(404);
    expect((await app.del(`${base}/${MISSING}`)).status).toBe(404);
    expect(
      (
        await app.post(`${base}/${MISSING}/import-rules`, {
          files: [{ path: 'CLAUDE.md', content: '- Use pnpm' }],
        })
      ).status
    ).toBe(404);
  });

  describe('the context bundle', () => {
    it('serves workspace memories, and the Space ones only to the repo bound there', async () => {
      const spaceRepo = await bind('https://github.com/example/bundle-space', {
        spaceId: app.spaceId,
      });
      await prisma.fact.createMany({
        data: [
          {
            workspaceId: app.workspaceId,
            createdById: app.userId,
            name: 'Workspace memory',
            description: 'Everywhere',
            content: 'Every repo sees this memory text.',
            type: 'PROJECT',
            category: 'OTHER',
            status: 'ACTIVE',
            scopeLevel: 'WORKSPACE',
          },
          {
            workspaceId: app.workspaceId,
            createdById: app.userId,
            name: 'Space memory',
            description: 'One Space',
            content: 'Only the bound repo sees this memory text.',
            type: 'PROJECT',
            category: 'OTHER',
            status: 'ACTIVE',
            scopeLevel: 'PROJECT',
            spaceId: app.spaceId,
          },
        ],
      });

      const bound = await app.get(
        `${base}/context-bundle?originUrl=${encodeURIComponent(spaceRepo.originUrl)}`
      );
      expect(bound.status).toBe(200);
      const boundNames = (bound.body.data.memories as { name: string }[]).map(
        (m) => m.name
      );
      expect(boundNames).toEqual(
        expect.arrayContaining(['Workspace memory', 'Space memory'])
      );
      expect(bound.body.data.spaceName).toBe('General');
      expect(bound.body.data.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(bound.body.data.skills).toEqual([]);
      expect(bound.body.data.documents).toEqual([]);

      const unbound = await app.get(`${base}/context-bundle`);
      const unboundNames = (
        unbound.body.data.memories as { name: string }[]
      ).map((m) => m.name);
      expect(unboundNames).toContain('Workspace memory');
      expect(unboundNames).not.toContain('Space memory');
      expect(unbound.body.data.spaceName).toBeNull();
    });

    it('refuses a repo whose sync is paused', async () => {
      const binding = await bind('https://github.com/example/bundle-paused');
      await app.patch(`${base}/${binding.id}/sync`, { syncEnabled: false });

      const res = await app.get(
        `${base}/context-bundle?originUrl=${encodeURIComponent(binding.originUrl)}`
      );

      expect(res.status).toBe(403);
      expect(res.body).toEqual({
        success: false,
        error: 'sync_disabled',
        reason: 'paused',
      });
    });
  });

  describe('importing the repo rules', () => {
    it('refuses a repo bound at workspace scope', async () => {
      const binding = await bind('https://github.com/example/import-no-space');

      const res = await app.post(`${base}/${binding.id}/import-rules`, {
        files: [{ path: 'CLAUDE.md', content: '- Use pnpm, never npm.' }],
      });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('NO_SPACE');
    });

    it('files the rules of a repo bound to a Space', async () => {
      const binding = await bind('https://github.com/example/import-space', {
        spaceId: app.spaceId,
      });

      const res = await app.post(`${base}/${binding.id}/import-rules`, {
        files: [
          {
            path: 'CLAUDE.md',
            content: '# Rules\n\n- Use pnpm for every install, never npm.\n',
          },
        ],
      });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });
  });
});
