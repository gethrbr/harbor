/**
 * A knowledge graph on a real object store for service tests: the local
 * edition's folder store in a temp folder, and a real workspace, user and
 * space in Postgres so the shadow writes and the row reads have something to
 * point at. Not a test file itself; suites import it.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { prisma } from '@/lib/utils/db';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';
import { LocalFolderStorage } from '@/services/storage/local-folder-storage';

export interface KgHarness {
  kg: KnowledgeGraphService;
  storage: LocalFolderStorage;
  workspaceId: string;
  userId: string;
  spaceId: string;
  otherSpaceId: string;
  cleanup: () => Promise<void>;
}

/** A fresh graph, workspace, user and two spaces. Call `cleanup` after. */
export async function makeKgHarness(label: string): Promise<KgHarness> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `harbor-kg-${label}-`));
  const storage = new LocalFolderStorage(dir);
  const kg = new KnowledgeGraphService(storage);
  const tag = Math.random().toString(36).slice(2);
  const user = await prisma.user.create({
    data: { email: `kg-${label}-${tag}@example.test`, name: 'Kai Graph' },
  });
  const workspace = await prisma.workspace.create({
    data: { name: `kg-${label}-${tag}`, ownerId: user.id },
  });
  const space = await prisma.space.create({
    data: { name: 'api', workspaceId: workspace.id },
  });
  const other = await prisma.space.create({
    data: { name: 'web', workspaceId: workspace.id },
  });
  return {
    kg,
    storage,
    workspaceId: workspace.id,
    userId: user.id,
    spaceId: space.id,
    otherSpaceId: other.id,
    cleanup: async () => {
      await prisma.workspace.deleteMany({ where: { id: workspace.id } });
      await prisma.user.deleteMany({ where: { id: user.id } });
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

/** Write a workspace-scoped convention atom through the real upsert. */
export async function addRule(
  h: KgHarness,
  conventionId: string,
  body: string,
  extra: {
    spaceId?: string | null;
    autoProvisional?: boolean;
    alwaysInject?: boolean;
    category?: string;
  } = {}
): Promise<string> {
  await h.kg.upsertConventionAtom({
    conventionId,
    body,
    category: extra.category ?? 'CODE_STYLE',
    scopeLevel: extra.spaceId ? 'PROJECT' : 'WORKSPACE',
    workspaceId: h.workspaceId,
    spaceId: extra.spaceId ?? null,
    autoProvisional: extra.autoProvisional,
    alwaysInject: extra.alwaysInject,
  });
  return `ka_conv_${conventionId}`;
}

/** Write a space-scoped run-outcome atom through the real upsert. */
export async function addRun(
  h: KgHarness,
  agentRunId: string,
  summary: string,
  whatChanged: string[],
  extra: { success?: boolean; taskLabels?: string[] } = {}
): Promise<string> {
  await h.kg.upsertRunOutcomeAtom({
    agentRunId,
    workspaceId: h.workspaceId,
    spaceId: h.spaceId,
    summary,
    whatChanged,
    taskLabels: extra.taskLabels,
    success: extra.success,
  });
  return `ka_run_${agentRunId}`;
}

/** The workspace manifest's atom with this id, or undefined. */
export async function wsAtom(
  h: KgHarness,
  id: string
): Promise<Record<string, unknown> | undefined> {
  const loaded = await h.kg.loadWorkspaceManifest(h.workspaceId);
  return loaded?.manifest.atoms.find((atom) => atom.id === id) as
    | Record<string, unknown>
    | undefined;
}

/** The space manifest's atom with this id, or undefined. */
export async function spaceAtom(
  h: KgHarness,
  id: string,
  spaceId: string = h.spaceId
): Promise<Record<string, unknown> | undefined> {
  const loaded = await h.kg.loadManifest(h.workspaceId, spaceId);
  return loaded?.manifest.atoms.find((atom) => atom.id === id) as
    | Record<string, unknown>
    | undefined;
}
