import { toast } from "sonner";

import { plainIpcText } from "@/lib/desktop-ipc";

import { describeApiError } from "./error-message";

/**
 * How long an error toast stays: twice a success's 4 s (`root.tsx`). An error
 * is read and then acted on, and at 4 s it was gone before the second half.
 */
export const ERROR_TOAST_MS = 8000;

/**
 * Say that something did not work, without a request behind it (a refused
 * file, a check that failed on this side).
 */
export function toastError(title: string, description?: string): void {
  // Never Electron's raw IPC line: a call the app cannot answer says to restart it.
  toast.error(title, {
    description:
      description === undefined ? undefined : plainIpcText(description),
    duration: ERROR_TOAST_MS,
  });
}

/**
 * Say that a request failed. The title is in the product's words and names
 * what did not happen ("Couldn't save the rule", never "Failed to create
 * convention"); the line under it is what the server said, or that it could
 * not be reached (`describeApiError`, which also logs the error under
 * `context` so a report can be matched to a request).
 */
export function toastApiError(
  title: string,
  error: unknown,
  context: string,
): void {
  toastError(title, describeApiError(error, context));
}
