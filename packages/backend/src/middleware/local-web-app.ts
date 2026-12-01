/**
 * The local edition serves its own web app.
 *
 * `HARBOR_WEB_DIR` names the static build (`HARBOR_EDITION=local npm run
 * build` in `packages/frontend`, which writes `build/client`). When it is set,
 * the backend answers the app's pages on the same origin as the API, so the
 * session cookie needs no CORS and the person opens one address.
 *
 * Mounted before `localEditionGate`, because the page itself must load with no
 * credential: it is what tells a signed-out person to run `harbor open`. It
 * holds no data. The gate's first rule still applies here: a Host from off this
 * machine (a DNS rebinding page) is refused before any file is read.
 *
 * Only GET and HEAD, and never `/v1`, `/mcp` or `/health`: those stay with the
 * gate and the API. A path with no file behind it gets `index.html`, so a
 * reload on `/knowledge` works; a missing file with an extension is a 404.
 *
 * The page is off until the person asks for it. The app runs for their agents
 * (recall, capture, MCP), and port 4100 serves no page until `harbor ui` (or
 * `harbor open`) mints a browser link, which turns it on until the app stops.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';

import { isAllowedLocalHost } from './local-edition-gate';

const API_PREFIXES = ['/v1', '/mcp', '/health'];

const isApiPath = (requestPath: string): boolean =>
  API_PREFIXES.some(
    (prefix) => requestPath === prefix || requestPath.startsWith(`${prefix}/`)
  );

let pageOn = false;

/** `harbor ui` asked for the page: serve it until this process ends. */
export function turnOnLocalWebPage(): void {
  pageOn = true;
}

export function localWebPageIsOn(): boolean {
  return pageOn;
}

/** Tests only: back to how the app starts, with the page off. */
export function turnOffLocalWebPage(): void {
  pageOn = false;
}

export const LOCAL_WEB_PAGE_OFF =
  "Harbor's web page is off. Run `harbor ui` to open it, signed in. Your agents use Harbor either way.";

/** The build folder, or `null` when the local app is served from elsewhere. */
export function localWebAppDir(): string | null {
  const dir = process.env.HARBOR_WEB_DIR?.trim();
  return dir ? path.resolve(dir) : null;
}

/**
 * Hashes of the inline scripts in `index.html` (the theme bootstrap and React
 * Router's start-up), so the page's policy can allow exactly those and no
 * other inline script.
 */
export function inlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  const scriptTag = /<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(scriptTag)) {
    const attributes = match[1] ?? '';
    const body = match[2] ?? '';
    if (/\ssrc\s*=/i.test(attributes) || body.length === 0) continue;
    const digest = createHash('sha256').update(body, 'utf8').digest('base64');
    hashes.push(`'sha256-${digest}'`);
  }
  return hashes;
}

/** The document policy: this origin only, and only the page's own inline scripts. */
export function localWebAppPolicy(html: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' ${inlineScriptHashes(html).join(' ')}`.trim(),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}

export class LocalWebAppMissingError extends Error {
  constructor(dir: string) {
    super(
      `HARBOR_WEB_DIR is ${dir}, but there is no index.html in it. Build the web app with \`HARBOR_EDITION=local npm run build\` in packages/frontend and point HARBOR_WEB_DIR at its build/client folder.`
    );
    this.name = 'LocalWebAppMissingError';
  }
}

export function createLocalWebApp(dir: string): RequestHandler {
  const indexPath = path.join(dir, 'index.html');
  if (!fs.existsSync(indexPath)) throw new LocalWebAppMissingError(dir);
  // Read once: the build does not change while the backend runs.
  const indexHtml = fs.readFileSync(indexPath, 'utf8');
  const policy = localWebAppPolicy(indexHtml);

  const assets = express.static(dir, {
    index: false,
    fallthrough: true,
    redirect: false,
    setHeaders: (res, filePath) => {
      // Vite names each file after its content, so a file under assets/ never
      // changes and may be kept; anything else is checked every time.
      const underAssets = filePath.startsWith(
        `${path.join(dir, 'assets')}${path.sep}`
      );
      res.setHeader(
        'Cache-Control',
        underAssets ? 'public, max-age=31536000, immutable' : 'no-cache'
      );
    },
  });

  const sendIndex = (res: Response): void => {
    res.setHeader('Content-Security-Policy', policy);
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(indexHtml);
  };

  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next();
      return;
    }
    if (isApiPath(req.path)) {
      next();
      return;
    }
    if (!isAllowedLocalHost(req.headers.host)) {
      res.status(403).json({
        status: 'error',
        message:
          'This local Harbor answers only on localhost or 127.0.0.1. The request named another host, which is what a DNS rebinding page does.',
      });
      return;
    }
    if (!pageOn) {
      res.status(404).type('text/plain').send(LOCAL_WEB_PAGE_OFF);
      return;
    }
    if (req.path === '/' || req.path === '/index.html') {
      sendIndex(res);
      return;
    }
    assets(req, res, () => {
      if (path.extname(req.path)) {
        res.status(404).type('text/plain').send('Not found');
        return;
      }
      sendIndex(res);
    });
  };
}
