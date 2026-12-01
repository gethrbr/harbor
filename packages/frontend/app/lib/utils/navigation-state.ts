// Navigation state persistence utilities

const SIDEBAR_OPEN_STORAGE_KEY = "sidebar:open";

export function getSidebarOpenState(defaultValue = true): boolean {
  try {
    if (typeof window === "undefined" || !window.localStorage)
      return defaultValue;
    const saved = localStorage.getItem(SIDEBAR_OPEN_STORAGE_KEY);
    if (saved === null) return defaultValue;
    return saved === "true";
  } catch {
    return defaultValue;
  }
}

export function setSidebarOpenState(isOpen: boolean): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    localStorage.setItem(SIDEBAR_OPEN_STORAGE_KEY, String(isOpen));
  } catch (error) {
    console.error("Failed to save sidebar open state:", error);
  }
}
