/**
 * The local edition's two session calls. The browser's
 * credential is an HttpOnly cookie the page cannot read, so asking the backend
 * is the only way to know whether it is signed in.
 */
import api from "./axios";

export interface LocalSessionUser {
  id: string;
  email: string;
  name?: string | null;
  avatar?: string | null;
  createdAt?: string | null;
}

function isSessionUser(value: unknown): value is LocalSessionUser {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "string" && typeof record.email === "string";
}

/** The signed-in user, or `null` for any answer that is not one. */
export async function getLocalSessionUser(): Promise<LocalSessionUser | null> {
  try {
    const response = await api.get<unknown>("/users/me");
    return isSessionUser(response.data) ? response.data : null;
  } catch {
    return null;
  }
}

/** The backend clears the cookie; the page cannot. */
export async function postLocalSignOut(): Promise<void> {
  await api.post("/auth/local-sign-out", {});
}
