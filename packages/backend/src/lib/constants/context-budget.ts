// Char-budget bounds for the per-session `<prior_knowledge>` injection bundle. Shared by the
// session-bundle endpoint (which clamps the effective budget) and the
// /context budget-control endpoints (which validate a manager-set value).

/** Used when a workspace hasn't set its own `contextCharBudget` (null). */
export const CONTEXT_DEFAULT_CHAR_BUDGET = 4000;

/** Floor a manager may set - below this the bundle can't hold even one rule. */
export const CONTEXT_MIN_CHAR_BUDGET = 500;

/** Ceiling a manager may set - guards token spend on the injection preamble. */
export const CONTEXT_MAX_CHAR_BUDGET = 8000;

/** Clamp any candidate budget into the supported range. */
export const clampContextCharBudget = (value: number): number =>
  Math.min(
    CONTEXT_MAX_CHAR_BUDGET,
    Math.max(CONTEXT_MIN_CHAR_BUDGET, Math.floor(value))
  );

/**
 * How long the caller can wait, in ms from request start. The hook declares it
 * (`deadlineMs`, its fetch timeout less the network margin); a hook that omits
 * the field gets the default. Clamped so a client cannot switch the reader off with 1 or hold a worker with
 * a huge number. The MCP proxy passes no deadline: those clients have no cap.
 */
const HOOK_DEFAULT_DEADLINE_MS = 3_600;
const HOOK_MIN_DEADLINE_MS = 800;
const HOOK_MAX_DEADLINE_MS = 8_000;

export function resolveBundleDeadlineMs(body: unknown): number {
  const raw = (body as { deadlineMs?: unknown } | null)?.deadlineMs;
  if (typeof raw !== 'number' || !Number.isFinite(raw))
    return HOOK_DEFAULT_DEADLINE_MS;
  return Math.min(
    HOOK_MAX_DEADLINE_MS,
    Math.max(HOOK_MIN_DEADLINE_MS, Math.floor(raw))
  );
}

// There is deliberately no cap on how many rules a scope may hold. A scope's
// atom count is a retrieval candidate pool, not what reaches a prompt. What
// reaches a prompt is bounded by `INJECTION_CHAR_BUDGET`, `INJECTION_ATOM_LIMIT`
// and `ALWAYS_ON_MAX_RULES`, so a meter against the pool size would warn about a
// limit the product cannot reach. Measure what was served and used instead
// (`measured.avgBundle`, citation counts).

// Per-session citation ordinals. Every character spent on `[#n]` is a character
// not spent on a rule, so the numbering's width is a budget constant and lives
// here with the budget it competes against.

/**
 * Highest ordinal we will ever emit. `INJECTION_TOTAL_CAP` bounds one bundle,
 * but ordinals are per-session and stable across bundles, so a long chat with
 * many `get_knowledge` calls can climb past it. Past this an atom renders
 * unnumbered - two digits is the width we reserve, and a session serving >99
 * distinct atoms has citation data too noisy to use anyway.
 */
export const CITATION_ORDINAL_MAX = 99;

/** Sentinel for "no ordinal" - renders unnumbered, never resolves a citation. */
export const CITATION_ORDINAL_UNNUMBERED = 0;

/**
 * Fixed width charged per line during selection: `"[#99]"`.
 *
 * This is a reservation, not a measurement. The selection loop needs each
 * line's width while it is still deciding which atoms make the bundle, but
 * ordinals are assigned to the selected set, which doesn't exist yet. Numbering
 * the candidate pool instead would burn ordinals on atoms that never ship.
 * Charging the widest possible ordinal means single-digit numbers over-reserve
 * by one char: the bundle under-fills but never overruns.
 */
export const CITATION_ORDINAL_RESERVE = `[#${CITATION_ORDINAL_MAX}]`.length;

// The instruction line: one line per bundle asking the agent to name what it
// applied.
//
// There are several texts because the surfaces have different return channels,
// and a generic line naming all of them would spend budget telling each surface
// about channels it does not have.
//
// Ordinals cost per atom and scale with bundle size, while this line is a fixed
// cost charged once. The `promptShown` A/B measures whether it earns that cost.

/**
 * Chat / Claude Code + MCP: the citation rides a tool call. The other answers
 * (`noise`, `wrong`) are tool arguments whose own descriptions carry their
 * shape, so the line stays short.
 */
export const CITATION_PROMPT_TOOL =
  'Facts are numbered. On any harbor_* tool call, pass `applied`, `noise` (not needed), `wrong` (out of date).';

/**
 * The product name the hook sentinel carries.
 *
 * The ask and the staleness check must read the same word, or clients would
 * scrape a name the prompt does not ask for. `session-report` compares a
 * reporting client's declared sentinels against this constant.
 */
export const HOOK_SENTINEL_NAME = 'harbor';

/**
 * The moment a fact mattered, said where the person can see it. The sign-off
 * below is the only other trace a used fact leaves, and it comes at the very
 * end in a machine shape, so the person would never see the turn where Harbor
 * changed what the agent did. This asks for that turn, in words, as it happens.
 *
 * Only when a fact changes the work: agents claim use far more often than a
 * fact actually changes the work, and a line for every fact the agent agreed
 * with would be noise in the middle of the answer. The template has slots
 * rather than an example fact, so the model cannot read the example as saved
 * knowledge.
 *
 * It adds a line and replaces none: the scrape and Insights still read the
 * sign-off, and `Harbor:` matches none of the CLI's `harbor-applied:` patterns.
 */
export const SAY_IT_OUT_LOUD =
  'When a fact changes what you do, say so in one line at that moment: `Harbor: <the fact>, so <what you do instead>.` Skip facts that only confirm what you already knew.';

/**
 * Bare CLI (hooks, no MCP tools): the SessionEnd hook scrapes the transcript,
 * so the answer lands in the agent's visible final message.
 *
 * The line is `harbor-applied:` and nothing else, and only when a fact helped.
 * Asking on every answer would put lines like `harbor-applied: none · noise: #1`
 * in the person's own deliverable, and words like "wrong" or "noise" at the end
 * of someone's answer make Harbor look bad. `noise` and `wrong` still travel
 * where nobody reads them, as the `harbor_*` tool arguments
 * (`CITATION_PROMPT_TOOL`). The scrape still reads `noise:` and `wrong:` from
 * clients that write them; its pattern stops at the first character that is not
 * a number, `#`, comma or space. An HTML comment does not hide the line: Claude
 * Code prints it.
 *
 * MCP blocks keep their own ask (`CITATION_PROMPT_TOOL_OR_FINAL`). Its tool
 * arguments carry all three answers, and its final-message form asks for
 * `applied` alone.
 *
 * A `wrong:` flag files a disputed pair (`agent-wrong-flag.service.ts`), so a
 * correct fact flagged by mistake serves as "flagged out of date" until an
 * owner clears it.
 *
 * Served on the A/B's treatment arm only (`citationPromptShown`), so the control
 * half still prices what asking costs. `KG_CITATION_PROMPT=on` serves it to
 * every session. See `context-session.controller.ts`.
 */
export const CITATION_PROMPT_HOOK = `Facts are numbered. ${SAY_IT_OUT_LOUD} Only if you used one, end your final message with \`${HOOK_SENTINEL_NAME}-applied: #3 #7\`. Otherwise add nothing.`;

/**
 * The same ask without `SAY_IT_OUT_LOUD`, for the tool pull's block. The pull
 * has 700 chars, and that sentence is over half of the full line, so dropping it
 * leaves room for many more served facts. The session's prompt blocks still
 * carry the whole line, and the pull's numbers continue theirs.
 */
export const CITATION_PROMPT_PULL = `Facts are numbered. Only if you used one, end your final message with \`${HOOK_SENTINEL_NAME}-applied: #3 #7\`. Otherwise add nothing.`;

/**
 * The MCP block served to a terminal agent that also runs the hook (Claude
 * Code). That agent has two ways to answer and takes the one the hook scrapes,
 * its final message, far more often than it makes another `harbor_*` call. So
 * its block asks for both. Every other MCP client keeps
 * `CITATION_PROMPT_TOOL`: nothing reads their final message, and the longer
 * line would charge their budget for half a sentence that is not about them.
 */
export const CITATION_PROMPT_TOOL_OR_FINAL = `Facts are numbered. ${SAY_IT_OUT_LOUD} On any harbor_* tool call, pass \`applied\`, \`noise\` (not needed), \`wrong\` (out of date); or, if you used one, end your final message with \`${HOOK_SENTINEL_NAME}-applied: #3 #7\`.`;

/**
 * The line that names the served set an MCP block's `[#n]` resolve against
 * (its `Mcp-Session-Id`), so the hook scrape can file the agent's
 * final-message citations under that key instead of the hook's own. Carries
 * the sentinel word for the reason `HOOK_SENTINEL_NAME` exists: the ask and
 * the scrape read one name, and the CLI builds its regex from the same list.
 */
export const SERVED_LINE_NAME = `${HOOK_SENTINEL_NAME}-served`;

export function servedLine(sessionKey: string): string {
  return `${SERVED_LINE_NAME}: ${sessionKey}`;
}

/**
 * The citation header for a keyed serve to a terminal agent with a hook. Two
 * lines, rendered and priced as one header by the block renderer.
 */
export function citationPromptWithServedKey(
  prompt: string,
  sessionKey: string
): string {
  return `${prompt}\n${servedLine(sessionKey)}`;
}
