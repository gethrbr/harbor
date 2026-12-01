import { type ReactNode } from "react";

import { createAsyncStoragePersister } from "@tanstack/query-async-storage-persister";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
// import { ReactQueryDevtools } from "@tanstack/react-query-devtools";
import { PersistQueryClientProvider } from "@tanstack/react-query-persist-client";
import { get, set, del } from "idb-keyval";

// V2-1F warm-boot: bump this string whenever the persisted query shape
// changes in a backwards-incompatible way (e.g. new required field on Issue,
// query-key rename). All cached entries are dropped on the client when the
// buster changes - equivalent to a one-time cache flush per user.
const CACHE_BUSTER = "v1";

// Allowlist of root query keys worth persisting. We deliberately keep this
// small: only metadata that gates the initial render. Everything else stays
// in-memory and re-fetches on mount - keeping IndexedDB writes cheap.
const PERSIST_ROOT_KEYS = new Set(["user", "workspaces"]);

const PERSISTED_CACHE_KEY = "harbor-react-query-cache";

// Export the singleton QueryClient so loaders and components use the same instance
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Global defaults - individual queries can override
      staleTime: 1000 * 60 * 5, // 5 minutes default
      // Don't retry on 4xx errors (client errors that won't be fixed by retrying)
      retry: (failureCount, error) => {
        // Check if it's an axios error with a 4xx status
        const axiosError = error as { response?: { status?: number } };
        const status = axiosError?.response?.status;
        if (status && status >= 400 && status < 500) {
          return false; // Don't retry client errors (401, 403, 404, etc.)
        }
        // For other errors, retry up to 3 times (default behavior)
        return failureCount < 3;
      },
    },
  },
});

// IndexedDB-backed persister. Constructed lazily and only in the browser -
// `entry.server.tsx` renders without a persister and `PersistQueryClientProvider`
// falls back to a plain `QueryClientProvider` on the server pass.
const persister =
  typeof window !== "undefined"
    ? createAsyncStoragePersister({
        storage: {
          getItem: (key: string) => get<string>(key).then((v) => v ?? null),
          setItem: (key: string, value: string) => set(key, value),
          removeItem: (key: string) => del(key),
        },
        key: PERSISTED_CACHE_KEY,
        // Coalesce writes so a burst of mutations doesn't thrash IndexedDB.
        throttleTime: 1000,
      })
    : null;

/**
 * Forget the account this cache was filled for: every query in memory, and the
 * IndexedDB copy a reload would otherwise restore.
 *
 * The cache names nobody. It is not keyed by user and nothing clears it on
 * sign-out, so without this the next account signed in on the same browser
 * boots into the previous one (see `routes/app/layout-data.ts`).
 */
export async function forgetCachedAccount(): Promise<void> {
  queryClient.clear();
  await forgetPersistedCache();
}

/**
 * Drop the IndexedDB copy of the cache, so the next load fetches fresh data
 * instead of restoring another workspace's. The memory cache is left alone.
 */
export async function forgetPersistedCache(): Promise<void> {
  try {
    await del(PERSISTED_CACHE_KEY);
  } catch {
    // No IndexedDB (a private window, a test DOM), so nothing was persisted to
    // forget. `idb-keyval` throws that synchronously, which a `.catch` on the
    // returned promise never saw, and sign-out died with it.
  }
}

/**
 * Sign out through the identity provider after forgetting the cached account. Every sign-out
 * goes through here (`sign-out-forgets-account.test.ts` holds the app to it).
 *
 * Security: the persisted cache holds the person's
 * profile (email, name, Spaces, preferences) and their workspace
 * list. Signing out with the identity provider alone left that copy in IndexedDB, readable by
 * whoever used the browser next.
 */
export async function signOutForgettingAccount(
  signOut: (options: { redirectUrl: string }) => Promise<unknown>,
  redirectUrl: string,
): Promise<void> {
  await forgetCachedAccount();
  await signOut({ redirectUrl });
}

function TanstackProvider({ children }: { children: ReactNode }) {
  // SSR pass: skip persistence entirely. The client will re-hydrate from
  // IndexedDB on mount via `PersistQueryClientProvider`.
  if (!persister) {
    return (
      <QueryClientProvider client={queryClient}>
        {children}
        {/* <ReactQueryDevtools initialIsOpen={false} /> */}
      </QueryClientProvider>
    );
  }

  return (
    <PersistQueryClientProvider
      client={queryClient}
      persistOptions={{
        persister,
        maxAge: 24 * 60 * 60 * 1000, // 24h - anything older is discarded
        buster: CACHE_BUSTER,
        dehydrateOptions: {
          shouldDehydrateQuery: (query) => {
            const root = query.queryKey[0];
            return (
              typeof root === "string" &&
              PERSIST_ROOT_KEYS.has(root) &&
              query.state.status === "success"
            );
          },
        },
      }}
    >
      {children}
      {/* <ReactQueryDevtools initialIsOpen={false} /> */}
    </PersistQueryClientProvider>
  );
}

export { TanstackProvider };
