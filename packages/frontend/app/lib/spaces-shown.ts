/**
 * Whether the app shows Spaces at all. A workspace with one Space (the
 * General one every install has) has nothing to pick between, so the local
 * app hides Spaces there; someone who made a second Space keeps seeing and
 * managing them (onboarding plan, "People who already installed"). Only the
 * app hides them: the CLI, bindings and data are unchanged.
 */
import { useWorkspaceStore } from "@/stores/workspaces";

/** True with two or more Spaces. */
export function spacesShown(spaces: readonly unknown[] | undefined): boolean {
  return (spaces?.length ?? 0) > 1;
}

/** `spacesShown` for the active workspace. */
export function useSpacesShown(): boolean {
  return useWorkspaceStore((s) => spacesShown(s.activeWorkspace?.spaces));
}
