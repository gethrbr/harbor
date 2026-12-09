import { lazy, Suspense, useEffect, useRef } from "react";

import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Outlet } from "react-router";

import { AccountDialog } from "@/components/account/account-dialog";
import { SearchPalette } from "@/components/km/search-palette";
import { AppHeaderBar } from "@/components/navigation/app-header-bar";
import { AppSidebar } from "@/components/navigation/app-sidebar";
import { HeaderSlotProvider } from "@/components/navigation/header-slots";
import { SkipLink } from "@/components/navigation/skip-link";
import { Button } from "@/components/ui/button";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { useDynamicFavicon } from "@/hooks/use-dynamic-favicon";
import { useFocusOnNavigate } from "@/hooks/use-focus-on-navigate";
import { useGlobalShortcuts } from "@/hooks/use-global-shortcuts";
import { useLiveActiveWorkspace } from "@/hooks/use-live-active-workspace";
import { useScrollResetOnNavigate } from "@/hooks/use-scroll-reset-on-navigate";
import { getUser } from "@/lib/api/user";
import { getWorkspaces } from "@/lib/api/workspaces";
import { LocalSessionGate } from "@/lib/local-edition/local-session-gate";
import { LocalSignInPage } from "@/lib/local-edition/local-sign-in-page";
import { MAIN_CONTENT_ID } from "@/lib/page-focus";
import type { User, Workspace } from "@/lib/types/interfaces";
import { queryClient } from "@/lib/utils";
import { useCommandStore } from "@/stores/command";
import { useUserStore } from "@/stores/user";
import { useWorkspaceStore } from "@/stores/workspaces";

import { processLoaderData } from "./layout-data";

/**
 * Global overlays are lazy AND gated on their own open-flag below.
 *
 * lazy() alone is not enough: a lazily-imported component that is still
 * rendered unconditionally resolves immediately, so its chunk downloads on
 * every route anyway. These were mounted on every page of the app and
 * accounted for the bulk of the shell's ~300 preloaded chunks, and a document
 * page has no use for any of them.
 */
const KeyboardShortcutsModal = lazy(() =>
  import("@/components/keyboard-shortcuts-modal").then((m) => ({
    default: m.KeyboardShortcutsModal,
  })),
);

/**
 * The shell waits for the local session, and a signed-out person (or an
 * expired one, on a 401) sees how to open Harbor instead.
 */
const SessionGate = LocalSessionGate;
const SignInRedirect = LocalSignInPage;

interface RouteTypes {
  ComponentProps: {
    loaderData: {
      workspaces: Workspace[];
      user: User;
      activeWorkspace: Workspace;
    };
  };
}

export async function clientLoader() {
  // SWR pattern: Return cached data immediately, revalidate in background if stale
  const userCache = queryClient.getQueryData<User>(["user"]);
  const workspacesCache = queryClient.getQueryData<Workspace[]>(["workspaces"]);

  // If we have cached data, use it immediately and revalidate in background
  if (userCache && workspacesCache) {
    // Trigger background revalidation (non-blocking)
    Promise.all([
      queryClient.prefetchQuery({
        queryKey: ["user"],
        queryFn: getUser,
        staleTime: 1000 * 60 * 10, // 10 minutes
      }),
      queryClient.prefetchQuery({
        queryKey: ["workspaces"],
        queryFn: getWorkspaces,
        staleTime: 1000 * 60 * 5, // 5 minutes
      }),
    ]).catch(console.error);

    // Return cached data immediately
    return processLoaderData(userCache, workspacesCache);
  }

  // No cache - fetch data (blocking, but only on first load)
  const [user, workspaces] = await Promise.all([
    queryClient.fetchQuery({
      queryKey: ["user"],
      queryFn: getUser,
      staleTime: 1000 * 60 * 10, // 10 minutes
    }),
    queryClient.fetchQuery({
      queryKey: ["workspaces"],
      queryFn: getWorkspaces,
      staleTime: 1000 * 60 * 5, // 5 minutes
    }),
  ]);

  return processLoaderData(user, workspaces);
}

export default function AppLayout({
  loaderData,
}: RouteTypes["ComponentProps"]) {
  const { user, workspaces, activeWorkspace } = loaderData;

  const { user: userState, setUser } = useUserStore((state) => state);
  const { setActiveWorkspace, setWorkspaces } = useWorkspaceStore(
    (state) => state,
  );

  // Open-flags for the lazy global overlays below. Selected individually rather
  // than destructured off the whole store so the shell doesn't re-render on
  // every unrelated store change.
  const shortcutsOpen = useCommandStore((state) => state.shortcutsOpen);

  // Every page scrolls inside the shell's own box, so the shell is what has to
  // put it back at the top on a route change, and where it was on Back.
  const scrollRef = useScrollResetOnNavigate();
  // ...and focus to the new page's `<h1>`, so a keyboard user lands on the
  // page instead of back in the sidebar.
  useFocusOnNavigate();

  // Use dynamic favicon hook
  useDynamicFavicon();

  // Global keyboard shortcuts
  useGlobalShortcuts();

  // The shell boots from the cache; the live workspace list decides which
  // workspace it shows.
  useLiveActiveWorkspace();

  // Use a ref to prevent double initialization
  const initialized = useRef(false);

  useEffect(() => {
    if (!initialized.current) {
      setUser(user);
      setActiveWorkspace(activeWorkspace);
      setWorkspaces(workspaces);
      initialized.current = true;
    }
  }, [
    setUser,
    setActiveWorkspace,
    setWorkspaces,
    user,
    workspaces,
    activeWorkspace,
  ]);

  return (
    <SessionGate>
      {/* First in the DOM, so it is the first thing Tab reaches. */}
      <SkipLink />
      {/* The stage and the window are the landing page's app mock
          (AppShot, 2026-12-07): one white bloom on the paper, and the page in a
          16px window with a rule-2 edge. */}
      <SidebarProvider className="km-stage">
        <AppSidebar user={userState || user} workspaces={workspaces} />
        {/* The card is a fixed frame; only its contents scroll. No
            `h-svh`/`max-h-svh` here: `SidebarInset` sizes itself with `flex-1`
            inside a `h-svh` row, so pinning it to the viewport would put its
            `m-2` gutter outside the window. No `!border-0` either: under
            `variant="inset"` the border is the card's edge. */}
        {/* The page's one `<main>`: the skip link's target and the focus
            fallback after a navigation. */}
        <SidebarInset
          id={MAIN_CONTENT_ID}
          className="km-window overflow-hidden bg-background md:peer-data-[variant=inset]:rounded-[16px] md:peer-data-[variant=inset]:border-[hsl(var(--edge))]"
        >
          <>
            <div
              // The same curve and duration as the sidebar's own width
              // (`ui/sidebar.tsx`): two panels resizing on different easings
              // against one shared edge is visible. Under reduced motion it
              // snaps, as the sidebar's width does.
              className="flex flex-1 flex-col min-h-0 transition-[width] duration-base ease-apple motion-reduce:transition-none"
              style={{ width: "100%" }}
            >
              {/* The toolbar is inside the scroll box: `sticky top-0` only
                  works from in here (see `app-header-bar.tsx`). It sits inside
                  the width-transitioning div, not above it, because the agent
                  panel is fixed to the right edge and a full-width row would
                  slide its own agent button underneath the panel. */}
              {/* Wraps the bar and the outlet: a page portals into a target the
                  bar publishes, so both sit under one provider. */}
              <HeaderSlotProvider>
                {/* `scrollRef`: this box is the app's one scroll port and it
                    belongs to the layout, so it outlives every page rendered
                    into it. It is reset on navigation so a new page does not
                    inherit the old offset. */}
                {/* `scroll-padding`, so Tab never parks a control under the
                    sticky chrome: the toolbar above, and a docked bulk bar
                    below when one is on screen (`data-bulk-bar`). Extra pinned
                    layers are in `app.css` (`--chrome-h`). */}
                <div
                  ref={scrollRef}
                  className="flex flex-1 flex-col min-h-0 overflow-auto scroll-pt-[calc(var(--app-header-h)+0.5rem)] has-[[data-bulk-bar]]:scroll-pb-36"
                >
                  <AppHeaderBar />
                  <Suspense
                    fallback={
                      <div className="flex flex-1 items-center justify-center">
                        <Loader2 className="w-4 h-4 animate-spin" />
                      </div>
                    }
                  >
                    <Outlet
                      context={{
                        user,
                        workspaces,
                        activeWorkspace,
                      }}
                    />
                  </Suspense>
                </div>
              </HeaderSlotProvider>
            </div>
          </>
        </SidebarInset>
      </SidebarProvider>
      {/*
        Each overlay is gated on its own open-flag before the lazy component is
        rendered; rendering one unconditionally would download it on every
        route. Fallbacks are null: there is nothing to show until they open.
      */}
      <Suspense fallback={null}>
        {shortcutsOpen && <KeyboardShortcutsModal />}
      </Suspense>
      {/* The account dialog, opened by `?account=` on any page. Always
          mounted, since the URL opens it; its sections are the lazy part. */}
      <AccountDialog />
      {/* ⌘K and the rail's Search row, on every page. */}
      <SearchPalette />
    </SessionGate>
  );
}

export const ErrorBoundary = ({ error }: { error: Error }) => {
  const { t } = useTranslation();
  console.error(error);

  // Handle 401 errors by redirecting to sign in
  if (error.message.includes("401")) {
    return <SignInRedirect />;
  }

  const handleReload = () => {
    window.location.reload();
  };

  const handleGoHome = () => {
    window.location.href = "/";
  };

  return (
    <div className="min-h-screen bg-background flex items-center justify-center px-4">
      <div className="max-w-md w-full text-center">
        {/* Icon */}
        <div className="mb-8">
          <div className="w-16 h-16 mx-auto bg-destructive/10 rounded-full flex items-center justify-center">
            <svg
              className="w-8 h-8 text-destructive"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="1.5"
                d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L3.732 16.5c-.77.833.192 2.5 1.732 2.5z"
              />
            </svg>
          </div>
        </div>

        {/* Content */}
        <div className="space-y-4">
          <h1 className="text-2xl font-semibold text-foreground tracking-tight">
            {t("errorBoundary.somethingWentWrong")}
          </h1>
          <p className="text-muted-foreground text-base leading-relaxed">
            {t("errorBoundary.unexpectedError")}
          </p>
        </div>

        {/* Actions */}
        <div className="mt-8 flex flex-col sm:flex-row gap-3 justify-center">
          {/* As `ErrorBoundaryState`: retrying is the way out, home the fallback. */}
          <Button onClick={handleGoHome} variant="secondary">
            {t("errorBoundary.goHome")}
          </Button>
          <Button onClick={handleReload} variant="default">
            {t("errorBoundary.tryAgain")}
          </Button>
        </div>

        {/* Development Error Details */}
        {import.meta.env.DEV && (
          <details className="mt-8 text-left">
            <summary className="cursor-pointer text-sm text-muted-foreground hover:text-foreground transition-colors mb-3">
              {t("errorBoundary.showTechnicalDetails")}
            </summary>
            <div className="bg-muted/50 rounded-lg p-4 overflow-hidden">
              <pre className="text-xs text-muted-foreground overflow-x-auto whitespace-pre-wrap break-words">
                <code>{error.message}</code>
                {error.stack && (
                  <>
                    <br />
                    <br />
                    <code>{error.stack}</code>
                  </>
                )}
              </pre>
            </div>
          </details>
        )}
      </div>
    </div>
  );
};
