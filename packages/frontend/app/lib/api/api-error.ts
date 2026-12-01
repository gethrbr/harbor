import type { AxiosError } from "axios";

/**
 * The API errors every edition shares: the text of a failed request, and the
 * error a helper throws once a refusal was shown.
 * Kept apart from `./refusal`, which reads the web plug: the plug's refusal
 * helpers import this file, and a path from it to the plug would import the
 * plug's pages back into the modules they use.
 */

/**
 * Thrown (or passed to an `onError` callback) by the stream helpers once the
 * plug has shown a refusal (`onApiRefusal`), so a call site does not
 * toast the raw status on top of it.
 */
export class RefusalHandledError extends Error {
  constructor(message = "Refused by the server") {
    super(message);
    this.name = "RefusalHandledError";
  }
}

interface ApiErrorData {
  message?: string;
  error?: string;
}

function isAxiosErrorWithResponse(
  error: unknown,
): error is AxiosError<ApiErrorData> {
  return (
    typeof error === "object" &&
    error !== null &&
    "isAxiosError" in error &&
    (error as AxiosError).isAxiosError === true &&
    (error as AxiosError).response !== undefined
  );
}

/**
 * Safely extract an error message from an Axios (or unknown) error.
 *
 * The backend sends the human-readable text in `response.data.message`.
 * Many existing hooks incorrectly read `response.data.error` - this
 * centralised helper fixes that.
 */
export function extractErrorMessage(error: unknown, fallback: string): string {
  if (!isAxiosErrorWithResponse(error)) return fallback;
  const data = error.response?.data;
  return data?.message ?? data?.error ?? fallback;
}
