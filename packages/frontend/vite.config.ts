import { reactRouter } from "@react-router/dev/vite";
import autoprefixer from "autoprefixer";
import tailwindcss from "tailwindcss";

import { defineConfig, loadEnv, type Plugin } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

/** What the local build must never carry over from a developer's env file. */
const LOCAL_EDITION_BLANKS = ["VITE_MCP_URL"];

function localEditionDefines(): Record<string, string> {
  return {
    ...Object.fromEntries(
      LOCAL_EDITION_BLANKS.map((name) => [
        `import.meta.env.${name}`,
        "undefined",
      ]),
    ),
    "import.meta.env.VITE_HARBOR_EDITION": JSON.stringify("local"),
    // Same origin: the backend serves this build and the API.
    "import.meta.env.VITE_API_URL": JSON.stringify("/v1"),
  };
}

/**
 * A static build may not export `middleware` or `headers` from `root.tsx`
 * (React Router's SPA rules). The local build un-exports both, and the backend
 * sends the document headers (`backend/src/middleware/local-web-app.ts`).
 * Fails the build when an export it expects has moved.
 */
const ROOT_SERVER_EXPORTS = ["middleware", "headers"];

function stripRootServerExports(): Plugin {
  return {
    name: "harbor:local-edition-root-exports",
    enforce: "pre",
    transform(code, id) {
      if (!id.endsWith("/app/root.tsx")) return null;
      let next = code;
      for (const name of ROOT_SERVER_EXPORTS) {
        const pattern = new RegExp(`^export const ${name}\\b`, "m");
        if (!pattern.test(next)) {
          throw new Error(
            `root.tsx no longer has \`export const ${name}\`. Update stripRootServerExports in vite.config.ts.`,
          );
        }
        next = next.replace(pattern, `const ${name}`);
      }
      return { code: next, map: null };
    },
  };
}

export default async ({ mode }: { mode: string }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const isLocalEdition = env.HARBOR_EDITION === "local";
  return defineConfig({
    css: {
      postcss: {
        plugins: [tailwindcss, autoprefixer],
      },
      // Generate consistent CSS module class names between server and client
      modules: {
        generateScopedName: "[name]__[local]___[hash:base64:5]",
      },
    },
    build: {
      // Improve CSS handling for SSR
      cssCodeSplit: true,
    },
    server: {
      // Pinned, not left to Vite's auto-increment: the backend's FRONTEND_URL
      // and CORS allow-list name 5174.
      port: 5174,
      hmr: {
        overlay: false,
      },
    },
    plugins: [
      ...(isLocalEdition ? [stripRootServerExports()] : []),
      reactRouter(),
      tsconfigPaths(),
    ],
    resolve: {
      extensions: [".mjs", ".js", ".ts", ".jsx", ".tsx", ".json"],
      // Force a single React/React-DOM instance across the app and every
      // pre-bundled dependency. Without this, Vite's dep optimizer can hand a
      // re-bundled dep (e.g. zustand's `useShallow`) a separate React copy when
      // it re-optimizes mid-session, surfacing as
      // "Cannot read properties of null (reading 'useRef')", an invalid hook call.
      dedupe: ["react", "react-dom"],
    },
    // Pre-bundle client runtime deps up front so Vite does one optimize pass at
    // boot. Lazy discovery re-optimizes and full-reloads per route, and 504s the
    // modules the browser already loaded. Server-only and type-only packages
    // are left out. Every entry must be a package this workspace declares.
    optimizeDeps: {
      include: [
        // React core (also see resolve.dedupe above)
        "react",
        "react-dom",
        "react-dom/client",
        "react-router",
        // State / data / realtime
        "zustand",
        "zustand/react/shallow",
        "zustand/middleware",
        "@tanstack/react-query",
        "@tanstack/react-query-persist-client",
        "@tanstack/query-async-storage-persister",
        "@tanstack/react-virtual",
        "axios",
        "idb-keyval",
        // UI primitives
        "@radix-ui/react-alert-dialog",
        "@radix-ui/react-avatar",
        "@radix-ui/react-checkbox",
        "@radix-ui/react-collapsible",
        "@radix-ui/react-context-menu",
        "@radix-ui/react-dialog",
        "@radix-ui/react-dropdown-menu",
        "@radix-ui/react-icons",
        "@radix-ui/react-label",
        "@radix-ui/react-popover",
        "@radix-ui/react-progress",
        "@radix-ui/react-scroll-area",
        "@radix-ui/react-select",
        "@radix-ui/react-separator",
        "@radix-ui/react-slot",
        "@radix-ui/react-switch",
        "@radix-ui/react-tabs",
        "@radix-ui/react-toast",
        "@radix-ui/react-tooltip",
        "cmdk",
        "frimousse",
        "react-day-picker",
        "sonner",
        "lucide-react",
        "framer-motion",
        "react-dropzone",
        // Terminal
        "@xterm/xterm",
        "@xterm/addon-fit",
        // Forms / validation
        "react-hook-form",
        "@hookform/resolvers",
        "zod",
        // i18n
        "i18next",
        "i18next-browser-languagedetector",
        "react-i18next",
        // Calendar / graph / charts / layout
        "d3-force",
        "recharts",
        // Markdown / rich text
        "react-markdown",
        "remark-breaks",
        "remark-gfm",
        // Utils
        "class-variance-authority",
        "clsx",
        "tailwind-merge",
        "date-fns",
      ],
    },
    envDir: process.cwd(),
    define: {
      "import.meta.env.VITE_API_URL": JSON.stringify(env.VITE_API_URL),
      // Last, so the local build's blanks win over every entry above.
      ...(isLocalEdition ? localEditionDefines() : {}),
    },
  });
};
