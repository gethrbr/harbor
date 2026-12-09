import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

import {
  describeApiError,
  STATUS_MESSAGES,
  SERVER_OLDER_MESSAGE,
  UNEXPECTED_MESSAGE,
  UNREACHABLE_MESSAGE,
} from "./error-message";

describe("describeApiError", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prefers the server's own message", () => {
    const error = {
      response: {
        status: 403,
        data: { message: "Invalid or expired CSRF token. Please refresh." },
      },
    };

    expect(describeApiError(error, "create workspace")).toBe(
      "Invalid or expired CSRF token. Please refresh.",
    );
  });

  it("names a transport failure rather than calling it unexpected", () => {
    const noResponse = { request: {}, message: "Network Error" };

    expect(describeApiError(noResponse, "create workspace")).toBe(
      UNREACHABLE_MESSAGE,
    );
    expect(describeApiError(noResponse, "create workspace")).not.toBe(
      UNEXPECTED_MESSAGE,
    );
  });

  it("treats axios network codes as unreachable even with no request field", () => {
    expect(describeApiError({ code: "ERR_NETWORK" }, "x")).toBe(
      UNREACHABLE_MESSAGE,
    );
    expect(describeApiError({ code: "ECONNABORTED" }, "x")).toBe(
      UNREACHABLE_MESSAGE,
    );
  });

  // A response that arrived and said nothing useful is still a server decision,
  // so the message names the status and rules out the transport.
  it("names the status when the server answered without a message", () => {
    expect(describeApiError({ response: { status: 502 } }, "x")).toBe(
      "Harbor could not do that (502). Try again, and if it keeps failing, restart Harbor: harbor local",
    );
  });

  // A status the user can act on gets the move in words, not the number.
  it.each([
    [401, "Your session has ended. Sign in again and retry."],
    [403, "You don't have permission to do that."],
    [404, "It was not found; it may have been removed."],
    [409, "It changed while you were editing; reload and try again."],
    [413, "That file is too large."],
    [429, "Too many requests; wait a moment and try again."],
  ])("says what a body-less %i means", (status, sentence) => {
    expect(describeApiError({ response: { status } }, "x")).toBe(sentence);
    expect(STATUS_MESSAGES[status]).toBe(sentence);
  });

  it("reads a route's `{ error }` body when there is no message", () => {
    const error = {
      response: { status: 404, data: { error: "Space not found" } },
    };
    expect(describeApiError(error, "x")).toBe("Space not found");
  });

  it("reads a `{ success: false, error: { message } }` body as written", () => {
    const error = {
      response: {
        status: 400,
        data: {
          success: false,
          error: {
            message: "Review credit is not available on this workspace.",
          },
        },
      },
    };
    expect(describeApiError(error, "x")).toBe(
      "Review credit is not available on this workspace.",
    );
  });

  it("still puts the server's message ahead of the status sentence", () => {
    const error = {
      response: { status: 409, data: { message: "That name is taken." } },
    };
    expect(describeApiError(error, "x")).toBe("That name is taken.");
  });

  // Security: the backend's schema refusal says "Validation failed" and puts the
  // reason in `details.errors[]`. Onboarding, the add-workspace dialog and the
  // General tab showed only the first half.
  it("shows the reason behind a generic validation refusal", () => {
    const reason =
      "Workspace names cannot contain a web address or a domain such as example.com, " +
      "because the name appears in emails and mail apps turn it into a link. " +
      'Write the name without the web address, for example "Acme" instead of "acme.com", ' +
      "and try again.";
    const error = {
      response: {
        status: 400,
        data: {
          status: "fail",
          message: "Validation failed",
          details: {
            status: "error",
            type: "Invalid body",
            errors: [{ field: "name", message: reason, code: "custom" }],
          },
        },
      },
    };

    expect(describeApiError(error, "create workspace")).toBe(reason);
  });

  it("takes the first reason that says something", () => {
    const error = {
      response: {
        status: 400,
        data: {
          message: "Validation failed",
          details: {
            errors: [
              { field: "a", message: "  " },
              { field: "b", message: "Name is required" },
              { field: "c", message: "Invalid timezone identifier" },
            ],
          },
        },
      },
    };

    expect(describeApiError(error, "x")).toBe("Name is required");
  });

  it.each([
    ["no details", undefined],
    ["details with no errors", { type: "Invalid body" }],
    ["an empty errors list", { errors: [] }],
    ["errors with no message", { errors: [{ field: "name" }, null] }],
  ])("keeps the generic message when there is %s", (_label, details) => {
    const error = {
      response: {
        status: 400,
        data: { message: "Validation failed", details },
      },
    };

    expect(describeApiError(error, "x")).toBe("Validation failed");
  });

  it("leaves a specific message alone even when it carries details", () => {
    const error = {
      response: {
        status: 400,
        data: {
          message: "That name is taken.",
          details: { errors: [{ field: "name", message: "other" }] },
        },
      },
    };

    expect(describeApiError(error, "x")).toBe("That name is taken.");
  });

  it("falls back for values that are not error-shaped at all", () => {
    expect(describeApiError("boom", "x")).toBe(UNEXPECTED_MESSAGE);
    expect(describeApiError(null, "x")).toBe(UNEXPECTED_MESSAGE);
    expect(describeApiError({}, "x")).toBe(UNEXPECTED_MESSAGE);
  });

  // The logging is the point, not a side effect: the original failure was
  // undiagnosable because the only copy of the error was discarded here.
  it("logs the raw error with its context on every branch", () => {
    const spy = vi.spyOn(console, "error");
    const error = { response: { status: 500, data: { message: "nope" } } };

    describeApiError(error, "create workspace");

    expect(spy).toHaveBeenCalledWith("[api] create workspace failed:", error);
  });

  // Roei's toast read "Not Found - /v1/knowledge/items/relocate": a route this
  // app calls that the running server does not have. That is an old server.
  describe("a route the server does not have", () => {
    it("says the server is older and how to restart it", () => {
      const error = {
        response: {
          status: 404,
          data: { message: "Not Found - /v1/knowledge/items/relocate" },
        },
      };
      const said = describeApiError(error, "x");
      expect(said).toBe(SERVER_OLDER_MESSAGE);
      expect(said).not.toContain("/v1/");
    });

    it("keeps a handler's own 404 sentence", () => {
      const error = {
        response: { status: 404, data: { message: "Rule not found" } },
      };
      expect(describeApiError(error, "x")).toBe("Rule not found");
    });
  });
});
