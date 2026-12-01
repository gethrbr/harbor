import * as React from "react";
import { useEffect, useCallback, useRef } from "react";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";

import { overlayTitleClass } from "../../lib/type-roles";
import { cn } from "../../lib/utils";

// Custom Dialog wrapper that ensures proper cleanup of body styles.
// Radix can leave `pointer-events: none` on <body> after a dialog closes when
// it was opened from another modal primitive (DropdownMenu/Popover) - this
// makes the page unclickable. We force-clear the inline style once the close
// transition has finished and no other modal is still open.
const hasOpenModalContent = () =>
  document.querySelectorAll(
    '[data-state="open"][role="dialog"], [data-state="open"][role="alertdialog"], [data-state="open"][role="menu"], [data-state="open"][role="listbox"]',
  ).length > 0;

const clearBodyLock = () => {
  // Late timers can outlive the DOM in a test environment; skip when there is
  // no `document`. In a browser it is always there.
  if (typeof document === "undefined") return;
  if (hasOpenModalContent()) return;
  if (document.body.style.pointerEvents === "none") {
    document.body.style.pointerEvents = "";
  }
  if (document.body.style.overflow === "hidden") {
    document.body.style.overflow = "";
  }
};

const Dialog = ({
  open,
  onOpenChange,
  ...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Root>) => {
  const prevOpenRef = useRef(open);

  const cleanupBodyStyles = useCallback(() => {
    // Radix exit animation is ~200ms; clear on next frame and again after the
    // animation so we win the race against Radix's own lock-restore logic.
    requestAnimationFrame(clearBodyLock);
    window.setTimeout(clearBodyLock, 250);
    window.setTimeout(clearBodyLock, 500);
  }, []);

  useEffect(() => {
    if (prevOpenRef.current && !open) {
      cleanupBodyStyles();
    }
    prevOpenRef.current = open;
  }, [open, cleanupBodyStyles]);

  useEffect(() => {
    return () => {
      cleanupBodyStyles();
    };
  }, [cleanupBodyStyles]);

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange} {...props} />
  );
};

const DialogTrigger = DialogPrimitive.Trigger;

const DialogPortal = DialogPrimitive.Portal;

const DialogClose = DialogPrimitive.Close;

const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay> & {
    preventClose?: boolean;
    onOverlayClick?: (e: React.MouseEvent) => void;
  }
>(({ className, preventClose, onOverlayClick, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      // `.scrim` (app.css) animates blur and opacity together, and brings the
      // fallbacks for reduced transparency, more contrast and forced colors.
      "fixed inset-0 z-50 scrim",
      preventClose && "pointer-events-none",
      className,
    )}
    onClick={onOverlayClick}
    {...props}
  />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    headerContent?: React.ReactNode;
    hideCloseButton?: boolean;
    preventOverlayClose?: boolean;
    overlayClassName?: string;
    onOverlayClick?: (e: React.MouseEvent) => void;
  }
>(
  (
    {
      className,
      children,
      headerContent,
      hideCloseButton,
      preventOverlayClose,
      overlayClassName,
      onPointerDownOutside,
      onInteractOutside,
      onEscapeKeyDown,
      onOverlayClick,
      ...props
    },
    ref,
  ) => {
    // Handle clicks outside - prevent closing when interacting with nested portaled elements
    const handlePointerDownOutside = (
      e: CustomEvent<{ originalEvent: PointerEvent }>,
    ) => {
      // Call the user's handler first so they can preventDefault
      onPointerDownOutside?.(e);

      // If user prevented default, don't continue
      if (e.defaultPrevented) return;

      const target = e.detail.originalEvent.target as HTMLElement;

      // Check if the click is on a portaled element (popover, select, etc.)
      const isPortaledElement =
        target.closest("[data-radix-popper-content-wrapper]") ||
        target.closest("[data-radix-select-content]") ||
        target.closest("[role='listbox']") ||
        target.closest(".emoji-picker-content");

      if (isPortaledElement) {
        e.preventDefault();
      }
    };

    const handleInteractOutside = (
      e: CustomEvent<{ originalEvent: FocusEvent | MouseEvent }>,
    ) => {
      // Call the user's handler first so they can preventDefault
      onInteractOutside?.(
        e as CustomEvent<{ originalEvent: FocusEvent | MouseEvent }>,
      );

      // If user prevented default, don't continue
      if (e.defaultPrevented) return;

      const target = e.detail.originalEvent.target as HTMLElement;

      // Check if the interaction is with a portaled element
      const isPortaledElement =
        target.closest("[data-radix-popper-content-wrapper]") ||
        target.closest("[data-radix-select-content]") ||
        target.closest("[role='listbox']") ||
        target.closest(".emoji-picker-content");

      if (isPortaledElement) {
        e.preventDefault();
      }
    };

    const handleEscapeKeyDown = (e: KeyboardEvent) => {
      // Call the user's handler first so they can preventDefault
      onEscapeKeyDown?.(e);
    };

    return (
      <DialogPortal>
        <DialogOverlay
          className={overlayClassName}
          preventClose={preventOverlayClose}
          onOverlayClick={onOverlayClick}
        />
        <DialogPrimitive.Content
          ref={ref}
          className={cn(
            // `grid-cols-[minmax(0,1fr)]` is needed: an `auto` column is floored
            // at its items' min-content width, so one `truncate` or nowrap
            // descendant would widen the track past the dialog. `minmax(0,1fr)`
            // lets the column shrink so items track the box.
            "fixed left-[50%] top-[50%] z-50 grid grid-cols-[minmax(0,1fr)] w-[calc(100%-1rem)] sm:w-[calc(100%-2rem)] max-w-lg max-h-[90vh] overflow-y-auto translate-x-[-50%] translate-y-[-50%] gap-4 border bg-background p-4 shadow-float data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[state=closed]:slide-out-to-left-1/2 data-[state=closed]:slide-out-to-top-[48%] data-[state=open]:slide-in-from-left-1/2 data-[state=open]:slide-in-from-top-[48%] rounded-lg sm:rounded-lg",
            // Shared timing, leaving on the mirrored curve. No `origin-[…]`: a
            // modal has no trigger to emerge from, so its centre is the anchor.
            "duration-base ease-apple data-[state=closed]:duration-fast data-[state=closed]:ease-apple-in",
            className,
          )}
          onPointerDownOutside={handlePointerDownOutside}
          onInteractOutside={handleInteractOutside}
          onEscapeKeyDown={handleEscapeKeyDown}
          {...props}
        >
          {children}
          {!hideCloseButton && (
            <div className="absolute right-4 top-4 flex items-center gap-2">
              {headerContent}
              {/* The press acknowledges the finger before the dialog
                  disappears. Rings on `focus-visible:`, like the shared Button,
                  so the X does not light up on click or on Radix's open-focus. */}
              <DialogPrimitive.Close className="rounded-sm opacity-70 ring-offset-background transition-[opacity,transform] duration-press ease-apple hover:opacity-100 active:scale-[0.9] motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/60 focus-visible:ring-offset-2 disabled:pointer-events-none data-[state=open]:bg-accent data-[state=open]:text-muted-foreground">
                <X className="h-4 w-4" />
                <span className="sr-only">Close</span>
              </DialogPrimitive.Close>
            </div>
          )}
        </DialogPrimitive.Content>
      </DialogPortal>
    );
  },
);
DialogContent.displayName = DialogPrimitive.Content.displayName;

const DialogHeader = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      "flex flex-col space-y-1.5 text-center sm:text-left",
      className,
    )}
    {...props}
  />
);
DialogHeader.displayName = "DialogHeader";

const DialogFooter = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      "flex flex-col-reverse sm:flex-row sm:justify-end sm:space-x-2",
      className,
    )}
    {...props}
  />
);
DialogFooter.displayName = "DialogFooter";

const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn(overlayTitleClass, className)}
    {...props}
  />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn("text-sm text-muted-foreground", className)}
    {...props}
  />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export {
  Dialog,
  DialogPortal,
  DialogOverlay,
  DialogClose,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
};
