/**
 * "Your preferences" on `/knowledge` (call 2).
 *
 * The chip is the one place a person sees what their agents are told about
 * them, so the cases are the promises it makes: nothing on screen for a person
 * who keeps none, every preference listed once opened, and a delete that asks
 * first and then removes exactly the row it was asked about.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PREFERENCES_UNSEEN } from "@/lib/edition-copy";

const usePersonalPreferences = vi.fn();
const mutate = vi.fn();
vi.mock("@/lib/api/personal-preferences", () => ({
  usePersonalPreferences: () => usePersonalPreferences(),
  useDeletePersonalPreference: () => ({ mutate, isPending: false }),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

// The component has to load after the mocks are registered, and a static
// import down here is an `import/order` error. Same idiom as the sibling tests.
const { YourPreferences } = await import("./your-preferences");

const PREFS = [
  { id: "pp_1", content: "I prefer pnpm over npm.", updatedAt: "" },
  { id: "pp_2", content: "Answer me in short bullet points.", updatedAt: "" },
];

const openPanel = () => {
  fireEvent.click(screen.getByRole("button", { name: /Your preferences/ }));
};

beforeEach(() => {
  usePersonalPreferences.mockReset();
  mutate.mockReset();
});

describe("the chip", () => {
  it("renders nothing for a person who keeps no preferences", () => {
    usePersonalPreferences.mockReturnValue({ data: [] });
    const { container } = render(<YourPreferences />);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing while loading, and on a payload that is not a list", () => {
    usePersonalPreferences.mockReturnValue({ data: undefined });
    expect(render(<YourPreferences />).container).toBeEmptyDOMElement();
    usePersonalPreferences.mockReturnValue({ data: "<html>502</html>" });
    expect(render(<YourPreferences />).container).toBeEmptyDOMElement();
  });

  it("counts them, and lists every one once opened", () => {
    usePersonalPreferences.mockReturnValue({ data: PREFS });
    render(<YourPreferences />);
    expect(
      screen.getByRole("button", { name: "Your preferences · 2" }),
    ).toBeInTheDocument();

    openPanel();

    expect(screen.getByText("I prefer pnpm over npm.")).toBeInTheDocument();
    expect(
      screen.getByText("Answer me in short bullet points."),
    ).toBeInTheDocument();
    expect(
      screen.getByText(new RegExp(PREFERENCES_UNSEEN)),
    ).toBeInTheDocument();
  });
});

describe("delete", () => {
  it("asks first, then deletes only the row it was asked about", () => {
    usePersonalPreferences.mockReturnValue({ data: PREFS });
    render(<YourPreferences />);
    openPanel();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Delete preference: Answer me in short bullet points.",
      }),
    );
    expect(mutate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0]![0]).toBe("pp_2");
  });

  it("does nothing when the person cancels", () => {
    usePersonalPreferences.mockReturnValue({ data: PREFS });
    render(<YourPreferences />);
    openPanel();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Delete preference: I prefer pnpm over npm.",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(mutate).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", {
        name: "Delete preference: I prefer pnpm over npm.",
      }),
    ).toBeInTheDocument();
  });
});
