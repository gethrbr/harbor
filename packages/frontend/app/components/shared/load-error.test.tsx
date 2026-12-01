/**
 * `LoadError`, the one card every screen draws when its read fails.
 *
 * The rules these tests pin:
 *   it is announced (role="alert"), so a screen reader hears the failure
 *   Retry calls back once, and waits while the refetch is in flight
 *   with no `onRetry` there is no dead button
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { LoadError } from "./load-error";

describe("LoadError", () => {
  it("names what failed, as an alert", () => {
    render(<LoadError what="agent sessions" hint="Reconnect GitHub." />);

    expect(screen.getByRole("alert").textContent).toContain(
      "Couldn't load agent sessions.",
    );
    expect(screen.getByText("Reconnect GitHub.")).not.toBeNull();
  });

  it("retries once per click, and waits while retrying", () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <LoadError what="suggestions" onRetry={onRetry} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(<LoadError what="suggestions" onRetry={onRetry} retrying />);
    expect(
      (screen.getByRole("button", { name: "Try again" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("draws no button when there is nothing to retry", () => {
    render(<LoadError what="the graph" />);

    expect(screen.queryByRole("button")).toBeNull();
  });
});
