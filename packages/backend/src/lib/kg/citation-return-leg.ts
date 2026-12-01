/**
 * Which recall surfaces are asked to cite, and so which ones a citation count
 * can be read against at all.
 *
 * A citation number is only a measurement on a surface that was asked the
 * question. Some surfaces are never asked: their output is the product, and a
 * citation prompt would put machine bookkeeping into it.
 *
 * Rendered as `0`, a missing count says "your rules are dead weight"; rendered
 * as a dash it says "we did not count this". We pick the second: report no
 * return leg, never a rate.
 *
 * `cli-hook` is served the citation prompt on the treatment arm from
 * {@link CLI_RETURN_LEG_RESTORED_AT}. It stays in the set below because
 * {@link isCitationAsked} is asked about a surface, not a moment, and a rolling
 * window can hold rows served before that date. Those rows would enter a Fit
 * denominator with a numerator that is structurally zero. Windowed metrics
 * therefore count rows with {@link isCitationAskedAt}, which filters by
 * `occurredAt`. Once the window holds no pre-restoration row, the entry can go
 * when the last consumer of the plain {@link isCitationAsked} does.
 *
 * The surface label and the fact live in one file on purpose, so a reader who
 * renames the label sees what depends on it.
 */

/**
 * When {@link CITATION_PROMPT_HOOK} started being served on `cli-hook`.
 * Rows before this could not cite; rows after it can.
 */
export const CLI_RETURN_LEG_RESTORED_AT = new Date('2026-08-16T00:00:00.000Z');

/**
 * The surface label for the CLI/IDE hook path.
 *
 * A constant rather than a literal at each write site, so the surface is never
 * spelled two ways.
 *
 * Distinct from the MCP pull surfaces (`claude-code`, `cursor`, ...), which are
 * the client's own self-reported name. One Claude Code session using both paths
 * appears twice: here under its Claude Code `session_id`, and under its
 * `Mcp-Session-Id`. Nothing joins the two.
 */
export const CLI_HOOK_SURFACE = 'cli-hook';

/**
 * The surface label for `POST /context/agent/recall`, the agent API.
 *
 * Its serves render unnumbered and carry no citation prompt: the caller is an
 * agent the workspace built, and nothing on its side scrapes `[#n]` back. So its
 * citation count is silence we chose, and it belongs in the set below.
 */
export const AGENT_API_SURFACE = 'agent-api';

/**
 * Surfaces that serve and are never asked to cite.
 *
 * Being in this set is a product decision, not a data property: an empty citation
 * count from a surface in this set is silence we chose, and an empty count from
 * any other surface is a result.
 */
const SURFACES_WITHOUT_CITATION_RETURN_LEG: ReadonlySet<string> = new Set([
  CLI_HOOK_SURFACE,
  AGENT_API_SURFACE,
]);

/**
 * True when a citation count from `surface` is a measurement rather than a
 * consequence of nobody asking.
 *
 * `null` / `unknown` - rows written before surfaces were labelled - count as
 * asked: we do not know that they were not, and treating an unknown as
 * "never asked" would let an unlabelled row silently suppress a real number.
 */
const isCitationAsked = (surface: string | null | undefined): boolean =>
  !SURFACES_WITHOUT_CITATION_RETURN_LEG.has(surface ?? '');

/**
 * {@link isCitationAsked}, asked about a moment rather than a surface.
 *
 * `isCitationAsked` answers "is this surface asked, as a standing product
 * decision", which suits a label but not a denominator: a rolling window can
 * straddle {@link CLI_RETURN_LEG_RESTORED_AT}, and the same surface belongs in
 * different halves on either side. Use this wherever a row is being counted;
 * use the plain predicate wherever a surface is being described.
 *
 * A row is asked or not asked; a window is neither. Count the rows.
 */
export const isCitationAskedAt = (
  surface: string | null | undefined,
  occurredAt: Date
): boolean => {
  if (isCitationAsked(surface)) return true;
  // The only person with a restoration date. Any future entry is unasked at
  // every moment until it earns one of its own - fail closed, like the set.
  return (
    surface === CLI_HOOK_SURFACE &&
    occurredAt.getTime() >= CLI_RETURN_LEG_RESTORED_AT.getTime()
  );
};
