/**
 * The local edition's `/mcp` pipe (`middleware/local-mcp-pipe.ts`,
 * the local edition): the backend forwards `<app>/mcp` to the MCP server on
 * 127.0.0.1 so an agent sees one app on one port.
 *
 * Real sockets on both sides: what matters is that a streamed answer arrives
 * while it is still streaming, which a mocked response cannot show.
 */
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import express from 'express';

import {
  createLocalMcpPipe,
  isLocalMcpPath,
  localMcpTarget,
} from '../../middleware/local-mcp-pipe';

interface Seen {
  method?: string;
  url?: string;
  headers?: http.IncomingHttpHeaders;
  body?: string;
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve((server.address() as AddressInfo).port)
    );
  });
}

function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

describe('local /mcp pipe', () => {
  let upstream: http.Server;
  let app: http.Server;
  let appPort: number;
  let upstreamPort: number;
  const seen: Seen = {};
  /** Lets a test finish the upstream's stream when it chooses. */
  let finishStream: (() => void) | null = null;

  beforeAll(async () => {
    upstream = http.createServer(
      (req: IncomingMessage, res: ServerResponse) => {
        let body = '';
        req.on('data', (chunk: Buffer) => (body += chunk.toString()));
        req.on('end', () => {
          Object.assign(seen, {
            method: req.method,
            url: req.url,
            headers: req.headers,
            body,
          });
          if (req.url?.startsWith('/mcp/stream')) {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream',
              'Mcp-Session-Id': 'session-1',
            });
            res.write('data: first\n\n');
            finishStream = () => res.end('data: last\n\n');
            return;
          }
          res.writeHead(401, {
            'Content-Type': 'application/json',
            'WWW-Authenticate': 'Bearer error="invalid_token"',
          });
          res.end('{"error":"invalid_token"}');
        });
      }
    );
    upstreamPort = await listen(upstream);

    const pipeApp = express();
    pipeApp.use(
      createLocalMcpPipe(new URL(`http://127.0.0.1:${upstreamPort}`))
    );
    // Anything the pipe does not take reaches the rest of the app.
    pipeApp.use(express.json());
    pipeApp.get('/v1/health', (_req, res) => {
      res.json({ ok: true });
    });
    app = http.createServer(pipeApp);
    appPort = await listen(app);
  });

  afterAll(async () => {
    await close(app);
    await close(upstream);
  });

  it('forwards method, path, query, headers and body, and answers with the server', async () => {
    const response = await fetch(`http://127.0.0.1:${appPort}/mcp?x=1`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer abc',
        'Mcp-Session-Id': 'session-0',
      },
      body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}',
    });

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      'Bearer error="invalid_token"'
    );
    expect(await response.text()).toBe('{"error":"invalid_token"}');
    expect(seen.method).toBe('POST');
    expect(seen.url).toBe('/mcp?x=1');
    expect(seen.headers?.authorization).toBe('Bearer abc');
    expect(seen.headers?.['mcp-session-id']).toBe('session-0');
    // The MCP server checks Host itself, so it must see the agent's own.
    expect(seen.headers?.host).toBe(`127.0.0.1:${appPort}`);
    expect(seen.body).toBe('{"jsonrpc":"2.0","id":1,"method":"initialize"}');
  });

  it('delivers a streamed event before the stream ends', async () => {
    const response = await fetch(`http://127.0.0.1:${appPort}/mcp/stream`, {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('mcp-session-id')).toBe('session-1');

    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('data: first');

    finishStream?.();
    let rest = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      rest += new TextDecoder().decode(chunk.value);
    }
    expect(rest).toContain('data: last');
  });

  it('leaves every other path to the app', async () => {
    const response = await fetch(`http://127.0.0.1:${appPort}/v1/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('answers 502 with a plain reason when the MCP server is down', async () => {
    const downApp = express();
    // A port nothing listens on: the upstream we just closed.
    const spare = http.createServer();
    const sparePort = await listen(spare);
    await close(spare);
    downApp.use(createLocalMcpPipe(new URL(`http://127.0.0.1:${sparePort}`)));
    const server = http.createServer(downApp);
    const port = await listen(server);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(response.status).toBe(502);
      expect((await response.json()).message).toContain(
        'MCP server is not answering'
      );
    } finally {
      await close(server);
    }
  });
});

describe('isLocalMcpPath', () => {
  it.each(['/mcp', '/mcp/', '/mcp/abc'])('takes %s', (path) => {
    expect(isLocalMcpPath(path)).toBe(true);
  });
  it.each(['/mcpx', '/v1/mcp-proxy/x', '/', '/v1/mcp'])('leaves %s', (path) => {
    expect(isLocalMcpPath(path)).toBe(false);
  });
});

describe('localMcpTarget', () => {
  const saved = process.env.HARBOR_MCP_INTERNAL_URL;
  afterEach(() => {
    if (saved === undefined) delete process.env.HARBOR_MCP_INTERNAL_URL;
    else process.env.HARBOR_MCP_INTERNAL_URL = saved;
  });

  it('defaults to 127.0.0.1:4101', () => {
    delete process.env.HARBOR_MCP_INTERNAL_URL;
    expect(localMcpTarget().href).toBe('http://127.0.0.1:4101/');
  });

  it('refuses a server off this machine, which would get every bearer', () => {
    process.env.HARBOR_MCP_INTERNAL_URL = 'http://mcp.example.com:4101';
    expect(() => localMcpTarget()).toThrow(/on this machine/);
  });
});
