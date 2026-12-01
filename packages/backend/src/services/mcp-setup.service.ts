import { randomUUID } from 'node:crypto';

import jwt from 'jsonwebtoken';

import { type McpProfile, profileFor } from '@/lib/mcp/mcp-profile';
import logger from '@/lib/utils/logger';

import { BaseService } from './base.service';

export interface McpConnectionStatus {
  connected: boolean;
  provider: string;
  providers: string[];
  lastActiveAt: string | null;
  /**
   * When each agent last used Harbor, by provider: the newest use across that
   * agent's unrevoked tokens, `null` for one set up and never used.
   * `lastActiveAt` is the newest token's whichever agent
   * it is for, so with two agents set up one card read the other one's use.
   */
  lastActiveAtByProvider: Record<string, string | null>;
  createdAt: string | null;
  expiresAt: string | null;
}

/**
 * `revokeOwnToken`'s answer. `reason` tells a key that is dead
 * (`already-revoked`) from one that still works: one with no `McpConnection`
 * row, or (hosted) a workspace's own key.
 */
type OwnTokenRevocation =
  | { revoked: true }
  | { revoked: false; reason: 'already-revoked' | 'untracked' };

// The natural expiry ceiling, derived from one constant so the `expiresIn`
// string and the synthetic `expiresAt` math in `getConnectionStatus` and
// `getTokenStatus` stay in lockstep. It is long because a running CLI process
// holds its bearer in memory, so every natural expiry forces a restart; explicit
// Revoke, workspace removal and account deletion still kill tokens at once.
const MCP_TOKEN_EXPIRY_DAYS = 365;
const MCP_TOKEN_EXPIRY = `${MCP_TOKEN_EXPIRY_DAYS}d`;
export const MCP_TOKEN_EXPIRY_MS = MCP_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000;

export class McpSetupService extends BaseService {
  /**
   * @param provider Required: it selects the MCP profile (`lib/mcp/mcp-profile.ts`),
   *   and `'unknown'` resolves the public profile, so every caller must say what
   *   it is minting for. The only production caller is `generateMcpToken`, whose
   *   body is zod-validated against a closed enum with an `'other'` default.
   */
  async generateToken(
    userId: string,
    workspaceId: string,
    provider: string
  ): Promise<{ token: string; expiresIn: string; connectionId: string }> {
    const jwtSecret = process.env.JWT_SECRET;
    if (!jwtSecret) {
      throw new Error('JWT_SECRET not configured');
    }

    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { id: true, name: true, email: true },
    });

    // Reuse the most recent non-revoked jti for (userId, workspaceId, provider)
    // instead of creating a row on every call. Long-lived MCP transports cache
    // the bearer at init, so rotating it under them would strand it once the
    // row ages out. The window is ~95% of the expiry (350d of 365d)
    // so a refresh near the boundary still finds the row instead of forking a jti.
    const DEDUPE_WINDOW_MS = 350 * 24 * 60 * 60 * 1000;
    const dedupeCutoff = new Date(Date.now() - DEDUPE_WINDOW_MS);
    const existing = await this.prisma.mcpConnection.findFirst({
      where: {
        userId,
        workspaceId,
        provider,
        revokedAt: null,
        createdAt: { gte: dedupeCutoff },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true, tokenJti: true },
    });

    const jti = existing?.tokenJti ?? randomUUID();
    const claims: Record<string, unknown> = {
      sub: userId,
      workspaceId,
      agentName: user.name || user.email,
      userId,
      type: 'mcp',
      jti,
      // Stamp the provider the profile is resolved from, so the MCP server and
      // this proxy can answer "which surface?" from the signed token instead of
      // a per-request row read. It lives inside the HMAC and only our own mints
      // write it. The row stays the fallback for tokens minted without it.
      provider,
    };

    const token = jwt.sign(claims, jwtSecret, {
      expiresIn: MCP_TOKEN_EXPIRY,
      algorithm: 'HS256',
    });

    if (existing) {
      logger.info(
        `MCP setup token reused for user ${userId} in workspace ${workspaceId} (jti: ${jti.slice(0, 8)}...)`
      );
      return { token, expiresIn: MCP_TOKEN_EXPIRY, connectionId: existing.id };
    }

    const connection = await this.prisma.mcpConnection.create({
      data: {
        userId,
        workspaceId,
        tokenJti: jti,
        provider,
        // Seed lastActiveAt at creation: pairing a connection IS an activity,
        // and leaving it NULL meant a brand-new connection read as "inactive"
        // in the Injection Coverage eval until its first proxy call. The 7-day
        // active window still retires it correctly if the connection goes idle.
        lastActiveAt: new Date(),
      },
    });

    logger.info(
      `MCP setup token issued for user ${userId} in workspace ${workspaceId} (jti: ${jti.slice(0, 8)}...)`
    );

    return { token, expiresIn: MCP_TOKEN_EXPIRY, connectionId: connection.id };
  }

  /**
   * Revoke this user's MCP connections in a workspace.
   *
   * `provider` narrows the revoke to a single client. Omitting it revokes every
   * provider, which is what the lifecycle callers mean: access removal
   * (`workspace.service`), account deletion (`user.service`) and the sign-in
   * webhook all pass nothing.
   *
   * `generateToken` reuses the most recent non-revoked jti per (userId,
   * workspaceId, provider), so a scoped revoke leaves nothing to reuse and the
   * next mint is a new jti. A revoked jti stays dead.
   */
  async revokeToken(
    userId: string,
    workspaceId: string,
    provider?: string
  ): Promise<void> {
    const byProvider = provider ? { provider } : {};
    const where = { userId, workspaceId, revokedAt: null, ...byProvider };

    const connections = await this.prisma.mcpConnection.findMany({
      where,
      select: { tokenJti: true },
    });

    const result = await this.prisma.mcpConnection.updateMany({
      where,
      data: { revokedAt: new Date() },
    });

    if (result.count > 0) {
      logger.info(
        `MCP setup token revoked for user ${userId} in workspace ${workspaceId} ` +
          `(${provider ? `provider: ${provider}` : 'all providers'}, ${result.count} connection(s))`
      );
      this.notifyMcpServerRevocations(connections.map((c) => c.tokenJti));
    }
  }

  /**
   * Revoke the one connection a presented key belongs to.
   *
   * The key revokes itself rather than being revoked by id from a signed-in
   * session: `harbor logout` holds several keys but records one connection
   * id. Holding the key is proof enough to switch it off.
   *
   * A refusal says why. Only `already-revoked` is dead; a key with no row
   * (which `isTokenRevoked` lets through) still works.
   */
  async revokeOwnToken(jti: string): Promise<OwnTokenRevocation> {
    const connection = await this.prisma.mcpConnection.findUnique({
      where: { tokenJti: jti },
      select: { provider: true },
    });
    if (!connection) return { revoked: false, reason: 'untracked' };
    const result = await this.prisma.mcpConnection.updateMany({
      where: {
        tokenJti: jti,
        revokedAt: null,
      },
      data: { revokedAt: new Date() },
    });
    if (result.count === 0)
      return { revoked: false, reason: 'already-revoked' };

    logger.info(`MCP key revoked by its holder (jti: ${jti.slice(0, 8)}...)`);
    this.notifyMcpServerRevocations([jti]);
    return { revoked: true };
  }

  /**
   * Tells the MCP server these key ids are revoked, so it stops accepting them
   * now rather than at its next blacklist sync. Public so an edition's own
   * keys can use it.
   */
  notifyMcpServerRevocations(jtis: string[]): void {
    const mcpBaseUrl = process.env.MCP_BASE_URL;
    const mcpSecret = process.env.MCP_SECRET;
    if (!mcpBaseUrl || !mcpSecret) {
      // Never silently swallow. In production this is fatal - the
      // blacklist-sync poll on the MCP server is the only fallback, and
      // it relies on the DB write that already happened in revokeToken().
      // In dev we still surface the gap loudly so it's not missed.
      const severity =
        process.env.NODE_ENV === 'production' ? 'CRITICAL' : 'WARN';
      logger.error(
        `[${severity}] MCP revocation propagation skipped: MCP_BASE_URL/MCP_SECRET not configured. ` +
          `Revoked JTIs (${jtis.length}) rely on DB-blacklist sync (1 min) on the MCP server. ` +
          `Tokens may remain accepted in-process until the next sync.`,
        { jtiCount: jtis.length }
      );
      return;
    }

    for (const jti of jtis) {
      fetch(`${mcpBaseUrl}/internal/revoke-jti`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-mcp-secret': mcpSecret,
        },
        body: JSON.stringify({ jti }),
        signal: AbortSignal.timeout(3000),
      }).catch((err) => {
        // Log loud - sync still picks it up within 1 min, but a
        // silent failure here masks systemic outages of the MCP push path.
        logger.error(
          `[CRITICAL] MCP revocation push failed for jti ${jti.slice(0, 8)}...: falling back to DB-blacklist sync (1 min).`,
          { error: err instanceof Error ? err.message : String(err) }
        );
      });
    }
  }

  async getConnectionStatus(
    userId: string,
    workspaceId: string
  ): Promise<McpConnectionStatus> {
    const connections = await this.prisma.mcpConnection.findMany({
      where: {
        userId,
        workspaceId,
        revokedAt: null,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (connections.length === 0) {
      return {
        connected: false,
        provider: 'unknown',
        providers: [],
        lastActiveAt: null,
        lastActiveAtByProvider: {},
        createdAt: null,
        expiresAt: null,
      };
    }

    const latest = connections[0];
    const lastUseByProvider = new Map<string, Date | null>();
    for (const c of connections) {
      const seen = lastUseByProvider.get(c.provider) ?? null;
      const newer =
        c.lastActiveAt !== null && (seen === null || c.lastActiveAt > seen);
      lastUseByProvider.set(c.provider, newer ? c.lastActiveAt : seen);
    }
    const createdMs = latest.createdAt.getTime();
    const expiresAt = new Date(createdMs + MCP_TOKEN_EXPIRY_MS);
    const expired = expiresAt.getTime() < Date.now();

    return {
      connected: !expired,
      provider: latest.provider,
      providers: [...new Set(connections.map((c) => c.provider))],
      lastActiveAt: latest.lastActiveAt?.toISOString() ?? null,
      lastActiveAtByProvider: Object.fromEntries(
        [...lastUseByProvider].map(([provider, at]) => [
          provider,
          at?.toISOString() ?? null,
        ])
      ),
      createdAt: latest.createdAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };
  }

  /**
   * V1.6 - total times the workspace's knowledge has been served to agents across
   * the whole workspace (sum of every active connection's `injectionCount`).
   * Powers the org-brain dashboard's "N× served" tile. Revoked connections are
   * excluded so the figure reflects live usage, not historical-but-dead tokens.
   */
  async getTotalInjectionCount(workspaceId: string): Promise<number> {
    const agg = await this.prisma.mcpConnection.aggregate({
      where: { workspaceId, revokedAt: null },
      _sum: { injectionCount: true },
    });
    return agg._sum.injectionCount ?? 0;
  }

  /**
   * Mark a connection used.
   *
   * `jti` narrows it to the one connection that made the call, so a person with
   * two clients does not get both rows bumped for one call and `lastActiveAt`
   * stays a per-surface fact. `injectionCount` therefore counts calls, and the
   * workspace total (`getTotalInjectionCount`) counts each once.
   *
   * `userId` / `workspaceId` stay in the `where` beside the jti: an identifier
   * alone is not enough to scope an update to the right row.
   */
  touchLastActive(userId: string, workspaceId: string, jti?: string): void {
    this.prisma.mcpConnection
      .updateMany({
        where: {
          userId,
          workspaceId,
          revokedAt: null,
          ...(jti ? { tokenJti: jti } : {}),
        },
        data: { lastActiveAt: new Date(), injectionCount: { increment: 1 } },
      })
      .catch((err: unknown) => {
        logger.warn('Failed to update MCP connection lastActiveAt', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  /**
   * Resolve the MCP profile behind a jti from its `McpConnection` row.
   *
   * The fallback rung: both identity seams read the signed `provider` claim
   * first and land here only for tokens minted without it. An absent row
   * resolves `PUBLIC`.
   *
   * This differs on purpose from {@link isTokenRevoked} below, which treats an
   * absent row as not revoked. Here the absence means we cannot prove the token
   * was minted locally, so the restricted profile is the honest answer.
   */
  async resolveConnectionProfile(jti: string): Promise<McpProfile> {
    try {
      const connection = await this.prisma.mcpConnection.findUnique({
        where: { tokenJti: jti },
        select: { provider: true },
      });
      if (!connection) {
        logger.warn(
          `resolveConnectionProfile: no McpConnection row for jti ${jti.slice(0, 8)}...: resolving PUBLIC profile.`
        );
        return 'PUBLIC';
      }
      return profileFor(connection.provider);
    } catch (err) {
      // Fail closed. A lookup failure must not hand a restricted bearer the
      // person-reaching and destructive halves of the surface.
      logger.error(
        '[mcp-setup] failed to resolve connection profile; falling back to PUBLIC',
        err
      );
      return 'PUBLIC';
    }
  }

  async isTokenRevoked(jti: string): Promise<boolean> {
    const connection = await this.prisma.mcpConnection.findUnique({
      where: { tokenJti: jti },
      select: { revokedAt: true },
    });

    // An unknown jti is not a revoked one. A missing row can mean schema drift,
    // a dev-token path that never writes one, or a token minted on another
    // instance sharing JWT_SECRET. The signature already proved the token is
    // ours, so return false and let the call through; the warn log surfaces the
    // drift.
    if (!connection) {
      logger.warn(
        `isTokenRevoked: no McpConnection row for jti ${jti.slice(0, 8)}...: token verified but unknown to DB. Allowing call but flagging drift.`
      );
      return false;
    }
    return connection.revokedAt !== null;
  }
}
