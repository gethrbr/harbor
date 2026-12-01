import { useEffect, useSyncExternalStore, type ReactNode } from "react";

import {
  currentLocalSession,
  loadLocalSession,
  subscribeLocalSession,
  type LocalSession,
} from "./local-session";
import { LocalSignInPage } from "./local-sign-in-page";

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
  return session;
}

/**
 * The local edition's session gate around the app shell, where the edition
 * plug puts the identity provider's. The shell renders only for a
 * signed-in person; a signed-out one sees how to open Harbor from the
 * terminal, and nothing draws while the backend has not answered yet.
 */
export function LocalSessionGate({
  children,
}: {
  children: ReactNode;
}): React.ReactElement | null {
  const session = useLocalSession();
  if (session.status === "signed-in") return <>{children}</>;
  if (session.status === "signed-out") return <LocalSignInPage />;
  return null;
}
