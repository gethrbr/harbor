import { useEffect } from "react";

// Hook to manage favicon
export function useFavicon(icon?: string | null) {
  useEffect(() => {
    if (typeof document === "undefined") return;

    // SCOPED TO THE .ICO LINK BY ITS TYPE. `root.tsx` now declares two
    // icons - the .ico and the sharper `icon.svg` - and a bare
    // `link[rel="icon"]` selector would grab whichever came first, then
    // overwrite its href with the .ico path. On the SVG link that leaves
    // `type="image/svg+xml"` pointing at an .ico file.
    let favicon = document.querySelector(
      'link[rel="icon"][type="image/x-icon"]',
    ) as HTMLLinkElement;

    if (!favicon) {
      favicon = document.createElement("link");
      favicon.rel = "icon";
      favicon.type = "image/x-icon";
      document.head.appendChild(favicon);
    }

    // Set the favicon to the static file in public directory
    favicon.href = "/favicon.ico";

    return () => {
      if (favicon && favicon.parentNode) {
        favicon.href = "/favicon.ico";
      }
    };
  }, [icon]);
}
