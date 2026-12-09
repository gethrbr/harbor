// No toast ever shows Electron's raw IPC line: a call the running Harbor app has
// no handler for says to restart it, and any other error loses Electron's prefix.
import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: hoisted.error } }));

import { toastError } from "@/lib/api/error-toast";

import { plainIpcText, RESTART_HARBOR } from "./desktop-ipc";

const RAW =
  "Error invoking remote method 'harbor:hide-project': Error: No handler registered for 'harbor:hide-project'";

beforeEach(() => hoisted.error.mockClear());

describe("a desktop-app error, in plain words", () => {
  it("says to restart Harbor for a missing handler", () => {
    expect(plainIpcText(RAW)).toBe(
      "Restart Harbor to get this. It was added in this update.",
    );
  });

  it("drops Electron's prefix and keeps what went wrong", () => {
    expect(
      plainIpcText(
        "Error invoking remote method 'harbor:undo': Error: disk full",
      ),
    ).toBe("disk full");
    expect(plainIpcText("Harbor could not hide stocks")).toBe(
      "Harbor could not hide stocks",
    );
  });

  it("is what every error toast shows", () => {
    toastError("Harbor didn't remove stocks", RAW);
    expect(hoisted.error).toHaveBeenCalledWith(
      "Harbor didn't remove stocks",
      expect.objectContaining({ description: RESTART_HARBOR }),
    );
  });
});
