const VENDOR_NAME: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  copilot: "Copilot",
};

/** The product name for the `vendor` a hook reports (`claude` → "Claude Code"). */
export function vendorName(vendor: string): string {
  return (
    VENDOR_NAME[vendor] ?? vendor.charAt(0).toUpperCase() + vendor.slice(1)
  );
}
