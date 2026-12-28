import { createHash } from 'crypto';

import { ContextScopeLevel, ConventionStatus, Prisma } from '@prisma/client';
import { Response } from 'express';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import {
  modelTransportMasker,
  SYNCED_FILE_TEXT_FIELDS,
} from '@/lib/kg/model-transport-mask';
import { AuthRequest } from '@/lib/types/auth';
import { prisma } from '@/lib/utils/db';
import { asyncHandler } from '@/middleware/async-handler';
import { AppError } from '@/middleware/error-handler';
import {
  importRepoRules as runRulesImport,
  type RulesImportFile,
} from '@/services/repo-rules-import.service';
import {
  extractDisplayName,
  isOutsideReposOrigin,
  normalizeOriginUrl,
} from '@/utils/origin-url';

// Per-binding manage-scope fields accepted on create + update. WORKSPACE-
// scoped bindings have a null spaceId.
type ManageScopeInput = {
  manageScopeLevel?: ContextScopeLevel;
  manageSpaceId?: string | null;
};

const normalizeManageScope = (input: ManageScopeInput) => {
  const level = input.manageScopeLevel ?? ContextScopeLevel.WORKSPACE;
  return {
    manageScopeLevel: level,
    manageSpaceId:
      level === ContextScopeLevel.PROJECT
        ? (input.manageSpaceId ?? null)
        : null,
  };
};

// `space`: the binding's scope. This is what the chat header shows, what
// recall resolves through, and what every downstream consumer (receipt chip,
// spawn-injection-log, MCP tools, prompt prepend) reads space authority
// from: one source.
const BINDING_INCLUDE = {
  space: { select: { id: true, name: true } },
} as const;

/**
 * The reserved "work outside a repo" row is a workspace
 * setting with its own door (`outside-repos.controller.ts`).
 */
function refuseOutsideReposRow(originUrl: string): void {
  if (!isOutsideReposOrigin(originUrl)) return;
  throw new AppError(
    'Work outside a repo is changed in Settings → Spaces, not here',
    400
  );
}

/**
 * Validate the space a repo is being tied to.
 *
 * `undefined` means "leave it alone" and `null` means "clear it"; anything else
 * must be a space in this workspace, or the binding would name a space the
 * caller can't see and recall would scope into it.
 */
async function resolveSpaceTie(
  workspaceId: string,
  spaceId: unknown
): Promise<{ spaceId: string | null } | undefined> {
  if (spaceId === undefined) return undefined;
  if (spaceId === null || spaceId === '') return { spaceId: null };
  if (typeof spaceId !== 'string') {
    throw new AppError('spaceId must be a string, null, or omitted', 400);
  }
  const space = await prisma.space.findFirst({
    where: { id: spaceId, workspaceId },
    select: { id: true },
  });
  if (!space) {
    throw new AppError('Space not found in this workspace', 404);
  }
  return { spaceId: space.id };
}

export const listRepoBindings = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;

    const bindings = await prisma.repoBinding.findMany({
      where: { workspaceId },
      include: BINDING_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });

    // The reserved "work outside a repo" row is listed only while it points at
    // a Space: this list is what the CLI's allowlist is built from, so leaving
    // it out is what keeps the hooks quiet in those folders when it is Off.
    const listable = bindings.filter(
      (b) => !isOutsideReposOrigin(b.originUrl) || b.spaceId !== null
    );
    const enriched = await Promise.all(
      listable.map(async (b) => ({
        ...b,
        listedBySource: false, // No source is connected, so none lists it.
        outsideRepos: isOutsideReposOrigin(b.originUrl),
      }))
    );

    res.json({ success: true, data: enriched });
  }
);

type CreateRepoBindingInput = {
  originUrl: string;
  displayName?: string;
  spaceId?: string | null;
  syncEnabled?: boolean;
  manageScopeLevel?: ContextScopeLevel;
  manageSpaceId?: string | null;
};

// The bulk-bind endpoint calls this same helper.
async function createOneRepoBinding(
  workspaceId: string,
  userId: string,
  input: CreateRepoBindingInput
) {
  const normalized = normalizeOriginUrl(input.originUrl);
  refuseOutsideReposRow(normalized);
  const scope = normalizeManageScope({
    manageScopeLevel: input.manageScopeLevel,
    manageSpaceId: input.manageSpaceId,
  });

  const spaceTie = await resolveSpaceTie(workspaceId, input.spaceId);

  return prisma.repoBinding.create({
    data: {
      workspaceId,
      originUrl: normalized,
      displayName: input.displayName ?? extractDisplayName(normalized),
      syncEnabled: input.syncEnabled ?? true,
      createdById: userId,
      manageScopeLevel: scope.manageScopeLevel,
      manageSpaceId: scope.manageSpaceId,
      ...(spaceTie && { spaceId: spaceTie.spaceId }),
    },
    include: BINDING_INCLUDE,
  });
}

export const createRepoBinding = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    const userId = req.user!.id;
    try {
      const binding = await createOneRepoBinding(
        workspaceId,
        userId,
        req.body
      );
      res.status(201).json({ success: true, data: binding });
    } catch (err: unknown) {
      if ((err as { code?: string })?.code === 'P2002') {
        throw new AppError('Repository is already bound in this workspace', 409);
      }
      throw err;
    }
  }
);

/**
 * Fleet onboarding's bulk-bind endpoint. One bad `originUrl` in
 * a batch of 40 must not fail the other 39, so each item is created
 * independently (`Promise.all` + per-item try/catch) rather than inside a
 * `prisma.$transaction` - unlike `bulkRescopeConventions`, there is no
 * cross-item invariant that would make a transaction the right shape here.
 */
export const createRepoBindingsBulk = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    const userId = req.user!.id;
    const { items } = req.body as { items: CreateRepoBindingInput[] };

    const results = await Promise.all(
      items.map(async (item, index) => {
        try {
          const binding = await createOneRepoBinding(workspaceId, userId, item);
          return {
            index,
            originUrl: item.originUrl,
            success: true as const,
            data: binding,
          };
        } catch (error) {
          /**
           * A repo that is already bound is a state, not an error. The screen
           * filters these out before it asks (`alreadyBound` on the listing),
           * so reaching this branch means a race or a second tab. It gets a
           * plain sentence rather than the constraint's name.
           */
          const alreadyBound =
            error instanceof Prisma.PrismaClientKnownRequestError &&
            error.code === 'P2002';

          return {
            index,
            originUrl: item.originUrl,
            success: false as const,
            code: alreadyBound
              ? ('ALREADY_BOUND' as const)
              : ('ERROR' as const),
            error: alreadyBound
              ? 'Already bound in this workspace, left as it is.'
              : error instanceof Error
                ? error.message
                : 'Unknown error',
          };
        }
      })
    );

    const created = results.filter((result) => result.success).length;
    // Counted apart from `failed` so the screen can say *"3 bound · 2 already bound"* without
    // colouring a no-op red. A batch that is entirely re-selections is a success, not 40 failures.
    const alreadyBound = results.filter(
      (result) => !result.success && result.code === 'ALREADY_BOUND'
    ).length;
    res.json({
      success: true,
      data: {
        results,
        created,
        alreadyBound,
        failed: results.length - created - alreadyBound,
      },
    });
  }
);

export const updateRepoBinding = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId, id } = req.params;
    const {
      displayName,
      spaceId,
      syncEnabled,
      manageScopeLevel,
      manageSpaceId,
    } = req.body;

    const existing = await prisma.repoBinding.findFirst({
      where: { id, workspaceId },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Binding not found' });
      return;
    }
    refuseOutsideReposRow(existing.originUrl);

    const nextScope =
      manageScopeLevel !== undefined
        ? normalizeManageScope({ manageScopeLevel, manageSpaceId })
        : null;
    const spaceTie = await resolveSpaceTie(workspaceId, spaceId);

    const binding = await prisma.repoBinding.update({
      where: { id },
      data: {
        ...(displayName !== undefined && { displayName }),
        ...(syncEnabled !== undefined && { syncEnabled }),
        ...(nextScope && {
          manageScopeLevel: nextScope.manageScopeLevel,
          manageSpaceId: nextScope.manageSpaceId,
        }),
        ...(spaceTie && { spaceId: spaceTie.spaceId }),
      },
      include: BINDING_INCLUDE,
    });

    res.json({ success: true, data: binding });
  }
);

export const deleteRepoBinding = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId, id } = req.params;

    const existing = await prisma.repoBinding.findFirst({
      where: { id, workspaceId },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Binding not found' });
      return;
    }
    refuseOutsideReposRow(existing.originUrl);

    await prisma.repoBinding.delete({ where: { id } });

    res.json({ success: true, data: {} });
  }
);

export const toggleRepoBindingSync = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId, id } = req.params;
    const { syncEnabled } = req.body;

    const existing = await prisma.repoBinding.findFirst({
      where: { id, workspaceId },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Binding not found' });
      return;
    }
    refuseOutsideReposRow(existing.originUrl);

    const binding = await prisma.repoBinding.update({
      where: { id },
      data: { syncEnabled },
      include: BINDING_INCLUDE,
    });

    res.json({ success: true, data: binding });
  }
);

export const resolveRepoBinding = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    const { originUrl } = req.query as { originUrl: string };

    const normalized = normalizeOriginUrl(originUrl);

    const binding = await prisma.repoBinding.findUnique({
      where: { workspaceId_originUrl: { workspaceId, originUrl: normalized } },
      include: BINDING_INCLUDE,
    });

    if (!binding) {
      res.json({ success: true, data: null });
      return;
    }

    res.json({ success: true, data: binding });
  }
);

export const getContextBundle = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    const { originUrl } = req.query as { originUrl?: string };

    // The binding's own space is the only scope the bundle can see.
    let bindingSpaceId: string | null = null;
    let bindingSpaceName: string | null = null;

    if (originUrl) {
      const normalized = normalizeOriginUrl(originUrl);
      const binding = await prisma.repoBinding.findUnique({
        where: {
          workspaceId_originUrl: { workspaceId, originUrl: normalized },
        },
        include: BINDING_INCLUDE,
      });
      if (binding) {
        if (!binding.syncEnabled) {
          res.status(403).json({
            success: false,
            error: 'sync_disabled',
            reason: 'paused',
          });
          return;
        }
        // Security: people in the workspace only, as recall has
        // been since 69145786. Every person can list the repo addresses, so
        // naming a repo must not hand over its Space; a caller who cannot read
        // it gets the workspace-wide memories alone.
        if (
          binding.spaceId &&
          (await visibleSpaceIds(req.user!.id, workspaceId)).includes(
            binding.spaceId
          )
        ) {
          bindingSpaceId = binding.spaceId;
          bindingSpaceName = binding.space?.name ?? null;
        }
      }
    }

    // Memories use single-column scoping: workspace-wide, plus the binding's
    // own space. Fact has no `spaceIds[]` (the set is on
    // Convention only), so this stays a single-column OR.
    const memoryScopeFilter = {
      OR: [
        { scopeLevel: ContextScopeLevel.WORKSPACE },
        ...(bindingSpaceId
          ? [
              {
                scopeLevel: ContextScopeLevel.PROJECT,
                spaceId: bindingSpaceId,
              },
            ]
          : []),
      ],
    };

    const storedMemories = await prisma.fact.findMany({
      where: {
        workspaceId,
        status: ConventionStatus.ACTIVE,
        ...memoryScopeFilter,
      },
      select: { id: true, name: true, content: true },
      orderBy: { createdAt: 'asc' },
    });

    // Security: these are files every
    // later agent session in the repo reads, so they leave masked like every
    // other road to an agent. Throws if the workspace's people cannot be read; the error
    // handler answers 500 and the CLI keeps the files it has.
    const masker = await modelTransportMasker(workspaceId);
    const memories = masker.deep(storedMemories, SYNCED_FILE_TEXT_FIELDS);

    // contentHash covers everything a daemon tick would write so the
    // hash-skip short-circuit catches every surface. It hashes the MASKED rows:
    // a change in who is in the workspace moves pseudonym letters, and a hash that did not move with
    // them would leave stale ones on disk.
    const hashInput = JSON.stringify({
      memories: memories.map((m) => ({
        id: m.id,
        name: m.name,
        content: m.content,
      })),
    });
    const contentHash = `sha256:${createHash('sha256').update(hashInput).digest('hex')}`;

    res.json({
      success: true,
      data: {
        contentHash,
        // Named in the agent's system prompt.
        spaceName: bindingSpaceName,
        /**
         * `skills` and `documents` stay as `[]` on purpose. An installed CLI
         * deletes the skills and documents it wrote into a checkout only when
         * the server answers an empty list for the workspace that stamped them;
         * an absent key authorises nothing (`cli/documents/apply.ts`,
         * `cli/skills.ts`). Dropping the keys would leave those files in every
         * checkout.
         */
        skills: [],
        memories,
        documents: [],
        lastUpdated: new Date().toISOString(),
      },
    });
  }
);

/**
 * `harbor init`'s one-time import of the repo's agent-rules files: each rule
 * filed as a proposal in /review, held for a person whatever the workspace
 * mode. `services/repo-rules-import.service.ts`.
 *
 * A binding with no Space is refused, not widened. The GitHub rules arm
 * drops a file whose repo resolves to no Space for the same reason: a repo's
 * `CLAUDE.md` is that repo's rules, and filing them at workspace scope would
 * serve them to every other repo in the workspace. 409 with a code, so the CLI can
 * print the command that picks a Space.
 *
 */
export const importRepoRules = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId, id } = req.params;
    const userId = req.user!.id;
    const { files } = req.body as { files: RulesImportFile[] };

    const binding = await prisma.repoBinding.findFirst({
      where: { id, workspaceId },
      select: { id: true, originUrl: true, spaceId: true },
    });
    if (!binding) {
      res.status(404).json({ success: false, error: 'Binding not found' });
      return;
    }
    if (!binding.spaceId) {
      res.status(409).json({
        success: false,
        code: 'NO_SPACE',
        error:
          'This repo is bound at workspace scope. Bind it to a Space first, so its rules reach this repo and no other.',
      });
      return;
    }

    const result = await runRulesImport({
      workspaceId,
      userId,
      binding: {
        id: binding.id,
        originUrl: binding.originUrl,
        spaceId: binding.spaceId,
      },
      files,
    });
    res.json({ success: true, data: result });
  }
);
