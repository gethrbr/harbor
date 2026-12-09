import { afterEach, describe, expect, it, vi } from "vitest";

import type { HarborBridge } from "@/lib/api/knowledge-contract";

import {
  currentOs,
  fileManager,
  osFamilyOf,
  shortcut,
  showInFileManager,
  thisComputer,
  thisComputerTitle,
  yourComputer,
  type OsFamily,
} from "./platform-words";

function installBridge(platform: string): void {
  window.harbor = { platform } as unknown as NonNullable<Window["harbor"]>;
}

afterEach(() => {
  delete window.harbor;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the words for each OS", () => {
  const cases: ReadonlyArray<
    [OsFamily, string, string, string, string, string, string]
  > = [
    ["mac", "this Mac", "This Mac", "your Mac", "Finder", "⌘Z", "⌘↩"],
    [
      "windows",
      "this computer",
      "This computer",
      "your computer",
      "File Explorer",
      "Ctrl+Z",
      "Ctrl+Enter",
    ],
    [
      "linux",
      "this computer",
      "This computer",
      "your computer",
      "Files",
      "Ctrl+Z",
      "Ctrl+Enter",
    ],
  ];

  it.each(cases)(
    "%s: %s, %s, %s, %s, %s, %s",
    (os, here, title, yours, files, undo, save) => {
      expect(thisComputer(os)).toBe(here);
      expect(thisComputerTitle(os)).toBe(title);
      expect(yourComputer(os)).toBe(yours);
      expect(fileManager(os)).toBe(files);
      expect(showInFileManager(os)).toBe(`Show in ${files}`);
      expect(shortcut("Z", os)).toBe(undo);
      expect(shortcut("Enter", os)).toBe(save);
    },
  );

  it("an OS it cannot tell gets the neutral words", () => {
    expect(thisComputer("other")).toBe("this computer");
    expect(showInFileManager("other")).toBe("Show in the file manager");
    expect(shortcut("Z", "other")).toBe("Ctrl+Z");
  });
});

describe("which OS this is", () => {
  it.each([
    ["darwin", "mac"],
    ["MacIntel", "mac"],
    ["macOS", "mac"],
    ["win32", "windows"],
    ["Win32", "windows"],
    ["Windows", "windows"],
    ["linux", "linux"],
    ["Linux x86_64", "linux"],
    ["Linux aarch64", "linux"],
    ["", "other"],
    ["freebsd", "other"],
  ] as const)("%s is %s", (name, os) => {
    expect(osFamilyOf(name)).toBe(os);
  });

  it("the desktop app's word comes first", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    installBridge("win32");
    expect(currentOs()).toBe("windows");
    expect(thisComputer()).toBe("this computer");
  });

  it("an app older than this page, with no platform, falls back to the browser", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    window.harbor = {} as HarborBridge as NonNullable<Window["harbor"]>;
    expect(currentOs()).toBe("linux");
    expect(fileManager()).toBe("Files");
  });

  it("a plain browser reads userAgentData before navigator.platform", () => {
    vi.stubGlobal("navigator", {
      ...navigator,
      platform: "Linux x86_64",
      userAgentData: { platform: "macOS" },
    });
    expect(currentOs()).toBe("mac");
    expect(thisComputer()).toBe("this Mac");
  });

  it("a plain browser on Windows", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    expect(currentOs()).toBe("windows");
    expect(shortcut("Z")).toBe("Ctrl+Z");
  });

  it("nothing to go by: the neutral words (the test DOM says no platform)", () => {
    expect(currentOs()).toBe("other");
    expect(thisComputer()).toBe("this computer");
  });
});
