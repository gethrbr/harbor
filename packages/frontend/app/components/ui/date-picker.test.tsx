import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { DatePicker } from "./date-picker";

function renderPicker(
  props: Partial<React.ComponentProps<typeof DatePicker>> = {},
) {
  const onChange = vi.fn();
  render(
    <DatePicker
      value={null}
      onChange={onChange}
      aria-label="Ends on"
      {...props}
    />,
  );
  return { onChange, trigger: screen.getByRole("button", { name: "Ends on" }) };
}

function day(date: number): HTMLElement {
  return screen.getByRole("gridcell", { name: String(date) });
}

describe("DatePicker", () => {
  it("shows the placeholder, muted, until a day is picked", () => {
    const { trigger } = renderPicker({ placeholder: "No expiry" });

    expect(trigger).toHaveTextContent("No expiry");
    expect(screen.getByText("No expiry")).toHaveClass("text-muted-foreground");
  });

  it("shows a picked day in words and opens on its month", () => {
    const { trigger } = renderPicker({ value: "2099-03-07" });

    expect(trigger).toHaveTextContent("7 Mar 2099");
    fireEvent.click(trigger);
    expect(screen.getByText("March 2099")).toBeInTheDocument();
    expect(day(7)).toHaveAttribute("aria-selected", "true");
  });

  it("hands back the clicked day as YYYY-MM-DD and closes", () => {
    const { onChange, trigger } = renderPicker({ value: "2099-01-05" });

    fireEvent.click(trigger);
    fireEvent.click(day(20));

    expect(onChange).toHaveBeenCalledWith("2099-01-20");
    expect(screen.queryByRole("grid")).not.toBeInTheDocument();
  });

  it("disables the days before fromDate", () => {
    const { onChange, trigger } = renderPicker({
      value: "2099-01-20",
      fromDate: "2099-01-12",
    });

    fireEvent.click(trigger);

    expect(day(11)).toBeDisabled();
    expect(day(12)).toBeEnabled();
    fireEvent.click(day(11));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("clears to null", () => {
    const { onChange, trigger } = renderPicker({
      value: "2099-01-20",
      clearLabel: "Clear",
    });

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));

    expect(onChange).toHaveBeenCalledWith(null);
  });

  it("offers no Clear while there is no day to clear", () => {
    const { trigger } = renderPicker({ clearLabel: "Clear" });
    fireEvent.click(trigger);
    expect(
      screen.queryByRole("button", { name: "Clear" }),
    ).not.toBeInTheDocument();
  });

  it("does not open when disabled", () => {
    const { trigger } = renderPicker({ disabled: true });

    expect(trigger).toBeDisabled();
    fireEvent.click(trigger);
    expect(screen.queryByRole("grid")).not.toBeInTheDocument();
  });
});
