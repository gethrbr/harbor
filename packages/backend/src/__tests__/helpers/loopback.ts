/**
 * Serve an app on 127.0.0.1 for supertest.
 *
 * `request(app)` with an app (not a server) listens on every interface ("::")
 * on a free port, then calls 127.0.0.1 on that port number. When another
 * process already holds 127.0.0.1 on the same number (other test runs, under
 * load), the call reaches that process instead and answers 404 or hangs up.
 * Measured: 5 failed runs in 42 with six runs at once. A port bound on
 * 127.0.0.1 itself can be nobody else's, so tests pass a server from here:
 *
 *   const serve = loopbackServers();
 *   const res = await request(await serve(app)).get('/health');
 *
 * `loopbackServers` registers an `afterEach` that closes every server it
 * opened during the test, so call it at the top of a file or a `describe`.
 */
import { createServer, type RequestListener, type Server } from 'node:http';

/** Listens on 127.0.0.1 on a free port; resolves once the port is bound. */
export function onLoopback(app: RequestListener): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer(app);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

/** Closes the server, including idle keep-alive sockets supertest left open. */
export function closed(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (
        error &&
        (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING'
      ) {
        reject(error);
        return;
      }
      resolve();
    });
    server.closeAllConnections();
  });
}

/**
 * Returns `serve(app)`, which puts `app` on 127.0.0.1 for the current test.
 * Every server it opened is closed after each test.
 */
export function loopbackServers(): (app: RequestListener) => Promise<Server> {
  const open: Server[] = [];
  afterEach(async () => {
    const servers = open.splice(0);
    await Promise.all(servers.map(closed));
  });
  return async (app) => {
    const server = await onLoopback(app);
    open.push(server);
    return server;
  };
}
