/**
 * The Harbor mark: the layered house emblem, a disc with a roof chevron and a
 * house outline knocked out of it. The path is identical to the one the marketing
 * site draws, so the product and the site share one drawing. Change it there first.
 *
 * It is one colour and every cut-out is a hole: the chevron and the house are
 * subtracted by `fill-rule="evenodd"`, not painted white, so the surface shows
 * through them on any ground. Callers just set `color`.
 *
 * It is square (690x690, the disc touching all four edges), so `size` is both the
 * width and the height.
 */
interface LogoProps {
  variant?: "white" | "black" | "auto";
  className?: string;
  /** Width and height in px. */
  size?: number;
}

const BOX = 690;
const MARK_PATH =
  "M589.50 588.40L589.50 392.49A10 10 0 0 0 583.70 383.42L348.36 274.46A8 8 0 0 0 341.64 274.46L106.30 383.42A10 10 0 0 0 100.50 392.49L100.50 588.40A345 345 0 1 1 589.50 588.40ZM341.21 126.14A8 8 0 0 1 348.79 126.14L530.89 224.11A10 10 0 0 1 536.15 232.91L536.15 341.40L469.40 310.50L469.40 279.58A3 3 0 0 0 467.79 276.92L345.93 213.18A2 2 0 0 0 344.07 213.18L222.21 276.92A3 3 0 0 0 220.60 279.58L220.60 310.50L153.85 341.40L153.85 232.91A10 10 0 0 1 159.11 224.11ZM172.55 643.81L172.55 438.66A3 3 0 0 1 174.29 435.94L344.16 357.29A2 2 0 0 1 345.84 357.29L515.71 435.94A3 3 0 0 1 517.45 438.66L517.45 643.81A345 345 0 0 1 172.55 643.81Z";

const COLORS: Record<NonNullable<LogoProps["variant"]>, string> = {
  white: "white",
  black: "black",
  auto: "currentColor",
};

export const Logo = ({
  variant = "auto",
  className = "",
  size = 100,
}: LogoProps): React.ReactElement => (
  <svg
    width={size}
    height={size}
    viewBox={`0 0 ${BOX} ${BOX}`}
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={`${variant === "auto" ? "text-black dark:text-white" : ""} ${className}`}
  >
    <path fill={COLORS[variant]} fillRule="evenodd" d={MARK_PATH} />
  </svg>
);
