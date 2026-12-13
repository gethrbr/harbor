import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatFolderContext } from "./file-link";
import { forgetPreviews } from "./file-preview";
import type { FileImageReply } from "./model";
import { ReplyMarkdown } from "./reply-markdown";

const COVER = "/Users/me/gtm/out/cover.png";
const PIXEL = "data:image/png;base64,iVBORw0KGgo=";

type Bridge = {
  fileImage?: ReturnType<typeof vi.fn>;
  openFile?: ReturnType<typeof vi.fn>;
  openInEditor?: ReturnType<typeof vi.fn>;
};

const install = (bridge: Bridge): void => {
  (window as unknown as { harbor: unknown }).harbor = bridge;
};

const draw = (text: string): ReturnType<typeof render> =>
  render(
    <ChatFolderContext.Provider value="/Users/me/gtm">
      <ReplyMarkdown text={text} />
    </ChatFolderContext.Provider>,
  );

const shown = (): ReturnType<typeof vi.fn> =>
  vi.fn(
    async (): Promise<FileImageReply> => ({
      ok: true,
      mtimeMs: 7,
      dataUrl: PIXEL,
    }),
  );

/** An IntersectionObserver that says each element is in view as soon as it is watched. */
class InView {
  constructor(private readonly callback: IntersectionObserverCallback) {}
  observe(target: Element): void {
    this.callback(
      [{ isIntersecting: true, target } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
  unobserve(): void {}
  disconnect(): void {}
}

/** An IntersectionObserver that never says anything is in view. */
class NeverInView {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

beforeEach(() => {
  forgetPreviews();
  vi.stubGlobal("IntersectionObserver", InView);
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as unknown as { harbor?: unknown }).harbor;
});

describe("an image an agent names in a reply", () => {
  it("shows a card under the paragraph that opens the file", async () => {
    const fileImage = shown();
    const openFile = vi.fn(async () => ({ ok: true as const }));
    install({ fileImage, openFile, openInEditor: vi.fn() });
    const { container } = draw(`The cover is at \`${COVER}\`. Have a look.`);

    const card = await screen.findByRole("button", { name: "Open cover.png" });
    await waitFor(() =>
      expect(card.querySelector("img")?.getAttribute("src")).toBe(PIXEL),
    );
    expect(fileImage).toHaveBeenCalledWith({ path: COVER, mtimeMs: undefined });
    expect(screen.getByText("cover.png")).toBeTruthy();
    // The card sits after the paragraph, not inside it.
    expect(container.querySelector("p [data-file-preview]")).toBeNull();

    fireEvent.click(card);
    expect(openFile).toHaveBeenCalledWith(COVER);
  });

  it("reads a path relative to the chat's folder", async () => {
    const fileImage = shown();
    install({ fileImage, openFile: vi.fn() });
    draw("Saved `out/cover.png`.");
    await screen.findByRole("button", { name: "Open cover.png" });
    expect(fileImage).toHaveBeenCalledWith({ path: COVER, mtimeMs: undefined });
  });

  it("shows a card for a whole path in plain words too", async () => {
    install({ fileImage: shown(), openFile: vi.fn() });
    draw(`Rendered to ${COVER}.`);
    expect(
      await screen.findByRole("button", { name: "Open cover.png" }),
    ).toBeTruthy();
  });

  it("keeps the card's space with a still frame and reads nothing until it is near the view", () => {
    vi.stubGlobal("IntersectionObserver", NeverInView);
    const fileImage = shown();
    install({ fileImage, openFile: vi.fn() });
    const { container } = draw(`See \`${COVER}\`.`);
    const card = container.querySelector("[data-file-preview]");
    expect(card?.getAttribute("aria-busy")).toBe("true");
    expect(card?.querySelector("img")).toBeNull();
    expect(fileImage).not.toHaveBeenCalled();
  });

  it("draws nothing extra for a file that is not there", async () => {
    const fileImage = vi.fn(
      async (): Promise<FileImageReply> => ({
        ok: false,
        error: "That image is not on this computer.",
      }),
    );
    install({ fileImage, openFile: vi.fn() });
    const { container } = draw(`See \`${COVER}\`.`);
    await waitFor(() => expect(fileImage).toHaveBeenCalled());
    await waitFor(() =>
      expect(container.querySelector("[data-file-preview]")).toBeNull(),
    );
    expect(screen.getByText(COVER)).toBeTruthy();
  });

  it("never previews SVG, a remote image, or a code block", () => {
    const fileImage = shown();
    install({ fileImage, openFile: vi.fn() });
    const { container } = draw(
      [
        "Logo at `/Users/me/gtm/logo.svg`.",
        "",
        "From https://example.com/a/cover.png today.",
        "",
        "```",
        COVER,
        "```",
      ].join("\n"),
    );
    expect(container.querySelector("[data-file-preview]")).toBeNull();
    expect(fileImage).not.toHaveBeenCalled();
  });

  it("shows nothing in a browser, and the path stays plain", () => {
    const { container } = draw(`The cover is at \`${COVER}\`.`);
    expect(container.querySelector("[data-file-preview]")).toBeNull();
    expect(screen.getByText(COVER).hasAttribute("data-file-link")).toBe(false);
  });

  it("asks again with the mtime it has, and keeps the image when unchanged", async () => {
    const fileImage = shown();
    install({ fileImage, openFile: vi.fn() });
    const first = draw(`See \`${COVER}\`.`);
    await waitFor(() =>
      expect(first.container.querySelector("img")).not.toBeNull(),
    );
    first.unmount();

    fileImage.mockImplementation(
      async (): Promise<FileImageReply> => ({
        ok: true,
        mtimeMs: 7,
        unchanged: true,
      }),
    );
    draw(`Again \`${COVER}\`.`);
    const card = screen.getByRole("button", { name: "Open cover.png" });
    // Kept from the first read: no frame waits.
    expect(card.querySelector("img")?.getAttribute("src")).toBe(PIXEL);
    await waitFor(() =>
      expect(fileImage).toHaveBeenLastCalledWith({ path: COVER, mtimeMs: 7 }),
    );
    expect(card.querySelector("img")?.getAttribute("src")).toBe(PIXEL);
  });
});

describe("Cmd+click on a path, by its kind", () => {
  it("goes to the app's open-by-kind call when it has one", () => {
    const openFile = vi.fn(async () => ({ ok: true as const }));
    const openInEditor = vi.fn();
    install({ openFile, openInEditor });
    draw("The deck is `/Users/me/gtm/deck.pdf`.");
    fireEvent.click(screen.getByText("/Users/me/gtm/deck.pdf"), {
      metaKey: true,
      ctrlKey: true,
    });
    expect(openFile).toHaveBeenCalledWith("/Users/me/gtm/deck.pdf");
    expect(openInEditor).not.toHaveBeenCalled();
  });

  it("falls back to the editor in an older app", () => {
    const openInEditor = vi.fn(async () => ({
      ok: true as const,
      editor: "Cursor",
    }));
    install({ openInEditor });
    draw("See `src/a.ts`.");
    fireEvent.click(screen.getByText("src/a.ts"), {
      metaKey: true,
      ctrlKey: true,
    });
    expect(openInEditor).toHaveBeenCalledWith("/Users/me/gtm/src/a.ts");
  });
});
