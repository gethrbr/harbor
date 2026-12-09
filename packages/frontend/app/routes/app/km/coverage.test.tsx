// `/coverage`: Who gets what, the rules files and skills against the agents.
import { fireEvent, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { fakeApi, renderAt } from "@/components/km/test-kit";

import CoverageRoute from "./coverage";

const hoisted = vi.hoisted(() => ({ api: null as unknown }));

type Api = ReturnType<typeof fakeApi>;
const api = (): Api => hoisted.api as Api;

vi.mock("@/lib/api/axios", () => ({
  default: {
    get: (...args: Parameters<Api["get"]>) => api().get(...args),
    post: (...args: Parameters<Api["post"]>) => api().post(...args),
    patch: (...args: Parameters<Api["patch"]>) => api().patch(...args),
  },
}));

beforeEach(() => {
  hoisted.api = fakeApi();
});

const at = (path: string): void => {
  renderAt(path, [{ path: "/coverage", element: <CoverageRoute /> }]);
};

describe("Who gets what", () => {
  it("says how many rules each agent gets, with the command that lists them", async () => {
    at("/coverage");
    expect(
      await screen.findByText(/^Claude Code gets \d+, .* of \d+ rules\.$/),
    ).toBeInTheDocument();
    expect(
      screen.getByText("harbor instructions list <agent>"),
    ).toBeInTheDocument();
  });

  it("shows only the files some agent misses, until that is unticked", async () => {
    at("/coverage");
    const table = await screen.findByRole("table");
    const before = within(table).getAllByRole("row").length;
    for (const row of within(table).getAllByRole("row").slice(1)) {
      expect(within(row).queryAllByText("Misses it").length).toBeGreaterThan(0);
    }
    fireEvent.click(screen.getByLabelText("Only rows that differ"));
    expect(within(table).getAllByRole("row").length).toBeGreaterThanOrEqual(
      before,
    );
  });

  it("an agent's header shows what that agent reads, and its list command", async () => {
    at("/coverage");
    await screen.findByRole("table");
    fireEvent.click(screen.getByRole("button", { name: /Cursor/ }));
    expect(
      await screen.findByText(
        /^Cursor reads rules from \d+ files?: \d+ of \d+ rules\.$/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText("harbor instructions list cursor"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("harbor instructions give <id> to cursor"),
    ).toBeInTheDocument();
  });

  it("a Misses it cell opens the rules that agent misses in Knowledge", async () => {
    at("/coverage");
    const [miss] = await screen.findAllByRole("link", { name: "Misses it" });
    expect(miss).toHaveAttribute(
      "href",
      expect.stringMatching(/^\/knowledge\?missing=\w+&repo=/),
    );
  });

  it("lists skills by agent on its tab", async () => {
    at("/coverage?by=skills");
    expect(
      await screen.findByRole("tab", { name: "Skills", selected: true }),
    ).toBeInTheDocument();
    expect(screen.getByText("harbor skills list <agent>")).toBeInTheDocument();
  });
});
