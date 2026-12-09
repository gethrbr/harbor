// `/knowledge/how-tos/:howToId` against a page in the contract's shape:
// three live versions, one of them a
// revert, a declined one, and an edit held because it adds a link.
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { AxiosError, type AxiosResponse } from "axios";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { HowToDetail, HowToRevision } from "@/lib/api/how-tos";

import HowToRoute, { canRevertTo, versionStatusLabel } from "./how-to";

vi.mock("./_components/harbor-page", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./_components/harbor-page")>()),
  // The real page puts the title in the app's header, which is not drawn
  // here; this stand-in draws it as the page's h1 so the test can read it.
  HarborPage: ({
    title,
    description,
    actions,
    children,
  }: {
    title: string;
    description?: React.ReactNode;
    actions?: React.ReactNode;
    children: React.ReactNode;
  }) => (
    <div>
      <h1>{title}</h1>
      <p data-testid="description">{description}</p>
      <div data-testid="actions">{actions}</div>
      {children}
    </div>
  ),
}));

interface QueryState {
  data?: HowToDetail;
  error?: unknown;
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  refetch: () => void;
}
let query: QueryState;
const asked: string[] = [];

const revert = { mutate: vi.fn(), isPending: false };
const approve = { mutate: vi.fn(), isPending: false };
const reject = { mutate: vi.fn(), isPending: false };
const archive = { mutate: vi.fn(), isPending: false };

vi.mock("@/lib/api/how-tos", () => ({
  useHowTo: (id: string) => {
    asked.push(id);
    return query;
  },
  useRevertHowTo: () => revert,
  useApproveHowToRevision: () => approve,
  useRejectHowToRevision: () => reject,
  useArchiveHowTo: () => archive,
}));

const BODY =
  "1. Open Search Console.\n2. Switch the UI to English.\n3. Inspect the URL.";

function revision(overrides: Partial<HowToRevision>): HowToRevision {
  return {
    version: 1,
    title: "Search Console after a deploy",
    whenToUse: "a deploy is live",
    body: "1. Open Search Console.",
    status: "LIVE",
    heldReason: null,
    baseVersion: null,
    revertOf: null,
    author: { id: "u1", name: "Omer", avatarUrl: null },
    authorKind: "AGENT",
    createdAt: "2026-10-01T09:00:00.000Z",
    decidedBy: null,
    decidedAt: null,
    ...overrides,
  };
}

function page(overrides: Partial<HowToDetail> = {}): HowToDetail {
  return {
    id: "h1",
    title: "Search Console after a deploy",
    whenToUse: "a deploy is live",
    spaceId: "p1",
    spaceName: "Landing",
    status: "ACTIVE",
    version: 3,
    openCount: 12,
    citedCount: 1,
    lastOpenedAt: "2026-10-13T09:00:00.000Z",
    createdAt: "2026-10-09T09:00:00.000Z",
    updatedAt: "2026-10-09T09:00:00.000Z",
    heldCount: 1,
    lastEditor: { id: "u2", name: "Dana", avatarUrl: null },
    body: BODY,
    canCurate: true,
    revisions: [
      revision({
        version: 5,
        status: "HELD",
        heldReason: "url",
        baseVersion: 2,
        body: "1. Open https://search.google.com/search-console.",
        author: null,
      }),
      revision({ version: 4, status: "REJECTED", authorKind: "PERSON" }),
      revision({ version: 3, revertOf: 1, body: BODY }),
      revision({ version: 2, body: "1. Open it.\n2. Inspect." }),
      revision({ version: 1 }),
    ],
    ...overrides,
  };
}

/** Where Archive lands: Harbor's rules, and the kind it is narrowed to. */
function LibraryStub() {
  const { search } = useLocation();
  return <p>the library list {search}</p>;
}

function renderPage(state: Partial<QueryState>) {
  query = {
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
    ...state,
  };
  render(
    <MemoryRouter initialEntries={["/knowledge/how-tos/h1"]}>
      <Routes>
        <Route path="/knowledge/how-tos/:howToId" element={<HowToRoute />} />
        <Route path="/library" element={<LibraryStub />} />
      </Routes>
    </MemoryRouter>,
  );
}

/** The element that holds `text` whole, line breaks drawn as breaks. */
function plainText(text: string) {
  return (_: string, el: Element | null): boolean =>
    el?.textContent === text && el.classList.contains("whitespace-pre-wrap");
}

function versionRow(version: number): HTMLElement {
  const button = screen.getByRole("button", { name: `Version ${version}` });
  const row = button.closest("tr");
  if (!row) throw new Error(`no row for version ${version}`);
  return row;
}

afterEach(() => {
  asked.length = 0;
  vi.clearAllMocks();
});

describe("versionStatusLabel and canRevertTo", () => {
  const live = { version: 3, status: "ACTIVE" as const };
  it("names each version by what it is to agents now", () => {
    expect(versionStatusLabel(revision({ version: 3 }), live)).toBe("Live now");
    expect(versionStatusLabel(revision({ version: 2 }), live)).toBe("Earlier");
    expect(versionStatusLabel(revision({ status: "HELD" }), live)).toBe(
      "Waiting",
    );
    expect(versionStatusLabel(revision({ status: "REJECTED" }), live)).toBe(
      "Declined",
    );
    expect(
      versionStatusLabel(revision({ version: 3 }), {
        version: 3,
        status: "ARCHIVED",
      }),
    ).toBe("Last live");
  });

  it("offers a revert only to an earlier live version", () => {
    expect(canRevertTo(revision({ version: 2 }), live)).toBe(true);
    expect(canRevertTo(revision({ version: 3 }), live)).toBe(false);
    expect(
      canRevertTo(revision({ version: 2, status: "REJECTED" }), live),
    ).toBe(false);
    expect(canRevertTo(revision({ version: 5, status: "HELD" }), live)).toBe(
      false,
    );
  });
});

describe("/knowledge/how-tos/:howToId", () => {
  it("reads the how-to named in the URL, with its title and when-line in the header", () => {
    renderPage({ data: page() });
    expect(asked).toContain("h1");
    expect(
      screen.getByRole("heading", {
        level: 1,
        name: "Search Console after a deploy",
      }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("description").textContent).toBe(
      "a deploy is live",
    );
  });

  it("states the facts on one line: Space, version, opens, uses, last edit", () => {
    renderPage({ data: page() });
    const facts = screen.getByText("Landing").closest("p");
    expect(facts?.textContent).toMatch(
      // The avatar's initials sit between "by" and the name.
      /^Landing·Version 3·Opened 12 times·Used 1 time·Last edited by .*Dana, .+ ago$/,
    );
  });

  it("renders the live text as plain text with its line breaks", () => {
    renderPage({ data: page() });
    const section = screen
      .getByRole("heading", { name: "What agents get" })
      .closest("section");
    if (!section) throw new Error("no text section");
    expect(within(section).getByText(plainText(BODY))).toBeInTheDocument();
  });

  it("never parses the text as HTML", () => {
    const body = "<b>bold</b><img src=x onerror=alert(1)>";
    renderPage({ data: page({ body, revisions: [revision({ version: 3 })] }) });
    expect(screen.getByText(body)).toBeInTheDocument();
    expect(document.querySelector("b")).toBeNull();
    expect(document.querySelector("img[src=x]")).toBeNull();
  });

  it("lists every version, one row each, with what it is to agents", () => {
    renderPage({ data: page() });
    const table = screen
      .getByRole("heading", { name: "Versions" })
      .closest("section")
      ?.querySelector("table");
    if (!table) throw new Error("no versions table");
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(5);

    expect(within(versionRow(5)).getByText("Waiting")).toBeInTheDocument();
    expect(within(versionRow(5)).getByText("Unknown")).toBeInTheDocument();
    expect(within(versionRow(5)).getByText("agent")).toBeInTheDocument();
    expect(within(versionRow(4)).getByText("Declined")).toBeInTheDocument();
    expect(within(versionRow(4)).getByText("person")).toBeInTheDocument();
    expect(within(versionRow(3)).getByText("Live now")).toBeInTheDocument();
    expect(within(versionRow(3)).getByText("Revert of v1")).toBeInTheDocument();
    expect(within(versionRow(2)).getByText("Earlier")).toBeInTheDocument();
  });

  it("opens a version's text under its row", () => {
    renderPage({ data: page() });
    expect(screen.queryByText("1. Open it.", { exact: false })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Version 2" }));
    expect(screen.getByRole("button", { name: "Version 2" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(
      screen.getByText(plainText("1. Open it.\n2. Inspect.")),
    ).toBeInTheDocument();
  });

  it("says why an edit waits and what agents get meanwhile, and shows its text", () => {
    renderPage({ data: page() });
    const notice = screen.getByRole("region", {
      name: "Version 5 waits for a person",
    });
    expect(notice.textContent).toContain(
      "Version 5 waits for a person because it adds a link.",
    );
    expect(notice.textContent).toContain(
      "Agents keep getting version 3 until then. It was made on version 2.",
    );
    expect(notice.textContent).toContain(
      "1. Open https://search.google.com/search-console.",
    );

    fireEvent.click(within(notice).getByRole("button", { name: "Approve" }));
    expect(approve.mutate).toHaveBeenCalledWith({ howToId: "h1", version: 5 });
    fireEvent.click(within(notice).getByRole("button", { name: "Decline" }));
    expect(reject.mutate).toHaveBeenCalledWith(
      { howToId: "h1", version: 5 },
      { onSuccess: expect.any(Function) },
    );

    // The page had a live version, so the decline answers with it: stay here.
    const [, options] = reject.mutate.mock.calls[0] as [
      unknown,
      { onSuccess: (answer: HowToDetail | null) => void },
    ];
    act(() => options.onSuccess(page()));
    expect(screen.queryByText(/the knowledge list/)).toBeNull();
  });

  it("lands on the list when declining the only version removes the page", () => {
    renderPage({
      data: page({
        status: "PENDING",
        version: 1,
        heldCount: 1,
        revisions: [
          revision({ version: 1, status: "HELD", heldReason: "url" }),
        ],
      }),
    });
    const notice = screen.getByRole("region", {
      name: "Version 1 waits for a person",
    });
    fireEvent.click(within(notice).getByRole("button", { name: "Decline" }));

    // Nothing was ever live, so the page went with its only edit and the
    // server answers with no page; the route would only find a 404.
    const [, options] = reject.mutate.mock.calls[0] as [
      unknown,
      { onSuccess: (answer: HowToDetail | null) => void },
    ];
    act(() => options.onSuccess(null));
    expect(
      screen.getByText("the library list ?kind=HOW_TO"),
    ).toBeInTheDocument();
  });

  it("says agents get nothing yet while the first version waits", () => {
    renderPage({
      data: page({
        status: "PENDING",
        version: 1,
        heldCount: 1,
        revisions: [
          revision({ version: 1, status: "HELD", heldReason: "url" }),
        ],
      }),
    });
    const notice = screen.getByRole("region", {
      name: "Version 1 waits for a person",
    });
    expect(notice.textContent).toContain("because it adds a link.");
    expect(notice.textContent).toContain(
      "Agents get nothing from this how-to until then.",
    );
    expect(notice.textContent).not.toContain("made on version");
  });

  it("asks before reverting, and reverts to the version picked", async () => {
    renderPage({ data: page() });
    expect(
      within(versionRow(3)).queryByRole("button", { name: "Revert to this" }),
    ).toBeNull();

    fireEvent.click(
      within(versionRow(2)).getByRole("button", { name: "Revert to this" }),
    );
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Revert to version 2?");
    expect(dialog.textContent).toContain("Version 3 stays in the list.");
    expect(revert.mutate).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Revert" }));
    expect(revert.mutate).toHaveBeenCalledWith({ howToId: "h1", version: 2 });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("asks before archiving, with a calm last click, then lands on the how-tos in Harbor's rules", async () => {
    renderPage({ data: page() });
    fireEvent.click(
      within(screen.getByTestId("actions")).getByRole("button", {
        name: "Archive",
      }),
    );
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain(
      "Agents stop seeing it, and an agent cannot save a page with this title again.",
    );
    const confirm = within(dialog).getByRole("button", { name: "Archive" });
    expect(confirm.className).not.toContain("bg-destructive");

    fireEvent.click(confirm);
    expect(archive.mutate).toHaveBeenCalledWith("h1", {
      onSuccess: expect.any(Function),
    });

    const [, options] = archive.mutate.mock.calls[0] as [
      string,
      { onSuccess: () => void },
    ];
    act(() => options.onSuccess());
    expect(
      screen.getByText("the library list ?kind=HOW_TO"),
    ).toBeInTheDocument();
  });

  it("hides every curate action from a reader who cannot curate", () => {
    renderPage({ data: page({ canCurate: false }) });
    expect(
      screen.getByRole("region", { name: "Version 5 waits for a person" }),
    ).toBeInTheDocument();
    for (const name of ["Approve", "Decline", "Revert to this", "Archive"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });

  it("offers nothing to act on once it is archived", () => {
    renderPage({ data: page({ status: "ARCHIVED", heldCount: 0 }) });
    expect(
      screen.getByText("Archived. Agents no longer see this how-to."),
    ).toBeInTheDocument();
    for (const name of ["Approve", "Revert to this", "Archive"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });

  it("says the read failed, never an empty page", () => {
    const refetch = vi.fn();
    renderPage({ isError: true, refetch });
    expect(screen.getByText("Couldn't load this how-to.")).toBeInTheDocument();
    expect(screen.queryByText("What agents get")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("says a missing how-to is missing, with no retry", () => {
    const missing = new AxiosError(
      "Not found",
      "ERR_BAD_REQUEST",
      undefined,
      null,
      { status: 404 } as AxiosResponse,
    );
    renderPage({ isError: true, error: missing });
    expect(
      screen.getByText("It is not in this workspace, or it was removed."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /try again/i })).toBeNull();
  });

  it("draws no text while the read is pending", () => {
    renderPage({ isPending: true });
    expect(screen.getByLabelText("Loading the how-to")).toBeInTheDocument();
    expect(screen.queryByText("What agents get")).toBeNull();
    expect(screen.queryByText(/Couldn't load/)).toBeNull();
  });
});
