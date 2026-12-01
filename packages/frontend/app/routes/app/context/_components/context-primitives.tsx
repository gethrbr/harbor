import { AppPageTitle } from "@/components/navigation/app-page-title";
import { pageRhythm, pageWidthClass } from "@/lib/page-layout";
import { cn } from "@/lib/utils";

// Shared page shell for the Shared Context routes: full width up to 1440px
// (`pageWidthClass.data`), left-aligned, gap under the header from
// `pageRhythm.header`. `fullBleed` hands the whole body to a canvas (Graph).
// The shell renders `AppPageTitle`, which also publishes the breadcrumb label.
// The Settings* primitives are re-exported so a page imports its kit from here.
export {
  SettingsSection,
  SettingsRow,
  SettingsBlock,
} from "@/routes/app/settings/_components/settings-primitives";

export function ContextPage({
  title,
  icon,
  breadcrumbLabel,
  description,
  actions,
  children,
  fullBleed,
  className,
}: {
  title: string;
  /** A small mark before the `<h1>` - see `AppPageTitle`'s `icon`. */
  icon?: React.ReactNode;
  /**
   * What to publish for a `dynamic` breadcrumb tail, when it differs from the
   * `<h1>`. Defaults to `title`, which is right for every page whose heading
   * names the thing you are looking at.
   *
   * `/sources` is the exception: it is one master–detail surface whose heading
   * always reads "Sources" while the URL (`/sources/github`) names a selection
   * inside it. Without this the trail would render `Sources › Sources`.
   */
  breadcrumbLabel?: string;
  description?: React.ReactNode;
  /** Right-aligned header controls (buttons, preview trigger). */
  actions?: React.ReactNode;
  children: React.ReactNode;
  /**
   * Full-height, unpadded body - for pages whose content is a canvas rather
   * than a scrolling column (Graph). The header keeps the shared typography
   * and padding; `children` are rendered raw and own the remaining height,
   * so the caller supplies its own `flex-1 min-h-0` region.
   */
  fullBleed?: boolean;
  className?: string;
}) {
  // The breadcrumb label is published by `AppPageTitle`, the component that
  // renders the name (see the owner note in `stores/breadcrumb.ts`).
  return (
    <div
      className={cn(
        "flex flex-col",
        fullBleed
          ? // `flex-1`, not `h-full`: the shell's toolbar is a sibling inside
            // the same scroll box, so `h-full` is the height of the window and
            // the page hangs below the fold by the bar's height. `flex-1`
            // needs the parent in `context/layout.tsx` to be a flex column,
            // which it is.
            "min-h-0 w-full flex-1"
          : // No top padding: the bar is in the flow above the page, so its
            // 44px is the clearance for the h1. `SettingsPage` matches.
            cn(
              "w-full px-4 pb-10 lg:px-8",
              pageWidthClass.data,
              pageRhythm.header,
            ),
        className,
      )}
    >
      <AppPageTitle
        title={title}
        icon={icon}
        breadcrumbLabel={breadcrumbLabel}
        description={description}
        actions={actions}
        className={cn(fullBleed && "px-4 pb-4 md:px-6")}
      />
      {children}
    </div>
  );
}
