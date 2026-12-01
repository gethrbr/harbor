/**
 * The chart primitive: shadcn/ui's `ChartContainer` + `ChartTooltip`, cut down
 * to what this app draws and restyled to the house tokens.
 *
 * A `ChartConfig` names each series and its colour; the container exposes
 * them as `--color-<key>`. Unlike upstream it injects no `<style>` element
 * (colours are theme tokens set via `style`), and its tooltip leads with the
 * value, keyed by a short line in the series colour.
 */
import * as React from "react";

import * as RechartsPrimitive from "recharts";
import type {
  NameType,
  ValueType,
} from "recharts/types/component/DefaultTooltipContent";

import { cn } from "@/lib/utils";

/** One series: its display name and its colour (a CSS colour, usually a token). */
export interface ChartSeries {
  label: string;
  color: string;
}

export type ChartConfig = Record<string, ChartSeries>;

const ChartContext = React.createContext<ChartConfig | null>(null);

function useChartConfig(): ChartConfig {
  const config = React.useContext(ChartContext);
  if (!config) {
    throw new Error("Chart parts must be rendered inside a <ChartContainer />");
  }
  return config;
}

type ChartContainerProps = React.ComponentProps<"div"> & {
  config: ChartConfig;
  /**
   * `false` for a chart whose box is already known (a donut): the chart then
   * carries its own `width` and `height` and nothing measures the container.
   * A measured box is 0×0 in jsdom, so this is also what lets a test read it.
   */
  responsive?: boolean;
  children: React.ComponentProps<
    typeof RechartsPrimitive.ResponsiveContainer
  >["children"];
};

/**
 * Sizes itself from its className (give it a height or an aspect ratio) and
 * hands Recharts the measured box.
 *
 * The descendant selectors style Recharts' own SVG: axis text in the tertiary
 * ink, hairline solid grid one step off the surface, and no focus outline on
 * the SVG surface itself (the marks carry focus, not the canvas).
 */
export const ChartContainer = React.forwardRef<
  HTMLDivElement,
  ChartContainerProps
>(
  (
    { className, style, children, config, responsive = true, ...props },
    ref,
  ) => {
    const variables = Object.fromEntries(
      Object.entries(config).map(([key, series]) => [
        `--color-${key}`,
        series.color,
      ]),
    );
    return (
      <ChartContext.Provider value={config}>
        <div
          ref={ref}
          style={{ ...variables, ...style } as React.CSSProperties}
          className={cn(
            "flex justify-center text-2xs tabular-nums",
            "[&_.recharts-cartesian-axis-tick_text]:fill-[hsl(var(--text-tertiary))]",
            "[&_.recharts-cartesian-grid_line]:stroke-[hsl(var(--border))]",
            "[&_.recharts-reference-line_line]:stroke-[hsl(var(--border))]",
            "[&_.recharts-rectangle.recharts-tooltip-cursor]:fill-[hsl(var(--muted))]",
            "[&_.recharts-curve.recharts-tooltip-cursor]:stroke-[hsl(var(--border))]",
            "[&_.recharts-layer]:outline-none [&_.recharts-sector]:outline-none [&_.recharts-surface]:outline-none",
            className,
          )}
          {...props}
        >
          {responsive ? (
            <RechartsPrimitive.ResponsiveContainer>
              {children}
            </RechartsPrimitive.ResponsiveContainer>
          ) : (
            children
          )}
        </div>
      </ChartContext.Provider>
    );
  },
);
ChartContainer.displayName = "ChartContainer";

export const ChartTooltip = RechartsPrimitive.Tooltip;

type ChartTooltipContentProps = RechartsPrimitive.TooltipProps<
  ValueType,
  NameType
> & {
  /** Formats the header (the x value). Defaults to the raw label. */
  labelFormatter?: (label: string) => React.ReactNode;
  /** Formats each value. Defaults to a locale-grouped number. */
  valueFormatter?: (value: number, key: string) => React.ReactNode;
  /** Hide the header row, for a chart with no x axis (a donut). */
  hideLabel?: boolean;
};

/**
 * One tooltip, every series at that x, values first.
 *
 * Series names come from the config, never from the payload's own `name`,
 * so a label is always ours and never a data key leaking into the UI.
 */
export function ChartTooltipContent({
  active,
  payload,
  label,
  labelFormatter,
  valueFormatter,
  hideLabel = false,
}: ChartTooltipContentProps) {
  const config = useChartConfig();
  if (!active || !payload || payload.length === 0) return null;

  return (
    <div className="min-w-[9rem] rounded-lg border border-border bg-popover px-2.5 py-2 text-xs text-popover-foreground shadow-float">
      {hideLabel ? null : (
        <div className="mb-1.5 font-medium text-text-primary">
          {labelFormatter ? labelFormatter(String(label)) : String(label)}
        </div>
      )}
      <div className="flex flex-col gap-1">
        {payload.map((item) => {
          // A bar or an area is keyed by its `dataKey`; a pie slice by its
          // `name`, because every slice shares the one `dataKey`. Whichever
          // of the two the config knows is the series.
          const key = [item.dataKey, item.name]
            .map((candidate) => String(candidate ?? ""))
            .find((candidate) => candidate in config);
          const series = key ? config[key] : undefined;
          if (!key || !series || typeof item.value !== "number") return null;
          return (
            <div key={key} className="flex items-center gap-2">
              <span
                aria-hidden
                className="h-0.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: series.color }}
              />
              <span className="font-medium tabular-nums text-text-primary">
                {valueFormatter
                  ? valueFormatter(item.value, key)
                  : item.value.toLocaleString()}
              </span>
              <span className="text-text-tertiary">{series.label}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
