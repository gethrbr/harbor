import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Command, CommandList } from "@/components/ui/command";

import { PaletteThreadActions } from "../palette-thread-actions";
import { isTerminalOpen, resetTerminalState } from "./terminal-model";
import {
  type ThreadCommandActions,
  type ThreadCommandInfo,
  threadCommandsNow,
  usePublishThreadCommands,
} from "./thread-commands";

const INFO: ThreadCommandInfo = {
  id: "chat-1",
  title: "Fix the login form",
  vendor: "claude",
  cwd: "/work/shop",
  pinned: false,
  done: false,
  canFork: true,
  canSwitch: true,
};

function actions(): ThreadCommandActions &
  Record<string, ReturnType<typeof vi.fn>> {
  return {
    newChat: vi.fn(),
    rename: vi.fn(),
    pin: vi.fn(),
    done: vi.fn(),
    fork: vi.fn(),
    switchAgent: vi.fn(),
  };
}

function Publisher({
  info,
  acts,
}: {
  info: ThreadCommandInfo | null;
  acts: ThreadCommandActions;
}): null {
  usePublishThreadCommands(info, acts);
  return null;
}

function renderPalette(
  info: ThreadCommandInfo | null,
  acts: ThreadCommandActions,
): { ran: (() => void)[] } & ReturnType<typeof render> {
  const ran: (() => void)[] = [];
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <Publisher info={info} acts={acts} />
      <Command>
        <CommandList>
          <PaletteThreadActions
            onRun={(action) => {
              ran.push(action);
              action();
            }}
          />
        </CommandList>
      </Command>
    </QueryClientProvider>,
  );
  return { ran, ...view };
}

function installBridge(): void {
  window.harbor = {
    threads: async () => ({ ok: true, threads: [] }),
    agentCatalog: async () => ({
      ok: true,
      agents: [
        { vendor: "claude", name: "Claude Code", installed: true, models: [] },
        { vendor: "codex", name: "Codex", installed: true, models: [] },
        { vendor: "cursor", name: "Cursor", installed: false, models: [] },
      ],
    }),
    openFolderInEditor: vi.fn(async () => ({ ok: true })),
    openTerminal: vi.fn(),
  } as unknown as typeof window.harbor;
}

afterEach(() => {
  delete window.harbor;
  resetTerminalState();
});

describe("the open chat's actions in Cmd+K", () => {
  it("shows nothing when no chat is open (any page but Threads)", () => {
    installBridge();
    renderPalette(null, actions());
    expect(screen.queryByText("This chat")).toBeNull();
    expect(threadCommandsNow()).toBeNull();
  });

  it("lists new chat, rename, pin, done, fork, terminal, folder and the other agents", async () => {
    installBridge();
    renderPalette(INFO, actions());
    expect(screen.getByText("This chat")).toBeTruthy();
    for (const label of [
      "New chat in shop",
      "Rename chat",
      "Pin chat",
      "Mark chat as done",
      "Fork chat",
      "Open terminal",
      "Open folder in editor",
    ]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    // Only agents installed, that Harbor can write to, other than the chat's own.
    expect(await screen.findByText("Switch to Codex")).toBeTruthy();
    expect(screen.queryByText("Switch to Claude Code")).toBeNull();
    expect(screen.queryByText("Switch to Cursor")).toBeNull();
  });

  it("runs each through the page's latest actions", async () => {
    installBridge();
    const acts = actions();
    renderPalette(INFO, acts);
    fireEvent.click(screen.getByText("Rename chat"));
    fireEvent.click(screen.getByText("Pin chat"));
    fireEvent.click(screen.getByText("Mark chat as done"));
    fireEvent.click(screen.getByText("Fork chat"));
    fireEvent.click(screen.getByText("New chat in shop"));
    fireEvent.click(await screen.findByText("Switch to Codex"));
    expect(acts.rename).toHaveBeenCalledOnce();
    expect(acts.pin).toHaveBeenCalledOnce();
    expect(acts.done).toHaveBeenCalledOnce();
    expect(acts.fork).toHaveBeenCalledOnce();
    expect(acts.newChat).toHaveBeenCalledOnce();
    expect(acts.switchAgent).toHaveBeenCalledWith("codex");
  });

  it("opens the chat's terminal and its folder in the editor", async () => {
    installBridge();
    renderPalette(INFO, actions());
    fireEvent.click(screen.getByText("Open terminal"));
    expect(isTerminalOpen("chat-1")).toBe(true);
    fireEvent.click(screen.getByText("Open folder in editor"));
    await waitFor(() =>
      expect(
        (
          window.harbor as unknown as {
            openFolderInEditor: ReturnType<typeof vi.fn>;
          }
        ).openFolderInEditor,
      ).toHaveBeenCalledWith("/work/shop"),
    );
  });

  it("words pin and done by the chat's state, and leaves out what it cannot do", () => {
    installBridge();
    renderPalette(
      {
        ...INFO,
        pinned: true,
        done: true,
        canFork: false,
        canSwitch: false,
        cwd: null,
      },
      actions(),
    );
    expect(screen.getByText("Unpin chat")).toBeTruthy();
    expect(screen.getByText("Bring chat back")).toBeTruthy();
    for (const gone of [
      "Fork chat",
      "Open terminal",
      "Open folder in editor",
      "New chat in shop",
    ]) {
      expect(screen.queryByText(gone)).toBeNull();
    }
    expect(screen.queryByText(/Switch to/)).toBeNull();
  });

  it("republishes only when what it shows changes, and clears on leaving", () => {
    installBridge();
    const first = actions();
    const { rerender, unmount } = render(
      <Publisher info={INFO} acts={first} />,
    );
    const published = threadCommandsNow();
    const second = actions();
    rerender(<Publisher info={{ ...INFO }} acts={second} />);
    expect(threadCommandsNow()).toBe(published);
    // The same published object runs the newest actions.
    act(() => threadCommandsNow()?.actions.pin());
    expect(second.pin).toHaveBeenCalledOnce();
    expect(first.pin).not.toHaveBeenCalled();
    rerender(<Publisher info={{ ...INFO, pinned: true }} acts={second} />);
    expect(threadCommandsNow()?.info.pinned).toBe(true);
    unmount();
    expect(threadCommandsNow()).toBeNull();
  });
});
