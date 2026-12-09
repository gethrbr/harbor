import { useEffect, useSyncExternalStore, type ReactNode } from "react";

import {
  currentLocalSession,
  loadLocalSession,
  subscribeLocalSession,
  type LocalSession,
} from "./local-session";
import { LocalSignInPage } from "./local-sign-in-page";
import { LocalUnreachablePage } from "./local-unreachable-page";

/** How often an unreachable server is asked again. */
export const UNREACHABLE_RETRY_MS = 3000;

/** The browser's local session, loaded from the backend on first use. */
export function useLocalSession(): LocalSession {
  const session = useSyncExternalStore(
    subscribeLocalSession,
    currentLocalSession,
    currentLocalSession,
  );
  useEffect(() => {
    void loadLocalSession();
  }, []);
  // A server that stopped or is restarting: keep asking until it answers.
  useEffect(() => {
    if (session.status !== "unreachable") return;
    const timer = setInterval(() => {
      void loadLocalSession();
    }, UNREACHABLE_RETRY_MS);
    return () => clearInterval(timer);
  }, [session.status]);
  return session;
}

/**
 * The local edition's session gate around the app shell, where the edition
 * plug puts the identity provider's. The shell renders only for a
 * signed-in person; a signed-out one sees how to open Harbor from the
 * terminal, and nothing draws while the backend has not answered yet. A
 * backend that does not answer is not a sign-out: that page says so and the
 * shell comes back when it does.
 */
export function LocalSessionGate({
  children,
}: {
  children: ReactNode;
}): React.ReactElement | null {
  const session = useLocalSession();
  if (session.status === "signed-in") return <>{children}</>;
  if (session.status === "signed-out") return <LocalSignInPage />;
  if (session.status === "unreachable") {
    return <LocalUnreachablePage onRetry={() => void loadLocalSession()} />;
  }
  return null;
}
