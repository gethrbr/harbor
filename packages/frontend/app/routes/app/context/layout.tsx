import { Outlet } from "react-router";

// The `/context` layout: an outlet, nothing else. Access checks
// live on the API. The shell owns the one scroll container, so this is a flex
// column (`flex-1 min-h-0`, not `h-full`, which would overflow by the toolbar's
// height; `flex-col` so a `fullBleed` canvas gets its `flex-1` region). A `div`,
// not a `main`: the shell's `SidebarInset` is the page's one main.
export default function ContextLayout() {
  return (
    <div className="flex min-h-0 w-full min-w-0 flex-1 flex-col bg-background">
      <Outlet />
    </div>
  );
}
