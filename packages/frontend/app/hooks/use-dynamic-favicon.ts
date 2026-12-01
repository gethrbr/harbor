import { useEffect, useState } from "react";

import { useLocation, useParams } from "react-router";

import { useFavicon } from "./use-favicon";
import { useSpaceStore } from "../stores/space";
import { useWorkspaceStore } from "../stores/workspaces";

// Hook to dynamically set favicon based on current route and content
export function useDynamicFavicon() {
  const location = useLocation();
  const params = useParams();
  const { space: activeSpace } = useSpaceStore((state) => state);
  const { activeWorkspace } = useWorkspaceStore((state) => state);

  const [currentIcon, setCurrentIcon] = useState<string | null>(null);

  useEffect(() => {
    const spaceId = params.spaceId;

    // Priority order: space icon > workspace icon
    // If we're on a space route, use space icon
    if (spaceId) {
      const space =
        activeWorkspace?.spaces?.find((p) => p.id === spaceId) || activeSpace;
      if (space?.icon) {
        setCurrentIcon(space.icon);
        return;
      }
    }

    // Default to workspace icon if available
    if (activeWorkspace?.icon) {
      setCurrentIcon(activeWorkspace.icon);
      return;
    }

    // Clear favicon for other routes (home, auth, etc.)
    setCurrentIcon(null);
  }, [location.pathname, params.spaceId, activeSpace, activeWorkspace]);

  // Use the favicon hook to actually set the favicon
  useFavicon(currentIcon);

  return currentIcon;
}
