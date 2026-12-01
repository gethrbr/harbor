import { NavCountBadge } from "./nav-count-badge";
import { SidebarNavRow } from "./sidebar-nav-row";

/** A row of the rail's Brain and Agents sections. */
export function BrainNavButton({
  to,
  label,
  icon,
  isActive,
  badge = 0,
}: {
  to: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  isActive: boolean;
  badge?: number;
}): React.ReactElement {
  return (
    <SidebarNavRow
      label={label}
      icon={icon}
      isActive={isActive}
      to={to}
      // `queue`, not `alert` - the staged-learnings pile is work to get through,
      // and at 78 it is a standing number. Louder than the unread count above it
      // would inverse the urgency the rail is trying to express.
      trailing={<NavCountBadge count={badge} tone="queue" label="pending" />}
    />
  );
}
