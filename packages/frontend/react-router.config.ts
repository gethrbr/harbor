import type { Config } from "@react-router/dev/config";

export default {
  // The local edition (`HARBOR_EDITION=local`) builds a static app the backend
  // serves: no Node server.
  ssr: process.env.HARBOR_EDITION !== "local",

  /**
   * The v8 future flags. Each is listed, `true` or `false`, because the dev
   * server warns once per flag that is absent.
   */
  future: {
    /**
     * Route middleware, read by `editionPlug.rootMiddleware` in
     * `app/root.tsx`. Safe because no loader here reads `context`, the
     * argument the flag changes: data is fetched client-side through TanStack
     * Query.
     */
    v8_middleware: true,

    /**
     * Each route module's exports get their own chunks, so server-only exports
     * stay out of the browser. `true`, not `"enforce"`: a module that cannot
     * be split falls back to one chunk with a warning.
     */
    v8_splitRouteModules: true,

    /** Vite's Environment API. Requires Vite 6 or later. */
    v8_viteEnvironmentApi: true,

    /**
     * `.data` request URLs become trailing-slash aware. Nothing in front of
     * the app special-cases a `.data` URL, so the change stays inside the
     * router.
     */
    v8_trailingSlashAwareDataRequests: true,

    /**
     * Off: with it on, middleware gets the raw request, whose URL can still
     * carry its `.data` suffix, and a sign-in redirect built from it would
     * send the user to a raw data payload.
     */
    v8_passThroughRequests: false,
  },
} satisfies Config;
