/**
 * Documents, `/v1/workspaces/:id/context/sources`, end to end on the test
 * database: paste, upload, list, read, edit, archive, the tree and the stats.
 * The model behind extraction is the package mock, so no request leaves the
 * machine.
 */
import request from 'supertest';

import { prisma } from '@/lib/utils/db';

import { signedInApp, type SignedInApp } from '../helpers/signed-in-app';

let app: SignedInApp;
let base: string;

beforeAll(async () => {
  app = await signedInApp('sources');
  base = `/v1/workspaces/${app.workspaceId}/context/sources`;
});

afterAll(async () => {
  await app.close();
});

interface SourceRow {
  id: string;
  name: string;
  sourceType: string;
  status: string;
  tags: string[];
  spaceId: string | null;
}

const MISSING = 'clmissingsource00000000000';

async function paste(name: string, extra: object = {}): Promise<SourceRow> {
  const res = await app.post(base, {
    name,
    sourceType: 'FILE',
    content:
      '# Release\n\n1. Tag the commit.\n2. Push the tag.\n3. Watch the release job.',
    tags: ['release'],
    ...extra,
  });
  expect(res.status).toBe(201);
  return res.body.data as SourceRow;
}

describe('documents', () => {
  it('stores a pasted document with its text and tags', async () => {
    const source = await paste('Release checklist');

    expect(source).toMatchObject({
      name: 'Release checklist',
      sourceType: 'FILE',
      tags: ['release'],
    });
    const row = await prisma.knowledgeSource.findUniqueOrThrow({
      where: { id: source.id },
    });
    expect(row.workspaceId).toBe(app.workspaceId);
    expect(row.content).toContain('Tag the commit.');
  });

  it('drops a document into a Space when one is named', async () => {
    const source = await paste('Space release notes', { spaceId: app.spaceId });

    expect(source.spaceId).toBe(app.spaceId);
  });

  it('lists, reads and counts the documents', async () => {
    const source = await paste('Listed document');

    const list = await app.get(base);
    expect(list.status).toBe(200);
    expect((list.body.data as SourceRow[]).map((s) => s.id)).toContain(
      source.id
    );

    const one = await app.get(`${base}/${source.id}`);
    expect(one.status).toBe(200);
    expect(one.body.data.id).toBe(source.id);

    const stats = await app.get(`${base}/stats`);
    expect(stats.status).toBe(200);
    expect(stats.body.success).toBe(true);

    const tree = await app.get(`${base}/tree`);
    expect(tree.status).toBe(200);
    expect(tree.body.success).toBe(true);
  });

  it('renames and pauses a document', async () => {
    const source = await paste('Rename me please');

    const res = await app.patch(`${base}/${source.id}`, {
      name: 'Renamed document',
      status: 'PAUSED',
    });

    expect(res.status).toBe(200);
    const row = await prisma.knowledgeSource.findUniqueOrThrow({
      where: { id: source.id },
    });
    expect(row.name).toBe('Renamed document');
    expect(row.status).toBe('PAUSED');
  });

  it('archiving a document pauses it and archives the rules it gave', async () => {
    const source = await paste('Archive this doc');
    const rule = await prisma.convention.create({
      data: {
        workspaceId: app.workspaceId,
        createdById: app.userId,
        category: 'WORKFLOW',
        body: 'Tag the commit before pushing a release.',
        status: 'DRAFT',
        sourceId: source.id,
      },
    });

    const res = await app.del(`${base}/${source.id}`);

    expect(res.status).toBe(200);
    const row = await prisma.knowledgeSource.findUniqueOrThrow({
      where: { id: source.id },
    });
    expect(row.status).toBe('PAUSED');
    const ruleRow = await prisma.convention.findUniqueOrThrow({
      where: { id: rule.id },
    });
    expect(ruleRow.status).toBe('ARCHIVED');
  });

  it('uploads a text file, naming it after the file and splitting the tags', async () => {
    const res = await request(app.server)
      .post(`${base}/upload`)
      .set('Authorization', app.auth)
      .field('tags', ' ops , deploy ,, ')
      .attach(
        'file',
        Buffer.from('Deploys go out on Tuesdays after the standup.'),
        {
          filename: 'deploy-notes.txt',
          contentType: 'text/plain',
        }
      );

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      name: 'deploy-notes',
      tags: ['ops', 'deploy'],
    });
  });

  it('refuses an upload with no file', async () => {
    const res = await request(app.server)
      .post(`${base}/upload`)
      .set('Authorization', app.auth)
      .field('name', 'Nothing attached');

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('No file provided');
  });

  it('answers 404 for a document that does not exist', async () => {
    expect((await app.get(`${base}/${MISSING}`)).status).toBe(404);
    expect(
      (await app.patch(`${base}/${MISSING}`, { name: 'Nobody home' })).status
    ).toBe(404);
    expect((await app.del(`${base}/${MISSING}`)).status).toBe(404);
    expect((await app.post(`${base}/${MISSING}/extract`)).status).toBe(404);
  });
});
