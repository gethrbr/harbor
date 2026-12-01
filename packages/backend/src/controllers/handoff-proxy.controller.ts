/**
 * Harbor Handoffs over MCP: the `harbor_handoff` tool's one
 * door, `POST /v1/mcp-proxy/handoffs`, with `action: save | list | pick` in the body.
 *
 * The hook door (`handoff.controller.ts`) serves Harbor's own CLI hooks. A client with no
 * hook uses this door, so it takes both the LOCAL and the PUBLIC profile: the bearer is the identity,
 * and the workspace and person come from its claims, never the body.
 *
 * A person's own sign-in only.
 *
 * Everything returned here reaches a model. Unlike the hook's save answer (shown to the
 * person only), the save answer goes back to the agent that called the tool, so the recipient's
 * name is masked too. Every text passes `modelTransportMasker` and `scrubAgentFraming`, so a note
 * cannot open or close the block it is served in.
 */
import type { Request, Response } from 'express';
import { z } from 'zod';

import { scrubAgentFraming } from '@/lib/kg/agent-context-tags';
import {
  modelTransportMasker,
  type ModelTransportMasker,
} from '@/lib/kg/model-transport-mask';
import logger from '@/lib/utils/logger';
import {
  resolveMcpProxyIdentity,
  type VerifiedMcpProxyIdentity,
} from '@/middleware/mcp-proxy-identity';
import {
  displayNameOf,
  HANDOFF_GOAL_MAX,
  HandoffError,
  pickHandoff,
  recentHandoffs,
  saveHandoff,
  waitingHandoffs,
  type HandoffGitState,
  type HandoffWithPeople,
} from '@/services/handoff.service';

/** Each section of the note is capped; longer text is cut, not refused. */
const SECTION_MAX = 1500;
const MAX_FILES = 50;
/** What a request may carry at all. The caps above and the service's are applied by cutting. */
const INPUT_MAX = 20_000;

const section = z.string().trim().max(INPUT_MAX).optional();
const optionalLabel = (max: number): z.ZodOptional<z.ZodString> =>
  z.string().trim().max(max).optional();

const saveSchema = z.object({
  action: z.literal('save'),
  goal: z.string().trim().min(1).max(INPUT_MAX),
  note: z.string().trim().max(INPUT_MAX).optional(),
  done: section,
  next: section,
  openQuestions: section,
  decisions: section,
  to: optionalLabel(320),
  originUrl: z.string().trim().max(500).optional(),
  branch: optionalLabel(200),
  headSha: optionalLabel(64),
  files: z.array(z.string().trim().max(1000)).max(500).optional(),
  vendor: optionalLabel(40),
});

const listSchema = z.object({
  action: z.literal('list'),
  originUrl: z.string().trim().max(500).optional(),
});

const pickSchema = z.object({
  action: z.literal('pick'),
  id: z.string().trim().min(1).max(100).optional(),
  originUrl: z.string().trim().max(500).optional(),
  vendor: optionalLabel(40),
});

const bodySchema = z.discriminatedUnion('action', [
  saveSchema,
  listSchema,
  pickSchema,
]);

type SaveBody = z.infer<typeof saveSchema>;

/** Where a handoff stands, so a model reading a list can tell an open one from a closed one. */
type HandoffStatus = 'waiting' | 'picked' | 'withdrawn' | 'expired';

/** One handoff as a model may see it before it is picked: no note body. */
interface HandoffProxySummary {
  readonly id: string;
  readonly goal: string;
  readonly repo: string;
  readonly branch: string | null;
  readonly vendor: string | null;
  readonly createdAt: string;
  readonly status: HandoffStatus;
  /** `you`, or the other person who wrote it, masked. */
  readonly from: string;
  /** `null` for a handoff to yourself; `you`, or the other person it is for, masked. */
  readonly to: string | null;
}

interface HandoffProxyFull extends HandoffProxySummary {
  readonly headSha: string | null;
  readonly note: string;
  readonly gitState: HandoffGitState | null;
}

const NO_REPO_SAVE =
  'The handoff was not saved because it names no git repo. Pass originUrl: the output of `git remote get-url origin` in the repo the work is in.';
const NO_NEXT =
  'The handoff was not saved because it says nothing about what comes next. Pass a `next` section (or a note with a "## Next" section): the exact next step first.';

/** The person behind the bearer, or `null` once a refusal is written. */
async function personOf(
  req: Request,
  res: Response
): Promise<VerifiedMcpProxyIdentity | null> {
  const identity = await resolveMcpProxyIdentity(req, res);
  if (!identity) return null; // already wrote 401/403
  return identity;
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function sectionText(value: string | undefined): string {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? 'None' : clip(trimmed, SECTION_MAX);
}

/**
 * The note in the format the hooks ask an agent for (`handoffRequestBlock` in the CLI's
 * `_handoff.mjs`): a Goal line, then Done, Next, Open questions, Decisions and Files. A whole
 * `note` the model wrote is kept as written, with the Goal line put first when it has none.
 * `null` when there is no Next: a note that does not say what is next is not a handoff.
 */
export function assembleHandoffNote(body: SaveBody): string | null {
  const note = body.note?.trim() ?? '';
  if (note !== '') {
    if (!/^#+\s*next\b/im.test(note)) return null;
    return /^\s*\**goal\**\s*:/im.test(note)
      ? note
      : `Goal: ${clip(body.goal, HANDOFF_GOAL_MAX)}\n\n${note}`;
  }
  const next = clip(body.next?.trim() ?? '', SECTION_MAX);
  if (next === '') return null;
  const files = (body.files ?? [])
    .filter((path) => path !== '')
    .slice(0, MAX_FILES);
  return [
    `Goal: ${clip(body.goal, HANDOFF_GOAL_MAX)}`,
    '',
    '## Done',
    sectionText(body.done),
    '',
    '## Next',
    next,
    '',
    '## Open questions',
    sectionText(body.openQuestions),
    '',
    '## Decisions',
    sectionText(body.decisions),
    '',
    '## Files',
    files.length === 0 ? 'None' : files.join('\n'),
  ].join('\n');
}

function statusOf(row: HandoffWithPeople, now: Date): HandoffStatus {
  if (row.cancelledAt !== null) return 'withdrawn';
  if (row.pickedAt !== null) return 'picked';
  return row.offerUntil.getTime() > now.getTime() ? 'waiting' : 'expired';
}

function gitStateOf(value: unknown): HandoffGitState | null {
  if (value === null || typeof value !== 'object') return null;
  const { dirty, unpushed } = value as { dirty?: unknown; unpushed?: unknown };
  if (!Array.isArray(dirty) || !dirty.every((p) => typeof p === 'string')) {
    return null;
  }
  return {
    dirty: dirty as string[],
    unpushed: typeof unpushed === 'number' ? unpushed : null,
  };
}

/** Text bound for a model: names and emails masked, block delimiters defused. */
function forModel(masker: ModelTransportMasker, value: string): string {
  return scrubAgentFraming(masker.text(value));
}

function summaryOf(
  row: HandoffWithPeople,
  callerId: string,
  masker: ModelTransportMasker,
  now: Date
): HandoffProxySummary {
  return {
    id: row.id,
    goal: forModel(masker, row.goal),
    repo: forModel(masker, row.repo),
    branch: row.branch === null ? null : forModel(masker, row.branch),
    vendor: row.vendor,
    createdAt: row.createdAt.toISOString(),
    status: statusOf(row, now),
    from:
      row.userId === callerId
        ? 'you'
        : forModel(masker, displayNameOf(row.user)),
    to:
      row.toUser === null
        ? null
        : row.toUser.id === callerId
          ? 'you'
          : forModel(masker, displayNameOf(row.toUser)),
  };
}

function fullOf(
  row: HandoffWithPeople,
  callerId: string,
  masker: ModelTransportMasker,
  now: Date
): HandoffProxyFull {
  const state = gitStateOf(row.gitState);
  return {
    ...summaryOf(row, callerId, masker, now),
    headSha: row.headSha,
    note: forModel(masker, row.note),
    gitState:
      state === null
        ? null
        : {
            dirty: state.dirty.map((path) => forModel(masker, path)),
            unpushed: state.unpushed,
          },
  };
}

async function save(
  identity: VerifiedMcpProxyIdentity,
  body: SaveBody,
  res: Response
): Promise<void> {
  const originUrl = body.originUrl?.trim() ?? '';
  if (originUrl === '') {
    res.status(400).json({ success: false, error: NO_REPO_SAVE });
    return;
  }
  const note = assembleHandoffNote(body);
  if (note === null) {
    res.status(400).json({ success: false, error: NO_NEXT });
    return;
  }
  const files = (body.files ?? [])
    .filter((path) => path !== '')
    .slice(0, MAX_FILES);
  const result = await saveHandoff({
    workspaceId: identity.workspaceId,
    userId: identity.userId,
    originUrl,
    goal: body.goal,
    note,
    branch: body.branch ?? null,
    headSha: body.headSha ?? null,
    vendor: body.vendor ?? identity.clientName,
    sessionId: identity.sessionKey,
    gitState: files.length === 0 ? null : { dirty: files, unpushed: null },
    to: body.to ?? null,
  });
  const masker = await modelTransportMasker(identity.workspaceId);
  const now = new Date();
  res.status(200).json({
    success: true,
    action: 'save',
    handoff: summaryOf(result.handoff, identity.userId, masker, now),
    // Masked, unlike the hook door: this answer goes back into the calling agent's context.
    recipient:
      result.recipient === null
        ? null
        : {
            name: forModel(masker, result.recipient.displayName),
            notified: result.recipient.notified,
          },
  });
}

/**
 * The handoffs on offer: with a repo, the ones waiting for the caller there; without one, the
 * caller's latest, so they can name one by id.
 */
async function candidatesFor(
  identity: VerifiedMcpProxyIdentity,
  originUrl: string | undefined
): Promise<{ scope: 'waiting' | 'recent'; rows: HandoffWithPeople[] }> {
  const repo = originUrl?.trim() ?? '';
  if (repo !== '') {
    return {
      scope: 'waiting',
      rows: await waitingHandoffs({
        workspaceId: identity.workspaceId,
        userId: identity.userId,
        originUrl: repo,
        sessionId: identity.sessionKey,
      }),
    };
  }
  return {
    scope: 'recent',
    rows: await recentHandoffs({
      workspaceId: identity.workspaceId,
      userId: identity.userId,
      limit: 10,
    }),
  };
}

/** Turn a refusal or a failure into the sentence the agent reads, masked like the rest. */
async function refuse(
  res: Response,
  identity: VerifiedMcpProxyIdentity,
  error: unknown,
  what: string
): Promise<void> {
  if (error instanceof HandoffError) {
    // A refusal can echo the `to` the caller typed; mask it like every other text here.
    const masker = await modelTransportMasker(identity.workspaceId);
    res
      .status(error.status)
      .json({ success: false, error: forModel(masker, error.message) });
    return;
  }
  logger.error(`handoff proxy ${what} failed`, {
    workspaceId: identity.workspaceId,
    error: error instanceof Error ? error.message : String(error),
  });
  res.status(500).json({
    success: false,
    error: `Harbor could not ${what} the handoff because of a server error. Try again in a minute.`,
  });
}

/** `POST /v1/mcp-proxy/handoffs`: save, list or pick, by `action`. */
export const postHandoffProxy = async (
  req: Request,
  res: Response
): Promise<void> => {
  const identity = await personOf(req, res);
  if (!identity) return;

  const parsed = bodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: `Harbor could not read the handoff request: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'body'} ${issue.message}`)
        .join('; ')}.`,
    });
    return;
  }
  const body = parsed.data;

  if (body.action === 'save') {
    try {
      await save(identity, body, res);
    } catch (error) {
      await refuse(res, identity, error, 'save');
    }
    return;
  }

  if (body.action === 'list') {
    try {
      const { scope, rows } = await candidatesFor(identity, body.originUrl);
      const masker = await modelTransportMasker(identity.workspaceId);
      const now = new Date();
      res.status(200).json({
        success: true,
        action: 'list',
        scope,
        handoffs: rows.map((row) =>
          summaryOf(row, identity.userId, masker, now)
        ),
      });
    } catch (error) {
      await refuse(res, identity, error, 'list');
    }
    return;
  }

  try {
    let id = body.id ?? null;
    let candidates: HandoffWithPeople[] = [];
    let scope: 'waiting' | 'recent' = 'waiting';
    if (id === null) {
      const found = await candidatesFor(identity, body.originUrl);
      scope = found.scope;
      // Only a single handoff waiting on this repo is picked without asking. Several, or a
      // repo-less caller's recent list (which holds its own sent ones too), go back as a
      // list for the person to choose from: a wrong confident pickup is worse than a question.
      // A handoff from a different sender is never picked without the person choosing it: its
      // note is that sender's instructions, so it goes back as a one-item list naming who sent it.
      if (
        found.scope === 'waiting' &&
        found.rows.length === 1 &&
        found.rows[0].userId === identity.userId &&
        found.rows[0].toUserId === null
      ) {
        id = found.rows[0].id;
      } else {
        candidates = found.rows;
      }
    }
    const masker = await modelTransportMasker(identity.workspaceId);
    const now = new Date();
    if (id === null) {
      res.status(200).json({
        success: true,
        action: 'pick',
        handoff: null,
        scope,
        candidates: candidates.map((row) =>
          summaryOf(row, identity.userId, masker, now)
        ),
      });
      return;
    }
    const row = await pickHandoff({
      workspaceId: identity.workspaceId,
      userId: identity.userId,
      id,
      vendor: body.vendor ?? identity.clientName,
    });
    res.status(200).json({
      success: true,
      action: 'pick',
      handoff: fullOf(row, identity.userId, masker, now),
      candidates: [],
    });
  } catch (error) {
    await refuse(res, identity, error, 'pick up');
  }
};
