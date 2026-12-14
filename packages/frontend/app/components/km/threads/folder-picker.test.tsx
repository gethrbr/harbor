import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FolderPicker } from "./folder-picker";
import type { ChatFolderReply } from "./model";

function setup(
  reply: ChatFolderReply | null,
  folders: readonly string[] = ["/Users/me/harbor"],
): { onFolder: ReturnType<typeof vi.fn>; asked: string[] } {
  const asked: string[] = [];
  window.harbor = (reply
    ? {
        chatFolder: async (kind: string) => {
          asked.push(kind);
          return reply;
        },
      }
    : {}) as unknown as typeof window.harbor;
  const onFolder = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FolderPicker
        folder={folders[0] ?? null}
        folders={folders}
        onFolder={onFolder}
      />
    </QueryClientProvider>,
  );
  return { onFolder, asked };
}

function openPicker(): void {
  fireEvent.click(screen.getByRole("button", { name: /^Folder:/ }));
}

afterEach(() => {
  delete window.harbor;
});

describe("the folder picker", () => {
  it("starts a chat with no project in the folder the app answers", async () => {
    const { onFolder, asked } = setup({
      ok: true,
      folder: "/Users/me/Harbor Chats",
    });
    openPicker();
    fireEvent.click(
      screen.getByRole("button", { name: "Chat with no project" }),
    );
    await waitFor(() =>
      expect(onFolder).toHaveBeenCalledWith("/Users/me/Harbor Chats"),
    );
    expect(asked).toEqual(["plain"]);
  });

  it("opens the app's folder picker from Open a folder", async () => {
    const { onFolder, asked } = setup({ ok: true, folder: "/Users/me/notes" });
    openPicker();
    fireEvent.click(screen.getByRole("button", { name: "Open a folder..." }));
    await waitFor(() =>
      expect(onFolder).toHaveBeenCalledWith("/Users/me/notes"),
    );
    expect(asked).toEqual(["pick"]);
  });

  it("opens with no folders yet, so the first chat can pick one", () => {
    setup({ ok: false, cancelled: true }, []);
    const trigger = screen.getByRole("button", { name: /^Folder:/ });
    expect(trigger).not.toBeDisabled();
    openPicker();
    expect(screen.getByText(/No folders yet/)).toBeInTheDocument();
  });

  it("says what went wrong and keeps the folder", async () => {
    const { onFolder } = setup({ ok: false, error: "Harbor could not set up" });
    openPicker();
    fireEvent.click(
      screen.getByRole("button", { name: "Chat with no project" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Harbor could not set up",
    );
    expect(onFolder).not.toHaveBeenCalled();
  });

  it("offers neither outside the app", () => {
    setup(null);
    openPicker();
    expect(screen.queryByRole("button", { name: "Open a folder..." })).toBe(
      null,
    );
  });
});
