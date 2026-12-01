/**
 * The local app holds `[::1]` as well as 127.0.0.1. Clients name `localhost`,
 * which resolves to `::1` first on most systems, so a free `[::1]` port would
 * let another program answer for Harbor and collect every token sent to it.
 */
import { createServer, request, Server } from 'http';
import { createServer as createNetServer, Server as NetServer } from 'net';

jest.mock('@/lib/utils/db', () => ({ prisma: {} }));
jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { holdIpv6Loopback } from '@/lib/utils/server';

function listen(
  server: Server | NetServer,
  host: string,
  port = 0
): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : 0);
    });
  });
}

function get(host: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request({ host, port, path: '/', method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve(body));
    });
    req.on('error', reject);
    req.end();
  });
}

function ipv6LoopbackWorks(): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createNetServer();
    probe.once('error', () => resolve(false));
    probe.listen(0, '::1', () => probe.close(() => resolve(true)));
  });
}

describe('holdIpv6Loopback', () => {
  let app: Server;
  afterEach(async () => {
    await new Promise((done) => app.close(() => done(undefined)));
  });

  it('answers on [::1] with the same server that holds 127.0.0.1', async () => {
    if (!(await ipv6LoopbackWorks())) return;
    app = createServer((_req, res) => res.end('harbor'));
    const port = await listen(app, '127.0.0.1');
    holdIpv6Loopback(app, port);
    await new Promise((done) => setTimeout(done, 50));

    await expect(get('127.0.0.1', port)).resolves.toBe('harbor');
    await expect(get('::1', port)).resolves.toBe('harbor');
  });

  it('stops the app when another program already holds [::1] on that port', async () => {
    if (!(await ipv6LoopbackWorks())) return;
    const squatter = createNetServer();
    const port = await listen(squatter, '::1');
    app = createServer((_req, res) => res.end('harbor'));
    await listen(app, '127.0.0.1', port);
    const exit = jest
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);
    try {
      holdIpv6Loopback(app, port);
      await new Promise((done) => setTimeout(done, 50));
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      exit.mockRestore();
      await new Promise((done) => squatter.close(() => done(undefined)));
    }
  });
});
