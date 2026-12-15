import {
  ContextScopeLevel,
  GuardrailMode,
  GuardrailOrigin,
} from '@prisma/client';
import { z } from 'zod';

import { CATALOG_TOOLS, catalogEntry } from '@/lib/guardrails/catalog';

import { entityId } from './common.validation';

// Derived from Prisma, never hand-copied. A hand-written list keeps accepting a
// value the schema dropped, which turns a rejected write into a query-engine
// 500 instead of a 400.
const modeSchema = z.nativeEnum(GuardrailMode);

/**
 * The modes a rule may actually be moved to.
 *
 * `WARN` is not one of them: the hook's `modeOf` returns only `block` or
 * `observe`, and `PreToolUse` has no dependable non-blocking channel on any
 * host, so a warning rule would behave as an observing one.
 *
 * Separate from `modeSchema`, which reads the full enum: a filter may name a
 * state that exists, a promotion may only name a state that works.
 *
 * `HOLD` is promotable. It does not depend on a non-blocking channel: Claude
 * Code pauses on its own permission prompt, and Codex and Cursor refuse with a
 * code a person lifts. The call never runs without a person on any host.
 */
const promotableModeSchema = z.enum([
  GuardrailMode.OBSERVE,
  GuardrailMode.HOLD,
  GuardrailMode.BLOCK,
]);
const originSchema = z.nativeEnum(GuardrailOrigin);
const scopeLevelSchema = z.nativeEnum(ContextScopeLevel);

export const workspaceParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

export const guardrailIdParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
  guardrailId: entityId('Invalid guardrail ID'),
});

/**
 * The command predicate, matched against the RESOLVED `{program, argv}` and never
 * against the typed string. `targetClass` is the newest addition: the one predicate
 * that inspects paths rather than shape.
 */
const targetClassSchema = z
  .array(z.enum(['source', 'home', 'unknown', 'other', 'build', 'scratch']))
  .min(1);

/** A matcher over a resolved SHELL call. */
const commandMatcherSchema = z
  .object({
    id: z.string().min(1).max(120),
    program: z.string().min(1).max(80),
    argv: z.array(z.string()).max(20).optional(),
    flags: z.array(z.string()).max(20).optional(),
    anyFlags: z.array(z.string()).max(20).optional(),
    notFlags: z.array(z.string()).max(20).optional(),
    afterToken: z.string().max(40).optional(),
    minPositional: z.number().int().min(0).max(20).optional(),
    targetClass: targetClassSchema.optional(),
  })
  .strict();

/**
 * What "Enforce this" drafts: a command matcher with no `id` yet. The page
 * names the rule when it is saved, the same way it names a hand-written one,
 * so a drafted rule and an authored one with the same predicate share an id.
 */
export const draftedCommandMatcherSchema = commandMatcherSchema.omit({
  id: true,
});
export type DraftedCommandMatcher = z.infer<typeof draftedCommandMatcherSchema>;

/** `POST /draft`: the rule to turn into a matcher. */
export const draftGuardrailSchema = z.object({
  conventionId: entityId('Invalid convention ID'),
});

/** The longest sentence `POST /draft-intent` takes: one thing agents must never do. */
export const MAX_GUARDRAIL_INTENT = 500;

/** `POST /draft-intent`: one plain sentence, turned into the rules that enforce it. */
export const draftGuardrailIntentSchema = z.object({
  intent: z
    .string()
    .trim()
    .min(8, 'Say what agents must never do, in a sentence.')
    .max(MAX_GUARDRAIL_INTENT),
  /**
   * A second pass on a draft: the rules it drafted, one line each, and what the
   * person wants changed ("focus on payments"). Absent on the first draft.
   */
  refine: z
    .object({
      previous: z.array(z.string().trim().max(240)).max(12),
      feedback: z
        .string()
        .trim()
        .min(3, 'Say what to change.')
        .max(MAX_GUARDRAIL_INTENT),
    })
    .optional(),
});
export type DraftGuardrailIntentInput = z.infer<
  typeof draftGuardrailIntentSchema
>;

/**
 * How many wildcards one glob may carry.
 *
 * A glob compiles to a regex with no nested quantifier, but a sequence of
 * optional greedy groups still backtracks combinatorially, and `?` next to a
 * star adds to it. A short pattern can take many seconds to match one ordinary
 * path, inside `PreToolUse`, on every file write. The CLI matches globs in
 * linear time (`globMatches`); this cap protects older CLIs that compile a
 * regex. Every glob the catalog ships uses two wildcards at most.
 */
const MAX_GLOB_WILDCARDS = 4;

/**
 * Wildcards in a glob, counted the way an older machine compiles them.
 *
 * A run of recursive segments is one group, because the compile collapses it to
 * one. Counting them separately would refuse a pattern the machine handles in
 * microseconds.
 */
const globWildcardCount = (glob: string): number => {
  let count = 0;
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] === '?') {
      if (glob[i - 1] === '*' || glob[i + 1] === '*') count += 1;
      continue;
    }
    if (glob[i] !== '*') continue;
    count += 1;
    if (glob[i + 1] !== '*') continue;
    if (glob[i + 2] === '/') {
      i += 2;
      while (glob[i + 1] === '*' && glob[i + 2] === '*' && glob[i + 3] === '/')
        i += 3;
      continue;
    }
    i += 1;
  }
  return count;
};

/** Whether a machine on any CLI version can match this glob in bounded time. */
const globIsBounded = (glob: string): boolean =>
  globWildcardCount(glob) <= MAX_GLOB_WILDCARDS;

/**
 * Whether a stored matcher is safe to send to a machine: anything that is not a
 * file matcher, or a file matcher whose every glob is bounded.
 * `GuardrailService.syncSet`, which serves only these, so a row stored under the
 * old cap of ten never reaches a 0.5.21 machine.
 */
export const matcherIsBounded = (matcher: unknown): boolean => {
  if (typeof matcher !== 'object' || matcher === null) return true;
  const { pathGlob: globs, notPathGlob: nots } = matcher as Record<
    string,
    unknown
  >;
  return [globs, nots].every(
    (list) =>
      !Array.isArray(list) ||
      list.every((glob) => typeof glob !== 'string' || globIsBounded(glob))
  );
};

const pathGlob = z
  .string()
  .min(1)
  .max(200)
  .refine(globIsBounded, {
    message:
      `A path pattern may use at most ${MAX_GLOB_WILDCARDS} wildcards. Each \`*\`, ` +
      'each `**`, and each `?` next to a star counts once. Past that, older Harbor ' +
      'CLIs cannot match it in bounded time, and it is checked on every file ' +
      'write in every session in this workspace.',
  });

/**
 * A matcher over a file tool call.
 *
 * A glob, never a regex, as a safety decision. These patterns are evaluated on
 * a developer's machine inside `PreToolUse`, on the latency path of every file
 * write, and a regex authored through the page is a catastrophic-backtracking
 * hazard. A glob is only bounded once it is also small; see
 * `MAX_GLOB_WILDCARDS`.
 *
 * `pathGlob` is required. A file matcher with no path predicate matches every
 * write anybody makes.
 */
const fileMatcherSchema = z
  .object({
    id: z.string().min(1).max(120),
    // `Read` is allowed. No `tool` still means writes and edits: the machine
    // matches a read only to a rule that says `Read` (`fileMatches`).
    tool: z.enum(['Write', 'Edit', 'Read']).optional(),
    pathGlob: z.array(pathGlob).min(1).max(20),
    notPathGlob: z.array(pathGlob).max(20).optional(),
    targetClass: targetClassSchema.optional(),
  })
  .strict();

/** A drafted file matcher, with no `id` yet (`draftedCommandMatcherSchema`). */
export const draftedFileMatcherSchema = fileMatcherSchema.omit({ id: true });
export type DraftedFileMatcher = z.infer<typeof draftedFileMatcherSchema>;

/**
 * An MCP tool name or server key: the identifier characters the hosts put in a
 * tool name (`mcp__<server>__<tool>`), and nothing that could carry a pattern.
 */
const mcpName = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_.-]+$/, 'Letters, digits, `_`, `.` and `-` only.');

/**
 * A matcher over an MCP tool call.
 *
 * The TOOL is the key and the server is optional. A server is named by whoever
 * installed it (`github` on one laptop, `gh` on the next), and Cursor never sends one
 * at all, so the machine checks `mcpServer` only where the host names a server
 * (`_mcp-guardrail.mjs`).
 *
 * `writesSql` is the one argument predicate: match only when the call's `sql` or
 * `query` argument may write. It is read on the machine and never stored or sent.
 */
const mcpMatcherSchema = z
  .object({
    id: z.string().min(1).max(120),
    mcpTool: mcpName,
    mcpServer: mcpName.optional(),
    writesSql: z.literal(true).optional(),
  })
  .strict();

/** A drafted MCP matcher, with no `id` yet. `writesSql` is never drafted. */
export const draftedMcpMatcherSchema = mcpMatcherSchema.omit({
  id: true,
  writesSql: true,
});
export type DraftedMcpMatcher = z.infer<typeof draftedMcpMatcherSchema>;

/**
 * One approved MCP server, by what it IS: a remote server's host (`mcp.linear.app`) or a
 * local server's program and package (`npx @modelcontextprotocol/server-postgres`), as
 * `harbor scan` prints it. Printable characters only; no length past a real identity.
 */
const mcpIdentity = z
  .string()
  .min(1)
  .max(200)
  .regex(
    /^(?!\s)\P{Cc}+$/u,
    'A host or a program and package, as `harbor scan` prints it.'
  );

/**
 * The MCP servers a workspace approves. The machine matches a call whose server it
 * can identify and finds not in this list, so the rule's mode decides what
 * happens to an unapproved server.
 *
 * Approved by identity, not by key, because the key is whatever the installer
 * typed (`github` or `gh`). An empty list is allowed: in Observe it shows every
 * server a list would stop, which is how a workspace builds its first one.
 */
const mcpApprovedMatcherSchema = z
  .object({
    id: z.string().min(1).max(120),
    mcpApproved: z.array(mcpIdentity).max(200),
  })
  .strict();

/**
 * A union of four strict shapes, so a matcher carrying the predicates of two
 * families (`program` and `pathGlob`, or either and `mcpTool` or
 * `mcpApproved`) is refused by every arm. The machine routes a rule by which
 * predicate it carries; a row carrying two would be routed twice.
 */
const matcherSchema = z.union([
  commandMatcherSchema,
  fileMatcherSchema,
  mcpMatcherSchema,
  mcpApprovedMatcherSchema,
]);

/**
 * `does` is optional. The machine's `remedyOf` in `_guardrail.mjs` requires
 * `run` alone and defaults `does` to `''`, and `reasonFor` prints the command
 * and skips the sentence when there is none.
 *
 * Still `.min(1)` when present: absent is a remedy without an explanation,
 * an empty string is a field somebody meant to fill.
 */
const remedySchema = z
  .object({
    run: z.string().min(1).max(500),
    cwd: z.string().max(300).optional(),
    does: z.string().min(1).max(600).optional(),
  })
  .strict();

const evidenceSchema = z
  .object({
    fires: z.number().int().min(0),
    sessions: z.number().int().min(0),
    window: z.string().max(60),
    sampledAt: z.string().max(40),
  })
  .strict();

export const listGuardrailsQuerySchema = z.object({
  mode: modeSchema.optional(),
  spaceId: entityId().optional(),
  conventionId: entityId().optional(),
});

/**
 * A command as a person types it, one line: `git push --force`. The server
 * reads it into a command matcher (`commandMatcher`), so the terminal and the
 * page never each build one their own way.
 */
const typedCommandSchema = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .regex(/^[^\n\r]+$/, 'One command, on one line.');

/** A new rule names what it catches once: a `matcher`, or a typed `command`. */
export const createGuardrailSchema = z
  .object({
    title: z.string().min(1).max(200),
    matcher: matcherSchema.optional(),
    command: typedCommandSchema.optional(),
    origin: originSchema,
    scopeLevel: scopeLevelSchema.optional(),
    spaceId: entityId().nullish(),
    conventionId: entityId().nullish(),
    evidence: evidenceSchema.nullish(),
    remedy: remedySchema.nullish(),
  })
  .refine(
    (body) => (body.matcher === undefined) !== (body.command === undefined),
    {
      message: 'Name what the rule catches once: a matcher or a command.',
    }
  );

/**
 * Promotion is its own endpoint and its own schema, separate from update.
 * Moving a rule to an enforcing mode is the act that can break someone's
 * session; folding it into a general PATCH makes it something a client does by
 * accident while editing a title.
 */
export const promoteGuardrailSchema = z.object({
  mode: promotableModeSchema,
});

export const listFiresQuerySchema = z.object({
  candidateKey: z.string().max(120).optional(),
  since: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

export const statsQuerySchema = z.object({
  since: z.string().datetime().optional(),
});

/**
 * No path field, and its absence is the point. A fire reports the
 * `targetClass` bucket and how many operands there were, never the operands.
 * The raw command already never reaches the local ledger; this keeps the paths
 * from following it. Widening later is a migration, un-leaking is impossible.
 */
const incomingFireSchema = z
  .object({
    candidateKey: z.string().min(1).max(120),
    mode: modeSchema,
    program: z.string().min(1).max(80),
    via: z.string().min(1).max(40),
    targetClass: z
      .enum(['source', 'home', 'unknown', 'other', 'build', 'scratch'])
      .nullish(),
    operandCount: z.number().int().min(0).max(1000).optional(),
    /**
     * Optional, because a fire is evidence whether or not the host named the
     * session. Attribution is worth having and is not worth losing the
     * observation over.
     */
    sessionId: z.string().min(1).max(120).nullish(),
    /**
     * The identity of one observation, minted on the machine at fire time.
     * Optional on the wire and not optional in the table: a CLI that sends no
     * `fireId` has `fireIdentity()` hash the three fields it does send into the
     * key, so an older machine keeps its idempotency.
     */
    fireId: z.string().min(1).max(64).optional(),
    firedAt: z.string().datetime(),
    /**
     * Present only when the machine's own rule file put the rule on a weaker
     * mode than the workspace synced.
     */
    localMode: modeSchema.optional(),
    /**
     * Present only on a call a person let through with `harbor allow-once`:
     * the reason they typed for the record.
     */
    exceptionReason: z.string().trim().min(1).max(200).optional(),
    /**
     * The host the hook ran under and `machine.json`'s opaque id, so a block
     * alert can name the agent and the machine. Optional: a CLI that sends
     * neither still gets a sensible alert.
     */
    agent: z
      .enum([
        'claude',
        'codex',
        'cursor',
        'copilot',
        'gemini',
        'opencode',
        'antigravity',
      ])
      .optional(),
    machineKey: z
      .string()
      .regex(/^[0-9A-Za-z-]{1,64}$/)
      .optional(),
  })
  .strict();

/**
 * The drain leg's body.
 *
 * There is no `spaceId`: `GuardrailFire.spaceId` is resolved from
 * `RepoBinding.spaceId` at ingest rather than trusted from the client (see
 * `schema.prisma`). A client-supplied one would let anyone in the workspace file fires into
 * an arbitrary Space, or into `null` to make them workspace-visible.
 *
 * `originUrl` stands in for it: the machine says which repo it is, and the
 * server resolves which Space that repo is bound to, so a re-scoped repo files
 * its later fires in the new Space immediately.
 */

export const ingestFiresSchema = z.object({
  originUrl: z.string().min(5, 'Origin URL required').max(500).optional(),
  fires: z.array(incomingFireSchema).min(1).max(500),
});

/**
 * Which rule a dispute or a dry run is about: the machine's key for it, and the
 * row id when the machine has one (a synced rule carries it). Either is enough;
 * the service checks they agree when both arrive.
 */
const ruleRefSchema = {
  originUrl: z.string().min(5).max(500).optional(),
  candidateKey: z.string().min(1).max(120),
  guardrailId: entityId('Invalid guardrail ID').optional(),
};

/**
 * `harbor dispute`.
 *
 * No field for what was refused. The rule, the bucket, the vendor, the
 * mode and the person's own sentence, and `.strict()` so a client that tried to
 * add the command would be refused rather than silently stripped.
 */
export const createDisputeSchema = z
  .object({
    ...ruleRefSchema,
    reason: z
      .string()
      .trim()
      .min(1, 'Say what is wrong with the rule')
      .max(500),
    mode: modeSchema.optional(),
    targetClass: z
      .enum(['source', 'home', 'unknown', 'other', 'build', 'scratch'])
      .optional(),
    // The hosts that run Harbor's hooks, as the CLI names them.
    vendor: z
      .enum([
        'claude',
        'codex',
        'cursor',
        'devin',
        'copilot',
        'gemini',
        'opencode',
        'antigravity',
      ])
      .optional(),
  })
  .strict();

/** `harbor guardrail test --share`: two integers and a window. */
export const shareDryRunSchema = z
  .object({
    ...ruleRefSchema,
    days: z.number().int().min(1).max(365),
    matched: z.number().int().min(0).max(10_000_000),
    total: z.number().int().min(0).max(10_000_000),
  })
  .strict()
  .refine((body) => body.matched <= body.total, {
    message: 'matched cannot exceed total',
    path: ['matched'],
  });

/**
 * What an edit may touch, and the fields it may not.
 *
 * `mode` is absent, as from create: the ladder has one door, `PATCH /:id/mode`,
 * where the evidence and remedy gates are checked.
 *
 * `evidence` is absent. It is what a replay saw, and a field for editing it is
 * a field for inventing it.
 *
 * `origin` is absent. A generated rule relabelled authored loses the one fact
 * that says where it came from.
 *
 * Re-scoping (`spaceId` / `scopeLevel`) is also absent: moving a rule between
 * Spaces changes who it reaches, so it wants its own verb the way promotion
 * does.
 */
export const updateGuardrailSchema = z
  .object({
    title: z.string().min(1).max(200).optional(),
    matcher: matcherSchema.optional(),
    /** A typed command in place of `matcher`; the rule keeps its own id. */
    command: typedCommandSchema.optional(),
    remedy: remedySchema.nullish(),
    conventionId: entityId().nullish(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, {
    message: 'Name at least one field to change.',
  })
  .refine((body) => body.matcher === undefined || body.command === undefined, {
    message: 'Change what the rule catches once: a matcher or a command.',
  });

/**
 * `POST /approved-servers`: allow one MCP server, or take one off the list,
 * as `harbor scan` prints it. Checked again by `approvedServerError`.
 */
export const approvedServersEditSchema = z
  .object({
    add: z.string().trim().min(1).max(1000).optional(),
    remove: z.string().min(1).max(1000).optional(),
  })
  .strict()
  .refine((body) => (body.add === undefined) !== (body.remove === undefined), {
    message: 'Allow one server or remove one.',
  });

/**
 * The ids a suggestion may cite: the catalog's, so a scan cannot invent one.
 * Derived from the catalog for the same reason `modeSchema` is derived from Prisma.
 */
const catalogIdSchema = z
  .string()
  .refine((id) => catalogEntry(id) !== undefined, {
    message: 'Not a guardrail Harbor knows.',
  });

/** A path inside the repo, as `git ls-files` prints it: relative, no `..`. */
const repoPathSchema = z
  .string()
  .min(1)
  .max(300)
  .refine(
    (p) =>
      !p.startsWith('/') && !p.split('/').includes('..') && !p.includes('\\'),
    { message: 'A path inside the repo.' }
  );

/**
 * `PUT /repo-facts`: what the CLI's scan found in one repo.
 *
 * Names and shapes, nothing else. Which tools the repo's files say it
 * uses, which scripts reach a ready-made guardrail, and which commands its
 * committed Claude settings deny. No file contents, no environment, nothing
 * anybody ran.
 */
export const repoFactsSchema = z.object({
  originUrl: z.string().min(5, 'Origin URL required').max(500),
  facts: z
    .object({
      tools: z.array(z.enum(CATALOG_TOOLS)).max(CATALOG_TOOLS.length),
      scripts: z
        .array(
          z
            .object({
              file: repoPathSchema,
              name: z.string().min(1).max(120),
              command: z.string().min(1).max(300),
              catalogId: catalogIdSchema,
            })
            .strict()
        )
        .max(50),
      denies: z
        .array(
          z
            .object({
              agent: z.literal('claude'),
              entry: z.string().min(1).max(300),
              command: z.string().min(1).max(300),
              catalogId: catalogIdSchema.optional(),
              matcher: draftedCommandMatcherSchema.optional(),
            })
            .strict()
            .refine(
              (d) => d.catalogId !== undefined || d.matcher !== undefined,
              {
                message: 'A deny entry names a built-in or carries a matcher.',
              }
            )
        )
        .max(50),
    })
    .strict(),
});

/** `POST /suggestions/accept`: the keys of the suggestions to turn on. */
export const acceptSuggestionsSchema = z.object({
  keys: z.array(z.string().min(1).max(200)).min(1).max(40),
});

/** `POST /suggestions/dismiss`: "Not for us", and optionally why. */
export const dismissSuggestionSchema = z.object({
  key: z.string().min(1).max(200),
  note: z.string().max(500).nullish(),
});

/**
 * Whether the machine asking can scope a rule to a Space: `?spaces=1`, sent by
 * a CLI that carries `spaceId` to disk and filters by the repo's Space. Both
 * sync routes read it. `GuardrailService.syncSet` for what an older machine
 * gets instead.
 */
export function wantsSpaceRules(query: unknown): boolean {
  return (
    typeof query === 'object' &&
    query !== null &&
    (query as Record<string, unknown>).spaces === '1'
  );
}
