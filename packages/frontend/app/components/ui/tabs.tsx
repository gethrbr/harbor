import * as React from "react";

import * as TabsPrimitive from "@radix-ui/react-tabs";
import { motion, useReducedMotion } from "framer-motion";

import { SPRING_FAST } from "../../lib/motion";
import { cn } from "../../lib/utils";

/**
 * Lets a trigger know whether it is the selected one, and which group it
 * belongs to.
 *
 * Radix exposes the active tab only as `data-state`, which framer cannot use
 * for a shared `layoutId`. The context carries the active value so a trigger
 * can compare, and an id so two `<Tabs>` on one page get independent
 * indicators.
 */
const TabsActiveContext = React.createContext<{
  activeValue: string | undefined;
  layoutId: string;
} | null>(null);

const Tabs = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Root>
>(({ value, defaultValue, onValueChange, ...props }, ref) => {
  const layoutId = React.useId();
  // Mirrors the selection for the UNCONTROLLED case. When `value` is passed
  // the prop wins outright and this is inert - it is not a second source of
  // truth, just the only source there is when the caller keeps none.
  const [internalValue, setInternalValue] = React.useState(defaultValue);

  const handleValueChange = React.useCallback(
    (next: string) => {
      setInternalValue(next);
      onValueChange?.(next);
    },
    [onValueChange],
  );

  const activeValue = value ?? internalValue;
  const contextValue = React.useMemo(
    () => ({ activeValue, layoutId }),
    [activeValue, layoutId],
  );

  return (
    <TabsActiveContext.Provider value={contextValue}>
      <TabsPrimitive.Root
        ref={ref}
        value={value}
        defaultValue={defaultValue}
        onValueChange={handleValueChange}
        {...props}
      />
    </TabsActiveContext.Provider>
  );
});
Tabs.displayName = TabsPrimitive.Root.displayName;

const TabsList = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.List>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.List
    ref={ref}
    className={cn(
      "inline-flex h-9 w-fit items-center justify-center rounded-lg bg-muted p-[3px] text-muted-foreground",
      className,
    )}
    {...props}
  />
));
TabsList.displayName = TabsPrimitive.List.displayName;

/**
 * The selection is one pill that slides between tabs, so the eye follows it.
 *
 * The active fill and shadow live on the indicator, not the trigger; keeping
 * both would paint the destination instantly and animate a second pill into it.
 * `SPRING_FAST` is critically damped, so there is no overshoot.
 */
const TabsTrigger = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>
>(({ className, value, children, ...props }, ref) => {
  const context = React.useContext(TabsActiveContext);
  const reduced = useReducedMotion();
  const isActive = context?.activeValue === value;

  return (
    <TabsPrimitive.Trigger
      ref={ref}
      value={value}
      className={cn(
        "relative inline-flex items-center justify-center whitespace-nowrap rounded-lg border border-transparent px-2 py-1 text-sm font-medium ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 data-[state=active]:text-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0",
        // The press, same as every other control.
        "transition-[transform,color] duration-press ease-apple active:scale-[0.97] disabled:active:scale-100 motion-reduce:active:scale-100",
        className,
      )}
      {...props}
    >
      {isActive && context ? (
        reduced ? (
          <span className="absolute inset-0 rounded-lg bg-background" />
        ) : (
          <motion.span
            layoutId={`tabs-active-${context.layoutId}`}
            className="absolute inset-0 rounded-lg bg-background"
            transition={SPRING_FAST}
          />
        )
      ) : null}
      {/* `relative` so the label stacks above the pill - the pill paints first
          and would otherwise cover the text it is highlighting. The gap lives
          here rather than on the trigger because the trigger's only flex child
          is now this wrapper. */}
      <span className="relative inline-flex items-center gap-1.5">
        {children}
      </span>
    </TabsPrimitive.Trigger>
  );
});
TabsTrigger.displayName = TabsPrimitive.Trigger.displayName;

const TabsContent = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Content
    ref={ref}
    className={cn(
      "mt-2 ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
      className,
    )}
    {...props}
  />
));
TabsContent.displayName = TabsPrimitive.Content.displayName;

export { Tabs, TabsList, TabsTrigger, TabsContent };
