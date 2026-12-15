/**
 * The Electron preload bridge, `window.harbor` (plan, section 7).
 *
 * Only the Harbor desktop app writes files on this Mac. In a plain browser the
 * bridge is absent, and every button that would write a file says "Needs the
 * desktop app" instead. Inside the desktop app the bridge is always there, so
 * none of these words ever show there.
 */
import type { HarborBridge } from "@/lib/api/knowledge-contract";
import type { UsageBridge } from "@/routes/app/settings/_components/usage-count";

import type { CheckBridge } from "./command-check";
import type { ProjectBridge } from "./connect-project";
import type { VersionsBridge } from "./file-versions";
import type { ScanEvents } from "./launch-scan";
import type { McpSyncBridge } from "./mcp-sync";
import type { SetupBridge } from "./setup-checks";
import type { GuardBridge } from "./threads/chat-guardrails";
import type { HereBridge } from "./threads/harbor-here";
import type { ThreadsBridge } from "./threads/model";

declare global {
  interface Window {
    /** Set by the Harbor app's preload script; absent in a plain browser. */
    harbor?: HarborBridge &
      ScanEvents &
      ProjectBridge &
      SetupBridge &
      CheckBridge &
      GuardBridge &
      VersionsBridge &
      McpSyncBridge &
      UsageBridge &
      ThreadsBridge &
      HereBridge;
  }
}

/** The bridge, read at call time so a test can install or remove it. */
export function harborBridge(): HarborBridge | null {
  if (typeof window === "undefined") return null;
  return window.harbor ?? null;
}

/** The label a file-writing button carries when there is no bridge. */
export const OPEN_IN_APP = "Needs the desktop app";

/** Why a write is refused in a plain browser, and what to do about it. */
export const OPEN_IN_APP_HINT =
  "Changing files needs the Harbor desktop app. Open it to do this.";
