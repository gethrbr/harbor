import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clampHeight,
  folderName,
  hslTokenToHex,
  isTerminalKey,
  resetTerminalState,
  setTerminalOpen,
  TERMINAL_MIN,
  type TerminalEvent,
  type TerminalOpenReply,
  terminalTheme,
} from "./terminal-model";

// A stand-in for xterm.js, which needs a real canvas: it records what the pane
// writes and lets a test type into it.
const fakeTerms: FakeTerminal[] = [];
class FakeTerminal {
  cols = 80;
  rows = 24;
  written: string[] = [];
  options: Record<string, unknown>;
  focused = false;
  private typed: ((data: string) => void) | null = null;
  constructor(options: Record<string, unknown>) {
    this.options = options;
    fakeTerms.push(this);
  }
  loadAddon(): void {}
  open(): void {}
  attachCustomKeyEventHandler(): void {}
  write(data: string): void {
    this.written.push(data);
  }
  reset(): void {
    this.written = [];
  }
  focus(): void {
    this.focused = true;
  }
  onData(listener: (data: string) => void): { dispose(): void } {
    this.typed = listener;
    return { dispose: () => (this.typed = null) };
  }
  onResize(): { dispose(): void } {
    return { dispose: () => undefined };
  }
  dispose(): void {}
  type(data: string): void {
    this.typed?.(data);
  }
}
vi.mock("@xterm/xterm", () => ({ Terminal: FakeTerminal }));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit(): void {}
  },
}));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

const { TerminalButton, TerminalDrawer } = await import("./terminal-drawer");

interface OpenCall {
  threadId: string;
  pane: number;
  cwd: string;
  fresh?: boolean;
}

function installBridge(reply: (call: OpenCall) => TerminalOpenReply): {
  opens: OpenCall[];
  writes: [string, string][];
  closes: string[];
  emit: (event: TerminalEvent) => void;
} {
  const opens: OpenCall[] = [];
  const writes: [string, string][] = [];
  const closes: string[] = [];
  const listeners = new Set<(event: TerminalEvent) => void>();
  window.harbor = {
    openTerminal: async (call: OpenCall) => {
      opens.push(call);
      return reply(call);
    },
    writeTerminal: (id: string, data: string) => writes.push([id, data]),
    resizeTerminal: () => undefined,
    closeTerminal: async (id: string) => {
      closes.push(id);
      return { ok: true };
    },
    onTerminalEvent: (listener: (event: TerminalEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as typeof window.harbor;
  return {
    opens,
    writes,
    closes,
    emit: (event) => listeners.forEach((listener) => listener(event)),
  };
}

const session = (
  call: OpenCall,
  extra: Partial<{ id: string; replay: string; exitCode: number | null }> = {},
): TerminalOpenReply => ({
  ok: true,
  session: {
    id:
      extra.id ?? `s-${call.threadId}-${call.pane}${call.fresh ? "-new" : ""}`,
    threadId: call.threadId,
    pane: call.pane,
    cwd: call.cwd,
    shell: "zsh",
    replay: extra.replay ?? "",
    exitCode: extra.exitCode ?? null,
  },
});

const ctrlBacktick = (): void => {
  fireEvent.keyDown(window, { key: "`", code: "Backquote", ctrlKey: true });
};

function Page({ threadId = "t1" }: { threadId?: string }): React.ReactElement {
  return (
    <div>
      <TerminalButton threadId={threadId} cwd="/work/shop" />
      <TerminalDrawer threadId={threadId} cwd="/work/shop" />
    </div>
  );
}

beforeEach(() => {
  resetTerminalState();
  fakeTerms.length = 0;
  window.localStorage.clear();
});

afterEach(() => {
  delete window.harbor;
});

describe("the terminal drawer", () => {
  it("shows nothing in a browser, with no desktop app to run a shell", () => {
    render(<Page />);
    expect(
      screen.queryByRole("button", { name: "Open a terminal" }),
    ).toBeNull();
    act(() => setTerminalOpen("t1", true));
    expect(screen.queryByRole("region", { name: "Terminal" })).toBeNull();
  });

  it("opens from the header button with the chat's shell in its folder, and hides again", async () => {
    const bridge = installBridge((call) => session(call));
    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: "Open a terminal" }));
    expect(screen.getByRole("region", { name: "Terminal" })).toBeTruthy();
    await waitFor(() => expect(bridge.opens).toHaveLength(1));
    expect(bridge.opens[0]).toMatchObject({
      threadId: "t1",
      pane: 0,
      cwd: "/work/shop",
      fresh: false,
    });
    await screen.findByText("zsh in shop");
    expect(
      screen.getByRole("button", { name: "Hide the terminal", pressed: true }),
    ).toBeTruthy();

    fireEvent.click(
      screen.getAllByRole("button", { name: "Hide the terminal" })[1]!,
    );
    expect(screen.queryByRole("region", { name: "Terminal" })).toBeNull();
    // Hidden, not ended: the shell keeps running.
    expect(bridge.closes).toEqual([]);
  });

  it("toggles with Ctrl+`, even from inside the shell, and puts the cursor in it", async () => {
    installBridge((call) => session(call));
    render(<Page />);
    ctrlBacktick();
    expect(screen.getByRole("region", { name: "Terminal" })).toBeTruthy();
    await waitFor(() => expect(fakeTerms[0]?.focused).toBe(true));
    ctrlBacktick();
    expect(screen.queryByRole("region", { name: "Terminal" })).toBeNull();
  });

  it("replays the shell's output, then writes only its own new output and sends keys", async () => {
    const bridge = installBridge((call) =>
      session(call, { id: "s1", replay: "$ ls\r\nREADME.md\r\n" }),
    );
    render(<Page />);
    act(() => setTerminalOpen("t1", true));
    await waitFor(() =>
      expect(fakeTerms[0]?.written).toContain("$ ls\r\nREADME.md\r\n"),
    );
    const term = fakeTerms[0]!;
    act(() => {
      bridge.emit({ kind: "data", id: "other", data: "not mine" });
      bridge.emit({ kind: "data", id: "s1", data: "hello" });
    });
    expect(term.written).toContain("hello");
    expect(term.written).not.toContain("not mine");
    term.type("pwd\r");
    expect(bridge.writes).toEqual([["s1", "pwd\r"]]);
  });

  it("says when the shell ended, and Enter starts a new one", async () => {
    const bridge = installBridge((call) =>
      session(call, { id: call.fresh ? "s2" : "s1" }),
    );
    render(<Page />);
    act(() => setTerminalOpen("t1", true));
    await waitFor(() => expect(bridge.opens).toHaveLength(1));
    await waitFor(() => expect(fakeTerms[0]?.written).toBeDefined());
    act(() =>
      bridge.emit({ kind: "exit", id: "s1", exitCode: 1, signal: null }),
    );
    const first = fakeTerms[0]!;
    expect(first.written.join("")).toContain(
      "The shell ended with code 1. Press Enter for a new one.",
    );
    first.type("x");
    expect(bridge.writes).toEqual([]);
    act(() => first.type("\r"));
    await waitFor(() =>
      expect(bridge.opens.at(-1)).toMatchObject({ fresh: true }),
    );
  });

  it("splits into two shells side by side, and ending closes both", async () => {
    const bridge = installBridge((call) => session(call));
    render(<Page />);
    act(() => setTerminalOpen("t1", true));
    fireEvent.click(screen.getByRole("button", { name: "Split the terminal" }));
    await waitFor(() =>
      expect(bridge.opens.map((call) => call.pane).sort()).toEqual([0, 1]),
    );
    expect(document.querySelectorAll("[data-terminal-pane]")).toHaveLength(2);

    fireEvent.click(
      screen.getByRole("button", { name: "Back to one terminal" }),
    );
    await waitFor(() => expect(bridge.closes).toEqual(["s-t1-1"]));
    expect(document.querySelectorAll("[data-terminal-pane]")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "End the terminal" }));
    await waitFor(() => expect(bridge.closes).toEqual(["s-t1-1", "s-t1-0"]));
    expect(screen.queryByRole("region", { name: "Terminal" })).toBeNull();
  });

  it("shows the app's reason when a shell cannot start", async () => {
    installBridge(() => ({
      ok: false,
      error: "The chat's folder is not on this computer any more: /work/shop",
    }));
    render(<Page />);
    act(() => setTerminalOpen("t1", true));
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /not on this computer any more/,
    );
  });

  it("is resized by keyboard on its edge, and Enter puts it back", async () => {
    installBridge((call) => session(call));
    render(<Page />);
    act(() => setTerminalOpen("t1", true));
    const edge = screen.getByRole("button", {
      name: /Resize the terminal, 260 pixels tall/,
    });
    fireEvent.keyDown(edge, { key: "ArrowUp", shiftKey: true });
    expect(
      screen.getByRole("button", {
        name: /Resize the terminal, 324 pixels tall/,
      }),
    ).toBeTruthy();
    expect(window.localStorage.getItem("harbor.threads.terminal-height")).toBe(
      "324",
    );
    fireEvent.keyDown(edge, { key: "Enter" });
    expect(
      screen.getByRole("button", { name: /260 pixels tall/ }),
    ).toBeTruthy();
  });

  it("keeps each chat's drawer to itself", () => {
    installBridge((call) => session(call));
    const { rerender } = render(<Page threadId="a" />);
    act(() => setTerminalOpen("a", true));
    rerender(<Page threadId="b" />);
    expect(screen.queryByRole("region", { name: "Terminal" })).toBeNull();
    rerender(<Page threadId="a" />);
    expect(screen.getByRole("region", { name: "Terminal" })).toBeTruthy();
  });
});

describe("the drawer's helpers", () => {
  it("reads Ctrl+` and nothing else", () => {
    const press = {
      key: "`",
      code: "Backquote",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    };
    expect(isTerminalKey(press)).toBe(true);
    expect(isTerminalKey({ ...press, metaKey: true })).toBe(false);
    expect(isTerminalKey({ ...press, ctrlKey: false })).toBe(false);
    expect(isTerminalKey({ ...press, key: "ß" })).toBe(true);
  });

  it("keeps the drawer between its floor and three quarters of the chat", () => {
    expect(clampHeight(50, 800)).toBe(TERMINAL_MIN);
    expect(clampHeight(700, 800)).toBe(600);
    expect(clampHeight(300, 100)).toBe(TERMINAL_MIN);
  });

  it("turns the app's HSL tokens into the terminal's colours, per theme", () => {
    expect(hslTokenToHex("0 0% 100%")).toBe("#ffffff");
    expect(hslTokenToHex("240 3.2% 6.1%")).toBe("#0f0f10");
    expect(hslTokenToHex("nope")).toBeNull();
    const dark = terminalTheme(
      (token) => (token === "--background" ? "240 3.2% 6.1%" : "220 4.9% 88%"),
      true,
    );
    expect(dark).toMatchObject({
      background: "#0f0f10",
      foreground: "#dfe0e2",
      cursor: "#dfe0e2",
      selectionBackground: "#dfe0e233",
    });
    const light = terminalTheme(() => "", false);
    expect(light.background).toBe("#f8fbfb");
    expect(light.red).not.toBe(dark.red);
  });

  it("gives each program colour at least 4.5:1 on its page", () => {
    const luminance = (hex: string): number => {
      const [r, g, b] = [1, 3, 5].map((at) => {
        const c = parseInt(hex.slice(at, at + 2), 16) / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const ratio = (a: string, b: string): number => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (hi! + 0.05) / (lo! + 0.05);
    };
    for (const dark of [false, true]) {
      const theme = terminalTheme(() => "", dark);
      for (const name of [
        "red",
        "green",
        "yellow",
        "blue",
        "magenta",
        "cyan",
        "brightRed",
        "brightGreen",
        "brightYellow",
        "brightBlue",
        "brightMagenta",
        "brightCyan",
      ] as const) {
        expect(
          ratio(theme[name], theme.background),
          `${dark ? "dark" : "light"} ${name}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("names the folder by its last part", () => {
    expect(folderName("/work/shop/")).toBe("shop");
    expect(folderName("C:\\code\\api")).toBe("api");
  });
});
