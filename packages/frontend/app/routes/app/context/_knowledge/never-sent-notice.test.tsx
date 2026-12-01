import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { NeverSentNotice } from "./never-sent-notice";

describe("NeverSentNotice", () => {
  it("calls a populated list untested rather than dead, and says to widen first", () => {
    render(<NeverSentNotice window="7d" matched={12} truncated={false} />);

    expect(screen.getByText(/untested, not dead/)).toBeInTheDocument();
    expect(screen.getByText(/Widen the window/)).toBeInTheDocument();
  });

  it("names the window it is a claim about", () => {
    render(<NeverSentNotice window="30d" matched={12} truncated={false} />);

    expect(screen.getByText(/last 30 days/)).toBeInTheDocument();
  });

  it("reads an empty list as coverage, not as a broken filter", () => {
    render(<NeverSentNotice window="90d" matched={0} truncated={false} />);

    expect(screen.getByText(/the good outcome/)).toBeInTheDocument();
    expect(
      screen.getByText(/counted from different records/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/untested, not dead/)).not.toBeInTheDocument();
  });

  it("says a truncated read puts sent rules on this list, and only then", () => {
    const { rerender } = render(
      <NeverSentNotice window="7d" matched={12} truncated={false} />,
    );
    expect(screen.queryByText(/were sent and we could not see it/)).toBeNull();

    rerender(<NeverSentNotice window="7d" matched={12} truncated />);
    expect(
      screen.getByText(/were sent and we could not see it/),
    ).toBeInTheDocument();
  });
});
