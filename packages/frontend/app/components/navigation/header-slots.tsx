import { createContext, useContext, useState } from "react";

import { createPortal } from "react-dom";

/**
 * Lets a page put its own controls into the shell's toolbar instead of
 * under it.
 *
 * Context, not a module-level store: each bar-plus-outlet resolves its own
 * target, so two bars in one document cannot show each other's controls.
 *
 * The slot is held in `useState`, not a `useRef`: a ref would not re-render the
 * consumer when the target attaches, so the portal would never mount.
 * SSR-safe: the slot stays null until a DOM node attaches on the client.
 */
const HeaderSlotSetters = createContext<{
  setCrumbSlot: (node: HTMLElement | null) => void;
  setActionsSlot: (node: HTMLElement | null) => void;
} | null>(null);

/**
 * A `null` context means "no toolbar in this tree", which differs from "the
 * toolbar has not attached its slot yet".
 *
 *  - Context `null` (no provider above): nothing to portal into, so
 *    `<HeaderCrumb>` renders its children in place.
 *  - An object whose `crumb`/`actions` are still `null`: the bar is above and
 *    about to publish its target. Render nothing for that commit, so the
 *    controls do not flash in the page body first.
 */
const HeaderSlotTargets = createContext<{
  crumb: HTMLElement | null;
  actions: HTMLElement | null;
} | null>(null);

/**
 * Wraps a toolbar and the outlet beneath it - both, or the page cannot see
 * the target the bar publishes. Mounted by `routes/app/layout.tsx`.
 */
export function HeaderSlotProvider({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  const [crumb, setCrumbSlot] = useState<HTMLElement | null>(null);
  const [actions, setActionsSlot] = useState<HTMLElement | null>(null);

  // Both objects are recreated per render on purpose: they change only when a
  // slot attaches, so memoising them would save nothing.
  return (
    <HeaderSlotSetters.Provider value={{ setCrumbSlot, setActionsSlot }}>
      <HeaderSlotTargets.Provider value={{ crumb, actions }}>
        {children}
      </HeaderSlotTargets.Provider>
    </HeaderSlotSetters.Provider>
  );
}

/**
 * The physical targets. Rendered by `AppHeaderBar` only - a page never renders
 * these, it renders `<HeaderCrumb>` / `<HeaderActions>`.
 *
 * `useState`'s setter is a stable identity, so using it directly as a callback
 * ref means React attaches once and never re-runs it on re-render.
 */
export function useHeaderSlotRefs(): {
  crumbRef: (node: HTMLElement | null) => void;
  actionsRef: (node: HTMLElement | null) => void;
} {
  const setters = useContext(HeaderSlotSetters);
  // A no-op fallback keeps `AppHeaderBar` renderable outside a provider.
  return {
    crumbRef: setters?.setCrumbSlot ?? (() => {}),
    actionsRef: setters?.setActionsSlot ?? (() => {}),
  };
}

/**
 * Page controls that read as part of the trail - a conversation name, a
 * record's status. Rendered immediately after the breadcrumb, on the left.
 *
 * Use this when the content answers *"which one am I looking at"*. If it
 * answers *"what can I do here"*, it is a `<HeaderActions>`.
 */
export function HeaderCrumb({
  children,
}: {
  children: React.ReactNode;
}): React.ReactNode {
  const targets = useContext(HeaderSlotTargets);
  if (targets === null) return <>{children}</>;
  if (!targets.crumb) return null;
  return createPortal(children, targets.crumb);
}

/**
 * Page actions - rendered in the toolbar's right cluster, before the Agent
 * button, so the assistant stays the rightmost thing on every route.
 */
export function HeaderActions({
  children,
}: {
  children: React.ReactNode;
}): React.ReactNode {
  const targets = useContext(HeaderSlotTargets);
  if (targets === null) return <>{children}</>;
  if (!targets.actions) return null;
  return createPortal(children, targets.actions);
}
