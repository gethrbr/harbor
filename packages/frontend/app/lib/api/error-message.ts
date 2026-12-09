/**
 * Turn an API failure into a sentence the user can act on, and keep the
 * underlying error in the console instead of discarding it.
 *
 * Two failures must not share one sentence:
 *   - the server answered and refused: it carries a message, so show it.
 *   - nothing answered (no `response`): "unexpected" is the wrong word for a
 *     connection that did not complete; the next move is to try again.
 */

/**
 * The subset of an axios rejection this module reads. Deliberately structural
 * rather than `AxiosError` - `onError` handlers receive `unknown`, and a thrown
 * `TypeError` from inside a `mutationFn` reaches here too.
 */
type ApiErrorShape = {
  response?: {
    status?: number;
    data?: { message?: unknown; error?: unknown; details?: unknown };
  };
  request?: unknown;
  code?: string;
  message?: string;
};

/**
 * What the backend's `validateSchema` answers for every body it refuses. The
 * reason is in `details.errors[]`, one entry per field.
 */
const VALIDATION_FAILED = "Validation failed";

/**
 * The first reason in a `validateSchema` refusal, or `null`.
 *
 * Security: a workspace name such as "Cal.com" is refused with a sentence that
 * says why and what to write instead, and it sat in `details` while the toast
 * said "Validation failed". Onboarding, the add-workspace dialog and the
 * General tab all showed that, with nothing to act on.
 */
function firstValidationReason(details: unknown): string | null {
  if (typeof details !== "object" || details === null) return null;
  const errors = (details as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return null;
  for (const entry of errors) {
    const reason = (entry as { message?: unknown } | null)?.message;
    if (typeof reason === "string" && reason.trim().length > 0) return reason;
  }
  return null;
}

export const UNREACHABLE_MESSAGE =
  "Could not reach the server. Check your connection and try again.";

export const UNEXPECTED_MESSAGE =
  "Something went wrong. Try again, and if it keeps failing, restart Harbor: harbor local";

/**
 * A route the app knows answered the server's catch-all 404: the server was
 * started from an older Harbor than this app. Its own words ("Not Found -
 * /v1/knowledge/items/relocate") name a URL, not the cause or the fix.
 */
export const SERVER_OLDER_MESSAGE =
  "Your Harbor server is older than this app. Restart it to get this action: harbor local";

/** The backend's catch-all for a path it has no route for (`error-handler.ts`). */
const NO_ROUTE = /^Not Found - \//;

/**
 * What a body-less refusal means, for the statuses where the user has a move
 * of their own. "The server rejected the request (403)." is true and says
 * nothing a person can act on; these say what to do next. The server's own
 * message, when it sends one, still wins over all of them.
 */
export const STATUS_MESSAGES: Readonly<Record<number, string>> = {
  401: "Your session has ended. Sign in again and retry.",
  403: "You don't have permission to do that.",
  404: "It was not found; it may have been removed.",
  409: "It changed while you were editing; reload and try again.",
  413: "That file is too large.",
  429: "Too many requests; wait a moment and try again.",
};

/**
 * Describe `error` for a toast body.
 *
 * `context` is only used for the console line - pass the operation that failed
 * ("create workspace") so a report from a user can be matched to a
 * request without asking them to reproduce it.
 */
export function describeApiError(error: unknown, context: string): string {
  // The error is logged whatever it turns out to be: every branch below is a
  // guess, and the log keeps the value it guessed about.
  console.error(`[api] ${context} failed:`, error);

  if (typeof error !== "object" || error === null) return UNEXPECTED_MESSAGE;

  const err = error as ApiErrorShape;

  // The generic validation refusal names its reason one level down.
  const data = err.response?.data;
  if (
    err.response?.status === 404 &&
    typeof data?.message === "string" &&
    NO_ROUTE.test(data.message)
  ) {
    return SERVER_OLDER_MESSAGE;
  }
  if (data?.message === VALIDATION_FAILED) {
    const reason = firstValidationReason(data.details);
    if (reason) return reason;
  }

  // `message` is the error handler's field; some routes answer `{ error }`
  // instead, and `extractErrorMessage` read both, so this does too. A route
  // that answers `{ success: false, error: { message } }` (the reviewer
  // key routes) carries its sentence one level down.
  const nested = err.response?.data?.error;
  for (const serverMessage of [
    err.response?.data?.message,
    nested,
    typeof nested === "object" && nested !== null
      ? (nested as { message?: unknown }).message
      : undefined,
  ]) {
    if (typeof serverMessage === "string" && serverMessage.trim().length > 0) {
      return serverMessage;
    }
  }

  // A response arrived and said nothing useful. Naming the status is still more
  // than "unexpected" - it tells the user (and us) that the server was reached
  // and chose this, which rules out the whole transport half of the search.
  // The statuses with a next move the user can take get that move in a
  // sentence; the rest keep the number.
  if (err.response) {
    const status = err.response.status;
    if (!status) return UNEXPECTED_MESSAGE;
    return (
      STATUS_MESSAGES[status] ??
      `Harbor could not do that (${status}). Try again, and if it keeps failing, restart Harbor: harbor local`
    );
  }

  // No response. `request` present means it went out and nothing came back;
  // axios also sets `code` (ERR_NETWORK, ECONNABORTED, ETIMEDOUT) on these.
  // Either way the server never spoke, so do not call it unexpected.
  if (
    err.request ||
    err.code === "ERR_NETWORK" ||
    err.code === "ECONNABORTED"
  ) {
    return UNREACHABLE_MESSAGE;
  }

  return UNEXPECTED_MESSAGE;
}
