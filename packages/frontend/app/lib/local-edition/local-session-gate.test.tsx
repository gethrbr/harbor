// The local edition's gate around the app shell: the
// cloud's plug brings its own, and without it a signed-out person must see how
// to open Harbor, not the shell failing on 401s behind an error page.

import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const user = vi.hoisted(() => ({
  value: null as { id: string; email: string } | null,
}));
vi.mock("@/lib/api/local-auth", () => ({
  getLocalSessionUser: async () => user.value,
  postLocalSignOut: async () => undefined,
}));

import { resetLocalSession } from "./local-session";
import { LocalSessionGate } from "./local-session-gate";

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
  });

  it("draws the shell for a signed-in person", async () => {
    user.value = { id: "u_1", email: "you@local.harbor" };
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
});
