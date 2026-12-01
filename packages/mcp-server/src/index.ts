import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { createMcpServer } from './server.js';
import {
  revokeJti,
  loadRevokedJtisFromDb,
  startBlacklistSync,
  stopBlacklistSync,
} from './auth/mcp-token.js';
import { evaluateSessionAuth, type SessionAuthStatus } from './auth/session-auth.js';
import { logger } from './lib/logger.js';
import { prisma } from './lib/prisma.js';
import { ensureDefaultExternalAgent } from './lib/ensure-default-agent.js';
import { computeClientFingerprint } from './lib/client-fingerprint.js';
import { isLoopbackHostname } from './lib/loopback-host.js';
import { LOCAL_LISTEN_HOST, localEditionGuard } from './lib/local-edition.js';
import { ORIGIN_HEADER, readOriginHeader } from './lib/origin-header.js';
import { resolveAgentSessionId } from './lib/resolve-session-id.js';
import { extractClientName } from './lib/client-name.js';
import { pickForwardedBearer } from './lib/forwarded-bearer.js';
import { bearerCredential } from './auth/credential-header.js';
import { harborBearerVerifier } from './auth/bearer-verifier.js';
import { InFlightRequests } from './lib/in-flight-requests.js';
import { drainInFlight } from './lib/drain-in-flight.js';
import { jsonLimitErrorHandler, refuseOversizedJson } from './lib/json-entry-limit.js';
import type { AgentContext } from './types/index.js';
import type { McpProfile } from './auth/mcp-profile.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  agentContext: AgentContext;
  lastActivity: number;
  clientFingerprint: string;
  // Token identity captured at session creation so the periodic sweeper
  // can force-close streams whose jti flipped to revoked or whose tokenExp
  // passed without re-parsing the JWT. Both undefined in legacy dev paths
  // where the bearer middleware synthesises identity from DB (no jti minted).
  jti?: string;
  tokenExp?: number;
  // The JSON-RPC requests this session owes a reply. Read only by the shutdown
  // drain, which cannot answer a call it cannot name. See
  // `lib/in-flight-requests.ts` for why an unanswered call is worse than a
  // closed stream.
  inFlight: InFlightRequests;
}

const sessions = new Map<string, SessionEntry>();

const SESSION_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 500;

// How long a tool call already running may keep running after SIGTERM before
// the drain answers it with an error. Most calls caught by a deploy finish
// inside this. The override lets the boot suite prove the wiring quickly.
const DRAIN_GRACE_MS = Math.max(0, Number(process.env.MCP_DRAIN_GRACE_MS ?? 20_000));

// Backstop for the shutdown drain below: it has to outlast the grace period it
// contains, or the watchdog would exit in the middle of the wait. The 8s of
// slack covers closing the transports, the listener and Prisma.
const SHUTDOWN_WATCHDOG_MS = DRAIN_GRACE_MS + 8 * 1000;

// Flipped at the top of the drain. Module-level because `/health` reads it and
// the shutdown handler writes it, and they are 300 lines apart.
let draining = false;
// A separate fast sweep so revocations propagate to live streams within
// ~30s of `jtiBlacklist` updating (the 1-min DB sync sets the upper bound
// on revoke→sweep total; this loop adds at most one more 30s window).
const REVOCATION_SWEEP_MS = 30 * 1000;

const PORT = parseInt(process.env.PORT || '8001', 10);

/**
 * The local server's boot checks: a plain http server on 127.0.0.1 that checks
 * every bearer, so it needs its secrets, and it forwards each caller's bearer
 * to API_URL, which must be the backend on this machine.
 */
function checkLocalBoot(): void {
  for (const required of ['JWT_SECRET', 'MCP_SECRET', 'API_URL'] as const) {
    if (!process.env[required]) {
      throw new Error(
        `Refusing to start: ${required} is required in the local edition but is not set.`,
      );
    }
  }
  let apiHost: string;
  try {
    apiHost = new URL(process.env.API_URL!).hostname;
  } catch {
    throw new Error(`Refusing to start: API_URL is not a valid URL (${process.env.API_URL}).`);
  }
  if (!isLoopbackHostname(apiHost)) {
    throw new Error(
      `Refusing to start: API_URL points at ${apiHost}. In the local edition it must be the ` +
        'backend on this machine (localhost or 127.0.0.1), because every tool call sends the ' +
        "caller's bearer there.",
    );
  }
}

checkLocalBoot();

/** A request after the bearer middleware, which sets `auth`. The dev identity sets no token. */
interface AuthedRequest extends express.Request {
  auth?: Omit<AuthInfo, 'token'> & { token?: string };
}

function clientFingerprint(req: express.Request): string {
  // The fingerprint leaves out attacker-controllable headers (UA, accept,
  // accept-language) and the client IP, which belongs to the network path, not
  // the client. See `lib/client-fingerprint.ts`. jti comes from req.auth, set
  // by the bearer middleware before any fingerprint call.
  const auth = (req as AuthedRequest).auth as { extra?: { jti?: string } } | undefined;
  return computeClientFingerprint({ jti: auth?.extra?.jti });
}

/**
 * Does this body contain an `initialize`, batch or not?
 *
 * The SDK checks `messages.some(isInitializeRequest)` because a JSON-RPC body is
 * either one message or an array of them; checking only the object form would
 * miss a batched initialize and 404 a client that was starting over.
 */
function carriesInitialize(body: unknown): boolean {
  return Array.isArray(body)
    ? body.some((message) => isInitializeRequest(message))
    : isInitializeRequest(body);
}

function forceCloseSession(sessionId: string, reason: SessionAuthStatus): void {
  const entry = sessions.get(sessionId);
  if (!entry) return;
  sessions.delete(sessionId);
  logger.info(
    `force-close session ${sessionId.slice(0, 8)}… (${reason}): agent ${entry.agentContext.agentName} (${entry.agentContext.agentId.slice(0, 8)}…)`,
  );
  entry.transport.close().catch(() => {});
  entry.server.close().catch(() => {});
}

// Idle eviction loop: closes sessions with no traffic for SESSION_TIMEOUT_MS.
// The faster revocation sweep below closes sessions whose token expired,
// whatever their `lastActivity`.
const idleSweep = setInterval(() => {
  const now = Date.now();
  for (const [sessionId, entry] of sessions) {
    if (now - entry.lastActivity > SESSION_TIMEOUT_MS) {
      logger.info(`Cleaning up stale session: ${sessionId.slice(0, 8)}...`);
      entry.transport.close().catch(() => {});
      entry.server.close().catch(() => {});
      sessions.delete(sessionId);
    }
  }
}, 5 * 60 * 1000);

// Fast revocation sweep. Force-closes any session whose jti became
// blacklisted (any revocation path) or whose tokenExp passed,
// without waiting for the next bearer-checked request on that session.
const revocationSweep = setInterval(() => {
  const now = Date.now();
  for (const [sessionId, entry] of sessions) {
    const status = evaluateSessionAuth(entry, now);
    if (status !== 'ok') forceCloseSession(sessionId, status);
  }
}, REVOCATION_SWEEP_MS);

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim())
  : ['http://localhost:3000', 'http://localhost:1420'];

const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 120;

function rateLimitMiddleware(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): void {
  // Keyed by the credential, `Authorization` or else an `X-API-Key`
  // written the same way, so one key shares one bucket whichever header it
  // rode in. See `auth/credential-header.ts`.
  const auth = bearerCredential(req.headers);
  const key = auth
    ? createHash('sha256').update(auth).digest('hex').slice(0, 32)
    : req.ip ?? 'anon';
  const now = Date.now();
  let entry = rateLimitMap.get(key);

  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateLimitMap.set(key, entry);
  }

  entry.count++;
  if (entry.count > RATE_LIMIT_MAX) {
    res.status(429).json({ error: 'Rate limit exceeded. Try again later.' });
    return;
  }
  next();
}

const rateLimitSweep = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitMap) {
    if (now > entry.resetAt) rateLimitMap.delete(key);
  }
}, 5 * 60 * 1000);


// ---------------------------------------------------------------------------
// Express app setup
// ---------------------------------------------------------------------------

const app = express();
// Express 4 parses query strings with `qs` by default, which has had two
// advisories and runs before any bearer check. Nothing here
// reads a nested query value; the simple parser (`node:querystring`) builds
// flat keys only, so `client_id[a]=b` stays a key, never an object.
app.set('query parser', 'simple');
// The local edition has no proxy in front: the backend's `/mcp` pipe passes the
// client's own X-Forwarded-For through, so trusting a hop would let any local
// caller pick the address the rate limit counts.
app.set('trust proxy', false);
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    hsts: { maxAge: 31536000, includeSubDomains: true },
  }),
);
// Before CORS and every route: loopback Host, no Origin (lib/local-edition.ts).
app.use(localEditionGuard);
app.use(cors({ origin: allowedOrigins, credentials: false }));
// The entry count runs on the raw body before the parse; see json-entry-limit.ts
// for the unauthenticated crash it stops.
app.use(express.json({ limit: '5mb', verify: refuseOversizedJson }));
app.use(jsonLimitErrorHandler);
app.use(rateLimitMiddleware);


const sdkBearer = await import(
  '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js'
);

// ---------------------------------------------------------------------------
// Bearer auth middleware for /mcp routes
// ---------------------------------------------------------------------------

// Loaded dynamically to sidestep dual @types/express in the monorepo.
// eslint-disable-next-line @typescript-eslint/no-unsafe-call -- the SDK is typed against a second copy of @types/express
const bearerAuth = (sdkBearer.requireBearerAuth as Function)({
  verifier: harborBearerVerifier,
  requiredScopes: [],
}) as express.RequestHandler;

/** The auth step on every `/mcp` route: the bearer check. */
const mcpAuth: express.RequestHandler = bearerAuth;

interface AuthInfoExtra {
  agentId?: string;
  workspaceId?: string;
  /** Display name of the ACTIVE workspace, for stamping into tool results. */
  workspaceName?: string;
  /**
   * A bearer re-signed against the user's currently-selected workspace, set
   * by `verifyAccessToken` only when that differs from the one the token was
   * minted for. It outranks the request's own header (see
   * `pickForwardedBearer`).
   */
  effectiveToken?: string;
  agentName?: string;
  userId?: string;
  jti?: string;
  /**
   * The surface this connection gets, resolved by `authenticateMcpToken`.
   * Optional because this is an untyped SDK bag; `extractAgentContext` fails
   * closed to PUBLIC when it is missing.
   */
  profile?: McpProfile;
  /**
   * A bearer the verifier minted itself for a request that carried none.
   * Otherwise undefined, and the real bearer is read from the header.
   */
  rawToken?: string;
  // The token's own session id, when the verifier sets one.
  // extractAgentContext copies it onto AgentContext.sessionId.
  sessionId?: string;
}

function extractAgentContext(req: express.Request): AgentContext {
  // req.auth is set by requireBearerAuth (declaration-merged onto Request by the SDK)
  const auth = (req as AuthedRequest).auth as
    | { clientId?: string; extra?: AuthInfoExtra }
    | undefined;
  const extra = auth?.extra;
  const authHeader = req.headers.authorization;
  const rawToken =
    authHeader && authHeader.startsWith('Bearer ')
      ? authHeader.slice(7)
      : undefined;
  return {
    agentId: extra?.agentId ?? auth?.clientId ?? 'unknown',
    workspaceId: extra?.workspaceId ?? '',
    agentName: extra?.agentName ?? 'unknown',
    // Fail closed: a missing profile means the bearer middleware did not
    // resolve one, so the restricted surface is the only safe answer.
    profile: extra?.profile ?? 'PUBLIC',
    userId: extra?.userId ?? undefined,
    jti: extra?.jti ?? undefined,
    // Pre-seeded from the token's session id claim; the per-request /mcp
    // handler falls back to transport.sessionId when this is empty.
    sessionId: extra?.sessionId ?? undefined,
    workspaceName: extra?.workspaceName,
    // See `lib/origin-header.ts`. Read per request, but only the pass that
    // creates the session matters: the tool handlers close over that context.
    originUrl: readOriginHeader(req.headers[ORIGIN_HEADER]),
    // The ordering lives in `pickForwardedBearer`, which explains why a
    // header-first order would disable the workspace switch.
    rawToken: pickForwardedBearer({
      effectiveToken: extra?.effectiveToken,
      headerToken: rawToken,
      devToken: extra?.rawToken,
    }),
  };
}

// Extract the verified bearer's exp + jti so session creation can
// record them on `SessionEntry`. Both come from `req.auth` populated by the
// bearer middleware (`verifyAccessToken` → `extractExp`).
// Undefined when middleware skipped (it
// doesn't on `/mcp` routes today, but the helper is defensive).
function extractSessionAuthInfo(req: express.Request): { jti?: string; tokenExp?: number } {
  const auth = (req as AuthedRequest).auth as
    | { expiresAt?: number; extra?: AuthInfoExtra }
    | undefined;
  return {
    jti: auth?.extra?.jti,
    tokenExp: auth?.expiresAt,
  };
}

// Per-request gate for existing sessions. The bearer middleware has already
// passed, so `'revoked'` means the jti was blacklisted after it verified the
// token (the sync interval bounds that gap). Close the session and return 401
// so the SSE stream does not stay alive.
function gateExistingSession(
  sessionId: string,
  entry: SessionEntry,
  res: express.Response,
): boolean {
  const status = evaluateSessionAuth(entry, Date.now());
  if (status === 'ok') return true;
  // `forceCloseSession` logs the close, not that a request was refused.
  logger.warn('Session gate refused a request', {
    sessionId: sessionId.slice(0, 8),
    status,
  });
  forceCloseSession(sessionId, status);
  res.status(401).json({ error: status === 'revoked' ? 'Token revoked' : 'Token expired' });
  return false;
}

/** The spec's "this server has no such session": the client re-`initialize`s. */
const SESSION_NOT_FOUND_RPC = {
  jsonrpc: '2.0',
  error: { code: -32001, message: 'Session not found' },
  id: null,
} as const;

/**
 * A verified bearer named a session that a different token opened. To this
 * token that session does not exist, so it is answered like an unknown one:
 * 404, and the client opens a fresh session with the token it holds. A 401
 * would read to a client as "you are signed out". The binding itself holds:
 * token B still cannot drive a session token A opened.
 */
function refuseForeignSession(
  sessionId: string,
  method: 'POST' | 'GET' | 'DELETE',
  res: express.Response,
  body: Record<string, unknown>,
): void {
  // Logged because this answer never passes through the bearer middleware.
  logger.warn('Session opened by another token, answering 404 so the client re-initializes', {
    sessionId: sessionId.slice(0, 8),
    method,
  });
  res.status(404).json(body);
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

app.get('/health', (_req, res) => {
  // Readiness, not liveness. Between SIGTERM and exit this server is still
  // finishing in-flight work but must not be handed anything new, and a caller
  // learns that only from a non-200. It is also what makes "was it draining?"
  // answerable from outside the process.
  if (draining) {
    res.status(503).json({ status: 'draining' });
    return;
  }
  res.json({ status: 'ok' });
});


app.post('/internal/revoke-jti', (req, res) => {
  const mcpSecret = process.env.MCP_SECRET;
  const providedSecret = req.headers['x-mcp-secret'] as string | undefined;
  // N14 - constant-time compare (matches the backend's mcp-proxy auth). A plain
  // `!==` leaks MCP_SECRET via timing on this revocation-gating endpoint. The
  // length check short-circuits unequal lengths (timingSafeEqual would throw).
  if (!mcpSecret || !providedSecret) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const providedBuf = Buffer.from(providedSecret);
  const expectedBuf = Buffer.from(mcpSecret);
  if (
    providedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(providedBuf, expectedBuf)
  ) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { jti } = req.body as { jti?: string };
  if (!jti) {
    res.status(400).json({ error: 'Missing jti' });
    return;
  }

  revokeJti(jti);
  logger.info(`JTI revoked via internal endpoint: ${jti.slice(0, 8)}...`);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// MCP Streamable HTTP endpoint
// ---------------------------------------------------------------------------

app.post('/mcp', mcpAuth, async (req, res) => {
  // Refuse new work once the drain starts: `gracefulShutdown` empties
  // `sessions` while the listener is still open, so an `initialize` arriving
  // mid-drain would store a transport that is never closed. 503 with
  // `Retry-After` tells the client to retry on another instance.
  if (draining) {
    res.setHeader('Retry-After', '1');
    res.status(503).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Server draining: retry' },
      id: null,
    });
    return;
  }

  const sessionId = req.headers['mcp-session-id'] as string | undefined;

  if (sessionId && sessionId.length > 50) {
    res.status(400).json({ error: 'Invalid session ID format' });
    return;
  }

  if (sessionId && sessions.has(sessionId)) {
    const session = sessions.get(sessionId)!;
    const fp = clientFingerprint(req);
    if (session.clientFingerprint !== fp) {
      refuseForeignSession(sessionId, 'POST', res, SESSION_NOT_FOUND_RPC);
      return;
    }

    if (!gateExistingSession(sessionId, session, res)) return;

    session.lastActivity = Date.now();
    // Before `handleRequest`, because that is where a `tools/call` starts
    // owing the client a reply, and the drain can only answer ids it holds.
    session.inFlight.track(req.body, res);
    await session.transport.handleRequest(req, res, req.body);
    return;
  }

  // An unknown session answers 404 (the spec's "Session not found"), which
  // tells a client to re-`initialize`. A session disappears on a redeploy,
  // idle eviction or the revocation sweep, and the next call still carries the
  // dead `Mcp-Session-Id`. Falling through would build a fresh, uninitialized
  // transport that answers 400. An `initialize` carrying a stale id is not
  // 404'd: it is the client starting over and gets a new session.
  if (sessionId && !carriesInitialize(req.body)) {
    // Routine, but a client that keeps getting this is looping, not
    // reconnecting, so it is logged.
    logger.info('Session not found: telling the client to re-initialize', {
      sessionId: sessionId.slice(0, 8),
    });
    res.status(404).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Session not found' },
      id: null,
    });
    return;
  }

  try {
    const agentContext = extractAgentContext(req);
    const { jti, tokenExp } = extractSessionAuthInfo(req);

    // Resolve a stable sessionId before the tool handlers close over
    // agentContext: the token's session id claim, else its `jti`. The
    // transport id does not exist yet (the SDK mints it inside handleRequest);
    // the second pass below covers every later `tools/call`.
    const jwtSessionId = agentContext.sessionId;
    agentContext.sessionId = resolveAgentSessionId(jwtSessionId, undefined, jti);
    agentContext.clientName = extractClientName(req.body);

    // Token `sub` is the User id, but `ctx.agentId` must be an `ExternalAgent.id`:
    // it is the identity every `/v1/mcp-proxy/*` body carries, and the key the
    // web-search rate limiter counts against. Resolve the user's per-workspace
    // default agent and overwrite ctx.agentId so no tool needs its own lookup.
    if (agentContext.userId && agentContext.workspaceId) {
      const agent = await ensureDefaultExternalAgent(
        prisma,
        agentContext.userId,
        agentContext.workspaceId,
      );
      if (agent.id !== agentContext.agentId) {
        logger.info(
          `Resolved User ${agentContext.userId.slice(0, 8)}… → ExternalAgent ${agent.id.slice(0, 8)}… (workspace ${agentContext.workspaceId.slice(0, 8)}…)`,
        );
        agentContext.agentId = agent.id;
      }
    }

    if (sessions.size >= MAX_SESSIONS) {
      res.status(503).json({ error: 'Server at capacity: try again later' });
      return;
    }

    const fp = clientFingerprint(req);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
    });

    const server = createMcpServer(agentContext);
    await server.connect(transport);

    await transport.handleRequest(req, res, req.body);

    if (transport.sessionId) {
      // The second resolve: handleRequest has now minted the transport session,
      // which the client echoes as `Mcp-Session-Id` on every later request.
      // Those requests reuse the agentContext stored here, so mutating it puts
      // a real session key in front of every tool call. It is the same object
      // the tool handlers closed over, and the `initialize` response is
      // already written.
      agentContext.mcpSessionId = transport.sessionId;
      agentContext.sessionId = resolveAgentSessionId(
        jwtSessionId,
        transport.sessionId,
        jti,
      );

      // Store the transport keyed by the same id so the reuse path finds it.
      sessions.set(transport.sessionId, {
        transport,
        server,
        agentContext,
        lastActivity: Date.now(),
        clientFingerprint: fp,
        jti,
        tokenExp,
        // Starts empty on purpose. The only request this branch handles is
        // `initialize`, which is answered in-band from memory before we get
        // here - it never reaches the backend, so it is not a call a deploy can
        // strand. Every request that can is on the reuse path above.
        inFlight: new InFlightRequests(),
      });

      transport.onclose = () => {
        sessions.delete(transport.sessionId!);
      };
    }

    logger.info(
      `Agent connected: ${agentContext.agentName} (${agentContext.agentId}), session: ${transport.sessionId?.slice(0, 8)}...`,
    );
  } catch (error) {
    logger.error('Failed to handle MCP request:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// SSE re-poll path. Bearer middleware re-verifies the token (including
// the blacklist check inside `authenticateMcpToken`) on every GET; the
// gate below adds a second layer that consults the cache directly against
// the session's recorded jti, so any propagation gap between
// `revokeJti` and the next middleware run still force-closes this stream.
app.get('/mcp', mcpAuth, async (req, res) => {
  // A stream opened now would be closed again seconds later by the drain.
  // Refusing is both faster and clearer for the client.
  if (draining) {
    res.setHeader('Retry-After', '1');
    res.status(503).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Server draining: retry' },
      id: null,
    });
    return;
  }

  const sessionId = req.headers['mcp-session-id'] as string | undefined;

  // No id at all is a malformed request, and 400 is right for it.
  if (!sessionId) {
    res.status(400).json({ error: 'Invalid or missing session ID' });
    return;
  }

  // An unknown id is 404 here for the same reason as on the POST path. This
  // GET is the SSE re-poll, where a client lands when its stream drops and the
  // session is gone. A 400 reads as terminal and the client gives up on the
  // stream; 404 makes it re-`initialize`.
  if (!sessions.has(sessionId)) {
    logger.info('SSE re-poll for an unknown session: telling the client to re-initialize', {
      sessionId: sessionId.slice(0, 8),
    });
    res.status(404).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Session not found' },
      id: null,
    });
    return;
  }

  const session = sessions.get(sessionId)!;
  const fp = clientFingerprint(req);
  if (session.clientFingerprint !== fp) {
    refuseForeignSession(sessionId, 'GET', res, SESSION_NOT_FOUND_RPC);
    return;
  }

  if (!gateExistingSession(sessionId, session, res)) return;

  session.lastActivity = Date.now();
  await session.transport.handleRequest(req, res);
});

app.delete('/mcp', mcpAuth, async (req, res) => {
  const sessionId = req.headers['mcp-session-id'] as string | undefined;

  if (!sessionId || !sessions.has(sessionId)) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }

  const session = sessions.get(sessionId)!;
  const fp = clientFingerprint(req);
  if (session.clientFingerprint !== fp) {
    refuseForeignSession(sessionId, 'DELETE', res, { error: 'Session not found' });
    return;
  }

  if (!gateExistingSession(sessionId, session, res)) return;

  await session.transport.close();
  await session.server.close();
  sessions.delete(sessionId);
  logger.info(`Session closed: ${sessionId.slice(0, 8)}...`);
  res.status(200).json({ ok: true });
});

// ---------------------------------------------------------------------------
// Start server
// ---------------------------------------------------------------------------

await loadRevokedJtisFromDb();
startBlacklistSync();

const onListening = (): void => {
  logger.info(`harbor MCP Server listening on ${LOCAL_LISTEN_HOST}:${PORT} (local edition)`);
  logger.info(`Health check: http://localhost:${PORT}/health`);
  logger.info(`MCP endpoint: http://localhost:${PORT}/mcp`);
};
// The local edition listens on loopback only: the backend beside it forwards
// `/mcp`, and nothing off this machine may reach the server.
const httpServer = app.listen(PORT, LOCAL_LISTEN_HOST, onListening);

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------

// Close the transports on SIGTERM rather than dying: a clean close is a
// signal the client reconnects on, where a killed stream loses the session
// silently. Sessions do not survive a deploy (`sessions` is an in-process
// Map). The streams close first because `close()` waits for open connections
// and an SSE stream never ends on its own.
let shuttingDown = false;

async function gracefulShutdown(signal: NodeJS.Signals): Promise<void> {
  // Ctrl-C repeats. A second signal must not start a parallel drain over the
  // same map.
  if (shuttingDown) {
    logger.warn(`Shutdown already in progress: ignoring ${signal}`);
    return;
  }
  shuttingDown = true;
  draining = true;

  logger.info(`${signal} received: draining ${sessions.size} MCP session(s)`);

  const watchdog = setTimeout(() => {
    logger.error('Graceful shutdown timed out: forcing exit');
    process.exit(1);
  }, SHUTDOWN_WATCHDOG_MS);
  watchdog.unref();

  // 1. Stop the periodic work. The revocation sweep matters most: it walks the
  // same map we are about to empty, so a tick landing mid-drain would
  // force-close sessions underneath the loop below.
  clearInterval(idleSweep);
  clearInterval(revocationSweep);
  clearInterval(rateLimitSweep);
  stopBlacklistSync();

  // 2. Let the calls already running finish, and answer the ones that do not.
  // Closing a transport does not answer the request on it, so a client
  // mid-`tools/call` would wait out its timeout. See `lib/drain-in-flight.ts`.
  const drained = await drainInFlight(sessions, {
    graceMs: DRAIN_GRACE_MS,
    onSendError: (sessionId, id, error) =>
      logger.warn(`Could not answer in-flight request ${String(id)} on ${sessionId.slice(0, 8)}…`, {
        error,
      }),
  });
  if (drained.startedWith > 0) {
    logger.info(
      `In-flight drain: ${drained.completed} of ${drained.startedWith} call(s) finished in ` +
        `${drained.waitedMs}ms, ${drained.answered} answered with a retry error`,
    );
  }

  // 3. Close every live session. This is the part a client actually sees.
  const closing = [...sessions.entries()].map(async ([sessionId, entry]) => {
    try {
      await entry.transport.close();
      await entry.server.close();
    } catch (error) {
      logger.warn(`Error closing session ${sessionId.slice(0, 8)}… during shutdown`, {
        error,
      });
    }
  });
  await Promise.allSettled(closing);
  sessions.clear();
  logger.info('MCP sessions closed');

  // 4. Stop the listener. `closeIdleConnections()` is what keeps this from
  // waiting out idle keep-alive sockets: `close()` alone refuses to finish
  // while any connection is still established.
  await new Promise<void>((resolveClose) => {
    httpServer.close((error) => {
      if (error) logger.warn('HTTP server close reported an error', { error });
      else logger.info('HTTP server closed');
      resolveClose();
    });
    httpServer.closeIdleConnections();
  });

  // 5. Database last: every step above can still touch Prisma on its way out.
  try {
    await prisma.$disconnect();
    logger.info('Database connections closed');
  } catch (error) {
    logger.error('Error closing database connections', { error });
  }

  clearTimeout(watchdog);
  logger.info('Shutdown complete');
  process.exit(0);
}

// `void` would turn a throw in the drain into an unhandled rejection, which
// kills the process abruptly. Catch, log, and let the watchdog decide.
const onSignal = (signal: NodeJS.Signals) => (): void => {
  gracefulShutdown(signal).catch((error) => {
    logger.error('Graceful shutdown failed', { error });
  });
};

process.on('SIGTERM', onSignal('SIGTERM'));
process.on('SIGINT', onSignal('SIGINT'));
