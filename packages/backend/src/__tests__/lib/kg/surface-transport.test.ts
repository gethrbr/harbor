import { CLI_HOOK_SURFACE } from '@/lib/kg/citation-return-leg';
import {
  TRANSPORT_LABELS,
  TRANSPORT_ORDER,
  isTerminalAgentClient,
  surfaceTransport,
} from '@/lib/kg/surface-transport';
import {
  AGENT_SURFACE,
  UNKNOWN_SURFACE,
} from '@/lib/utils/attribution-surface';

describe('surfaceTransport', () => {
  it('maps the labels we write ourselves', () => {
    // Off the constants, never off a literal: renaming one there must break
    // here rather than silently re-home its rows.
    expect(surfaceTransport(CLI_HOOK_SURFACE)).toBe('cli');
    expect(surfaceTransport(AGENT_SURFACE)).toBe('web');
  });

  it('groups the terminal agent’s MCP arm with its hook arm', () => {
    // The whole point. One Claude Code session writes `cli-hook` from the hook
    // and `claude-code` from the tools; two rows for one human is the complaint
    // this axis answers.
    expect(surfaceTransport('claude-code')).toBe('cli');
    expect(surfaceTransport(CLI_HOOK_SURFACE)).toBe('cli');
  });

  it('sends an unrecognised client to `mcp`, not `unknown`', () => {
    // `unknown` must stay "we could not name this caller"; a new client
    // connecting is not that, and routing it there would grow the unknown row
    // every time the client list does.
    expect(surfaceTransport('cursor')).toBe('mcp');
    expect(surfaceTransport('app-client')).toBe('mcp');
    expect(surfaceTransport('some-client-nobody-has-shipped-yet')).toBe('mcp');
  });

  it('does NOT prefix-match its way into a transport', () => {
    expect(surfaceTransport('cli-something')).toBe('mcp');
    expect(surfaceTransport('cli-hook-v2')).toBe('mcp');
    expect(surfaceTransport('webapp-agent-2')).toBe('mcp');
  });

  it('keeps `unknown` visible as its own transport', () => {
    // Not folded into `mcp`, even though that is how today's unknown rows
    // arrive: a caller we cannot name has to stay legible as one.
    expect(surfaceTransport(UNKNOWN_SURFACE)).toBe('unknown');
  });

  it('reads an unlabelled row as `unknown`', () => {
    // Rows written before surfaces were labelled. Nothing to go on is the one
    // case where `unknown` is the honest answer rather than a fallback.
    expect(surfaceTransport(null)).toBe('unknown');
    expect(surfaceTransport(undefined)).toBe('unknown');
    expect(surfaceTransport('')).toBe('unknown');
  });

  it('is case-sensitive, matching what `attributionSurface` writes', () => {
    // `attributionSurface` lower-kebabs before storing, so an upper-case label
    // cannot reach the column. If one ever does it is a WRITER bug, and it must
    // surface as an unrecognised client rather than be quietly normalised here.
    expect(surfaceTransport('Claude-Code')).toBe('mcp');
  });

  it('names every transport it can return', () => {
    // A transport with no label renders blank; a label with no transport is
    // dead. Both directions pinned so neither list can drift alone.
    for (const transport of TRANSPORT_ORDER) {
      expect(TRANSPORT_LABELS[transport]).toBeTruthy();
    }
    expect(Object.keys(TRANSPORT_LABELS).sort()).toEqual(
      [...TRANSPORT_ORDER].sort()
    );
  });
});

// The client whose tool block is read next to
// a hook block, and so is asked for the hook's sentinel and told its served key.
describe('isTerminalAgentClient', () => {
  it('is true only for a client whose hook and tools share one terminal', () => {
    expect(isTerminalAgentClient('claude-code')).toBe(true);
    expect(isTerminalAgentClient('cursor')).toBe(false);
    expect(isTerminalAgentClient(CLI_HOOK_SURFACE)).toBe(false);
    expect(isTerminalAgentClient(null)).toBe(false);
    expect(isTerminalAgentClient(undefined)).toBe(false);
    expect(isTerminalAgentClient('')).toBe(false);
  });

  it('is an exact match: never a prefix, never a prototype key', () => {
    // The label is a string the client chose. A prefix match would let a
    // foreign name opt into the served line; an `in` check would let
    // `toString` in.
    expect(isTerminalAgentClient('claude-code-2')).toBe(false);
    expect(isTerminalAgentClient('toString')).toBe(false);
    expect(isTerminalAgentClient('hasOwnProperty')).toBe(false);
  });
});
