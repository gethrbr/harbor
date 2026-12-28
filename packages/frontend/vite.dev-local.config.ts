/**
 * Development only: the local edition's pages from this checkout, with hot
 * reload, against a `harbor local` server already running on this Mac.
 *
 *   HARBOR_EDITION=local HARBOR_LOCAL_API=http://localhost:4220 \
 *     npx react-router dev --config vite.dev-local.config.ts --port 5180
 *
 * `/v1` is proxied to that server, so the page and the API share one origin the
 * way the shipped app does. The sign-in redirect names the server's own port;
 * the proxy rewrites it to this one, so the session key lands in this origin.
 */
import type { UserConfig } from "vite";

import baseConfig from "./vite.config";

const target = process.env.HARBOR_LOCAL_API ?? "http://localhost:4220";

export default async ({ mode }: { mode: string }): Promise<UserConfig> => {
  const base = await baseConfig({ mode });
  return {
    ...base,
    server: {
      ...base.server,
      port: undefined,
      // Allow symlinked node_modules / font packages in git worktrees.
      fs: { strict: false },
      proxy: {
        "/v1": {
          target,
          configure: (proxy) => {
            // The local server takes writes only from its own origin, and the
            // shipped app's pages are served from there. These pages come
            // from this dev server, so a write says it comes from the server.
            proxy.on("proxyReq", (proxyReq) => {
              if (proxyReq.getHeader("origin")) {
                proxyReq.setHeader("origin", new URL(target).origin);
              }
            });
            proxy.on("proxyRes", (res, req) => {
              const location = res.headers.location;
              if (!location || !location.startsWith(target)) return;
              const here = `http://${req.headers.host ?? "localhost"}`;
              res.headers.location = here + location.slice(target.length);
            });
          },
        },
      },
    },
  };
};
