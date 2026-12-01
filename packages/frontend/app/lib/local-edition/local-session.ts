/**
 * The local edition's browser session, as the backend sees it.
 *
 * The browser holds an HttpOnly
 * `harbor_local_session` cookie, set by the one-time link `harbor open` opens.
 * The page cannot read it, so "signed in" means one thing here: the backend
 * answered `GET /v1/users/me` with a user. A 401, a network error and a bad
 * body all read as signed out.
 */
import {
  getLocalSessionUser,
  postLocalSignOut,
  type LocalSessionUser,
} from "@/lib/api/local-auth";

export type { LocalSessionUser };

export type LocalSession =
  | { status: "loading" }
  | { status: "signed-in"; user: LocalSessionUser }
  | { status: "signed-out" };

type Listener = (session: LocalSession) => void;

let current: LocalSession = { status: "loading" };
let pending: Promise<LocalSession> | null = null;
const listeners = new Set<Listener>();

function publish(next: LocalSession): void {
  current = next;
  for (const listener of listeners) listener(next);
}

/** Asks the backend once; later callers share the answer. */
export function loadLocalSession(
  fetchUser: () => Promise<LocalSessionUser | null> = getLocalSessionUser,
): Promise<LocalSession> {
  if (pending) return pending;
  pending = fetchUser()
    .catch(() => null)
    .then((user): LocalSession => {
      const session: LocalSession = user
        ? { status: "signed-in", user }
        : { status: "signed-out" };
      publish(session);
      return session;
    });
  return pending;
}

export function currentLocalSession(): LocalSession {
  return current;
}

export function subscribeLocalSession(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Ends the browser session: the backend clears the HttpOnly cookie. */
export async function signOutLocalSession(
  clearCookie: () => Promise<void> = postLocalSignOut,
): Promise<void> {
  await clearCookie();
  const session: LocalSession = { status: "signed-out" };
  pending = Promise.resolve(session);
  publish(session);
}

/** For tests: forget the cached answer. */
export function resetLocalSession(): void {
  pending = null;
  current = { status: "loading" };
  listeners.clear();
}
