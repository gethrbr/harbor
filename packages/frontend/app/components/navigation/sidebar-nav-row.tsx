import { motion, useReducedMotion } from "framer-motion";
import { useHref, useNavigate } from "react-router";

import { SPRING_FAST } from "@/lib/motion";
import { cn } from "@/lib/utils";

import { SidebarMenuButton, useSidebarOptional } from "../ui/sidebar";

/**
 * One row of the app sidebar: icon, label, optional trailing badge.
 *
 * A shared `layoutId` lets framer animate the selection highlight from row to
 * row, with `SPRING_FAST` so it does not overshoot. The selected background is
 * neutralised on the button and drawn on that layer instead.
 *
 * A row with a `to` is a real link: a plain click goes through the router,
 * any other click is left to the browser. On a phone the drawer closes after
 * a plain click.
 */
export function SidebarNavRow({
  label,
  icon: Icon,
  isActive,
  to,
  onClick,
  trailing,
  hint,
  className,
  pillId = "sidebar-active-row",
}: {
  /**
   * The selection pill's shared `layoutId`: it slides between rows that share
   * one. Settings' rows take their own, since the footer's Settings row stays
   * lit beside them.
   */
  pillId?: string;
  label: string;
  /** What the page holds, in one line, on hover: "Notes your agents saved on their own". */
  hint?: string;
  icon: React.ComponentType<{ className?: string }>;
  isActive: boolean;
  /** The destination. With it the row is a link; without it, a button. */
  to?: string;
  /** For a row that is not a destination. Ignored when `to` is set. */
  onClick?: () => void;
  /** Right-aligned slot - a count badge, a status dot. */
  trailing?: React.ReactNode;
  className?: string;
}): React.ReactElement {
  const reduced = useReducedMotion();
  const navigate = useNavigate();
  // A plain `<a>` with the router's own href rather than `<Link>`: the click
  // handler below already decides every click, and `<Link>` would only add a
  // second navigation to cancel.
  const href = useHref(to ?? ".");
  const sidebar = useSidebarOptional();

  const handleLinkClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (!to) return;
    const modified =
      event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
    if (event.button !== 0 || modified) return;
    event.preventDefault();
    void navigate(to);
    if (sidebar?.isMobile) sidebar.setOpenMobile(false);
  };

  const content = (
    <>
      {isActive &&
        (reduced ? (
          // Reduced motion asks for a non-vestibular equivalent, not a dead
          // interface: the selection still reads, it just stops travelling.
          <span className="absolute inset-0 rounded-lg bg-sidebar-accent" />
        ) : (
          <motion.span
            layoutId={pillId}
            className="absolute inset-0 rounded-lg bg-sidebar-accent"
            transition={SPRING_FAST}
          />
        ))}
      {/* `relative` so the content stacks above the pill - the pill is painted
          first and would otherwise cover its own label. */}
      {/* The landing mock's rail row (AppShot): 15px icon in the muted grey,
          13px words in ink-2, 10px apart; the selected row turns both ink. */}
      <div className="relative flex w-full items-center gap-2.5">
        <span
          className={cn(
            "flex shrink-0 text-text-tertiary transition-colors duration-fast ease-apple [&_svg]:!size-[15px] [&_svg]:[stroke-width:1.75]",
            isActive && "text-sidebar-accent-foreground",
          )}
        >
          <Icon className="!size-[15px] shrink-0" />
        </span>
        <span
          className={cn(
            "min-w-0 truncate text-xs font-normal",
            isActive && "text-sidebar-accent-foreground",
          )}
        >
          {label}
        </span>
        {trailing}
      </div>
    </>
  );

  const buttonClassName = cn(
    "relative h-[30px] rounded-lg px-2 text-sidebar-text-not-active",
    "data-[active=true]:bg-transparent dark:data-[active=true]:bg-transparent",
    className,
  );

  if (to) {
    return (
      <SidebarMenuButton
        asChild
        className={buttonClassName}
        isActive={isActive}
      >
        <a
          href={href}
          title={hint}
          onClick={handleLinkClick}
          aria-current={isActive ? "page" : undefined}
        >
          {content}
        </a>
      </SidebarMenuButton>
    );
  }

  return (
    <SidebarMenuButton
      className={buttonClassName}
      isActive={isActive}
      onClick={onClick}
    >
      {content}
    </SidebarMenuButton>
  );
}
