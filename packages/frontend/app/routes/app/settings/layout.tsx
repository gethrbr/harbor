import { Outlet } from "react-router";

export default function SettingsLayout() {
  return (
    // `flex-1`, not `h-full`: the shell's toolbar is a sibling inside the same
    // scroll box, so `h-full` would overflow the shell by the bar's height.
    // No scroll box of its own: settings scrolls the shell's one port like
    // every other page, and the shell's reset covers moving between sections.
    <div className="flex w-full min-w-0 flex-1 flex-col bg-background">
      {/* No settings rail or phone bar in here: the app sidebar swaps its
          rows for the settings sections while you are under /settings, on a
          phone too (`app-header-bar.tsx`).

          A `<div>`, not a second `<main>`: `SidebarInset` is the one
          `<main id="main-content">`. */}
      <Outlet />
    </div>
  );
}
