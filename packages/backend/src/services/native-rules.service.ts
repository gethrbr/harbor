/**
 * The workspace's rules that a session's agent already read from the repo's own rules
 * file, so the hook does not send them back.
 *
 * `harbor init` imports a repo's CLAUDE.md
 * and AGENTS.md as rules. A rule is left out only when it came from a
 * root-level file the session's agent loads at start (`NATIVE_RULES_FILES`),
 * from this repo; any doubt sends more. It is read off the staged chunk, whose
 * session id records the source file (`RULES_IMPORT_SESSION_PREFIX`).
 */
import { ConventionStatus, type PrismaClient } from '@prisma/client';

import logger from '@/lib/utils/logger';
import { RULES_IMPORT_SESSION_PREFIX } from '@/services/capture-origin';

const HOST_AGENTS = [
  'claude',
  'codex',
  'cursor',
  'gemini',
  'opencode',
] as const;
/** The coding agent a hook runs under, as the CLI hook names it. */
type HostAgent = (typeof HOST_AGENTS)[number];

/** A known agent name, else `null` (an older CLI sends none). */
export function parseHostAgent(value: unknown): HostAgent | null {
  return typeof value === 'string' &&
    (HOST_AGENTS as readonly string[]).includes(value)
    ? (value as HostAgent)
    : null;
}

/**
 * The agent behind an MCP client's self-reported name (`attributionSurface`),
 * for the same skip on `harbor_get_knowledge`. Only a name a client has been
 * seen to send, as `surface-transport.ts` asks: any other client is `null`,
 * which skips nothing.
 */
const MCP_CLIENT_AGENTS: Readonly<Record<string, HostAgent>> = {
  'claude-code': 'claude',
};

/** The agent an MCP client is, or `null` when its name is not a known one. */
export function hostAgentForMcpClient(
  surface: string | null | undefined
): HostAgent | null {
  if (!surface) return null;
  return Object.prototype.hasOwnProperty.call(MCP_CLIENT_AGENTS, surface)
    ? MCP_CLIENT_AGENTS[surface]
    : null;
}

/**
 * Root-level rules files each agent loads by itself when a session starts,
 * spelled as `git ls-files` prints them. Claude Code reads `CLAUDE.md` and
 * `.claude/CLAUDE.md`; Codex reads `AGENTS.md`; Cursor reads `AGENTS.md` and
 * the legacy `.cursorrules`. `.cursor/rules/*.mdc` is left off: whether one
 * loads depends on its own front matter, which the server never sees.
 * Gemini CLI reads `GEMINI.md` (other names only when its settings say so,
 * which the server never sees). OpenCode reads `AGENTS.md`, and `CLAUDE.md`
 * only where no `AGENTS.md` exists, so only `AGENTS.md` is certain.
 */
const NATIVE_RULES_FILES: Readonly<Record<HostAgent, readonly string[]>> = {
  claude: ['CLAUDE.md', '.claude/CLAUDE.md'],
  codex: ['AGENTS.md'],
  cursor: ['AGENTS.md', '.cursorrules'],
  gemini: ['GEMINI.md'],
  opencode: ['AGENTS.md'],
};

/**
 * How long one answer serves. A new approval reaches the skip within this
 * window; until then that rule is sent as it is today.
 */
const CACHE_TTL_MS = 5 * 60_000;
/** Entries kept before the cache starts over; one per workspace, repo, agent. */
const CACHE_MAX_ENTRIES = 1_000;

const cache = new Map<string, { at: number; atomIds: readonly string[] }>();

/** The tables the read touches; a transaction client fits too. */
type NativeRulesDb = Pick<
  PrismaClient,
  'stagedMemoryChunk' | 'recommendation' | 'convention' | 'fact'
>;

/** Test seam: forget every cached answer. */
export function clearNativeRulesCache(): void {
  cache.clear();
}

interface NativeRulesQuery {
  workspaceId: string;
  /** The session's agent; `null` skips nothing. */
  agent: HostAgent | null;
  /** The binding the session's repo resolved to, for `harbor init`'s import. */
  repoBindingId?: string | null;
  originUrl?: string | null;
}

/**
 * Atom ids of live rules that came from a root rules file this session's
 * agent has already read, from this repo. Empty when there is nothing to skip
 * or the read fails: a failure costs a repeat, never a missing rule.
 */
export async function nativeRuleAtomIds(
  prisma: NativeRulesDb,
  query: NativeRulesQuery,
  now: number = Date.now()
): Promise<readonly string[]> {
  const { workspaceId, agent } = query;
  if (agent === null) return [];
  const bindingId = query.repoBindingId ?? '';
  if (bindingId === '') return [];

  const key = `${workspaceId}|${bindingId}|${agent}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.atomIds;

  try {
    const atomIds = await readNativeRuleAtomIds(prisma, {
      workspaceId,
      files: NATIVE_RULES_FILES[agent],
      bindingId,
    });
    if (cache.size >= CACHE_MAX_ENTRIES) cache.clear();
    cache.set(key, { at: now, atomIds });
    return atomIds;
  } catch (error: unknown) {
    logger.warn('[native-rules] read failed, sending every rule', {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

async function readNativeRuleAtomIds(
  prisma: NativeRulesDb,
  args: {
    workspaceId: string;
    files: readonly string[];
    bindingId: string;
  }
): Promise<string[]> {
  const { workspaceId, files, bindingId } = args;
  const importPrefixes =
    bindingId === ''
      ? []
      : files.map(
          (file) => `${RULES_IMPORT_SESSION_PREFIX}${bindingId}:${file}#`
        );

  const chunks = await prisma.stagedMemoryChunk.findMany({
    where: {
      workspaceId,
      OR: [
        ...importPrefixes.map((prefix) => ({
          sourceSessionId: { startsWith: prefix },
        })),
      ],
    },
    select: { id: true, sourceSessionId: true, recommendationId: true },
  });
  if (chunks.length === 0) return [];

  const recommendationIds = new Set<string>();
  for (const chunk of chunks) {
    const fromImport = importPrefixes.some((p) =>
      chunk.sourceSessionId.startsWith(p)
    );
    if (!fromImport) continue;
    if (chunk.recommendationId) recommendationIds.add(chunk.recommendationId);
  }
  if (recommendationIds.size === 0) return [];

  const ids = [...recommendationIds];
  const [conventions, memories] = await Promise.all([
    prisma.convention.findMany({
      where: {
        workspaceId,
        recommendationId: { in: ids },
        status: ConventionStatus.ACTIVE,
      },
      select: { id: true },
    }),
    prisma.fact.findMany({
      where: { workspaceId, recommendationId: { in: ids } },
      select: { id: true },
    }),
  ]);
  return [
    ...conventions.map((c) => `ka_conv_${c.id}`),
    ...memories.map((m) => `ka_tmem_${m.id}`),
  ];
}
