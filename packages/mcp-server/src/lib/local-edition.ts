// The MCP server on this machine.
//
// On a laptop the server runs as a
// second process beside the backend, listening on 127.0.0.1 only. The backend
// forwards `<app>/mcp` to it (`backend/src/middleware/local-mcp-pipe.ts`), so
// an agent sees one app on one port.
//
// Any web page can reach 127.0.0.1, so the server checks every bearer and
// answers only loopback callers that send no Origin.

import type express from 'express';

import { isLoopbackHostname } from './loopback-host.js';


/** The address the local server listens on: never every interface. */
export const LOCAL_LISTEN_HOST = '127.0.0.1';

/** `Host` without its port, lower-cased; IPv6 keeps its brackets. */
function hostnameOf(host: string | undefined): string | null {
  if (!host) return null;
  const value = host.trim().toLowerCase();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end > 0 ? value.slice(0, end + 1) : null;
  }
  return value.split(':')[0] || null;
}

/**
 * The local server's front door, mounted before every route.
 *
 * - Host must be a loopback name. A DNS rebinding page sends its own
 *   domain as the Host, so it stops here.
 * - No Origin. Agents (Claude Code, Codex, Cursor) call from a process,
 *   not a page, and send none; the local web app never calls the MCP server.
 *   A page on any origin that reaches 127.0.0.1 is refused before the bearer
 *   check even runs.
 */
export const localEditionGuard: express.RequestHandler = (req, res, next) => {
  const hostname = hostnameOf(req.headers.host);
  if (hostname === null || !isLoopbackHostname(hostname)) {
    res.status(403).json({
      error:
        'This local Harbor MCP server answers only on localhost or 127.0.0.1. The request named another host.',
    });
    return;
  }
  if (req.headers.origin !== undefined) {
    res.status(403).json({
      error: 'A web page may not call the local Harbor MCP server. Agents call it without an Origin.',
    });
    return;
  }
  next();
};
