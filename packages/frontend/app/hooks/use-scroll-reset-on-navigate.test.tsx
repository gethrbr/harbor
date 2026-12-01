import { act, fireEvent, render } from "@testing-library/react";
import {
  MemoryRouter,
  Route,
  Routes,
  useNavigate,
  type NavigateFunction,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Hook =
  typeof import("./use-scroll-reset-on-navigate").useScrollResetOnNavigate;
let useScrollResetOnNavigate: Hook;

/**
 * A fresh copy of the module, which is what a new document starts from: the
 * store is one for the whole document, and the page load is the document's
 * first entry. Each test is a new tab; the reload test loads twice.
 */
async function loadHook(): Promise<void> {
  vi.resetModules();
  ({ useScrollResetOnNavigate } =
    await import("./use-scroll-reset-on-navigate"));
}

const scrollTo = vi.fn();
let originalScrollTo: typeof Element.prototype.scrollTo;
const OriginalResizeObserver = globalThis.ResizeObserver;

/** The last `ResizeObserver` the hook built, so a test can say the page grew. */
let resized: (() => void) | null = null;
const disconnect = vi.fn();

class CapturingResizeObserver {
  private connected = true;
  constructor(callback: () => void) {
    // Like the real one: nothing fires once it is disconnected.
    resized = () => {
      if (this.connected) callback();
    };
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {
    this.connected = false;
    disconnect();
  }
}

beforeEach(async () => {
  await loadHook();
  originalScrollTo = Element.prototype.scrollTo;
  Element.prototype.scrollTo = scrollTo as typeof Element.prototype.scrollTo;
  scrollTo.mockClear();
  disconnect.mockClear();
  resized = null;
  globalThis.ResizeObserver =
    CapturingResizeObserver as unknown as typeof ResizeObserver;
  window.sessionStorage.clear();
});

afterEach(() => {
  Element.prototype.scrollTo = originalScrollTo;
  globalThis.ResizeObserver = OriginalResizeObserver;
  vi.useRealTimers();
});

let go: NavigateFunction = () => undefined;

/** Holds `navigate` for the tests, outside the shell so it outlives it. */
function Navigator() {
  go = useNavigate();
  return null;
}

/** Stands in for the shell: one scroll box in the layout, pages inside it. */
function Shell() {
  const scrollRef = useScrollResetOnNavigate();
  return (
    <div ref={scrollRef} data-testid="box">
      <div>page</div>
    </div>
  );
}

const renderShell = (
  entries: (string | { pathname: string; key: string })[] = [
    { pathname: "/knowledge", key: "k-list" },
  ],
  index?: number,
) => {
  const view = render(
    <MemoryRouter initialEntries={entries} initialIndex={index}>
      <Navigator />
      <Routes>
        {/* A page outside the app shell, as a sign-in page is. */}
        <Route path="/welcome" element={<div>outside the shell</div>} />
        <Route path="*" element={<Shell />} />
      </Routes>
    </MemoryRouter>,
  );
  return { box: view.getByTestId("box"), view };
};

const saved = () =>
  JSON.parse(
    window.sessionStorage.getItem("harbor:scroll-positions") ?? "[]",
  ) as [string, number][];

/** jsdom lays nothing out, so the box's geometry is whatever a test says. */
function setGeometry(
  box: HTMLElement,
  geometry: {
    scrollTop?: number;
    scrollHeight?: number;
    clientHeight?: number;
  },
): void {
  for (const [name, value] of Object.entries(geometry)) {
    Object.defineProperty(box, name, { configurable: true, value });
  }
}

/** The reader scrolling the box to `top`. */
function scrollBox(box: HTMLElement, top: number): void {
  setGeometry(box, { scrollTop: top });
  fireEvent.scroll(box);
}

const topCall = (top: number) => ({ top, left: 0, behavior: "instant" });

describe("useScrollResetOnNavigate", () => {
  it("returns the scroll container to the top when the path changes", () => {
    renderShell();
    scrollTo.mockClear();

    act(() => {
      void go("/sources");
    });

    expect(scrollTo).toHaveBeenCalledWith(topCall(0));
  });

  it("leaves the offset alone when only the query string changes", () => {
    renderShell();
    scrollTo.mockClear();

    act(() => {
      void go("/knowledge?edit=abc");
    });

    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("puts the reader back where they were on Back, and on Forward", () => {
    const { box } = renderShell();
    setGeometry(box, { scrollHeight: 5000, clientHeight: 500 });
    scrollBox(box, 600);

    act(() => {
      void go("/sources");
    });
    scrollBox(box, 300);
    scrollTo.mockClear();

    act(() => {
      void go(-1);
    });
    expect(scrollTo).toHaveBeenCalledWith(topCall(600));
    expect(scrollTo).not.toHaveBeenCalledWith(topCall(0));

    scrollTo.mockClear();
    act(() => {
      void go(1);
    });
    expect(scrollTo).toHaveBeenCalledWith(topCall(300));
  });

  it("restores an entry opened by a query string to the offset it was opened at", () => {
    const { box } = renderShell();
    setGeometry(box, { scrollHeight: 5000, clientHeight: 500 });
    scrollBox(box, 800);

    act(() => {
      void go("/knowledge?edit=abc");
    });
    act(() => {
      void go("/sources");
    });
    scrollTo.mockClear();
    act(() => {
      void go(-1);
    });

    expect(scrollTo).toHaveBeenCalledWith(topCall(800));
  });

  it("goes to the top on Back to an entry it never saw", () => {
    const { box } = renderShell(
      [
        { pathname: "/knowledge", key: "k-unseen" },
        { pathname: "/sources", key: "k-now" },
      ],
      1,
    );
    setGeometry(box, { scrollHeight: 5000, clientHeight: 500 });
    scrollTo.mockClear();

    act(() => {
      void go(-1);
    });

    expect(scrollTo).toHaveBeenCalledWith(topCall(0));
  });

  it("moves nothing on the page load, even over an offset saved under its key", () => {
    window.sessionStorage.setItem(
      "harbor:scroll-positions",
      JSON.stringify([["default", 800]]),
    );

    const { box } = renderShell(["/home"]);
    expect(scrollTo).not.toHaveBeenCalled();

    setGeometry(box, { scrollHeight: 5000, clientHeight: 500 });
    act(() => {
      void go("/sources");
    });
    scrollTo.mockClear();
    act(() => {
      void go(-1);
    });
    expect(scrollTo).toHaveBeenCalledWith(topCall(0));
    expect(scrollTo).not.toHaveBeenCalledWith(topCall(800));
  });

  it("restores a shell that mounts with the Back into it", () => {
    const { view } = renderShell(["/home"]);
    act(() => {
      void go("/knowledge");
    });
    const box = view.getByTestId("box");
    setGeometry(box, { scrollHeight: 5000, clientHeight: 500 });
    scrollBox(box, 700);

    act(() => {
      void go("/welcome");
    });
    expect(view.queryByTestId("box")).toBeNull();
    scrollTo.mockClear();

    act(() => {
      void go(-1);
    });

    const remounted = view.getByTestId("box");
    const calls = scrollTo.mock.calls.map((args, call) => ({
      box: scrollTo.mock.contexts[call],
      top: (args[0] as ScrollToOptions).top,
    }));
    expect(calls).toContainEqual({ box: remounted, top: 700 });
  });

  it("saves to sessionStorage, so Back still works after a reload", async () => {
    const first = renderShell();
    setGeometry(first.box, { scrollHeight: 5000, clientHeight: 500 });
    scrollBox(first.box, 900);
    act(() => {
      void go("/sources");
    });
    expect(saved()).toContainEqual(["k-list", 900]);
    first.view.unmount();

    // The reload: a new document, reading the store cold from what the first
    // one wrote, and opening on the entry it reloaded.
    await loadHook();
    const { box } = renderShell(
      [
        { pathname: "/knowledge", key: "k-list" },
        { pathname: "/sources", key: "k-now" },
      ],
      1,
    );
    setGeometry(box, { scrollHeight: 5000, clientHeight: 500 });
    scrollTo.mockClear();

    act(() => {
      void go(-1);
    });

    expect(scrollTo).toHaveBeenCalledWith(topCall(900));
  });

  it("keeps restoring while the page grows, and stops once the offset fits", () => {
    const { box } = renderShell();
    setGeometry(box, { scrollHeight: 5000, clientHeight: 500 });
    scrollBox(box, 600);
    act(() => {
      void go("/sources");
    });
    // The list's data is not back yet: the page is 200px short of the offset.
    setGeometry(box, { scrollHeight: 900, scrollTop: 400 });
    scrollTo.mockClear();

    act(() => {
      void go(-1);
    });
    expect(scrollTo).toHaveBeenCalledTimes(1);

    setGeometry(box, { scrollHeight: 3000 });
    resized?.();

    expect(scrollTo).toHaveBeenCalledTimes(2);
    expect(scrollTo).toHaveBeenLastCalledWith(topCall(600));
    expect(disconnect).toHaveBeenCalled();
  });

  it("stops restoring the moment the reader scrolls themselves", () => {
    const { box } = renderShell();
    setGeometry(box, { scrollHeight: 5000, clientHeight: 500 });
    scrollBox(box, 600);
    act(() => {
      void go("/sources");
    });
    setGeometry(box, { scrollHeight: 900 });
    act(() => {
      void go(-1);
    });
    // The control: a restore is under way, so the silence below is the stop.
    expect(scrollTo).toHaveBeenLastCalledWith(topCall(600));
    scrollTo.mockClear();

    fireEvent.wheel(box);
    setGeometry(box, { scrollHeight: 3000 });
    resized?.();

    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("gives up after a second", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { box } = renderShell();
    setGeometry(box, { scrollHeight: 5000, clientHeight: 500 });
    scrollBox(box, 600);
    act(() => {
      void go("/sources");
    });
    setGeometry(box, { scrollHeight: 900 });
    act(() => {
      void go(-1);
    });
    // The control: a restore is under way, so the silence below is the stop.
    expect(scrollTo).toHaveBeenLastCalledWith(topCall(600));
    scrollTo.mockClear();

    vi.advanceTimersByTime(1000);
    setGeometry(box, { scrollHeight: 3000 });
    resized?.();

    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("remembers the last 50 entries, not every one", () => {
    renderShell();

    for (let page = 0; page < 60; page += 1) {
      act(() => {
        void go(`/page-${page}`);
      });
    }

    expect(saved()).toHaveLength(50);
    // The first entry is the oldest, so it went first.
    expect(saved().map(([key]) => key)).not.toContain("k-list");
  });
});
