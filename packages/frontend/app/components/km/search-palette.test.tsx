// ⌘K and the rail's Search row open the command palette on every page, even
// one with its own search box: a first-time user pressed both on such a page,
// where they only moved focus, and saw nothing happen (fresh-eyes F6).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { openSearch } from "./open-search";
import { SearchPalette } from "./search-palette";
import { fakeApi } from "./test-kit";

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

/** A page with its own search box, as Instructions and Memory have. */
function renderPage(): HTMLInputElement {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <input type="search" aria-label="This page's search" />
        <SearchPalette />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return screen.getByRole("searchbox", { name: "This page's search" });
}

describe("SearchPalette", () => {
  it("⌘K opens it and finds a rule by its words", async () => {
    renderPage();
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    const input = await screen.findByPlaceholderText(
      "Search what your agents know",
    );
    fireEvent.change(input, { target: { value: "msw" } });
    expect(
      await screen.findByRole("option", { name: /Mock the API with msw/ }),
    ).toBeInTheDocument();
  });

  it("opens even from inside a page's own search box", async () => {
    const box = renderPage();
    box.focus();
    fireEvent.keyDown(box, { key: "k", metaKey: true });
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("the rail's Search row opens it", async () => {
    renderPage();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    act(() => openSearch());
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });
});
