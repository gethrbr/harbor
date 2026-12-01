/**
 * The transport a recall arrived over, derived from the `surface` label at
 * read time.
 *
 * `surface` answers two different questions depending on the row:
 *
 *  - `cli-hook`, `webapp-agent` are fixed constants we write.
 *    They name a transport.
 *  - `claude-code`, `cursor`, ... are the MCP client's self-reported
 *    `clientInfo.name` (`x-mcp-client` -> `attributionSurface`). They name a
 *    client.
 *  - `unknown` is that path's fallback: a caller that named nothing.
 *
 * So the raw list grows with clients, not with transports. This function is
 * the read-time projection onto the transports: cli, mcp, web.
 *
 * The raw label is not rewritten. The client axis is still needed (for
 * example, per-client attribution rates), and collapsing it into a transport
 * would destroy it. Transport is derived; `surface` is kept.
 */

import { CLI_HOOK_SURFACE } from '@/lib/kg/citation-return-leg';
import {
  AGENT_SURFACE,
  UNKNOWN_SURFACE,
} from '@/lib/utils/attribution-surface';

/**
 * The transports, plus `unknown`.
 *
 * `unknown` is deliberately a value rather than an absence. A caller we cannot
 * name has to stay visible: a tidy table that folds it into one of the real
 * transports hides the failure.
 */
export type SurfaceTransport = 'cli' | 'mcp' | 'web' | 'unknown';

/** Render order. Busiest-first is a property of the data, not of the axis. */
export const TRANSPORT_ORDER: readonly SurfaceTransport[] = [
  'cli',
  'mcp',
  'web',
  'unknown',
];

/**
 * The flows that read and write the knowledge graph: the loop itself.
 *
 * This is a narrower question than {@link TRANSPORT_ORDER}. `web` is a real
 * transport with real recalls (the `/ask` page), but the webapp is the
 * administrative layer, so a person asking a question there is not the agent
 * loop this table measures. `unknown` is not a flow at all; it is a failure to
 * name one.
 *
 * Neither is dropped. They are counted and shown beneath the loop rows as a
 * qualifying line, so the rows still add up to the total.
 */
const KG_LOOP_TRANSPORTS: readonly SurfaceTransport[] = ['cli', 'mcp'];

/** True when this transport is one of the two the loop runs on. */
export const isKgLoopTransport = (transport: SurfaceTransport): boolean =>
  KG_LOOP_TRANSPORTS.includes(transport);

/**
 * Client labels that are a terminal agent: the CLI's other arm.
 *
 * One Claude Code session runs both arms: the hook fires per prompt and writes
 * `cli-hook`; the `harbor_*` tools fire mid-session and write whatever the
 * client self-reported. Same person, same terminal, two rows. They group under
 * `cli` so the row is the product surface, not the plumbing that carried each
 * half of it.
 *
 * Grouping is not merging. The two arms serve different bundles, so a CLI row
 * that averaged them would mix two regimes under one denominator. The arms
 * keep separate denominators; see `LoopTransportSlice`.
 *
 * A new person needs a measured label, not a guessed one. These are strings
 * foreign clients choose; an entry that no client ever sends reads as coverage
 * and matches nothing.
 */
const TERMINAL_AGENT_CLIENTS: Readonly<Record<string, SurfaceTransport>> = {
  'claude-code': 'cli',
};

/**
 * Is `surface` an MCP client whose final message a Harbor hook scrapes? Those
 * are the clients whose MCP block asks for a final-message citation and names
 * its served set. The same list as the transport fold above, so a client
 * cannot be a terminal agent for one purpose and not the other.
 */
export function isTerminalAgentClient(
  surface: string | null | undefined
): boolean {
  if (!surface) return false;
  return Object.prototype.hasOwnProperty.call(TERMINAL_AGENT_CLIENTS, surface);
}

/**
 * Every label that resolves by name: our own constants plus the recognised
 * terminal agents.
 *
 * Explicit, never a prefix match. `startsWith('cli')` would turn a client that
 * self-reports as `cli-something` into CLI, and a client label is a string the
 * client chose. A foreign name must not be able to invent a transport, so a new
 * row is a line added here and nothing else can mint one.
 */
const BY_NAME: Readonly<Record<string, SurfaceTransport>> = {
  [CLI_HOOK_SURFACE]: 'cli',
  [AGENT_SURFACE]: 'web',
  [UNKNOWN_SURFACE]: 'unknown',
  ...TERMINAL_AGENT_CLIENTS,
};

/**
 * Which transport served a recall on `surface`.
 *
 * The default is `mcp`, because every label not named above got into the
 * column through one door: `attributionSurface` echoing an MCP client's
 * `x-mcp-client`. An unrecognised label is not an unknown transport; we know
 * how it arrived, just not who the client is. Falling back to `unknown` would
 * grow the `unknown` row every time a new client connects.
 *
 * That holds only while every first-party writer is named in {@link BY_NAME}.
 * A new `appendSessionRetrieval` caller that invents a surface label must add
 * it there; the default is for labels a client chose.
 * `surface-transport.ask-surfaces.test.ts` covers the two ask surfaces.
 *
 * So `mcp` means an MCP client such as Claude Desktop or
 * Cursor. A terminal agent is not one, which is why
 * {@link TERMINAL_AGENT_CLIENTS} is named ahead of this default.
 *
 * `null` or empty (rows written before surfaces were labelled) reads
 * `unknown`.
 */
export function surfaceTransport(
  surface: string | null | undefined
): SurfaceTransport {
  if (!surface) return 'unknown';
  return BY_NAME[surface] ?? 'mcp';
}

/**
 * What a transport row is called on screen.
 *
 * Kept here rather than in the components because several surfaces print it,
 * and two spellings of one row would be a two-writer bug.
 */
export const TRANSPORT_LABELS: Readonly<Record<SurfaceTransport, string>> = {
  cli: 'CLI',
  mcp: 'MCP',
  web: 'Web',
  unknown: 'Unknown',
};
