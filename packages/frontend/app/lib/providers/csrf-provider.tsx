import { useEffect } from "react";

import { initializeCsrf } from "../api/axios";

/**
 * CSRF Provider - Initializes CSRF token on app load
 * This component fetches and stores the CSRF token from the backend
 * which is then automatically included in all non-GET requests
 *
 * It renders its children unconditionally so app rendering is never blocked
 * while the token loads.
 */
export function CsrfProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    initializeCsrf().catch((err) => {
      // Don't block the app if CSRF initialization fails.
      // The interceptor fetches the token on the first request that needs it.
      console.error("Failed to initialize CSRF token:", err);
    });
  }, []);

  return <>{children}</>;
}
