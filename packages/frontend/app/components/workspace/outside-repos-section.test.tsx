import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { OUTSIDE_REPOS_OFF } from "@/lib/edition-copy";

import { OutsideReposSection } from "./outside-repos-section";

const get = vi.hoisted(() => vi.fn());
const put = vi.hoisted(() => vi.fn());
const toastSuccess = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/axios", () => ({ default: { get, put } }));
vi.mock("sonner", () => ({
  toast: { success: toastSuccess, error: toastError },
}));

vi.mock("@/stores/workspaces", () => {
  const state = { activeWorkspace: { id: "w1", name: "Acme", spaces: [] } };
  const useWorkspaceStore = ((selector: (s: unknown) => unknown) =>
    selector(state)) as unknown as {
    (selector: (s: unknown) => unknown): unknown;
    getState: () => typeof state;
  };
  useWorkspaceStore.getState = () => state;
  return { useWorkspaceStore };
});

vi.mock("@/components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (v: string) => void;
    children: React.ReactNode;
  }) => (
    <select
      data-testid="goes-to"
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
    >
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => children,
  SelectItem: ({ value }: { value: string }) => (
    <option value={value}>{value}</option>
  ),
}));

const RESEARCH = { id: "p-research", name: "Research", icon: "🧪" };
const WEB = { id: "p-web", name: "Web", icon: null };

const TREE = {
  workspaceRoot: { sources: [] },
  spaces: [
    { ...RESEARCH, sources: [], rulesLive: 0 },
    { ...WEB, sources: [], rulesLive: 0 },
  ],
};

const OFF = { spaceId: null, space: null };
const ON_RESEARCH = { spaceId: RESEARCH.id, space: RESEARCH };

const SETTING_URL = "/workspaces/w1/context/outside-repos";
const TREE_URL = "/workspaces/w1/context/sources/tree";

/** What the GET answers; each test sets it. */
let served: typeof OFF | typeof ON_RESEARCH = OFF;

function renderSection(path = "/settings/workspace/spaces") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={client}>
        <OutsideReposSection />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

const OFF_LINE = OUTSIDE_REPOS_OFF;
const ON_LINE =
  "Agents in these folders get the Research Space's rules, and what they learn is saved to Research.";
const BIND_LINE =
  "Repos with a remote stay off until someone runs harbor bind in them.";
const HOME_LINE =
  "An agent started directly in someone's home folder stays off. Folders inside it count.";
const OPT_OUT_LINE =
  "Anyone can turn it off on their own machine by running harbor off in such a folder.";
const REACH_LINE =
  "Each person runs harbor update once to get this. After that, changes reach their machine within 10 minutes.";

/** The PUT succeeds, and the server reads the new value from then on. */
function saves(next: typeof OFF | typeof ON_RESEARCH): void {
  put.mockImplementation(() => {
    served = next;
    return Promise.resolve({ data: { success: true, data: next } });
  });
}

/** The section's text, as one string: the lines carry `<code>` inside them. */
function sectionText(container: HTMLElement): string {
  return container.querySelector("#outside-repos")?.textContent ?? "";
}

beforeEach(() => {
  [get, put, toastSuccess, toastError].forEach((fn) => fn.mockReset());
  served = OFF;
  get.mockImplementation((url: string) => {
    if (url === SETTING_URL) {
      return Promise.resolve({ data: { success: true, data: served } });
    }
    if (url === TREE_URL) {
      return Promise.resolve({ data: { success: true, data: TREE } });
    }
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
});

describe("Work outside a repo: what it says", () => {
  it("is a titled section with the anchor links land on", async () => {
    const { container } = renderSection();
    await screen.findByTestId("goes-to");

    const section = container.querySelector("section#outside-repos");
    expect(section?.querySelector("h2")?.textContent).toBe(
      "Work outside a repo",
    );
    expect(section?.textContent).toContain(
      "Where your agents' work goes when they run in a folder that isn't a git repo with a remote, like a scratch folder, a notebook or a training run.",
    );
    expect(screen.getByText("Goes to")).toBeInTheDocument();
    expect(screen.getByText("How it works")).toBeInTheDocument();
  });

  it("Off: says nothing is sent, and no opt-out for what is already off", async () => {
    const { container } = renderSection();

    expect(await screen.findByTestId("goes-to")).toHaveValue("off");
    const text = sectionText(container);
    expect(text).toContain(OFF_LINE);
    expect(text).toContain(REACH_LINE);
    expect(text).not.toContain("harbor off");
    // The On lines are about a Space; there is none.
    expect(text).not.toContain("Space's rules");
    expect(text).not.toContain("harbor bind");
    expect(text).not.toContain(HOME_LINE);
  });

  it("On: names the Space, and says repos with a remote stay off", async () => {
    served = ON_RESEARCH;
    const { container } = renderSection();

    expect(await screen.findByTestId("goes-to")).toHaveValue(RESEARCH.id);
    const text = sectionText(container);
    expect(text).toContain(ON_LINE);
    expect(text).toContain(BIND_LINE);
    expect(text).toContain(HOME_LINE);
    expect(text).toContain(OPT_OUT_LINE);
    expect(text).toContain(REACH_LINE);
    expect(text).not.toContain("Off:");
  });

  it("offers Off first, then every Space in the workspace", async () => {
    renderSection();
    const select = await screen.findByTestId("goes-to");
    await waitFor(() =>
      expect(
        [...select.querySelectorAll("option")].map((option) => option.value),
      ).toEqual(["off", RESEARCH.id, WEB.id]),
    );
  });

  it("names the saved Space before the Space list has loaded", async () => {
    served = ON_RESEARCH;
    get.mockImplementation((url: string) =>
      url === SETTING_URL
        ? Promise.resolve({ data: { success: true, data: served } })
        : new Promise(() => {}),
    );
    const { container } = renderSection();

    expect(await screen.findByTestId("goes-to")).toHaveValue(RESEARCH.id);
    expect(sectionText(container)).toContain(ON_LINE);
  });
});

describe("Work outside a repo: changing it", () => {
  it("a Space saves at once and the toast names it", async () => {
    saves(ON_RESEARCH);
    const { container } = renderSection();
    const select = await screen.findByTestId("goes-to");
    await waitFor(() =>
      expect(select.querySelectorAll("option")).toHaveLength(3),
    );

    fireEvent.change(select, { target: { value: RESEARCH.id } });

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put).toHaveBeenCalledWith(SETTING_URL, { spaceId: RESEARCH.id });
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        "Work outside a repo now goes to Research. Each person runs harbor update once to get it.",
      ),
    );
    expect(select).toHaveValue(RESEARCH.id);
    expect(sectionText(container)).toContain(ON_LINE);
  });

  it("Off sends null and says nothing is sent", async () => {
    served = ON_RESEARCH;
    saves(OFF);
    const { container } = renderSection();
    const select = await screen.findByTestId("goes-to");

    fireEvent.change(select, { target: { value: "off" } });

    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(SETTING_URL, { spaceId: null }),
    );
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        "Work outside a repo is off. Harbor sends nothing from those folders.",
      ),
    );
    expect(select).toHaveValue("off");
    expect(sectionText(container)).toContain(OFF_LINE);
  });

  it("a failed save goes back to the server's value, and its lines", async () => {
    let refuse: (error: Error) => void = () => {};
    put.mockReturnValue(
      new Promise((_, reject) => {
        refuse = reject;
      }),
    );
    const { container } = renderSection();
    const select = await screen.findByTestId("goes-to");
    await waitFor(() =>
      expect(select.querySelectorAll("option")).toHaveLength(3),
    );

    fireEvent.change(select, { target: { value: RESEARCH.id } });

    // While it saves, the pick and its lines are on screen.
    expect(select).toHaveValue(RESEARCH.id);
    expect(sectionText(container)).toContain(ON_LINE);

    refuse(new Error("Request failed with status code 403"));

    await waitFor(() => expect(select).toHaveValue("off"));
    expect(sectionText(container)).toContain(OFF_LINE);
    // The hook's error toast says why; nothing claims it saved.
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError.mock.calls[0]?.[0]).toBe(
      "Couldn't change where work outside a repo goes",
    );
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});

describe("Work outside a repo: a failed read", () => {
  it("says it could not load, never Off, and Try again reads it again", async () => {
    get.mockImplementation((url: string) =>
      url === SETTING_URL
        ? Promise.reject(new Error("Request failed with status code 500"))
        : Promise.resolve({ data: { success: true, data: TREE } }),
    );
    const { container } = renderSection();

    expect(
      await screen.findByText(/Couldn't load where work outside a repo goes/),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("goes-to")).toBeNull();
    expect(sectionText(container)).not.toContain("Off:");

    get.mockImplementation((url: string) =>
      url === SETTING_URL
        ? Promise.resolve({ data: { success: true, data: OFF } })
        : Promise.resolve({ data: { success: true, data: TREE } }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByTestId("goes-to")).toHaveValue("off");
  });
});

describe("Work outside a repo: links land on it", () => {
  it("scrolls to itself when the page is opened at #outside-repos", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    renderSection("/settings/workspace/spaces#outside-repos");
    await screen.findByTestId("goes-to");

    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
  });

  it("does not scroll on a plain visit", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    renderSection();
    await screen.findByTestId("goes-to");

    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});
