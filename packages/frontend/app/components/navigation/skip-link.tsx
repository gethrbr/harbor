import { focusWithoutTabStop, MAIN_CONTENT_ID } from "@/lib/page-focus";

/**
 * "Skip to content", the first thing Tab reaches in the app.
 *
 * It spares keyboard users the workspace switcher and every sidebar row.
 *
 * Hidden until focused, then a pill in the top-left corner.
 *
 * The click is handled rather than left to the `href`: following
 * `#main-content` would write a hash into the URL, and a `<main>` with no
 * `tabindex` does not take focus in every browser. The `href` stays so it is
 * a real link to assistive tech.
 */
export function SkipLink(): React.ReactElement {
  return (
    <a
      href={`#${MAIN_CONTENT_ID}`}
      onClick={(event) => {
        const main = document.getElementById(MAIN_CONTENT_ID);
        if (!main) return;
        event.preventDefault();
        focusWithoutTabStop(main);
      }}
      className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[100] focus:inline-flex focus:h-8 focus:items-center focus:whitespace-nowrap focus:rounded-full focus:bg-card focus:px-3.5 focus:font-display focus:text-[13.5px] focus:font-medium focus:text-text-primary focus:shadow-[inset_0_0_0_1px_hsl(var(--button-edge))] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      Skip to content
    </a>
  );
}
