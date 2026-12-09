/**
 * The local edition serves its own web app (`middleware/local-web-app.ts`,
 * the local edition): the page loads with no credential, the API behind it
 * still wants one, and a DNS rebinding Host gets nothing.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import express, { type Express } from 'express';
import request from 'supertest';

import {
  createLocalWebApp,
  inlineScriptHashes,
  LocalWebAppMissingError,
  localWebAppDir,
  localWebAppPolicy,
  LOCAL_WEB_PAGE_OFF,
  turnOffLocalWebPage,
  turnOnLocalWebPage,
} from '../../middleware/local-web-app';
import { loopbackServers } from '../helpers/loopback';

/** Each test's app on 127.0.0.1, closed after the test: see the helper. */
const serve = loopbackServers();

const THEME_SCRIPT = 'document.documentElement.dataset.theme="dark"';
const INDEX_HTML = `<!DOCTYPE html><html><head>
<script>${THEME_SCRIPT}</script>
<script type="module" src="/assets/entry-abc.js"></script>
</head><body><p>Harbor app</p></body></html>`;

const sha256 = (text: string): string =>
  `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

let dir: string;
let app: Express;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-web-'));
  fs.writeFileSync(path.join(dir, 'index.html'), INDEX_HTML);
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'assets', 'entry-abc.js'), 'export {};');
  fs.writeFileSync(path.join(dir, 'favicon.ico'), 'icon');

  app = express();
  app.use(createLocalWebApp(dir));
  // Whatever the app does not take falls through to here, as to the gate.
  app.use((_req, res) => {
    res.status(418).json({ reached: 'api' });
  });
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('local web app, before anyone asks for the page', () => {
  beforeEach(() => turnOffLocalWebPage());

  it.each(['/', '/knowledge', '/assets/entry-abc.js'])(
    'serves no page at %s, and says how to open it',
    async (url) => {
      const res = await request(await serve(app)).get(url);
      expect(res.status).toBe(404);
      expect(res.text).toBe(LOCAL_WEB_PAGE_OFF);
    }
  );

  it.each(['/v1/users/me', '/mcp', '/health'])(
    'still leaves %s to the API, for the agents',
    async (url) => {
      const res = await request(await serve(app)).get(url);
      expect(res.status).toBe(418);
    }
  );
});

describe('local web app', () => {
  beforeEach(() => turnOnLocalWebPage());

  it.each(['/', '/index.html', '/knowledge', '/settings/agents'])(
    'serves the app at %s with no credential',
    async (url) => {
      const res = await request(await serve(app)).get(url);
      expect(res.status).toBe(200);
      expect(res.text).toContain('<p>Harbor app</p>');
      expect(res.headers['cache-control']).toBe('no-cache');
    }
  );

  it('allows exactly the page inline scripts and nothing else inline', async () => {
    const res = await request(await serve(app)).get('/');
    const policy = res.headers['content-security-policy'] as string;
    expect(policy).toContain(`script-src 'self' ${sha256(THEME_SCRIPT)}`);
    expect(policy).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(policy).toContain("connect-src 'self'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).not.toContain('upgrade-insecure-requests');
  });

  it('serves a built asset and lets the browser keep it', async () => {
    const res = await request(await serve(app)).get('/assets/entry-abc.js');
    expect(res.status).toBe(200);
    expect(res.text).toBe('export {};');
    expect(res.headers['cache-control']).toContain('immutable');
  });

  it('serves a file outside assets/ without the long cache', async () => {
    const res = await request(await serve(app)).get('/favicon.ico');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-cache');
  });

  it('answers 404 for a missing file, never the app', async () => {
    const res = await request(await serve(app)).get('/assets/missing.js');
    expect(res.status).toBe(404);
    expect(res.text).not.toContain('Harbor app');
  });

  it('never reads a file outside its folder', async () => {
    const res = await request(await serve(app)).get('/..%2f..%2fetc%2fpasswd');
    expect(res.status).not.toBe(200);
    expect(res.text).not.toContain('root:');
  });

  it.each(['/v1/users/me', '/v1', '/mcp', '/mcp/x', '/health', '/health/live'])(
    'leaves %s to the API',
    async (url) => {
      const res = await request(await serve(app)).get(url);
      expect(res.status).toBe(418);
    }
  );

  it.each(['POST', 'PUT', 'DELETE'])('leaves %s to the API', async (method) => {
    const verb = method.toLowerCase() as 'post' | 'put' | 'delete';
    const server = await serve(app);
    const res = await request(server)[verb]('/knowledge').send({});
    expect(res.status).toBe(418);
  });

  it.each(['attacker.example', 'attacker.example:4100', '192.168.1.20:4100'])(
    'gives a rebinding Host (%s) no page',
    async (host) => {
      const res = await request(await serve(app))
        .get('/')
        .set('Host', host);
      expect(res.status).toBe(403);
      expect(res.text).not.toContain('Harbor app');
    }
  );

  it.each(['localhost:4100', '127.0.0.1:4100', '[::1]:4100'])(
    'serves this machine at %s',
    async (host) => {
      const res = await request(await serve(app))
        .get('/')
        .set('Host', host);
      expect(res.status).toBe(200);
    }
  );
});

describe('createLocalWebApp', () => {
  it('refuses a folder with no build in it, and says how to make one', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-web-empty-'));
    try {
      expect(() => createLocalWebApp(empty)).toThrow(LocalWebAppMissingError);
      expect(() => createLocalWebApp(empty)).toThrow(
        /HARBOR_EDITION=local npm run build/
      );
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('inlineScriptHashes', () => {
  it('hashes inline scripts and skips scripts loaded from a file', () => {
    const html =
      '<script>a()</script><script type="module">import "/x.js"</script><script src="/y.js"></script><script></script>';
    expect(inlineScriptHashes(html)).toEqual([
      sha256('a()'),
      sha256('import "/x.js"'),
    ]);
  });

  it('gives a page with no inline script a policy of self only', () => {
    expect(localWebAppPolicy('<p>x</p>')).toContain("script-src 'self';");
  });
});

describe('localWebAppDir', () => {
  const saved = process.env.HARBOR_WEB_DIR;
  afterEach(() => {
    if (saved === undefined) delete process.env.HARBOR_WEB_DIR;
    else process.env.HARBOR_WEB_DIR = saved;
  });

  it('is off when HARBOR_WEB_DIR is unset or blank', () => {
    delete process.env.HARBOR_WEB_DIR;
    expect(localWebAppDir()).toBeNull();
    process.env.HARBOR_WEB_DIR = '  ';
    expect(localWebAppDir()).toBeNull();
  });

  it('resolves the folder it names', () => {
    process.env.HARBOR_WEB_DIR = 'relative/build';
    expect(localWebAppDir()).toBe(path.resolve('relative/build'));
  });
});
