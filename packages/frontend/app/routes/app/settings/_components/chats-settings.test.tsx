// Settings, Chats: dense rows that change a pref the moment they are used.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  readChatPrefs,
  writeChatPrefs,
} from "@/components/km/threads/chat-prefs";

import { ChatsSettings, shownMode } from "./chats-settings";
import { SettingsSidebar } from "./settings-sidebar";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

function draw(): void {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ChatsSettings />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  window.localStorage.clear();
  delete window.harbor;
});

describe("Settings, Chats", () => {
  it("is a row of the settings sidebar", () => {
    render(
      <MemoryRouter>
        <SettingsSidebar />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: "Chats" })).toHaveAttribute(
      "href",
      "/settings/chats",
    );
  });

  it("shows each New chat default, the notifications and drafts", () => {
    draw();
    expect(screen.getByLabelText("Agent")).toHaveTextContent("Claude Code");
    expect(screen.getByLabelText("Mode")).toHaveTextContent("Last used");
    expect(screen.getByLabelText("Effort")).toHaveTextContent("Last used");
    expect(
      screen.getByRole("switch", { name: "In a new worktree" }),
    ).not.toBeChecked();
    expect(
      screen.getByRole("switch", { name: "When an answer finishes" }),
    ).toBeChecked();
    expect(
      screen.getByRole("switch", { name: "When an agent waits for your OK" }),
    ).toBeChecked();
    expect(
      screen.getByRole("switch", { name: "Keep chat drafts" }),
    ).toBeChecked();
  });

  it("a switch keeps its pref at once", () => {
    draw();
    fireEvent.click(
      screen.getByRole("switch", { name: "When an answer finishes" }),
    );
    fireEvent.click(screen.getByRole("switch", { name: "In a new worktree" }));
    expect(readChatPrefs().notifyOnFinish).toBe(false);
    expect(readChatPrefs().worktreeByDefault).toBe(true);
    expect(
      screen.getByRole("switch", { name: "When an answer finishes" }),
    ).not.toBeChecked();
  });

  it("groups every notification switch, with how macOS can block them", () => {
    draw();
    const on = [
      "When an answer finishes",
      "When an answer stops with an error",
      "When an agent waits for your OK",
    ];
    for (const name of on) {
      expect(screen.getByRole("switch", { name })).toBeChecked();
    }
    for (const name of ["Play a sound", "Also when Harbor is in front"]) {
      expect(screen.getByRole("switch", { name })).not.toBeChecked();
    }
    fireEvent.click(screen.getByRole("switch", { name: "Play a sound" }));
    fireEvent.click(
      screen.getByRole("switch", { name: "Also when Harbor is in front" }),
    );
    fireEvent.click(
      screen.getByRole("switch", {
        name: "When an answer stops with an error",
      }),
    );
    expect(readChatPrefs()).toMatchObject({
      notifySound: true,
      notifyInFront: true,
      notifyOnError: false,
    });
    expect(
      screen.getByText(
        "macOS can also turn these off: System Settings, Notifications, Harbor.",
      ),
    ).toBeInTheDocument();
  });

  it("turning drafts off forgets the kept ones", () => {
    window.localStorage.setItem("harbor.threads.draft.t1", "half");
    draw();
    fireEvent.click(screen.getByRole("switch", { name: "Keep chat drafts" }));
    expect(readChatPrefs().keepDrafts).toBe(false);
    expect(window.localStorage.getItem("harbor.threads.draft.t1")).toBeNull();
  });

  it("names the stored defaults, and locks Effort for an agent that takes none", () => {
    writeChatPrefs({
      defaultAgent: "cursor",
      defaultMode: "edits",
      defaultEffort: "high",
    });
    draw();
    expect(screen.getByLabelText("Agent")).toHaveTextContent("Cursor");
    expect(screen.getByLabelText("Mode")).toHaveTextContent("Edit here");
    expect(screen.getByLabelText("Effort")).toBeDisabled();
    expect(
      screen.getByText("Cursor takes no effort level."),
    ).toBeInTheDocument();
  });

  it("shows Plan first as Look only on an agent that cannot plan", () => {
    expect(shownMode(null, "claude")).toBe("last");
    expect(shownMode("plan", "claude")).toBe("plan");
    expect(shownMode("plan", "some-new-agent")).toBe("ask");
  });

  it("shows the desktop app's editor choice only in the app", async () => {
    draw();
    expect(screen.queryByLabelText("Open in editor")).toBeNull();
    window.harbor = {
      editors: async () => ({
        found: ["Cursor", "Zed", "TextEdit"],
        chosen: "Zed",
      }),
      setEditor: vi.fn(),
    } as unknown as typeof window.harbor;
    cleanup();
    draw();
    const editor = await screen.findByLabelText("Open in editor");
    expect(within(editor).getByText("Zed")).toBeInTheDocument();
  });
});
