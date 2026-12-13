import { Suspense, useEffect, useState } from "react";

import { Links, Meta, Outlet, Scripts, ScrollRestoration } from "react-router";
import { Toaster } from "sonner";
import sonnerStyles from "sonner/dist/styles.css?url";

import stylesheet from "./app.css?url";
import { Logo } from "./assets/logo";
import { ErrorBoundaryState } from "./components/shared/error-boundary-state";
import { useTheme } from "./components/shared/theme-provider";
import { Providers } from "./lib/providers/providers";
import { themeScript } from "./lib/theme-script";
import type { Route } from "../.react-router/types/app/+types/root";

function AppLoader() {
  // Brand boot loader: the new mark with a soft pulse. The Logo's `auto` variant
  // adapts to light/dark via `text-black dark:text-white`, so no theme probing is
  // needed.
  return (
    <div className="flex justify-center items-center min-h-screen bg-background">
      <Logo size={64} className="opacity-40 animate-pulse" />
    </div>
  );
}

function ClientToaster() {
  const [mounted, setMounted] = useState(false);
  const { theme } = useTheme();
  useEffect(() => {
    setMounted(true);
  }, []);
  if (!mounted) return null;
  return (
    <Toaster
      // Bottom left, over the list's foot: bottom right it sat on the reply
      // box and its Send, the one place a person is about to click.
      position="bottom-left"
      theme={theme}
      closeButton
      duration={4000}
      toastOptions={{
        // Opt out of sonner's richColors palette (dark-green success / black
        // dark-theme surfaces that clash with light mode) and drive the look
        // from design-system tokens instead. We keep sonner's colored type icons for affordance.
        classNames: {
          // Night: OpenBot's toast (2026-12-13), #242424 with 14px corners
          // and an edge of white at 3.5%.
          toast:
            "!bg-card !border !border-neutral-200 !text-text-primary !rounded-lg !pr-10 dark:!bg-neutral-100 dark:!border-white/[0.035] dark:!rounded-[14px] dark:!px-4 dark:!py-3",
          // The text takes the room left by the icon and Undo, and never
          // shrinks to a letter-wide column when the description is long.
          content: "!min-w-0 !flex-1",
          title: "!text-sm !font-medium !text-text-primary",
          description: "!text-xs !text-text-tertiary dark:!text-text-secondary",
          // The outline Button, sm (ui/button.tsx): a toast's Undo is the
          // one action in it, not the page's primary, so shadcn's outline
          // and not sonner's filled Ink square. `!` outranks sonner's own.
          actionButton:
            "!h-7 !shrink-0 !rounded-lg !border !border-solid !border-border !px-2.5 !text-[0.8rem] !font-medium !bg-card !text-foreground !shadow-none hover:!bg-muted active:translate-y-px dark:!border-input dark:!bg-input/30 dark:hover:!bg-input/50",
          cancelButton: "!bg-neutral-100 !text-text-secondary",
          // Inside the toast, top right: sonner hangs it off the top-left
          // corner, where it sat outside a toast lifted over the side pane.
          closeButton:
            "!left-auto !right-2 !top-2 ![transform:none] !bg-card !border !border-neutral-200 !text-text-secondary hover:!bg-neutral-100",
          // Icons inherit currentColor (the title text) - tint per type so the
          // neutral surface still carries a clear success/error affordance.
          success: "[&_[data-icon]]:!text-status-success",
          error: "[&_[data-icon]]:!text-destructive",
          warning: "[&_[data-icon]]:!text-status-warning",
          info: "[&_[data-icon]]:!text-text-secondary",
        },
      }}
    />
  );
}

// No middleware: the build is static. `vite.config.ts` expects this export.
export const middleware: Route.MiddlewareFunction[] = [];

export const meta: Route.MetaFunction = () => {
  return [
    { title: "Harbor" },
    {
      name: "description",
      // Long form of the product's one-line description. Its short form is
      // `signUp.subtitle` in `cloud/auth.en.json`; keep the two in step.
      content:
        "One brain for your company: anyone can ask it, every AI tool reads from it, and you can see which facts your coding agents actually cited.",
    },
  ];
};

// Web frontend CSP, split in two: this report-only policy and the enforced
// `CSP_ENFORCED`. `script-src` stays report-only because the Layout has inline
// scripts (theme bootstrap, hydration) that `'unsafe-inline'`-free rules break.

/**
 * The origins this app talks to that we own (backend, MCP server), derived
 * from the same env vars the client builds its URLs from instead of
 * hardcoded hostnames, so the policy follows whatever this build calls.
 */
function ownConnectSources(): string[] {
  const env = import.meta.env as Record<string, string | undefined>;
  const origins = new Set<string>();

  const add = (url: string | undefined): void => {
    if (!url) return;
    try {
      origins.add(new URL(url).origin);
    } catch {
      // A malformed env URL is a config error, not a reason to drop the
      // whole security header.
    }
  };

  add(env.VITE_API_URL);
  add(env.VITE_MCP_URL);

  return [...origins];
}

const CONNECT_SRC = ["'self'", ...ownConnectSources()].join(" ");

const CSP_REPORT_ONLY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  // The Google Fonts origins are gone from both directives: the three faces are
  // self-hosted now (see app.css), so `'self'` covers them and the CDN grants
  // were dead permissions.
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob: https:",
  `connect-src ${CONNECT_SRC}`,
  "frame-src 'none'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * The half of the policy that is enforced, not merely observed.
 *
 * Browsers apply every CSP header, so the effective policy is the
 * intersection of this and the report-only one. Each directive here is one
 * the app cannot violate: it is never framed, uses no `<object>` or `<embed>`,
 * and writes no `<base>` tag. Do not add one without proving the app
 * satisfies it: `form-action 'self'` would break any auth flow that POSTs to
 * a third party.
 */
const CSP_ENFORCED = [
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
].join("; ");

/**
 * Applies to rendered documents, not to redirects. A loader that throws
 * `redirect()` produces its Response without going through this export, so a
 * bare 302 to `/sign-in` carries none of these headers. Check a rendered route.
 */
export const headers: Route.HeadersFunction = () => {
  return {
    "Content-Security-Policy-Report-Only": CSP_REPORT_ONLY,
    // See CSP_ENFORCED: the two headers intersect, so this one blocks the
    // three directives it names while the header above keeps observing the
    // rest.
    "Content-Security-Policy": CSP_ENFORCED,
    // Clickjacking, belt to `frame-ancestors`' braces. Every current browser
    // honours `frame-ancestors` and ignores this header when it sees one, but
    // the backend already sends `frameguard: deny` on API responses and the
    // app documents are served by a DIFFERENT process, so until this line the
    // authenticated app was the one framable surface we own. Access changes,
    // workspace deletion and sign-out all sit behind ordinary clicks.
    "X-Frame-Options": "DENY",
    // X-Content-Type-Options is cheap and complements CSP - prevents
    // MIME sniffing from turning a JSON response into executable script.
    "X-Content-Type-Options": "nosniff",
    // Referrer-Policy: strict-origin-when-cross-origin is the modern
    // default - sends full referer to same-origin, just origin to
    // HTTPS cross-origin, nothing to HTTP. Matches Chrome's own default
    // and avoids leaking page-level paths to integrations.
    "Referrer-Policy": "strict-origin-when-cross-origin",
  };
};

export const links: Route.LinksFunction = () => [
  // THE .ICO COMES FIRST AND THE SVG SECOND, and the order is load-bearing
  // twice over. Browsers pick the LAST icon they understand, so the sharp,
  // scalable `icon.svg` wins wherever it is supported and the .ico is the
  // fallback for the rest. And `useFavicon` reaches for the .ico by its type
  // attribute, not by position - see that hook before adding a third icon.
  { rel: "icon", type: "image/x-icon", href: "/favicon.ico", sizes: "any" },
  { rel: "icon", type: "image/svg+xml", href: "/icon.svg" },
  // No font <link>s: the faces are self-hosted and pulled in by `app.css`.
  { rel: "stylesheet", href: stylesheet },
  { rel: "stylesheet", href: sonnerStyles },
];

// HydrateFallback is shown while the client is loading JS modules and hydrating
// This prevents hydration mismatches from CSS/theme differences between server and client
export function HydrateFallback() {
  return <AppLoader />;
}

export function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="h-full hide-scrollbar" suppressHydrationWarning>
      <head suppressHydrationWarning>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <Meta />
        <Links />
        <script
          dangerouslySetInnerHTML={{
            __html: themeScript(),
          }}
        />
      </head>
      <body suppressHydrationWarning>
        <Suspense fallback={<AppLoader />}>
          <Providers>{children}</Providers>
        </Suspense>
        <ScrollRestoration />
        <Scripts />
        <ClientToaster />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  return <ErrorBoundaryState error={error} />;
}
