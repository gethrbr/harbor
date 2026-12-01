import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AgentContext } from '../types/index.js';
import { logger } from '../lib/logger.js';
import { inEditionWords } from '../lib/edition-words.js';
import { buildProxyHeaders } from '../lib/proxy-fetch.js';
import { DESTRUCTIVE_WRITE_ANNOTATIONS } from '../lib/tool-annotations.js';

interface StagedRow {
  id: string;
  shortId?: string | null;
  kind?: string | null;
  content: string;
}

/**
 * `harbor_revoke_learning`: undo a recorded learning when the user corrects it
 * ("no not that"). Idempotent. Pass `id` (the `lrn_xxxx` the record call returned)
 * or, when the id has scrolled out of context, a `contentMatch` substring. An
 * ambiguous match is refused with a candidate list, so a model never picks blindly.
 */
/** What to do when a revoke is refused. */
const DISPUTE_HINT =
  'If the user said it is wrong, call harbor_revoke_learning again with `reason` (what is true instead) to mark it disputed for the user to settle.';

export function registerRevokeLearning(
  server: McpServer,
  ctx: AgentContext
): void {
  server.tool(
    'harbor_revoke_learning',
    [
      'Revoke a learning you previously recorded: use when the user corrects you ("no not that", "undo that rule", "actually scratch that").',
      'Prefer the `id` (the lrn_xxxx harbor_record_learning returned). If it has scrolled out of context, pass `contentMatch` instead: never invent an id.',
      // The agent must not give up on a learning just because this session did not
      // record it.
      "It finds learnings you recorded in earlier sessions too (after a resume or a compaction), and rules you wrote.",
      "Idempotent: revoking an already-revoked row returns ok. A learning that is already live is removed from Harbor when this session may publish knowledge there.",
      "If it was approved in Review, or this session may not publish, it cannot be removed here: pass `reason` and it is marked disputed instead, so every agent is handed it flagged until the user settles it with your words on /review.",
    ].join(' '),
    {
      id: z
        .string()
        .max(100)
        .optional()
        .describe(
          'The sticky short id (e.g. "lrn_a3f1") harbor_record_learning returned. Use it whenever you have it.'
        ),
      contentMatch: z
        .string()
        .min(3)
        .max(200)
        .optional()
        // Across sessions a short phrase could retire whichever old rule contains it,
        // so the backend enforces `MIN_PHRASE_CHARS` / `MIN_PHRASE_WORDS`.
        .describe(
          'Substring of the original content, when the id is gone. Ambiguous matches (2+ hits) refuse with a candidate list: pick by id and retry. To reach a learning from an earlier session it must be at least 12 characters and 2 words of it.'
        ),
      reason: z
        .string()
        .min(3)
        .max(500)
        .optional()
        .describe(
          "What is true instead, in one sentence (the user's correction). Used only when the learning cannot be removed here: it is then marked disputed, as an agent's flag, and the user settles it with these words on /review."
        ),
    },
    { ...DESTRUCTIVE_WRITE_ANNOTATIONS, title: 'Revoke a learning' },
    async ({ id: quotedId, contentMatch, reason }) => {
      // The record reply prints `#lrn_a3f1`, and an agent passes it back as
      // printed.
      const id = quotedId?.trim().replace(/^#/, '') || undefined;
      if (!ctx.sessionId) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'Cannot revoke learning: no session context.',
            },
          ],
          isError: true,
        };
      }
      if (!id && !contentMatch) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'Provide either `id` or `contentMatch`.',
            },
          ],
          isError: true,
        };
      }

      try {
        const apiUrl = process.env.API_URL || 'http://localhost:3000';
        const mcpSecret = process.env.MCP_SECRET ?? '';

        const response = await fetch(
          `${apiUrl}/v1/mcp-proxy/session-learnings/revoke`,
          {
            method: 'POST',
            headers: buildProxyHeaders({ ctx, mcpSecret }),
            body: JSON.stringify({
              sessionId: ctx.sessionId,
              ...(id ? { id } : {}),
              ...(contentMatch ? { contentMatch } : {}),
              ...(reason ? { reason } : {}),
            }),
          }
        );

        let data: {
          success?: boolean;
          error?: string;
          ok?: boolean;
          id?: string;
          // The text of what was revoked or retired, about 120 characters, so a
          // match by words says which rule it took. May be absent.
          content?: string;
          alreadyRevoked?: boolean;
          contentMatched?: boolean;
          // Found outside this session, among the caller's own rules.
          crossSession?: boolean;
          searchedAllSessions?: boolean;
          // A rule the caller wrote by hand, archived as the Knowledge
          // page archives it.
          retired?: boolean;
          // A 403 on a rule the caller wrote by hand.
          written?: boolean;
          // The live auto-inserted atom was archived with the row.
          reversed?: boolean;
          recommendationId?: string;
          // With `already_promoted`: policy put it live (true) or a
          // reviewer approved it (false).
          autoApproved?: boolean;
          similar?: StagedRow[];
          candidates?: StagedRow[];
          // not removed, marked disputed instead.
          disputed?: boolean;
          alreadyDisputed?: boolean;
        };
        const responseText = await response.text();
        try {
          data = JSON.parse(responseText);
        } catch {
          data = { error: responseText };
        }
        // A phrase match carries no id, so the reply names "that rule"
        // instead of a bare `#`.
        const named = id ?? data.id;
        const theRule = named ? `#${named}` : 'that rule';

        // Transport-level failure (4xx/5xx with no parseable body).
        if (!response.ok && data.error && !data.ok && data.ok !== false) {
          // A rule the caller wrote by hand has no
          // capture behind it to dispute, so the hint below would loop.
          if (response.status === 403 && data.written) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Not removed: ${theRule} ${inEditionWords('is a rule you wrote by hand, and it cannot be retired from this session. Tell the user it can be archived on the Knowledge page of the Harbor web app.')}`,
                },
              ],
              isError: true,
            };
          }
          // A 403 is this session lacking the right to retire it, which a
          // reason turns into a dispute.
          const failure = `Failed to revoke learning: ${data.error}`;
          return {
            content: [
              {
                type: 'text' as const,
                text:
                  response.status === 403 && !reason
                    ? `${failure}. ${inEditionWords(DISPUTE_HINT)}`
                    : failure,
              },
            ],
            isError: true,
          };
        }

        if (data.ok && data.disputed) {
          return {
            content: [
              {
                type: 'text' as const,
                text: data.alreadyDisputed
                  ? `Not removed: ${theRule} ${inEditionWords('cannot be retired from this session, and it is already marked disputed for the user to settle at /review. Tell the user.')}`
                  : `Not removed: ${theRule} ${inEditionWords('cannot be retired from this session, so it is now marked disputed. From the next prompt every agent is handed it flagged as wrong by an agent, and the user settles it with your correction at /review. Tell the user.')}`,
              },
            ],
          };
        }

        // Application-level outcomes - both ok and not-ok return 200, see staging.controller.ts.
        if (data.ok) {
          // Which rule it took, in its own words, so a wrong match is seen.
          const named = data.content ? ` ("${data.content}")` : '';
          if (data.retired) {
            // The person retired their own rule, so they can restore it too.
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Retired #${id ?? data.id}${named}, a rule you wrote: it is archived and no longer reaches anyone's agent. It can be restored from the Knowledge page of the Harbor web app.${data.contentMatched ? ' (matched by content)' : ''}`,
                },
              ],
            };
          }
          if (data.alreadyRevoked) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Already revoked: #${id ?? data.id}.`,
                },
              ],
            };
          }
          return {
            content: [
              {
                type: 'text' as const,
                text: `Revoked #${id ?? data.id}${named}.${data.crossSession ? ' It was recorded in an earlier session.' : ''}${data.reversed ? inEditionWords(' It was live in Harbor and has been removed from recall.') : ''}${data.contentMatched ? ' (matched by content)' : ''}`,
              },
            ],
          };
        }

        switch (data.error) {
          case 'not_found': {
            const list = formatRows(data.similar ?? []);
            // The backend says whether it also searched the caller's earlier
            // sessions or this session alone.
            const searched = data.searchedAllSessions
              ? inEditionWords(
                  'No learning of yours matches. Harbor searched this session, the learnings you recorded in earlier sessions, and the rules you wrote. Tell the user to find the rule on the Knowledge page of the Harbor web app, where it can be archived.',
                )
              : 'No matching learning in this session.';
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `${searched}${list ? `\nRecent learnings:\n${list}` : ''}`,
                },
              ],
              isError: true,
            };
          }
          case 'phrase_too_short': {
            // This session had no match, and a
            // phrase this short would reach every old rule that says it.
            const list = formatRows(data.similar ?? []);
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `No learning in this session matches, and that phrase is too short to search your earlier sessions with: it needs at least 12 characters and 2 words, so it cannot retire the wrong rule. Ask the user which rule they mean, then pass the \`id\` (the lrn_xxxx its record returned) or a longer phrase from its text.${list ? `\nRecent learnings:\n${list}` : ''}`,
                },
              ],
              isError: true,
            };
          }
          case 'ambiguous': {
            const list = formatRows(data.candidates ?? []);
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Multiple learnings match. Pick one by id and call harbor_revoke_learning again:\n${list}`,
                },
              ],
              isError: true,
            };
          }
          case 'already_promoted': {
            // Two different truths. An auto-added rule was chosen by
            // nobody, and the refusal says why this session may not take it
            // back (or that it matched by content, which runs no check). An
            // approval in Review is a person's decision, and retiring it
            // belongs at /review.
            const rec = data.recommendationId ?? 'unknown';
            const refusal = data.autoApproved
              ? `Cannot revoke: this learning was auto-added by the workspace's capture policy and is live. Removing it needs the knowledge.publish permission at its scope, which this session does not have (or you matched by content; retry with the id). ${inEditionWords('Tell the user it can be retired in the knowledge library (recommendation')} ${rec}).`
              : `${inEditionWords('Cannot revoke: this learning was already approved in Review and is live')} in the knowledge graph. Tell the user to edit/remove it at /review (recommendation ${rec}).`;
            return {
              content: [
                {
                  type: 'text' as const,
                  // With a reason the server would have disputed it, so a
                  // refusal here means there was nothing live to dispute.
                  text: reason ? refusal : `${refusal} ${inEditionWords(DISPUTE_HINT)}`,
                },
              ],
              isError: true,
            };
          }
          default: {
            const errorMsg = data.error ?? `HTTP ${response.status}`;
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Failed to revoke learning: ${errorMsg}`,
                },
              ],
              isError: true,
            };
          }
        }
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error('Error in harbor_revoke_learning', { error: message });
        return {
          content: [
            {
              type: 'text' as const,
              text: `Failed to revoke learning: ${message}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}

function formatRows(rows: StagedRow[]): string {
  if (rows.length === 0) return '';
  return rows
    .map((r) => `  #${r.shortId ?? r.id} [${r.kind ?? '?'}] ${truncate(r.content, 100)}`)
    .join('\n');
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}
