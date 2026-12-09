/**
 * Whether the sidebar's Projects section is open. Open by default; the
 * person's choice is remembered on this Mac.
 */
const STORAGE_KEY = "harbor.km.projects-open";

export function readProjectsOpen(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(STORAGE_KEY) !== "0";
  } catch {
    // Storage can be off; the section then opens, which is harmless.
    return true;
  }
}

export function writeProjectsOpen(open: boolean): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, open ? "1" : "0");
  } catch {
    // Not remembered across launches; the section still opens or closes now.
  }
}
