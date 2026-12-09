/**
 * The local edition's two session calls. The browser's
 * credential is an HttpOnly cookie the page cannot read, so asking the backend
 * is the only way to know whether it is signed in.
 */
import { isAxiosError } from "axios";

import { thisComputer } from "@/lib/platform-words";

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

/**
 * Harbor's server did not answer, or answered with an error of its own (the
 * dev proxy says 502 while it is down). That is not the same as signed out.
 */
export class LocalServerUnreachableError extends Error {
  constructor(cause: unknown) {
    super(`Harbor's server on ${thisComputer()} did not answer`, { cause });
    this.name = "LocalServerUnreachableError";
  }
}

/**
 * The signed-in user, or `null` when the server says there is none (a 401
 * or 403, or an answer that is not a user). Throws
 * `LocalServerUnreachableError` when the server could not be asked.
 */
export async function getLocalSessionUser(): Promise<LocalSessionUser | null> {
  try {
    const response = await api.get<unknown>("/users/me");
    return isSessionUser(response.data) ? response.data : null;
  } catch (error) {
    const status = isAxiosError(error) ? error.response?.status : undefined;
    if (status === 401 || status === 403) return null;
    throw new LocalServerUnreachableError(error);
  }
}

/** The backend clears the cookie; the page cannot. */
export async function postLocalSignOut(): Promise<void> {
  await api.post("/auth/local-sign-out", {});
}
