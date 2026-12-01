/**
 * Vitest config for the frontend's component and unit tests.
 *
 * Separate from vite.config.ts: the app build's `@react-router/dev` plugin
 * does not work under the Vitest runner. Tests need only `@/*` path
 * resolution, a jsdom DOM and esbuild's automatic JSX transform.
 */
import tsconfigPaths from "vite-tsconfig-paths";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [tsconfigPaths()],
  esbuild: { jsx: "automatic" },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./vitest.setup.ts"],
    include: ["app/**/*.test.{ts,tsx}"],
  },
});
