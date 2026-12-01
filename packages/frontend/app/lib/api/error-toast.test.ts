import { beforeEach, describe, expect, it, vi } from "vitest";

const { errorToast } = vi.hoisted(() => ({ errorToast: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: errorToast } }));

import { UNREACHABLE_MESSAGE } from "./error-message";
import { ERROR_TOAST_MS, toastApiError, toastError } from "./error-toast";

describe("error toasts", () => {
  beforeEach(() => {
    errorToast.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("stays twice as long as a success", () => {
    toastError("Couldn't add that file", "Files over 10 MB are refused.");
    expect(errorToast).toHaveBeenCalledWith("Couldn't add that file", {
      description: "Files over 10 MB are refused.",
      duration: ERROR_TOAST_MS,
    });
    expect(ERROR_TOAST_MS).toBe(8000);
  });

  it("puts the server's own message under the title", () => {
    toastApiError(
      "Couldn't save the rule",
      { response: { status: 400, data: { message: "A rule needs a Space." } } },
      "create convention",
    );
    expect(errorToast).toHaveBeenCalledWith("Couldn't save the rule", {
      description: "A rule needs a Space.",
      duration: ERROR_TOAST_MS,
    });
  });

  it("says the server was not reached when nothing answered", () => {
    toastApiError(
      "Couldn't save the rule",
      { request: {}, code: "ERR_NETWORK" },
      "create convention",
    );
    expect(errorToast).toHaveBeenCalledWith("Couldn't save the rule", {
      description: UNREACHABLE_MESSAGE,
      duration: ERROR_TOAST_MS,
    });
  });
});
