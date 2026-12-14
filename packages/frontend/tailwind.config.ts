import type { Config } from "tailwindcss";

const config: Config = {
  darkMode: ["class"],
  content: [
    "./pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./components/**/*.{js,ts,jsx,tsx,mdx}",
    "./app/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      /**
       * The three faces, by role. Self-hosted via `@fontsource-variable/*`
       * (see the header of `app/app.css`); the `Variable` suffix is fontsource's
       * family name, and without it each entry falls through to the next.
       *
       * `sans` is the UI body face, tuned for dense chrome down to an 11px floor.
       * `display` is used for button labels and titles.
       * `mono` is the data face for counts, durations, token meters and code.
       */
      fontFamily: {
        // Apple's own face first on a Mac, as OpenBot sets it (2026-12-13);
        // Inter elsewhere.
        sans: [
          "-apple-system",
          "BlinkMacSystemFont",
          "Inter Variable",
          "Inter",
          // Hebrew at its real weight (app.css explains why).
          "Hebrew UI",
          "ui-sans-serif",
          "system-ui",
          "sans-serif",
        ],
        // Inter at weight 500 for heads and buttons.
        display: [
          "-apple-system",
          "BlinkMacSystemFont",
          "Inter Variable",
          "Inter",
          // Hebrew at its real weight (app.css explains why).
          "Hebrew UI",
          "ui-sans-serif",
          "system-ui",
          "sans-serif",
        ],
        mono: [
          "JetBrains Mono Variable",
          "JetBrains Mono",
          "ui-monospace",
          "SFMono-Regular",
          "Menlo",
          "monospace",
        ],
      },
      colors: {
        // 8%: enough to tell a ticked row from a hovered one (`neutral-100`)
        // while the checkbox carries the state.
        "selected-row":
          "color-mix(in srgb, hsl(var(--primary)) 8%, hsl(var(--card)))",
        // The press state of a row whose hover is `selected-row`. A neutral
        // press on a tinted row reads as a hue flicker, so this deepens the
        // same mix (8% to 12%).
        "selected-row-pressed":
          "color-mix(in srgb, hsl(var(--primary)) 12%, hsl(var(--card)))",
        flagged: "hsl(var(--flagged-bg))",
        // Sun (Coral): Harbor's own light, used as marks only (app.css, the
        // `--sun` roles): the agent's sparkle and orb, the rail's you-are-here
        // mark, the workspace tile. Never a button or a word, and not the
        // warning band (`chart-4` / `status-warning`). `sun` is the dot/icon
        // value; `sun.text` is the only one cleared for text; `sun.wash` is the
        // tint; `sun.foreground` is the label on a Coral fill.
        sun: {
          DEFAULT: "hsl(var(--sun))",
          text: "hsl(var(--sun-text))",
          wash: "hsl(var(--sun-wash))",
          foreground: "hsl(var(--sun-foreground))",
        },
        // Status tokens, paired with --status-* in app.css.
        status: {
          danger: "hsl(var(--status-danger))",
          success: "hsl(var(--status-success))",
          warning: "hsl(var(--status-warning))",
        },
        // The switch's on track (Apple green); see --switch-on in app.css.
        "switch-on": "hsl(var(--switch-on))",
        background: "hsl(var(--background))",
        foreground: "hsl(var(--foreground))",
        toolbar: {
          DEFAULT: "hsl(var(--toolbar))",
          edge: "hsl(var(--toolbar-edge))",
        },
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))",
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))",
        },
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))",
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))",
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
          // The fill behind a white label (a delete confirm, the Notifications
          // count). Differs from DEFAULT only in Night, where the text red is
          // too light to carry white.
          solid: "hsl(var(--destructive-solid))",
          "solid-hover": "hsl(var(--destructive-solid-hover))",
        },
        // The two sidebar counts (app.css `--badge-*`): unread and the queue.
        badge: {
          alert: "hsl(var(--badge-alert))",
          queue: "hsl(var(--badge-queue))",
          "queue-foreground": "hsl(var(--badge-queue-foreground))",
        },
        // The primary button and nothing else (app.css, `--action`).
        action: {
          DEFAULT: "hsl(var(--action))",
          hover: "hsl(var(--action-hover))",
          pressed: "hsl(var(--action-pressed))",
          foreground: "hsl(var(--action-foreground))",
        },
        // The secondary and ghost button states. The alpha lives in the token,
        // so these take no `/opacity` modifier.
        button: {
          edge: "hsl(var(--button-edge))",
          "secondary-hover": "hsl(var(--button-secondary-hover))",
          "secondary-pressed": "hsl(var(--button-secondary-pressed))",
          "ghost-hover": "hsl(var(--button-ghost-hover))",
          "ghost-pressed": "hsl(var(--button-ghost-pressed))",
        },
        // The guardrail Hold rung's mark, and the label on its chosen tint.
        "mode-hold": {
          DEFAULT: "hsl(var(--mode-hold))",
          foreground: "hsl(var(--mode-hold-foreground))",
        },
        // Block's mark and label, beside Hold's. The chosen mode is a tint of
        // its colour with this label, not a solid fill.
        "mode-block": {
          DEFAULT: "hsl(var(--mode-block))",
          foreground: "hsl(var(--mode-block-foreground))",
        },
        // A segmented control's bordered track and its raised thumb.
        control: {
          track: "hsl(var(--control-track))",
          thumb: "hsl(var(--control-thumb))",
        },
        // The tool marks on /guardrails' library, in their vendors' colours
        // (app.css `--tool-*`, with Night values).
        tool: {
          git: "hsl(var(--tool-git))",
          github: "hsl(var(--tool-github))",
          docker: "hsl(var(--tool-docker))",
          kubernetes: "hsl(var(--tool-kubernetes))",
          terraform: "hsl(var(--tool-terraform))",
          postgres: "hsl(var(--tool-postgres))",
          npm: "hsl(var(--tool-npm))",
          dotenv: "hsl(var(--tool-dotenv))",
          aws: "hsl(var(--tool-aws))",
        },
        // Four text steps, as Linear's text-primary to -quaternary. `disabled`
        // and `quaternary` are one value: the faintest words (a placeholder,
        // "Nobody yet"), never a sentence someone must read.
        text: {
          primary: "hsl(var(--text-primary))",
          secondary: "hsl(var(--text-secondary))",
          tertiary: "hsl(var(--text-tertiary))",
          quaternary: "hsl(var(--text-disabled))",
          disabled: "hsl(var(--text-disabled))",
        },
        border: "hsl(var(--border))",
        // The edge of anything that floats (menus, popovers, the command
        // menu): one step past `border`, so a Night menu does not melt into
        // the page under it. Linear draws its menus the same way.
        edge: "hsl(var(--edge))",
        // A menu or command item under the pointer or the keyboard. Its own
        // token because `accent` is the selected-row fill, which sits under
        // the popover's tone in Night and would vanish inside a menu.
        highlight: "hsl(var(--highlight))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        chart: {
          "1": "hsl(var(--chart-1))",
          "2": "hsl(var(--chart-2))",
          "3": "hsl(var(--chart-3))",
          "4": "hsl(var(--chart-4))",
          "5": "hsl(var(--chart-5))",
          // The data palette (app.css `--chart-accent`): grey draws, the
          // accent marks the one thing per card that is the point, and the
          // three verdicts belong to the rule checks. `bg-chart-accent`.
          accent: "hsl(var(--chart-accent))",
          good: "hsl(var(--chart-good))",
          bad: "hsl(var(--chart-bad))",
          unsure: "hsl(var(--chart-unsure))",
        },
        // What an agent loads, by kind (app.css `--kind-*`): the Tools page.
        kind: {
          rules: "hsl(var(--kind-rules))",
          memory: "hsl(var(--kind-memory))",
          tools: "hsl(var(--kind-tools))",
          skills: "hsl(var(--kind-skills))",
        },
        // A project's own colour (app.css `--project-*`, project-looks.ts).
        project: {
          "1": "hsl(var(--project-1))",
          "2": "hsl(var(--project-2))",
          "3": "hsl(var(--project-3))",
          "4": "hsl(var(--project-4))",
          "5": "hsl(var(--project-5))",
          "6": "hsl(var(--project-6))",
          "7": "hsl(var(--project-7))",
          "8": "hsl(var(--project-8))",
        },
        neutral: {
          "50": "hsl(var(--neutral-50))",
          "100": "hsl(var(--neutral-100))",
          "150": "hsl(var(--neutral-150))",
          "200": "hsl(var(--neutral-200))",
          "300": "hsl(var(--neutral-300))",
          "400": "hsl(var(--neutral-400))",
          "500": "hsl(var(--neutral-500))",
          "600": "hsl(var(--neutral-600))",
          "700": "hsl(var(--neutral-700))",
          "800": "hsl(var(--neutral-800))",
          "900": "hsl(var(--neutral-900))",
        },
        sidebar: {
          DEFAULT: "hsl(var(--sidebar-background))",
          foreground: "hsl(var(--sidebar-foreground))",
          primary: "hsl(var(--sidebar-primary))",
          "primary-foreground": "hsl(var(--sidebar-primary-foreground))",
          accent: "hsl(var(--sidebar-accent))",
          "accent-foreground": "hsl(var(--sidebar-accent-foreground))",
          // The press state of a sidebar row - the fourth level under
          // resting/hover/selected. See the `--sidebar-accent-pressed`
          // block in app.css for why it is a token and not `neutral-200`
          // at the call site (the ramp's direction is mode-dependent).
          "accent-pressed": "hsl(var(--sidebar-accent-pressed))",
          border: "hsl(var(--sidebar-border))",
          ring: "hsl(var(--sidebar-ring))",
          "text-not-active": "hsl(var(--sidebar-text-not-active))",
        },
        // Floating bulk-action pill surface, shared by every multi-select
        // bar (the knowledge library's). Mode-aware via app.css.
        "bulk-bar": {
          DEFAULT: "hsl(var(--bulk-bar))",
          hover: "hsl(var(--bulk-bar-hover))",
          foreground: "hsl(var(--bulk-bar-foreground))",
        },
      },
      keyframes: {
        "fade-in": {
          "0%": {
            opacity: "0",
            transform: "translateY(10px)",
          },
          "100%": {
            opacity: "1",
            transform: "translateY(0)",
          },
        },
        "gradient-shift": {
          "0%": {
            "background-position": "0% 50%",
          },
          "50%": {
            "background-position": "100% 50%",
          },
          "100%": {
            "background-position": "0% 50%",
          },
        },
        "accordion-down": {
          from: {
            height: "0",
          },
          to: {
            height: "var(--radix-accordion-content-height)",
          },
        },
        indeterminate: {
          "0%": {
            transform: "translateX(-100%)",
          },
          "100%": {
            transform: "translateX(400%)",
          },
        },
        "accordion-up": {
          from: {
            height: "var(--radix-accordion-content-height)",
          },
          to: {
            height: "0",
          },
        },
        // Collapsible's own twin: Radix publishes a different height variable
        // per primitive, so the accordion keyframes cannot be reused here.
        // Opacity rides along so the content appears with the box.
        "collapsible-down": {
          from: {
            height: "0",
            opacity: "0",
          },
          to: {
            height: "var(--radix-collapsible-content-height)",
            opacity: "1",
          },
        },
        "collapsible-up": {
          from: {
            height: "var(--radix-collapsible-content-height)",
            opacity: "1",
          },
          to: {
            height: "0",
            opacity: "0",
          },
        },
      },
      animation: {
        "fade-in": "fade-in 0.5s ease-out",
        "gradient-shift": "gradient-shift 6s ease infinite",
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
        // Mirrored curves: the outbound path and the return path
        // are the same shape run in opposite directions, so opening and
        // closing read as one reversible gesture rather than two effects.
        "collapsible-down": "collapsible-down 0.2s var(--ease-collapse)",
        "collapsible-up": "collapsible-up 0.2s var(--ease-collapse-in)",
      },
      /**
       * The app is flat: surfaces separate by a hairline and by tone, and
       * `no-drop-shadows.test.ts` keeps drop shadows out.
       *
       * `float` is the one shadow, for things that sit above the page (menus,
       * popovers, tooltips, dialogs, toasts). It reads `--shadow-float` so Night
       * can carry its own.
       */
      boxShadow: {
        float: "var(--shadow-float)",
        // The floating toolbar over a list (the picked bar), lifted further
        // than a menu so it never blends into the rows under it.
        lifted: "var(--shadow-lifted)",
      },
      /**
       * Corners, three tiers (measured off Linear, 2026-12-12: rows, menu
       * items and controls 8px, menus and the window's panel 12px):
       * - 12px `3xl`: what floats or frames (menus, popovers, the command
       *   menu, sheets, the main panel).
       * - 8px `lg` / `xl` / `2xl` (`--radius`): rows, buttons, inputs, cards.
       * - 6px `md`: a control inside a control (a chip, a key cap, a tile).
       * - 4px `sm`: checkboxes and tiny marks.
       * Fixed values, not `calc(var(--radius) - n)`: an odd 5px or 7px corner
       * is what made rows and nav items disagree. Capsules (`rounded-full`)
       * stay capsules: avatars, dots, switches, counts, view pills.
       */
      borderRadius: {
        sm: "4px",
        md: "6px",
        lg: "var(--radius)",
        xl: "8px",
        "2xl": "8px",
        "3xl": "12px",
      },
      /**
       * Hairlines. Linear draws every edge at 0.5px: one device pixel on a
       * Retina screen, where a 1px border is two and reads heavy. Chrome
       * rounds a sub-pixel border up to one device pixel, so a 1x screen
       * still gets a full 1px line. `border-2` and up are unchanged.
       */
      borderWidth: {
        DEFAULT: "0.5px",
      },
      backgroundImage: {
        "primary-action": "var(--primary-action)",
      },
      /**
       * The type scale, with size-specific tracking: large text is pulled in,
       * small text gets a little air. Anchored on the page `<h1>` at 20px
       * (-0.02em); `sm` and `base` sit at zero.
       *
       * Each size sets its own line height (see below); a `leading-*` or
       * `tracking-*` class at a call site still wins.
       */
      fontSize: {
        /**
         * The floor of the scale: nothing under 12px ships. The working sizes
         * moved up one step on 2026-12-07 ("it's hard on the eyes"): body and
         * list rows are `sm` 14px, meta is `xs` 13px.
         *
         * Each step carries a whole-pixel line height (2026-12-12). Inherited
         * `1.5` gave 13px text a 19.5px line, so rows and labels landed on
         * half pixels and drifted against their icons. The pairs follow
         * Vercel's Geist copy scale (13/20, 14/20, 16/24); a `leading-*`
         * class at the call site still wins. Linear and Geist both keep 12 to
         * 14px at normal tracking (Inter's optical size does the work), so the
         * small steps sit at zero and only display sizes pull in.
         */
        "2xs": ["12px", { lineHeight: "16px", letterSpacing: "0em" }],
        xs: ["13px", { lineHeight: "20px", letterSpacing: "0em" }],
        sm: ["14px", { lineHeight: "20px", letterSpacing: "0em" }],
        base: ["14px", { lineHeight: "20px", letterSpacing: "0em" }],
        lg: ["16px", { lineHeight: "24px", letterSpacing: "-0.008em" }],
        xl: ["18px", { lineHeight: "26px", letterSpacing: "-0.014em" }],
        "2xl": ["20px", { lineHeight: "28px", letterSpacing: "-0.02em" }],
        "3xl": ["24px", { lineHeight: "32px", letterSpacing: "-0.024em" }],
        "4xl": ["28px", { lineHeight: "36px", letterSpacing: "-0.028em" }],
        "5xl": ["32px", { lineHeight: "40px", letterSpacing: "-0.03em" }],
        "6xl": ["36px", { lineHeight: "44px", letterSpacing: "-0.032em" }],
      },
      /**
       * Timing: the same three numbers `app.css` uses, so a `duration-base` in a
       * component and a `var(--dur-base)` in a stylesheet cannot drift apart.
       * `tailwindcss-animate` derives its animation duration and easing from
       * these, so one pair of classes governs both the Radix keyframe and the
       * hover transition on an element.
       */
      transitionDuration: {
        // A bare `transition-colors` runs at `fast` (150ms, Linear's row and
        // button hover), so no hover anywhere falls back to a stock value.
        DEFAULT: "var(--dur-fast)",
        press: "var(--dur-press)",
        fast: "var(--dur-fast)",
        base: "var(--dur-base)",
      },
      transitionTimingFunction: {
        // The standard curve for every state change (hover, press, colour);
        // `apple` is the spring-like one for things that move or arrive.
        DEFAULT: "var(--ease-standard)",
        standard: "var(--ease-standard)",
        apple: "var(--ease-apple)",
        // The return leg. Pair them: a surface that enters on `ease-apple`
        // leaves on `ease-apple-in`, never on the same curve run backwards by
        // the browser (which is not the same shape).
        "apple-in": "var(--ease-apple-in)",
        // The disclosure pair - see `--ease-collapse` in app.css. Exposed as
        // utilities so a chevron's `transition-transform` and its panel's
        // keyframe below cannot drift onto two curves.
        collapse: "var(--ease-collapse)",
        "collapse-in": "var(--ease-collapse-in)",
      },
    },
  },
  plugins: [require("tailwindcss-animate"), require("@tailwindcss/typography")],
};
export default config;
