// The local edition's gate around the app shell: the
// cloud's plug brings its own, and without it a signed-out person must see how
// to open Harbor, not the shell failing on 401s behind an error page.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const user = vi.hoisted(() => ({
  value: null as { id: string; email: string } | null,
  down: false,
}));
vi.mock("@/lib/api/local-auth", () => {
  class LocalServerUnreachableError extends Error {}
  return {
    LocalServerUnreachableError,
    getLocalSessionUser: async () => {
      if (user.down) throw new LocalServerUnreachableError("down");
      return user.value;
    },
    postLocalSignOut: async () => undefined,
  };
});

import { resetLocalSession } from "./local-session";
import { LocalSessionGate, UNREACHABLE_RETRY_MS } from "./local-session-gate";

const SOMEONE = { id: "u_1", email: "you@local.harbor" };

function renderGate(): void {
  render(
    <LocalSessionGate>
      <p>the shell</p>
    </LocalSessionGate>,
  );
}

describe("the local session gate", () => {
  afterEach(() => {
    resetLocalSession();
    user.value = null;
    user.down = false;
    vi.useRealTimers();
  });

  it("draws the shell for a signed-in person", async () => {
    user.value = SOMEONE;
    renderGate();
    expect(await screen.findByText("the shell")).toBeInTheDocument();
  });

  it("shows a signed-out person how to open Harbor, and not the shell", async () => {
    renderGate();
    expect(
      await screen.findByText("Open Harbor from your terminal"),
    ).toBeInTheDocument();
    expect(screen.queryByText("the shell")).not.toBeInTheDocument();
  });

  it("a server that does not answer is not a sign-out, and the shell comes back with it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    user.down = true;
    user.value = SOMEONE;
    renderGate();
    expect(
      await screen.findByText("Harbor is not answering"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Open Harbor from your terminal"),
    ).not.toBeInTheDocument();
    user.down = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UNREACHABLE_RETRY_MS);
    });
    expect(await screen.findByText("the shell")).toBeInTheDocument();
  });

  it("Try again now asks at once", async () => {
    user.down = true;
    user.value = SOMEONE;
    renderGate();
    await screen.findByText("Harbor is not answering");
    user.down = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again now" }));
    expect(await screen.findByText("the shell")).toBeInTheDocument();
  });
});
