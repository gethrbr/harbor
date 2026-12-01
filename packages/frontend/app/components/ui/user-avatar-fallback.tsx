import type * as React from "react";

import { AvatarFallback } from "./avatar";

// One hue per person. The fill and the initials come from `.avatar-tint` in
// app.css, which draws each hue for the light and dark themes. Initials clear
// 5:1 contrast in both.
const AVATAR_HUES = [210, 150, 280, 30, 340, 180, 45, 260] as const;

/**
 * Generates a simple hash from a string
 * This ensures the same input always produces the same output
 */
function hashString(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return Math.abs(hash);
}

/**
 * Gets a consistent hue for a given name/email
 */
function getHueForUser(identifier: string): number {
  const hash = hashString(identifier.toLowerCase());
  return AVATAR_HUES[hash % AVATAR_HUES.length];
}

interface UserAvatarFallbackProps {
  name?: string | null;
  email?: string | null;
  className?: string;
  /**
   * Ms to wait before showing the fallback. Prevents a flash of initials
   * when the avatar image loads fast. Passed to Radix AvatarFallback.
   */
  delayMs?: number;
}

/**
 * Gets 2-character initials from a name or email
 */
function getInitials(name?: string | null, email?: string | null): string {
  if (name) {
    const nameParts = name.trim().split(/\s+/);
    if (nameParts.length >= 2) {
      // First name + Last name initials
      return (
        nameParts[0][0] + nameParts[nameParts.length - 1][0]
      ).toUpperCase();
    }
    // Single name - take first 2 characters
    return name.slice(0, 2).toUpperCase();
  }

  if (email) {
    // Take first 2 characters of email
    return email.slice(0, 2).toUpperCase();
  }

  return "?";
}

/**
 * A consistent colored avatar fallback component
 * Generates the same background color for the same user every time
 * Returns a neutral gray background for unassigned users
 * Shows 2-character initials
 */
export function UserAvatarFallback({
  name,
  email,
  className = "",
  delayMs,
}: UserAvatarFallbackProps) {
  const identifier = name || email || "";
  const initials = getInitials(name, email);

  // If no name or email, return neutral gray for unassigned
  if (!identifier) {
    return (
      <AvatarFallback
        delayMs={delayMs}
        className={`uppercase text-xs bg-neutral-100 text-text-tertiary ${className}`}
      >
        {initials}
      </AvatarFallback>
    );
  }

  const hue = getHueForUser(identifier);

  return (
    <AvatarFallback
      delayMs={delayMs}
      className={`avatar-tint uppercase text-xs ${className}`}
      style={{ "--avatar-h": hue } as React.CSSProperties}
    >
      {initials}
    </AvatarFallback>
  );
}
