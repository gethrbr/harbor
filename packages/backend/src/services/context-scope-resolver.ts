// Shared scope-resolution ladder for the KG context endpoints.
//
// A recall request has to decide WHICH space scope to rank in. The ladder
// tries the strongest disambiguator first and
// degrades:
//
//   explicit spaceId → originUrl→RepoBinding.spaceId
//     → recent repo→RepoBinding.spaceId (opt-in, when no origin was sent)
//     → single workspace repo-space → single Space → workspace-only
//
// A repo binds to a PROJECT, so `RepoBinding.spaceId` is the only thing an
// origin resolves to.
//
// Extracted here so every recall surface, the CLI/IDE
// `POST /context/session-bundle` among them, shares ONE ladder: they differ only
// in auth and served-set recording, never in how scope resolves.

import { prisma } from '@/lib/utils/db';
import { AppError } from '@/middleware/error-handler';
import { editionPeople } from '@/services/edition-people';
import {
  isOutsideReposOrigin,
  normalizeOriginUrl,
  REAL_REPO_BINDINGS,
} from '@/utils/origin-url';

export type ResolutionSource =
  | 'explicit-space'
  | 'origin-binding'
  | 'recent-repo-binding'
  | 'single-ws-repo-space'
  | 'single-space'
  /** A rung found a Space, but the reader is not in it, so workspace-only. */
  | 'outside-space'
  | 'none';

/**
 * Who the resolved Space is FOR. Required, so every caller states it and the
 * compiler lists them all.
 */
type ScopeAccess =
  /**
   * The Space's content is about to reach this person: recall, the how-to
   * list, or a preview of what their session would get. Resolves only to a
   * Space they can read.
   */
  | { readonly access: 'read'; readonly userId: string }
  /**
   * The Space is where something gets FILED. Unchanged: writing has its own
   * capture check, and a capture made in a Space's repo belongs in that
   * Space's Review rather than spilling to the workspace.
   */
  | { readonly access: 'write'; readonly userId?: string }
  /** No person: a fleet aggregate or a push. Nothing is served to anyone. */
  | { readonly access: 'system'; readonly userId?: undefined };

type ContextScopeRequest = {
  readonly workspaceId: string;
  readonly spaceId?: string;
  readonly originUrl?: string;
  /**
   * Opt in to rung 1.5 - *"the caller could not NAME its repo, so find out
   * which repo it is in"*. Off by default and passed only by the MCP tool
   * surface, whose transport cannot carry an origin; every other caller either
   * sends one or is not in a repo at all (a chat, the fleet
   * aggregate), and adopting a repo on their behalf would invent a scope
   * nobody was in.
   */
  readonly adoptRecentRepo?: boolean;
} & ScopeAccess;

interface ResolvedContextScope {
  readonly resolvedSpaceId: string | null;
  readonly resolutionSource: ResolutionSource;
  /**
   * WHICH repo the caller said it was in, for
   * `SessionRetrievalLog.repoBindingId`. Set whenever the supplied origin
   * matched a binding in this workspace; `null` when no origin was sent or
   * nobody has bound it.
   *
   * Deliberately not tied to `resolutionSource`, and that is the point.
   * The first design specced this as *"set on the `origin-binding`
   * rung"*, but that rung fires only when the binding carries a space - so an
   * UNBOUND repo, which is identified perfectly well and simply resolves its
   * scope further down the ladder, would have been unmeasurable forever. Those
   * are exactly the repos that are served a whole Space through
   * rung 2. **Repo identity is a fact the request carried; scope is what the
   * ladder made of it.** Two questions, two fields.
   */
  readonly resolvedRepoBindingId: string | null;
  /**
   * On the out-of-reach source only, the Space the reader may not
   * read, so the person can be told which one is off for them and why. Absent
   * on every other source.
   *
   * Only when the repo's OWN binding named that Space (`origin-binding`). A
   * repo bound to no Space, in a workspace with one bound Space, reaches it on
   * rung 2, and rung 1.5 reaches the Space of another repo the person was in:
   * "you're not in Payments" there names a Space this repo was never in, and
   * `init` says nothing for the same repo.
   */
  readonly withheldSpaceId?: string;
}

/**
 * How far back rung 1.5 looks for a recall that identified a repo. The CLI hook
 * resolves the repo on every prompt, so an MCP tool call from a live terminal is
 * always seconds behind one; 30 minutes is headroom for a slow session, and it
 * matches the window the capture-side join has always used
 * (`CAPTURE_SCOPE_FALLBACK_WINDOW_MS`) so the read and write sides cannot drift
 * into disagreeing about which repo a person is in.
 */
const RECENT_REPO_ADOPTION_WINDOW_MS = 30 * 60 * 1000;

/**
 * Resolve the space scope for a recall, given the request's disambiguators.
 * Every rung is scoped to `workspaceId` so a foreign space or origin can
 * never pull another workspace's atoms in. Returns `spaceId: null`
 * (workspace-only) when nothing disambiguates, or when a `read` resolves to a
 * Space the reader is not in.
 */
export async function resolveContextScope(
  args: ContextScopeRequest
): Promise<ResolvedContextScope> {
  const { workspaceId, userId, spaceId, originUrl, adoptRecentRepo } = args;

  let resolvedSpaceId: string | null = null;
  let resolutionSource: ResolutionSource = 'none';
  let resolvedRepoBindingId: string | null = null;
  // A hook in a folder with no git remote sends the
  // reserved key only when its synced allowlist has it. If the row is gone (a
  // person turned it off since that machine last synced), the answer is Off,
  // never one of the repo-blind guesses below: a scratch folder must not adopt
  // another repo's Space.
  const statedOutsideRepos =
    typeof originUrl === 'string' &&
    isOutsideReposOrigin(normalizeOriginUrl(originUrl));

  // Rung 0 - explicit spaceId. This is what the MCP tools send, so it
  // has to outrank every heuristic below it - a
  // caller that named a Space must not be silently widened to the workspace by
  // a rung that finds nothing (`spaceId` without a scope decision is exactly
  // the silent-widening shape this ladder exists to avoid).
  //
  // Workspace-scoped, like every other rung: a foreign spaceId resolves to
  // nothing and falls through rather than reaching another tenant's atoms.
  if (typeof spaceId === 'string' && spaceId.length > 0) {
    const space = await prisma.space.findFirst({
      where: { id: spaceId, workspaceId },
      select: { id: true },
    });
    if (space) {
      resolvedSpaceId = space.id;
      resolutionSource = 'explicit-space';
    }
  }

  // Rung 1 - originUrl → RepoBinding. The git remote is the CLI's portable
  // scope key, and `binding.spaceId` is the answer it maps to: a repo
  // belongs to a space.
  //
  // **The LOOKUP is unconditional on the origin; only the SCOPE
  // it grants is ladder-ordered.** Two things were entangled here and each one
  // silently lost a repo:
  //   • `repoBinding?.spaceId` - an UNBOUND repo (a binding with no space)
  //     is identified perfectly well and simply resolves its scope further down
  //     the ladder. Reading the id only inside this branch would have left every
  //     unbound repo unmeasurable, and those repos are being
  //     served a whole Space through rung 2.
  //   • `!resolvedSpaceId` - a caller that names a space AND a repo (which
  //     `get_knowledge` declares together) skipped this lookup entirely, so the
  //     strongest-scoped calls were the ones with no repo recorded.
  // The cost is one extra read on a unique key, and only for callers that
  // send both. The scope answer is byte-for-byte what it was.
  if (typeof originUrl === 'string' && originUrl) {
    const repoBinding = await prisma.repoBinding.findUnique({
      where: {
        workspaceId_originUrl: {
          workspaceId,
          originUrl: normalizeOriginUrl(originUrl),
        },
      },
      select: { id: true, spaceId: true },
    });
    resolvedRepoBindingId = repoBinding?.id ?? null;
    if (!resolvedSpaceId && repoBinding?.spaceId) {
      resolvedSpaceId = repoBinding.spaceId;
      resolutionSource = 'origin-binding';
    }
  }

  // Rung 1.5 - the caller sent no origin: find out which repo it is in, and
  // obey that repo's binding.
  //
  // The remote (HTTP) MCP transport cannot carry a git remote, so its calls
  // often arrive without an origin, while the CLI hook sends the remote on every
  // prompt and `repoBindingId` is stamped on the retrieval row. When a caller
  // cannot name its repo, the person's most recent repo-identified recall names
  // it: same `userId`, same workspace, minutes apart. Capture scope resolution
  // uses the same join on the write side.
  //
  // Only when no origin was sent. A caller that sent one has stated its repo; if
  // that origin binds to nothing, the honest answer is "an unbound repo", and
  // adopting a different repo's Space would overrule a fact with a guess.
  //
  // `RepoBinding.spaceId` is read here, at resolve time, never inherited from
  // the retrieval row's frozen `spaceId`. A re-scope in the UI therefore takes
  // effect on the very next call, including for sessions already running.
  if (!resolvedSpaceId && adoptRecentRepo && !originUrl && userId) {
    const recent = await prisma.sessionRetrievalLog.findFirst({
      where: {
        workspaceId,
        userId,
        repoBindingId: { not: null },
        occurredAt: {
          gte: new Date(Date.now() - RECENT_REPO_ADOPTION_WINDOW_MS),
        },
      },
      orderBy: { occurredAt: 'desc' },
      select: { repoBindingId: true },
    });
    if (recent?.repoBindingId) {
      // Workspace-scoped like every other rung, and re-read rather than
      // trusted: the binding may have been re-scoped - or deleted - since the
      // row that names it was written.
      const binding = await prisma.repoBinding.findFirst({
        where: { id: recent.repoBindingId, workspaceId },
        select: { id: true, spaceId: true },
      });
      if (binding) {
        resolvedRepoBindingId = binding.id;
        if (binding.spaceId) {
          resolvedSpaceId = binding.spaceId;
          resolutionSource = 'recent-repo-binding';
        }
      }
    }
  }

  // Rung 2 - the workspace's bindings name exactly one space between them.
  // Without this, a workspace whose repo the caller didn't identify (no
  // originUrl, or an origin nobody bound) drops straight to workspace-only.
  //
  // Repos only: the reserved "work outside a repo" row is a setting, and
  // counting its Space would stop this rung firing for every unbound repo the
  // moment someone with manage rights sent scratch folders to a second Space.
  if (!resolvedSpaceId && !statedOutsideRepos) {
    const boundSpaces = await prisma.repoBinding.findMany({
      where: { workspaceId, spaceId: { not: null }, ...REAL_REPO_BINDINGS },
      select: { spaceId: true },
      distinct: ['spaceId'],
      take: 2,
    });
    if (boundSpaces.length === 1) {
      resolvedSpaceId = boundSpaces[0]!.spaceId;
      resolutionSource = 'single-ws-repo-space';
    }
  }

  // Rung 3 - the person belongs to exactly one space.
  if (!resolvedSpaceId && userId && !statedOutsideRepos) {
    const memberSpaces = await editionPeople().readableSpaceIds(userId, {
      workspaceId,
      take: 2,
    });
    if (memberSpaces.length === 1) {
      resolvedSpaceId = memberSpaces[0]!;
      resolutionSource = 'single-space';
    }
  }

  return { resolvedSpaceId, resolutionSource, resolvedRepoBindingId };
}

/**
 * The NAME of the Space a read was kept out of, or `null`
 * when nothing was withheld.
 *
 * Example: someone in General only works in a repo bound to Payments. Recall
 * resolves out of reach and serves workspace items only, and nothing says
 * her Space rules are off, so the CLI says it with this name.
 *
 * Not a leak: the repo's binding, Space name included, is already listed to
 * everyone in the workspace (`GET /context/repo-bindings`). Its rules are not.
 */
export async function withheldSpaceName(
  workspaceId: string,
  scope: Pick<ResolvedContextScope, 'resolvedSpaceId' | 'withheldSpaceId'>
): Promise<string | null> {
  if (!scope.withheldSpaceId) return null;
  const space = await prisma.space.findFirst({
    where: { id: scope.withheldSpaceId, workspaceId },
    select: { name: true },
  });
  return space?.name ?? null;
}

/**
 * The WRITE half - *"on a READ path an unresolvable scope may fall through;
 * on a WRITE path it must 400."*
 *
 * **It lives here, next to the ladder, because the two are one rule seen from
 * two sides.** `resolveContextScope` scopes every rung to `workspaceId` so a
 * foreign space can never pull another tenant's atoms in; this stops the same
 * foreign space from being written out to. Split across two files, the read
 * half's guarantee reads like a property of the system when it is only a
 * property of one function - the `scope-tags.ts` argument (write half and read
 * half are neighbours or the invariant cannot be checked), applied to scope
 * targets instead of scope tags.
 *
 * A read that cannot resolve degrades; a write that cannot resolve is a
 * different event. The ladder answers *"which Space did this caller probably
 * mean"* with a guess, and a wrong guess serves too much. A caller that named a
 * space is making an assertion, and an assertion that resolves to nothing is
 * not a weaker assertion: it is a request about a Space that does not exist
 * here. Widening it to the workspace, or writing it through unchecked, both
 * publish somewhere the caller never asked for.
 *
 * Without this check, a `scope.spaceId` naming another workspace's space
 * would write a `Recommendation` row carrying the other tenant's `spaceId`,
 * because `Recommendation.spaceId` references `Space` globally with no
 * composite `(workspaceId, spaceId)` constraint. A nonexistent id would trip
 * the foreign key, and the capture path would swallow the error and report
 * success for a learning that reached no queue.
 *
 * Throws `AppError(400)`; every caller is inside a handler that maps it.
 * `null` / `undefined` entries are skipped, so a caller can pass the optional
 * ids it holds without pre-filtering.
 */
export async function assertSpacesInWorkspace(args: {
  readonly workspaceId: string;
  readonly spaceIds: readonly (string | null | undefined)[];
}): Promise<void> {
  const wanted = Array.from(
    new Set(
      args.spaceIds.filter(
        (id): id is string => typeof id === 'string' && id.length > 0
      )
    )
  );
  if (wanted.length === 0) return;

  const found = await prisma.space.findMany({
    where: { id: { in: wanted }, workspaceId: args.workspaceId },
    select: { id: true },
  });
  const foundIds = new Set(found.map((p) => p.id));
  const strangers = wanted.filter((id) => !foundIds.has(id));
  if (strangers.length === 0) return;

  // Deliberately one message for both causes. "No such space" and "that
  // space is another tenant's" are the same answer from inside this
  // workspace, and telling them apart would confirm the existence of a row the
  // caller cannot see.
  throw new AppError(
    strangers.length === 1
      ? `scope names a Space that does not exist in this workspace: ${strangers[0]}`
      : `scope names Spaces that do not exist in this workspace: ${strangers.join(', ')}`,
    400
  );
}
