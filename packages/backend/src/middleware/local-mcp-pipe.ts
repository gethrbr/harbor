import http from 'node:http';

import { NextFunction, Request, RequestHandler, Response } from 'express';

import logger from '@/lib/utils/logger';

/**
 * The local edition forwards `<app>/mcp` to its MCP server.
 *
 * The MCP server runs beside the
 * backend as a second process on `127.0.0.1:4101`, and the CLI writes
 * `<app>/mcp` into each agent's config (`packages/cli/src/endpoints.ts`
 * `localEndpoints`). This pipe joins the two, so the app keeps one port.
 *
 * A byte pipe, not a parser: mounted before body parsing, it streams the
 * request in and the response out, which keeps the MCP server's SSE streams
 * live. The MCP server checks the bearer itself, as in production, so the local
 * gate lets `/mcp` through (`local-edition-gate.ts`) once Host and Origin pass.
 *
 * Mounted only when `HARBOR_EDITION=local` (`lib/utils/middleware.ts`).
 */

/** Where the local MCP server listens. Loopback only, never configurable off it. */
export function localMcpTarget(): URL {
  const raw = process.env.HARBOR_MCP_INTERNAL_URL?.trim();
  const target = new URL(raw || 'http://127.0.0.1:4101');
  if (target.hostname !== '127.0.0.1' && target.hostname !== 'localhost') {
    throw new Error(
      `HARBOR_MCP_INTERNAL_URL must be the MCP server on this machine (127.0.0.1), not ${target.hostname}.`
    );
  }
  return target;
}

/** The path the pipe takes: `/mcp` and anything under it. */
export function isLocalMcpPath(path: string): boolean {
  return path === '/mcp' || path.startsWith('/mcp/');
}

/** Headers that describe one hop, never forwarded (RFC 9110 7.6.1). */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function forwardableHeaders(
  headers: http.IncomingHttpHeaders
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  return out;
}

export function createLocalMcpPipe(
  target: URL = localMcpTarget()
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!isLocalMcpPath(req.path)) {
      next();
      return;
    }

    const upstream = http.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        method: req.method,
        path: req.originalUrl,
        headers: forwardableHeaders(req.headers),
      },
      (answer) => {
        res.writeHead(
          answer.statusCode ?? 502,
          forwardableHeaders(answer.headers)
        );
        answer.pipe(res);
        answer.on('error', () => res.destroy());
      }
    );

    upstream.on('error', (error) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      logger.warn('[local-mcp] the MCP server did not answer', {
        error: error.message,
      });
      res.status(502).json({
        status: 'error',
        message:
          'The local Harbor MCP server is not answering. Restart Harbor; if it keeps happening, check its log.',
      });
    });
    // The agent hung up (closed an SSE stream): stop the upstream request too.
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });

    req.pipe(upstream);
  };
}
