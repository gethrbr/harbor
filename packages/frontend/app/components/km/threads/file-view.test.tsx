import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fileViewKind } from "./file-kind";
import { ChatFolderContext, FileViewContext } from "./file-link";
import { FileView, parseCsv, shownPath } from "./file-view";
import type { TextFileReply } from "./model";
import { ReplyMarkdown } from "./reply-markdown";

const PATH = "/Users/me/sway/reports/POSTS.md";

function withQueries(node: React.ReactElement): React.ReactElement {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{node}</QueryClientProvider>;
}

interface Bridge {
  readTextFile: ReturnType<typeof vi.fn>;
  openFile: ReturnType<typeof vi.fn>;
  openInEditor: ReturnType<typeof vi.fn>;
  revealPath: ReturnType<typeof vi.fn>;
}

function install(
  reply: TextFileReply | (() => Promise<TextFileReply>),
): Bridge {
  const bridge: Bridge = {
    readTextFile: vi.fn(
      typeof reply === "function" ? reply : async () => reply,
    ),
    openFile: vi.fn(async () => ({ ok: true })),
    openInEditor: vi.fn(async () => ({ ok: true, editor: "Cursor" })),
    revealPath: vi.fn(),
  };
  (window as unknown as { harbor: unknown }).harbor = {
    ...bridge,
    editors: async () => ({ found: ["Cursor"], chosen: "Cursor" }),
  };
  return bridge;
}

afterEach(() => {
  delete (window as unknown as { harbor?: unknown }).harbor;
  vi.useRealTimers();
});

const text = (words: string): TextFileReply => ({
  ok: true,
  mtimeMs: 1,
  text: words,
  size: words.length,
});

describe("which files the app shows itself", () => {
  it("shows text, code and images, and leaves media and binaries to their apps", () => {
    expect(fileViewKind("/r/POSTS.md")).toBe("markdown");
    expect(fileViewKind("/r/data.CSV")).toBe("csv");
    expect(fileViewKind("/r/shot.png")).toBe("image");
    for (const path of [
      "/r/a.ts",
      "/r/.env",
      "/r/.env.local",
      "/r/Makefile",
      "/r/x.yaml",
      "/r/logo.svg",
    ]) {
      expect(fileViewKind(path)).toBe("code");
    }
    for (const path of [
      "/r/doc.pdf",
      "/r/clip.mov",
      "/r/a.zip",
      "/r/font.woff2",
      "/r/reports",
      "/r/x.heic",
    ]) {
      expect(fileViewKind(path)).toBeNull();
    }
  });

  it("names the path from the chat's folder when it is inside it", () => {
    expect(shownPath(PATH, "/Users/me/sway")).toBe("reports/POSTS.md");
    expect(shownPath(PATH, "/Users/me/sway/")).toBe("reports/POSTS.md");
    expect(shownPath(PATH, "/Users/me/other")).toBe(PATH);
    expect(shownPath(PATH, null)).toBe(PATH);
  });

  it("reads CSV with quotes, doubled quotes and CRLF", () => {
    expect(parseCsv('a,"b,c"\r\n"say ""hi""",2\n', 10)).toEqual([
      ["a", "b,c"],
      ['say "hi"', "2"],
    ]);
    expect(parseCsv("1\n2\n3\n", 2)).toEqual([["1"], ["2"]]);
  });
});

describe("Cmd+click on a path in a reply", () => {
  const draw = (view: (path: string) => void, words: string): void => {
    render(
      <ChatFolderContext.Provider value="/Users/me/sway">
        <FileViewContext.Provider value={view}>
          <ReplyMarkdown text={words} />
        </FileViewContext.Provider>
      </ChatFolderContext.Provider>,
    );
  };

  it("opens a text file in the app's view, not the editor", () => {
    const bridge = install(text(""));
    const view = vi.fn();
    draw(view, "The draft is saved in `reports/POSTS.md`.");
    fireEvent.click(screen.getByText("reports/POSTS.md"), {
      metaKey: true,
      ctrlKey: true,
    });
    expect(view).toHaveBeenCalledWith(PATH);
    expect(bridge.openFile).not.toHaveBeenCalled();
  });

  it("still sends a PDF to the system's viewer", () => {
    const bridge = install(text(""));
    const view = vi.fn();
    draw(view, "See `reports/deck.pdf`.");
    fireEvent.click(screen.getByText("reports/deck.pdf"), {
      metaKey: true,
      ctrlKey: true,
    });
    expect(view).not.toHaveBeenCalled();
    expect(bridge.openFile).toHaveBeenCalledWith(
      "/Users/me/sway/reports/deck.pdf",
    );
  });

  it("is plain text in a browser", () => {
    const view = vi.fn();
    draw(view, "The draft is saved in `reports/POSTS.md`.");
    const code = screen.getByText("reports/POSTS.md");
    expect(code.hasAttribute("data-file-link")).toBe(false);
    fireEvent.click(code, { metaKey: true, ctrlKey: true });
    expect(view).not.toHaveBeenCalled();
  });
});

describe("the file view", () => {
  const show = (onClose = vi.fn(), path = PATH): ReturnType<typeof vi.fn> => {
    render(
      withQueries(
        <FileView
          path={path}
          folder="/Users/me/sway"
          onView={vi.fn()}
          onClose={onClose}
        />,
      ),
    );
    return onClose;
  };

  it("draws nothing in a browser", () => {
    const { container } = render(
      withQueries(
        <FileView
          path={PATH}
          folder={null}
          onView={vi.fn()}
          onClose={vi.fn()}
        />,
      ),
    );
    expect(container.innerHTML).toBe("");
  });

  it("is a labelled region with the name, the path from the chat's folder and its actions", async () => {
    install(text("# Draft\n"));
    show();
    const region = screen.getByRole("region", { name: "File: POSTS.md" });
    expect(region).toBeTruthy();
    expect(screen.getByText("reports/POSTS.md")).toBeTruthy();
    expect(
      await screen.findByRole("button", { name: /Open in Cursor/ }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close file" })).toBeTruthy();
    expect(document.activeElement).toBe(region);
  });

  it("renders Markdown as a reply does, with a table, and Raw shows the lines", async () => {
    install(text("# Draft\n\n| a | b |\n| - | - |\n| 1 | 2 |\n"));
    show();
    expect(await screen.findByRole("heading", { name: "Draft" })).toBeTruthy();
    expect(screen.getByRole("table")).toBeTruthy();
    const raw = screen.getByRole("button", { name: "Raw" });
    expect(raw.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(raw);
    expect(raw.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText("# Draft")).toBeTruthy();
    expect(document.querySelector("[data-file-lines]")?.textContent).toContain(
      "| a | b |",
    );
  });

  it("shows code as numbered lines", async () => {
    install(text("const a = 1;\nconst b = 2;\n"));
    show(vi.fn(), "/Users/me/sway/src/a.ts");
    expect(await screen.findByText("const b = 2;")).toBeTruthy();
    const lines = document.querySelectorAll("[data-file-lines] > div");
    expect(lines).toHaveLength(2);
    expect(lines[1]?.textContent).toBe("2const b = 2;");
    expect(screen.queryByRole("button", { name: "Raw" })).toBeNull();
  });

  it("closes on Esc", async () => {
    install(text("hi"));
    const onClose = show();
    await screen.findByText("hi");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("leaves Esc in the reply box alone", async () => {
    install(text("hi"));
    const onClose = show();
    await screen.findByText("hi");
    const box = document.createElement("textarea");
    document.body.append(box);
    fireEvent.keyDown(box, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    box.remove();
  });

  it("says a file that is gone is gone", async () => {
    install({ ok: false, problem: "missing", error: "gone" });
    show();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(
      /This file is not on this (Mac|computer) any more\./,
    );
  });

  it("says a big file is too big, with the way out", async () => {
    const bridge = install({ ok: false, problem: "too-big", error: "big" });
    show();
    expect(
      await screen.findByText("Harbor shows text files up to 2 MB."),
    ).toBeTruthy();
    expect(await screen.findByText("Open it in Cursor.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open in Cursor" }));
    expect(bridge.openInEditor).toHaveBeenCalledWith(PATH);
  });

  it("draws the skeleton only once a read takes over 150 ms", async () => {
    vi.useFakeTimers();
    let answer: (reply: TextFileReply) => void = () => undefined;
    install(() => new Promise((done) => (answer = done)));
    show();
    const busy = (): number =>
      document.querySelectorAll(".animate-pulse").length;
    act(() => vi.advanceTimersByTime(100));
    expect(busy()).toBe(0);
    act(() => vi.advanceTimersByTime(100));
    expect(busy()).toBeGreaterThan(0);
    await act(async () => answer(text("ready")));
    vi.useRealTimers();
    await waitFor(() => expect(screen.getByText("ready")).toBeTruthy());
    expect(busy()).toBe(0);
  });

  it("asks again with the mtime it has, and keeps the text on unchanged", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const bridge = install(text("first"));
    show();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByText("first")).toBeTruthy();
    bridge.readTextFile.mockImplementation(async () => ({
      ok: true,
      mtimeMs: 1,
      unchanged: true,
    }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    expect(bridge.readTextFile).toHaveBeenLastCalledWith({
      path: PATH,
      mtimeMs: 1,
    });
    expect(screen.getByText("first")).toBeTruthy();
  });
});
