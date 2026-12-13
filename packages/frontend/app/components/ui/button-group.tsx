import * as React from "react";

import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";

/**
 * shadcn's Base UI button group (ui.shadcn.com/docs/components/base/button-group):
 * shadcn-ui/ui, apps/v4/registry/bases/base/ui/button-group.tsx with the
 * base-nova `.cn-button-group*` rules, in Tailwind v3 spelling. Buttons
 * inside join edge to edge: the inner corners go square, a joined outline
 * drops its doubled left (or top) border, and only the two outer corners
 * keep a 10px radius, whatever the buttons' size. A focused button rises
 * over its neighbour so its ring is not cut off.
 */
const buttonGroupVariants = cva(
  "flex w-fit items-stretch [&>*:focus-visible]:relative [&>*:focus-visible]:z-10 [&>input]:flex-1",
  {
    variants: {
      orientation: {
        horizontal:
          "[&>[data-slot]]:rounded-[10px] [&>[data-slot]]:rounded-r-none [&>[data-slot]~[data-slot]]:rounded-l-none [&>[data-slot]~[data-slot]]:border-l-0 [&>[data-slot]:not(:has(~[data-slot]))]:!rounded-r-[10px]",
        vertical:
          "flex-col [&>[data-slot]]:rounded-[10px] [&>[data-slot]]:rounded-b-none [&>[data-slot]~[data-slot]]:rounded-t-none [&>[data-slot]~[data-slot]]:border-t-0 [&>[data-slot]:not(:has(~[data-slot]))]:!rounded-b-[10px]",
      },
    },
    defaultVariants: {
      orientation: "horizontal",
    },
  },
);

function ButtonGroup({
  className,
  orientation,
  ...props
}: React.ComponentProps<"div"> &
  VariantProps<typeof buttonGroupVariants>): React.ReactElement {
  return (
    <div
      role="group"
      data-slot="button-group"
      data-orientation={orientation ?? "horizontal"}
      className={cn(buttonGroupVariants({ orientation }), className)}
      {...props}
    />
  );
}

export { ButtonGroup, buttonGroupVariants };
