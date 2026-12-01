const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000/v1";

import axios from "axios";

import { takeLocalSessionKey } from "../local-edition/session-key";

/**
 * The local edition's browser session cookie counts only with these headers
 * (backend `lib/auth/local-session.ts`). A page on
 * another origin cannot add a custom header to a request without a CORS
 * preflight, which the local app refuses, so the cookie alone is not enough.
 * The session key is the one this origin keeps (`session-key.ts`).
 */
function localClientHeaders(): Record<string, string> {
  const key = takeLocalSessionKey();
  return key
    ? { "x-harbor-client": "web", "x-harbor-session-key": key }
    : { "x-harbor-client": "web" };
}

export const LOCAL_CLIENT_HEADERS: Readonly<Record<string, string>> =
  localClientHeaders();

/**
 * Nothing may hang forever.
 *
 * Without a timeout a stalled request never settles, so a spinner bound to
 * `isPending` never ends. 30 s is well past every ordinary request.
 *
 * This is a ceiling on the whole request, streaming bodies included, so calls
 * that stay open must opt out (pass `timeout: 0` and cancel with an
 * `AbortSignal`). Long unary calls raise it to
 * `LONG_REQUEST_MS` instead.
 */
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * The ceiling for a request that is *expected* to take a while - an LLM answer,
 * a multipart upload, a document extraction. Still finite: the point is that a
 * dead socket eventually reports, not that slow work is forbidden.
 */
export const LONG_REQUEST_MS = 180_000;

const api = axios.create({
  baseURL: API_URL,
  withCredentials: true, // Important for cookies and CSRF tokens
  timeout: DEFAULT_TIMEOUT_MS,
  headers: { ...LOCAL_CLIENT_HEADERS },
});

// CSRF token management
let csrfToken: string | null = null;
let csrfTokenPromise: Promise<string> | null = null;

/**
 * Fetch CSRF token from the backend
 */
const fetchCsrfToken = async (): Promise<string> => {
  // If we're already fetching, return the existing promise
  if (csrfTokenPromise) {
    return csrfTokenPromise;
  }

  csrfTokenPromise = (async () => {
    try {
      const response = await axios.get(`${API_URL}/csrf-token`, {
        withCredentials: true,
        headers: { ...LOCAL_CLIENT_HEADERS },
      });
      const token = response.data.csrfToken;
      csrfToken = token;
      return token;
    } catch (error) {
      console.error("Failed to fetch CSRF token:", error);
      throw error;
    } finally {
      csrfTokenPromise = null;
    }
  })();

  return csrfTokenPromise;
};

/**
 * Initialize CSRF token - call this when the app starts
 */
export const initializeCsrf = async (): Promise<void> => {
  try {
    await fetchCsrfToken();
  } catch {
    // Silently fail - CSRF token will be fetched on first request if needed
  }
};

/**
 * Get current CSRF token, fetching if necessary
 */
export const getCsrfToken = async (): Promise<string | null> => {
  if (!csrfToken) {
    try {
      return await fetchCsrfToken();
    } catch {
      return null;
    }
  }
  return csrfToken;
};

/**
 * Clear CSRF token (used when token becomes invalid)
 */
const clearCsrfToken = (): void => {
  csrfToken = null;
};

/**
 * The CSRF token if we already hold one, without ever fetching.
 *
 * Exists only for `sendKeepalive` below, and the "never fetches" part is the
 * whole point: its caller runs inside `pagehide`, where an `await` may never
 * resume. `initializeCsrf` populates this at app start, so by the time anyone
 * can click a button there is a token here.
 */
export const peekCsrfToken = (): string | null => csrfToken;

/**
 * Fire a write that must survive the page being torn down.
 *
 * Not the `api` instance: it needs `keepalive: true` (XHR has no equivalent)
 * and synchronous dispatch (the interceptor awaits a session token, and an
 * unloading page does not wait for a promise).
 *
 * No `Authorization` header: the session cookie plus the CSRF token
 * authenticate the request.
 *
 * Never throws: a caller inside `pagehide` has nowhere to report to.
 */
export function sendKeepalive(
  method: "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): void {
  if (typeof fetch === "undefined") return;

  const headers: Record<string, string> = { ...LOCAL_CLIENT_HEADERS };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const token = peekCsrfToken();
  if (token) headers["X-CSRF-Token"] = token;

  try {
    void fetch(`${API_URL}${path}`, {
      method,
      keepalive: true,
      credentials: "include",
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }).catch(() => {
      // The page is going away; there is no surface left to report to and no
      // retry that could outlive it.
    });
  } catch {
    // `fetch` itself refusing (a keepalive body over the 64KB cap, say) must not
    // take the rest of the flush down with it.
  }
}

// Add authentication and CSRF token to all requests
api.interceptors.request.use(async (config) => {
  // Add CSRF token for non-GET requests
  if (config.method && config.method.toLowerCase() !== "get") {
    try {
      const token = await getCsrfToken();
      if (token) {
        config.headers["X-CSRF-Token"] = token;
      }
    } catch (error) {
      console.warn("Failed to get CSRF token:", error);
    }
  }

  return config;
});

// Add response interceptor to handle auth and CSRF errors
api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const originalRequest = error.config;

    // Handle authentication errors
    if (error.response?.status === 401) {
      console.error("Authentication failed:", error.response.data);
      console.error("Request URL:", error.config?.url);
      console.error("Request headers:", {
        ...error.config?.headers,
        Authorization: "[REDACTED]",
        "X-CSRF-Token": "[REDACTED]",
      });
    }

    // Handle CSRF token errors (both old csurf and new csrf-csrf library)
    if (
      error.response?.status === 403 &&
      !originalRequest._csrfRetry &&
      (error.response?.data?.code === "EBADCSRFTOKEN" ||
        error.response?.data?.message?.toLowerCase().includes("csrf") ||
        error.response?.data?.stack?.toLowerCase().includes("csrf"))
    ) {
      // Mark this request as retried to prevent infinite loops
      originalRequest._csrfRetry = true;

      // Clear the invalid CSRF token
      clearCsrfToken();

      // Fetch a new CSRF token
      try {
        const newToken = await fetchCsrfToken();
        if (newToken && originalRequest.headers) {
          originalRequest.headers["X-CSRF-Token"] = newToken;
          // Retry the request with the new token
          return api(originalRequest);
        }
      } catch (csrfError) {
        console.error("Failed to refresh CSRF token:", csrfError);
        return Promise.reject(error);
      }
    }

    return Promise.reject(error);
  },
);

export default api;
