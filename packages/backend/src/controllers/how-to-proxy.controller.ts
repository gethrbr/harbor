import { Request, Response } from 'express';
import { z } from 'zod';

import {
  HOW_TO_BODY_MAX,
  HOW_TO_BODY_MIN,
  HOW_TO_INDEX_MAX_ITEMS,
  HOW_TO_TITLE_MAX,
  HOW_TO_TITLE_MIN,
  HOW_TO_WHEN_MAX,
  HOW_TO_WHEN_MIN,
  howToIndexAllowance,
  renderHowToIndex,
  renderHowToPage,
  scrubHowToLine,
  type HowToText,
} from '@/lib/how-to/how-to-text';
import { howToAtomKey } from '@/lib/kg/atom-keys';
import { modelTransportMasker } from '@/lib/kg/model-transport-mask';
import { isPlainClient } from '@/lib/mcp/mcp-profile';
import { attributionSurface } from '@/lib/utils/attribution-surface';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { counter } from '@/lib/utils/metrics.util';
import { AppError } from '@/middleware/error-handler';
import {
  resolveMcpProxyIdentity,
  type VerifiedMcpProxyIdentity,
} from '@/middleware/mcp-proxy-identity';
import { resolveContextScope } from '@/services/context-scope-resolver';
import {
  findLiveHowTo,
  listLiveHowToTitles,
  markHowToOpened,
  saveHowTo,
} from '@/services/how-to.service';
import {
  appendSessionRetrieval,
  readSessionServedSet,
  sessionOrdinalAssigner,
} from '@/services/session-retrieval-log.service';

/**
 * The agent's two doors to a how-to: `harbor_save_how_to`
 * writes one, `harbor_get_knowledge` with `howTo` opens one.
 */

const saveHowToBodySchema = z.object({
  title: z.string().trim().min(HOW_TO_TITLE_MIN).max(HOW_TO_TITLE_MAX),
  whenToUse: z.string().trim().min(HOW_TO_WHEN_MIN).max(HOW_TO_WHEN_MAX),
  body: z.string().trim().min(HOW_TO_BODY_MIN).max(HOW_TO_BODY_MAX),
  spaceId: z.string().max(100).optional(),
  originUrl: z.string().max(500).optional(),
});

/** The sentence an agent reads when Harbor cannot tell which Space it is in. */
const NO_SPACE_SAVE =
  'Harbor could not tell which Space this repo belongs to, so the how-to was not saved. Pass spaceId, or ask the user to connect this repo to a Space in Harbor.';
const NO_SPACE_OPEN =
  'Harbor could not tell which Space this repo belongs to, so it cannot open a how-to. Pass spaceId, or ask the user to connect this repo to a Space in Harbor.';
/** A plain client has no repo to connect, so `spaceId` is its one way to say. */
const PLAIN_NO_SPACE_SAVE =
  'Harbor could not tell which Space this goes in, so the how-to was not saved. It needs a Space id as spaceId.';
const PLAIN_NO_SPACE_OPEN =
  'Harbor could not tell which Space to look in, so it cannot open a how-to. It needs a Space id as spaceId.';

/**
 * `POST /v1/mcp-proxy/how-tos/save`. Above the `x-mcp-secret` gate, like
 * `session-learnings/record`: the forwarded bearer is the identity, and the
 * workspace comes from its claim, never the body.
 *
 * The Space resolves on the same ladder `harbor_get_knowledge` uses, with
 * `adoptRecentRepo`, so the page an agent saves is the page the next agent in
 * that repo opens.
 */
export async function saveHowToProxy(
  req: Request,
  res: Response
): Promise<void> {
  const identity = await resolveMcpProxyIdentity(req, res);
  if (!identity) return;
  const { workspaceId, userId } = identity;

  const parsed = saveHowToBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: `The how-to was not saved: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'body'} ${issue.message}`)
        .join('; ')}.`,
    });
    return;
  }
  const { title, whenToUse, body, spaceId, originUrl } = parsed.data;

  try {
    const { resolvedSpaceId, resolutionSource } = await resolveContextScope({
      workspaceId,
      userId,
      spaceId,
      originUrl,
      adoptRecentRepo: true,
      access: 'write',
    });
    if (!resolvedSpaceId) {
      res.status(422).json({
        success: false,
        error: isPlainClient(identity) ? PLAIN_NO_SPACE_SAVE : NO_SPACE_SAVE,
      });
      return;
    }

    const outcome = await saveHowTo(prisma, {
      workspaceId,
      spaceId: resolvedSpaceId,
      title,
      whenToUse,
      body,
      author: {
        userId,
        // Security: a restricted client's save is marked as such.
        restrictedClient: identity.profile === 'PUBLIC',
        sessionId: identity.sessionKey,
      },
    });

    counter('kg.howto.save', {
      state: outcome.unchanged
        ? 'unchanged'
        : outcome.live
          ? outcome.created
            ? 'created'
            : 'edited'
          : 'held',
    });
    logger.info('[how-to] saved', {
      workspaceId,
      howToId: outcome.id,
      version: outcome.version,
      created: outcome.created,
      live: outcome.live,
      heldReason: outcome.heldReason,
      resolutionSource,
    });
    res.json({ success: true, data: outcome });
  } catch (error) {
    if (error instanceof AppError) {
      res
        .status(error.statusCode)
        .json({ success: false, error: error.message });
      return;
    }
    logger.error('[how-to] save failed', {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({
      success: false,
      error: 'Harbor could not save the how-to just now. Try again later.',
    });
  }
}

/**
 * `harbor_get_knowledge` with `howTo`: the whole page, numbered and counted
 * like a served fact, so `harbor-applied: #n` lands on it.
 *
 * A miss lists the titles that do exist rather than serving a search: an
 * agent that asked for a page by name wants that page, and a near-match fact
 * passed off as it is the failure this feature is built to avoid.
 */
export async function serveHowToPage(
  res: Response,
  args: {
    readonly identity: VerifiedMcpProxyIdentity;
    readonly title: string;
    readonly resolvedSpaceId: string | null;
    readonly resolvedRepoBindingId: string | null;
    /** The header `harbor_get_knowledge` would put on this session's block. */
    readonly citationPrompt: string | undefined;
  }
): Promise<void> {
  const { identity, title, resolvedSpaceId } = args;
  const { workspaceId, userId } = identity;
  const plain = isPlainClient(identity);
  const noSpace = plain ? PLAIN_NO_SPACE_OPEN : NO_SPACE_OPEN;
  const answer = async (context: string, atomIds: string[]): Promise<void> => {
    const masked = (await modelTransportMasker(workspaceId)).text(context);
    res.json({ success: true, context: masked, atomIds, chars: masked.length });
  };

  if (!resolvedSpaceId) {
    counter('kg.howto.open', { state: 'no_space' });
    await answer(noSpace, []);
    return;
  }

  const page = await findLiveHowTo(prisma, {
    workspaceId,
    spaceId: resolvedSpaceId,
    title,
  });
  if (!page) {
    counter('kg.howto.open', { state: 'not_found' });
    const titles = await listLiveHowToTitles(prisma, {
      workspaceId,
      spaceId: resolvedSpaceId,
      take: HOW_TO_INDEX_MAX_ITEMS,
    });
    // Agent-written titles on their way to a model, outside any fence: the
    // same scrub as the list, so none can open a block, print a served marker
    // or a number this answer never rendered.
    const known =
      titles.length > 0
        ? ` These exist: ${titles
            .map((t) => `"${scrubHowToLine(t.title)}"`)
            .join(', ')}.`
        : ' None exist in this Space yet.';
    await answer(
      `No how-to is called "${scrubHowToLine(title)}" in this Space.${known}`,
      []
    );
    return;
  }

  const key = howToAtomKey(page.id);
  const assign = sessionOrdinalAssigner(prisma, {
    workspaceId,
    userId,
    sessionId: identity.sessionKey,
  });
  const ordinals = assign ? await assign([key]) : undefined;
  const block = renderHowToPage({
    page,
    version: page.version,
    updatedAt: page.updatedAt,
    ordinal: ordinals?.[0],
    citationPrompt: args.citationPrompt,
    plain,
  });
  const masked = (await modelTransportMasker(workspaceId)).text(block);

  void appendSessionRetrieval(prisma, {
    workspaceId,
    userId,
    sessionId: identity.sessionKey,
    surface: attributionSurface(identity),
    spaceId: resolvedSpaceId,
    repoBindingId: args.resolvedRepoBindingId,
    source: 'GET_KNOWLEDGE',
    atomIds: [key],
    ordinals,
    ranks: [1],
    blockChars: masked.length,
  });
  void markHowToOpened(prisma, page.id).catch((error: unknown) => {
    logger.warn('[how-to] open not counted', {
      howToId: page.id,
      error: error instanceof Error ? error.message : String(error),
    });
  });
  counter('kg.howto.open', { state: 'served' });
  res.json({
    success: true,
    context: masked,
    atomIds: [key],
    chars: masked.length,
  });
}

/** One line of the `<how_tos>` list, before it is rendered. */
export type HowToIndexItem = Pick<HowToText, 'title' | 'whenToUse'>;

/**
 * The titles the `<how_tos>` list would name, unrendered, so a caller can size
 * the list after the rules are ranked. `[]` when there are none. Never throws: the list is an extra, and a
 * failed read must not cost the agent its facts.
 */
export async function howToTitlesFor(args: {
  readonly workspaceId: string;
  /** Who the list is for. Required, so every caller states it. */
  readonly userId: string;
  readonly spaceId: string | null;
}): Promise<readonly HowToIndexItem[]> {
  if (!args.spaceId) return [];
  try {
    return await listLiveHowToTitles(prisma, {
      workspaceId: args.workspaceId,
      spaceId: args.spaceId,
      take: HOW_TO_INDEX_MAX_ITEMS,
    });
  } catch (error) {
    logger.warn('[how-to] title list not read', {
      workspaceId: args.workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/** The `<how_tos>` list in at most `maxChars`, counted when it is shown. */
function howToIndexWithin(
  items: readonly HowToIndexItem[],
  maxChars: number,
  plain = false
): string | null {
  const block = renderHowToIndex(items, maxChars, plain);
  if (block) counter('kg.howto.index_shown');
  return block;
}

/**
 * The `<how_tos>` list for a session's first search, or null. Never throws,
 * as {@link howToTitlesFor}.
 */
export async function howToIndexFor(args: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly spaceId: string | null;
  /** The search's resolved budget; the list takes at most a share of it. */
  readonly budget: number;
  /** The caller is a plain client (`isPlainClient`): the lead names no repo. */
  readonly plain?: boolean;
}): Promise<string | null> {
  return howToIndexWithin(
    await howToTitlesFor(args),
    howToIndexAllowance(args.budget),
    args.plain
  );
}

/**
 * The `<how_tos>` list for a session's first search, or null.
 *
 * For an agent connected by MCP alone, whose search returns no how-to, the
 * first `harbor_get_knowledge` carries the list. "First" is "nothing served to
 * this session yet", read from the log the hook also writes: a Claude Code
 * session over stdio is keyed by its own session id, so one whose hook already
 * served it is not sent the list twice. Never throws, as
 * {@link howToIndexFor}.
 */
export async function howToIndexForFirstSearch(args: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly spaceId: string | null;
  /** The search's own budget; the list takes at most a share of it. */
  readonly budget: number;
  /** The caller is a plain client (`isPlainClient`): the lead names no repo. */
  readonly plain?: boolean;
}): Promise<string | null> {
  if (!args.spaceId) return null;
  const served = await readSessionServedSet(prisma, {
    workspaceId: args.workspaceId,
    userId: args.userId,
    sessionId: args.sessionId,
  });
  if (served.atomIds.length > 0) return null;
  return howToIndexFor({
    workspaceId: args.workspaceId,
    userId: args.userId,
    spaceId: args.spaceId,
    budget: args.budget,
    plain: args.plain,
  });
}
