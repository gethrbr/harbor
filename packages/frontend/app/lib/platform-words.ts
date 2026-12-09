/**
 * The words that change with the computer Harbor runs on: "this Mac" or "this
 * computer", Finder or File Explorer, ⌘ or Ctrl. Read at call time, so a test
 * can set the platform, and so copy built in plain functions stays right.
 *
 * The desktop app says which OS it is through its bridge (`window.harbor.platform`,
 * Node's `process.platform`). A plain browser falls back to
 * `navigator.userAgentData.platform`, then `navigator.platform`. When none of
 * them says, the words are the neutral ones.
 */

/** The OS families the copy knows. `other` gets the neutral words. */
export type OsFamily = "mac" | "windows" | "linux" | "other";

interface UserAgentData {
  platform?: string;
}

/** Map one platform name (Node's `darwin`, the browser's `MacIntel`, `Win32`, `Linux x86_64`) to its family. */
export function osFamilyOf(name: string | null | undefined): OsFamily {
  const value = (name ?? "").toLowerCase();
  if (value === "") return "other";
  if (value.startsWith("mac") || value === "darwin") return "mac";
  if (value.startsWith("win")) return "windows";
  if (value.includes("linux")) return "linux";
  return "other";
}

/** The OS this page runs on: the desktop bridge first, then the browser's own answer. */
export function currentOs(): OsFamily {
  if (typeof window !== "undefined") {
    const fromBridge = osFamilyOf(window.harbor?.platform);
    if (fromBridge !== "other") return fromBridge;
  }
  if (typeof navigator === "undefined") return "other";
  const hints = (navigator as Navigator & { userAgentData?: UserAgentData })
    .userAgentData;
  const fromHints = osFamilyOf(hints?.platform);
  if (fromHints !== "other") return fromHints;
  return osFamilyOf(navigator.platform);
}

/** "this Mac" on macOS, "this computer" everywhere else. */
export function thisComputer(os: OsFamily = currentOs()): string {
  return os === "mac" ? "this Mac" : "this computer";
}

/** "This Mac" or "This computer", for the start of a sentence or a title. */
export function thisComputerTitle(os: OsFamily = currentOs()): string {
  const words = thisComputer(os);
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** "your Mac" on macOS, "your computer" everywhere else. */
export function yourComputer(os: OsFamily = currentOs()): string {
  return os === "mac" ? "your Mac" : "your computer";
}

/** The app that shows files: Finder, File Explorer, or Files on Linux. */
export function fileManager(os: OsFamily = currentOs()): string {
  if (os === "mac") return "Finder";
  if (os === "windows") return "File Explorer";
  if (os === "linux") return "Files";
  return "the file manager";
}

/** "Show in Finder" and its kin, for the menu item that reveals a file. */
export function showInFileManager(os: OsFamily = currentOs()): string {
  return `Show in ${fileManager(os)}`;
}

const MAC_KEYS: Readonly<Record<string, string>> = { Enter: "↩" };

/**
 * A shortcut with the command key: `shortcut("Z")` is "⌘Z" on macOS and
 * "Ctrl+Z" elsewhere; `shortcut("Enter")` is "⌘↩" or "Ctrl+Enter". The key
 * handlers take ⌘ or Ctrl alike, so the hint only has to name the right one.
 */
export function shortcut(key: string, os: OsFamily = currentOs()): string {
  if (os === "mac") return `⌘${MAC_KEYS[key] ?? key}`;
  return `Ctrl+${key}`;
}
