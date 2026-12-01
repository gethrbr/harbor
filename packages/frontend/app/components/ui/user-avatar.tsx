import { forwardRef, useEffect, useState } from "react";

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { UserAvatarFallback } from "@/components/ui/user-avatar-fallback";
import { cn } from "@/lib/utils";
import { useUserStore } from "@/stores/user";

interface UserAvatarUser {
  name?: string | null;
  email?: string | null;
  avatar?: string | null;
  isAIEmployee?: boolean;
}

export type UserAvatarSize = "xxs" | "xs" | "sm" | "md" | "lg";

interface UserAvatarProps {
  user: UserAvatarUser | null;
  size?: UserAvatarSize;
  className?: string;
  fallbackClassName?: string;
  /** Ms to wait before showing the placeholder so fast image loads don't flash it. */
  fallbackDelayMs?: number;
}

/**
 * Radix's image states. `idle` is the moment before the browser starts the
 * request; `error` covers a 403/404/expired presigned URL.
 */
type ImageLoadStatus = "idle" | "loading" | "loaded" | "error";

const sizeConfig: Record<UserAvatarSize, { container: string; text: string }> =
  {
    xxs: { container: "size-[18px]", text: "text-[9px]" },
    xs: { container: "size-[22px]", text: "text-xs" },
    sm: { container: "size-6", text: "text-xs" },
    md: { container: "size-7", text: "text-xs" },
    lg: { container: "size-8", text: "text-sm" },
  };

const badgeSizeConfig: Record<UserAvatarSize, string> = {
  xxs: "h-[8px] text-[4px] px-[1px] -bottom-[1px] -right-[3px] border",
  xs: "h-[10px] text-[5px] px-[2px] -bottom-[2px] -right-[4px] border",
  sm: "h-[12px] text-[6px] px-[2px] -bottom-[2px] -right-[4px] border-[1.5px]",
  md: "h-[14px] text-[7px] px-[3px] -bottom-[2px] -right-[5px] border-[1.5px]",
  lg: "h-[16px] text-[7px] px-[3px] -bottom-[2px] -right-[5px] border-2",
};

export const UserAvatar = forwardRef<HTMLSpanElement, UserAvatarProps>(
  function UserAvatar(
    { user, size = "sm", className, fallbackClassName, fallbackDelayMs },
    ref,
  ) {
    const { container, text } = sizeConfig[size];
    const isAI = user?.isAIEmployee === true;
    const currentUser = useUserStore((s) => s.user);
    const suppressAvatarForSelf =
      !isAI &&
      currentUser?.preferences?.useInitialsAvatar === true &&
      !!user?.email &&
      user.email === currentUser.email;
    const resolvedAvatar = suppressAvatarForSelf ? null : user?.avatar;

    /**
     * Whether the avatar image itself has arrived.
     *
     * Without this, a user with a photo shows their initials for the whole
     * time the image is in flight - which reads as "the upload failed" rather
     * than "the picture is loading". It is most visible right after uploading
     * a new avatar, and on any cold load, because avatar URLs are presigned
     * object-store links fetched fresh rather than served from a warm CDN.
     *
     * Initials are the right answer for "this user has no photo" and for a
     * broken/expired link (`error`) - not for "not here yet".
     */
    const [loadStatus, setLoadStatus] = useState<ImageLoadStatus>("idle");

    // A new src is a new load. Radix remounts its <img> (the Avatar below is
    // keyed on the URL) but this state lives here, so it needs resetting or a
    // just-changed avatar would inherit the previous image's "loaded".
    useEffect(() => {
      setLoadStatus("idle");
    }, [resolvedAvatar]);

    const isLoadingImage =
      !!resolvedAvatar && loadStatus !== "loaded" && loadStatus !== "error";

    if (!user) {
      return (
        <Avatar ref={ref} className={cn(container, className)}>
          <AvatarFallback
            className={cn(
              text,
              "bg-neutral-100 text-text-tertiary",
              fallbackClassName,
            )}
          >
            ?
          </AvatarFallback>
        </Avatar>
      );
    }

    const avatar = (
      <Avatar
        ref={!isAI ? ref : undefined}
        key={resolvedAvatar || "initials"}
        className={cn(container, className)}
      >
        <AvatarImage
          src={resolvedAvatar || undefined}
          alt={user.name || undefined}
          onLoadingStatusChange={setLoadStatus}
        />
        {isLoadingImage ? (
          // Radix renders a fallback only while the image is not `loaded`, so
          // this disappears on its own the moment the photo paints.
          <AvatarFallback
            delayMs={fallbackDelayMs}
            className={cn("bg-transparent p-0", fallbackClassName)}
          >
            <span
              className="size-full animate-pulse rounded-full bg-muted"
              aria-hidden="true"
            />
          </AvatarFallback>
        ) : (
          <UserAvatarFallback
            name={user.name}
            email={user.email}
            className={cn(text, fallbackClassName)}
            delayMs={resolvedAvatar ? fallbackDelayMs : undefined}
          />
        )}
      </Avatar>
    );

    if (!isAI) {
      return avatar;
    }

    return (
      <span ref={ref} className="relative inline-flex shrink-0">
        {avatar}
        <span
          className={cn(
            "absolute rounded-full bg-primary text-primary-foreground font-bold leading-none flex items-center justify-center border-background",
            badgeSizeConfig[size],
          )}
        >
          AI
        </span>
      </span>
    );
  },
);
