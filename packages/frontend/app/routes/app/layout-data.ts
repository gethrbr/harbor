/**
 * `processLoaderData`: which workspace this tab boots into.
 *
 * This lives in its own module because `v8_splitRouteModules` is on: a helper
 * that is a second export of a route module does not travel into the
 * `clientLoader` chunk with its caller, leaving a dangling reference. A route
 * module exports route exports only.
 *
 * Its precedence, this tab's pin over the user's global preference, prevents
 * writes to the wrong workspace; see `layout.workspace-resolution.test.ts`.
 */
import { redirect } from "react-router";

import type { User, Workspace } from "@/lib/types/interfaces";
import { pinWorkspaceId, readPinnedWorkspaceId } from "@/lib/workspace-pin";

export async function processLoaderData(user: User, workspaces: Workspace[]) {
  // If user has no workspaces, redirect to onboarding
  if (!workspaces || workspaces.length === 0) {
    return redirect("/onboarding");
  }

  let activeWorkspace = null;

  // This tab's pin outranks the stored preference. `preferences.lastWorkspaceId`
  // is global to the user and written by every client, so without the pin a
  // second tab switching workspace would drag this one with it. See
  // `lib/workspace-pin.ts`.
  const pinnedId = readPinnedWorkspaceId();
  if (pinnedId) {
    activeWorkspace = workspaces.find((workspace) => workspace.id === pinnedId);
    // Deliberately no `else` branch: a pin naming a workspace this user has
    // left simply falls through to the preference below.
  }

  // Otherwise the stored preference - still the right default for a NEW tab,
  // which is the question it actually answers.
  if (!activeWorkspace && user?.preferences?.lastWorkspaceId) {
    activeWorkspace = workspaces.find(
      (workspace) => workspace.id === user?.preferences?.lastWorkspaceId,
    );
  }

  // If no active workspace found from preferences or no preferences, use first workspace
  if (!activeWorkspace && workspaces.length > 0) {
    activeWorkspace = workspaces[0];
  }

  // Adopt whatever resolved, so a tab opened before it had a pin keeps the
  // workspace it is already showing rather than drifting on the next load.
  pinWorkspaceId(activeWorkspace?.id);

  return { workspaces, user, activeWorkspace };
}
