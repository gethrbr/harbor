# OpenBot desktop look: measured spec

Source: `~/refs/openbot` as checked out on 2026-12-13. OpenBot is PolyForm Noncommercial, so this file
holds measurements only. Rebuild the look in our own code; never paste its CSS or components.

Two facts that change how you read the rest:

- The renderer is **SolidJS**, not React (`packages/ui/src/marker.tsx:1`). Class names below are theirs, not a suggestion for ours.
- Dark mode is the default (`src/renderer/src/styles.css:142`, color-scheme dark). There is an optional "window glass" mode that turns every surface translucent (`src/renderer/src/styles/window-glass.css:1-33`, surfaces mixed at 25 to 55 percent). This spec measures the solid mode.

## File legend

| Key | Path |
|---|---|
| T | packages/brand/src/tokens.css |
| S | src/renderer/src/styles.css |
| AS | src/renderer/src/styles/app-shell.css |
| W | src/renderer/src/features/window/window.css |
| PR | packages/ui/src/features/window/page-rail.css |
| ST | packages/ui/src/features/sidebar/sidebar-tabs.css |
| FB | packages/ui/src/features/sidebar/sidebar-felt-badges.css |
| SL | packages/ui/src/styles/sliding-tabs.css |
| P | packages/ui/src/styles/primitives.css |
| AM | packages/ui/src/styles/action-menu.css |
| HL | packages/ui/src/features/conversation/styles/header-layout.css |
| AT | packages/ui/src/features/conversation/styles/agent-threads.css |
| M | packages/ui/src/features/conversation/styles/messages.css |
| MC | packages/ui/src/features/conversation/styles/message-content.css |
| TL | packages/ui/src/features/conversation/styles/timeline.css |
| LY | packages/ui/src/features/conversation/styles/layout.css |
| PL | packages/ui/src/features/conversation/styles/panel-layout.css |
| SA | packages/ui/src/features/conversation/styles/agent-steps.css |
| SU | packages/ui/src/features/conversation/styles/subagents.css |
| C | packages/ui/src/features/conversation/styles/composer.css |

## Token cheat sheet (the ones the chat app actually uses)

| Token | Value | Cite |
|---|---|---|
| bg-frame | #0d0d0d | T:15 |
| bg-canvas, bg-sidebar | #1a1a1a | T:14, T:19 |
| bg-sheet (menus) | #141414 | T:6 |
| bg-surface, bg-control | #212121 | T:20, T:22 |
| bg-surface-raised, bg-control-hover | #242424 | T:21, T:23 |
| bg-control-active | #2a2a2a | T:24 |
| hover (white wash) | rgba(255,255,255,.06) | T:266 |
| border | rgba(255,255,255,.035) | T:97 |
| border-strong | rgba(255,255,255,.045) | T:98 |
| text-primary / secondary / muted / dim | #fff / #dcdcdc / #979797 / #6a6a6a | T:101, T:119-121 |
| text-readable (section labels, times) | rgba(255,255,255,.52) | T:122 |
| action (white button) / action-foreground | #f0f0f0 / #141414 | T:105-106 |
| accent / accent-strong | #007cf7 / rgba(0,124,247,.34) | T:133, T:137 |
| unread-surface (divider blue) | #74b9ff | T:192 |
| badge-new (red dot) | #ff1e5e | T:214 |
| durations | hover 0ms, fast 120, normal 160, slow 200, overlay 240, toast in 340 / out 220 | T:353-361 |
| ease-out | cubic-bezier(.23,1,.32,1) | T:368 |
| "drawer" ease (panels, sidebar) | cubic-bezier(.32,.72,0,1) | AS:17 |
| "settle" ease (tabs, streaming, modals) | cubic-bezier(.22,1,.36,1) | S:153, SL:3 |
| control heights | 24 / 28 / 32 / 36 / 40 | T: control-xs..xl |
| focus ring | box-shadow 0 0 0 1px #979797 | T:373 |

## 1. Window shell

The content is an **inset rounded panel sitting on a darker frame**. The frame shows as the title bar row,
a 4px strip on the right and bottom, and the icon rail on the left.

| Part | Value | Cite |
|---|---|---|
| Window background (frame) | bg-frame #0d0d0d | W:2, W:10 |
| Edge gap (--window-edge) | 4px (space-1) | W:3 |
| Frame padding around panel | 0 top/left, 5px right and bottom (edge + 1px) | W:284-285 |
| Inset panel | absolutely placed layer behind content: top at 37px (header 38 minus 1), right 4px, bottom 4px, left 0 (or after the server rail) | W:289-293, W:299 |
| Panel border | 1px solid border rgba(255,255,255,.035) | W:294 |
| Panel radius | 14px (radius-card) on all four corners | W:295 |
| Panel fill | bg-canvas #1a1a1a | W:296 |
| Title bar height (--left-header-height) | 38px; content padding-block 2px 0 | AS:2, W:22 |
| Sidebar and chat backgrounds | transparent, so they show the panel fill | W:315-319 |
| Sidebar / chat split | 1px vertical line, colour border, from 38px down | W:420-427 |
| Title bar hairlines | 1px x 20px vertical ticks, colour border-strong, centred in the 38px row (end of sidebar top bar, before the side-panel toggle) | W:4, W:429-440, W:574-585 |
| Default sidebar width | 280px (min 128, max 400, compact 88) | src/renderer/src/layout-constants.ts:9-12 |
| Min conversation width | 424px | layout-constants.ts:14 |

### Tabs in the title bar (thread tabs)

| Property | Value | Cite |
|---|---|---|
| Header row | 38px tall, padding-inline 8px 12px, no bottom border, transparent | HL:1-11 |
| Tab | width 140px (min 96, max 140), height 28px, radius 8px, padding-inline 6px 8px, gap 6px | AT:158-170, SL:15-17 |
| Tab text | 13px regular, colour text-secondary #dcdcdc, ellipsis | AT:167-169 |
| Gap between tabs | 4px | AT:122 |
| Separator | 1px x 20px, border-strong, centred between tabs; hidden next to the active, hovered or flagged tab (120ms fade) | AT:498-525 |
| Hover (inactive tab) | bg-control-hover #242424, text white, no transition delay | AT:211-214 |
| Active tab | a "tab shape": canvas #1a1a1a fill, 1px border top and sides (no bottom), 8px top radii, plus two 9px concave flares at the bottom corners drawn with radial gradients, reaching from the tab top down to the panel so the tab merges into the inset panel like a browser tab | HL:13-76, W:383-391, TabShape.tsx:130-131 |
| Tab shape motion | left and right edges slide 240ms ease-out(.23,1,.32,1), with separate start/end delays so it stretches then catches up | W:387-391 |
| Fallback active look (glass mode) | pill bg-control-active #2a2a2a, radius 8 | AT:149-152 |
| Tab icon / close | 16px circle slot, 14px icon at 70% opacity; on hover the icon hides and an X shows on a #242424 circle, #2a2a2a when the X itself is hovered | AT:216-262 |
| New tab enters | 160ms ease-out from opacity 0, translateY 2px | AT:172, AT:473-478 |
| Waiting / failed tab | tinted with warning-soft or danger-soft at 40% | AT:480-492 |
| Header icon buttons | 28px square, radius 8, transparent, muted #979797, hover #242424 + white, open state #2a2a2a | W:546-583 |

## 2. Left icon rail

| Property | Value | Cite |
|---|---|---|
| Width | 52px, column on the frame colour #0d0d0d | PR:3-12 |
| Padding | top 42px (header 38 + 4), bottom 12px | PR:10 |
| Logo | 20px, centred in the top 38px, 2px down | PR:15-31 |
| Button | 36 x 36px, radius 12px, transparent, icon 20px, colour muted #979797 | PR:84-100, PR:121-124 |
| Gap between buttons | 6px | PR:46-50 |
| Hover | bg-control-hover #242424, icon white, 0ms | PR:102-107 |
| Current page | bg-control-active #2a2a2a, icon white | PR:109-113 |
| Focus | 1px ring #979797 | PR:115-118 |
| Group divider | 24px x 1px line, colour border, 2px block margin | PR:67-73 |
| Notice dot | 8px circle #ff1e5e, 6px from top and end | PR:125-133 |
| Alt rail (multi-server) | 72px on macOS, 46px buttons with 40px rounded-12 monograms; a white 3px bar on the leading edge, 26px tall when active, 12px on hover | AS:25-27, AS:636-707 |

## 3. Thread list (sidebar)

### Top and search

| Part | Value | Cite |
|---|---|---|
| Top bar | 38px, padding-inline 10px 3px, no border in window mode | AS:911-920, AS:946-948 |
| Search row | padding 11px 8px 10px (top bumped to 11 in window mode), gap 6px | AS:1503-1509, AS:950-952 |
| Search field | 32px tall pill, bg-control #212121, no border, padding-inline 12px left, 14px regular / 18px line, placeholder muted #979797 | AS:1511-1526 |
| Search hover | bg-control-active #2a2a2a, text #dcdcdc | AS:1528-1535 |
| Typing field focus | border text-dim #6a6a6a, fill bg-surface, plus 1px focus ring | AS:1626-1633 |
| New chat "+" | 32px white circle #f0f0f0, icon 20px #141414, hover #dcdcdc | AS:1553-1570 |
| Small icon buttons | 28px, radius 6, muted, hover fill border rgba(.035) + white, press scale .96 over 160ms ease-out | AS:1396-1425 |

### Filter tabs (All / Unread)

| Part | Value | Cite |
|---|---|---|
| Strip | margin 0 4px 4px, baseline drawn as inset 0 -1px 0 rgba(255,255,255,.06) | ST:13-20 |
| Tab | 32px tall, padding-inline 6px, gap 4px, 13px medium, square corners, colour muted, selected or hovered white | ST:79-88, SL:15-38 |
| Indicator | 2px white underline, pill ends, full tab width, flush with the strip baseline. No sliding pill: it jumps between tabs | ST:68-77, ST:64-66 |
| Text colour change | 250ms cubic-bezier(.22,1,.36,1) | SL:2-3, SL:33 |
| Count badge | 18px tall, min-width 18, padding 0 4px, pill, 13px medium, bg #2a2a2a, text #dcdcdc; on the selected tab bg accent #007cf7, text white; colour change 120ms ease-out | ST:93-105, P:366-386 |
| Overflow | tabs scroll sideways with 16px edge fades | ST:26-57 |

### Section headers ("Launch")

| Part | Value | Cite |
|---|---|---|
| Row | 32px tall, padding 0 7px, radius 8, no fill on hover | AS:1754-1757, AS:1800-1821 |
| Label | 13px regular / 16px, colour text-readable rgba(255,255,255,.52); hover #dcdcdc (0ms) | AS:1831-1839, AS:1816-1821 |
| Count | 13px muted, tabular numbers, 4px after the label | AS:1841-1849 |
| Chevron | hidden (opacity 0), shown on hover instantly; rotates -90deg when collapsed over 120ms ease-out | AS:1851-1867 |
| Press | scale .96 | AS:1827-1829 |
| Collapse | grid rows 1fr to 0fr 160ms ease-out + opacity 120ms | AS:1873-1885 |
| Gap between groups | 6px | AS:1675-1678 |
| Folder header variant | white 600 text, sticky, hover fill #212121 | AS:1972-1977, AS:2031-2044 |
| List padding and fades | list padding 4px 4px 0, scrollbar hidden; 18px mask fade at top and bottom when scrolled | AS:1651-1664, AS:2005-2030 |

### Rows

| Part | Value | Cite |
|---|---|---|
| Row box | 62px tall, padding 8px, gap 8px, radius 8px, rows 4px apart; extends 4px past the list padding on each side | AS:2445-2468, AS:2885-2888 |
| Avatar | 46px round blob avatar (no square tiles) | AS:2446, AS:2725-2730, AS:2649-2659 |
| Title line | name 15px medium (500) / 20px white, ellipsis; baseline-aligned with time; gap 8px | AS:2754-2760, AS:2800-2809 |
| Tag chip | 18px tall, padding 2px 4px, radius 4px, 0.5px border rgba(.035), fill rgba(255,255,255,.06), 13px regular / 16px, colour text-readable; sits 5px after the name | AS:2811-2828, AS:2762-2768 |
| Time | 13px / 16px, text-readable rgba(.52), right side, hidden under 210px width | AS:2839-2846, AS:2866-2872 |
| Preview line | 14px / 18px, muted #979797, one line ellipsis, no gap above | AS:2874-2883 |
| Hover | fill bg-control #212121, 0ms | AS:3360-3364, AS:2463 |
| Selected | fill bg-surface #212121 (same colour as hover in dark mode) | AS:2478-2482 |
| Press | scale .99 over 160ms ease | AS:2474-2476 |
| Unread badge | sits on the avatar's bottom-right corner: 16px plum pill (gradient rgb(112 80 131) to rgb(74 40 92)), cream number #f6efe2 15px, wrapped in a 3px ring of the row colour plus 0.5px halo | FB:1-32, T:177 |
| Unread badge motion | in 200ms cubic-bezier(.2,0,0,1) from scale .7; bump 360ms squash (1.12/.88 then .97/1.04); out 240ms to scale .2; number rolls 280ms up 65% | FB:97-190 |
| Waiting badge | 18px amber felt pill with icon | FB:56-68 |
| Thinking dots | three 3px dots, 2px gap, pulse 900ms ease-in-out infinite, 120ms and 240ms delays, lift 1px | AS:2531-2623 |
| Done tick | 16px green circle #31cf76, 12px tick | AS:2554-2570 |

## 4. Chat view

### Layout

| Part | Value | Cite |
|---|---|---|
| Scroll area padding | 8px top, 12px sides, 24px bottom | TL:1-8 |
| Column max width | clamp(1440px, 65vw, 1920px), centred. Effectively full width; bubbles cap the line length instead | LY:12-18 |
| Gap between entries | 12px (chat-entry-gap); 4px after a marker; 2px between same-sender messages | TL:24-45, T:347-349 |
| Header avatar in title | 18px | AS:2737-2742 |
| Conversation title | 14px regular / 18px white, hover fill rgba(.06), radius 6 | header-controls.css:1-26 |

### Bubbles: both sides are bubbles

| Part | User | Assistant | Cite |
|---|---|---|---|
| Variant | secondary | muted | MessageRendering.tsx:114-119 |
| Fill | bg-surface-raised #242424 | bg-surface #212121 | P:2773-2779 |
| Align | end (right) | start (left) | ChatMessageRow.tsx:202 |
| Max width | min(92%, max(420px, 50%), 800px) | min(100%, max(720px, 70%), 1200px) | M:1418-1425, MC:1-3 |
| Radius | 22px all corners (no tail) | 22px | P:2735, T:321 |
| Padding | 8px 12px | 8px 12px | P:2736 |
| Text | 15px / 20px, white, letter-spacing -0.15px | same | MC:9-15, M:1414-1416 |
| Border | 1px transparent | 1px transparent | P:2734 |

Markdown inside: paragraphs 12px apart, h1 18/24, h2 16/22, h3+ 15/22, all semibold with -0.1px tracking; bold is 600 (MC:31-60). A per-chat tint colour can be mixed in at 30 percent (M:319-322, M:344-405).

### Sender rows, timestamps, actions

| Part | Value | Cite |
|---|---|---|
| Author grid | 32px face in a 36px column, 8px column gap, 4px row gap; face bottom-aligned to the bubble | M:17-62 |
| Author name | inherits size, colour = author colour or muted, padding-inline 12px | M:79-87 |
| Message time | 13px / 18px muted; hidden (opacity 0) until the entry is hovered, shown instantly | M:172-180, M:218-227 |
| Action row | min-height 24px, gap 4px; buttons 24px radius 6, muted, hover #242424 + white; hidden until hover | M:9-15, M:160-170, M:480-501 |
| Centred time marker | 24px tall, max-width 656px, 13px / 16px muted, margin 8px auto 16px | TL:404-416 |

### Hand-off and system lines

| Part | Value | Cite |
|---|---|---|
| Centred marker (agent switch, hand-off, model switch) | width min(680px, 100% minus 24px), min-height 24px, centred, 13px / 18px muted. No hairlines on these in the code | M:928-938, T:352 |
| Agent target pill inside | pill, padding 0 6px, gap 4px, 16px avatar, text #dcdcdc; hover fill #242424 with 1px ring border-strong; press fill #2a2a2a and scale .96 (120ms) | M:1153-1199, M:1248-1258 |
| The only line with hairlines | the unread divider: 1px lines both sides in #74b9ff, label 13px weight 720, tracking .08em, line-height 12px, gap 8px. Lines scale out from the label 340ms ease-out after 60ms; label blurs in 200ms | TL:342-397 |

### Tool and step rows

| Part | Value | Cite |
|---|---|---|
| Steps header ("Read 3 files", "Running 2 subagents") | padding 2px 6px, radius 6, gap 6px, 13px / 18px muted, summary weight 500; pulled 6px left so text aligns | SA:62-77, SA:123-128 |
| Header hover / open | text white (no fill in agent rows); inside a message the header is 24px tall and hover fills #242424 | SA:79-86, M:261-277 |
| Chevron | 12px, rotates 90deg when open, 120ms ease-out | SA:29-44 |
| Duration | 13px muted tabular numbers | SA:137-142 |
| Expanded list | grid rows 0fr to 1fr 240ms ease-out + opacity 160ms; max-height 220px; 1px left rule in border colour; 12px indent | SA:144-171 |
| Step row | 13px / 18px #dcdcdc, gap 8px, 4px apart, 12px muted icon 2px down; each step fades up 4px over 160ms | SA:180-201 |
| Thinking step | muted italic | SA:220-223 |
| Subagent group header | 14px / 20px regular, title 500, 12px chevron rotates 90deg | SU:44-84 |
| Live "working" line | 32px avatar pops in 420ms cubic-bezier(.34,1.45,.64,1) from scale .5 and 6px down; label 13px / 20px; a white shimmer band sweeps muted text 2.25s steps(5) loop; shown only after 750ms, kept 500ms after done | M:666-918, T:365-366 |

## 5. Composer

| Part | Value | Cite |
|---|---|---|
| Wrap | padding 0 6px 6px, so the box sits 6px from the panel edges | C:1-5 |
| Box | fill bg-surface #212121, 1px border border-strong rgba(.045), radius 14px, padding 10px, gap 4px, min-height 96px, no shadow | C:143-195 |
| Focus | border text-dim #6a6a6a, 0ms | C:218-220 |
| Single-line ("compact") form | pill radius 24px, min-height 48px, padding 8px 10px, grid 28px / text / actions, gap 8px; small form 40px with padding 5px 5px 5px 12px | C:200-212 |
| Resize | height and radius animate 300ms on a custom linear() ease-out curve | C:144-197 |
| Text | 15px / 20px white, padding 2px 4px 8px, min-height 48px, grows to max(48px, min(130px, 33dvh)) | C:554-556, C:638-664 |
| Placeholder | 15px / 20px muted #979797 | C:730-743 |
| Toolbar | min-height 28px, space-between, gap 8px; right group gap 6px | C:567-573, C:256-260 |
| "+" add button | 28px circle, fill rgba(255,255,255,.06), 16px icon muted; hover fill rgba(.035) + white | C:231-254, C:523-527 |
| Mic (dictation) | same 28px circle as "+" | C:231-249, C:516-521 |
| Send | 28px white circle (#fff), arrow-up icon 16px in #1a1a1a; hover mix 84% white (about #dadada); busy shows a spinner (720ms linear) | C:532-547, ComposerSendControl.tsx:52-68 |
| Send disabled | whole button at 42% opacity, no pointer | P:283-288 |
| Stop | same white circle with a stop glyph | ComposerSendControl.tsx:70-82 |
| Mention picker | rises from behind the composer: radius 14, 1px border-strong, fill #212121, rows 29px, highlight radius 8 fill rgba(.06) slides 120ms; in 160ms from translateY 5px scaleY .94, out 120ms | C:855-1000 |

## 6. Buttons, menus, tooltips, toasts, dialogs

### Buttons

| Kind | Value | Cite |
|---|---|---|
| Base | radius 8px, 15px medium, line-height 1, padding 0 16px, gap 6px, 1px transparent border | P:124-149 |
| Sizes | xs 24px (13px text), sm 32px (13px), default 36px, lg 40px (padding 24px) | P:151-170 |
| Icon sizes | 24 / 32 / 36 / 40 square, icon 16px (14px at xs/sm) | P:296-330 |
| Primary (default) | fill #f0f0f0, text #141414; hover the same at 82% | P:182-185, P:224 |
| Outline | fill #212121, border rgba(.035), text #dcdcdc; hover #242424 + white | P:187-191, P:228-232 |
| Secondary | fill #242424; hover #2a2a2a | P:193-196, P:234-236 |
| Ghost | transparent, muted; hover #242424 + white; open (aria-expanded) #242424 | P:198-201, P:258-261 |
| Destructive | fill rgba(253,47,59,.16), text #fd2f3b | P:203-206 |
| Disabled | opacity .42 | P:283-288 |
| Focus | 1px ring #979797 | P:263-266 |
| Round white "+" | the sidebar new-chat button (32px) and send (28px); white is used only for the main action | AS:1553, C:532 |

### Menus and popovers

| Part | Value | Cite |
|---|---|---|
| Panel | radius 14px, padding 6px, min-width 192px, max 288px | AM:2-3, AM:39-57 |
| Fill | bg-sheet #141414 at 65% with backdrop blur 32px | AM:6-9 |
| Shadow | inset 0 1px 0 rgba(255,255,255,.05), 0 0 0 1px rgba(255,255,255,.11), 0 4px 6px -1px rgba(0,0,0,.45), 0 2px 4px -2px rgba(0,0,0,.45) | AM:11-18, T:262 |
| Item | 32px tall, radius 10px (14 minus 6 plus 2), padding 6px 10px, gap 8px, 15px regular / 22px white | AM:4-5, AM:69-91 |
| Item icon | 16px muted, white when highlighted | AM:120-145 |
| Item hover | fill rgba(255,255,255,.06), 0ms | AM:14, AM:100-109 |
| Separator | 1px border colour, full bleed, 6px margins | AM:161-166 |
| Group label | 13px / 18px muted | AM:186-191 |
| Danger item | red text, hover rgba(253,47,59,.16) | AM:168-184 |
| Open | 150ms cubic-bezier(.16,1,.3,1) from opacity 0, scale .95, origin at the trigger | AM:19-20, AM:56, AM:291-296 |
| Close | same 150ms to scale .95, opacity 0 | AM:63-65, AM:298-303 |
| Submenu | 200ms cubic-bezier(.32,.72,0,1) | AM:21-22, AM:67-70 |
| Small popover surface | radius 8px, same frost and 1px ring, lighter shadow rgba(0,0,0,.1) | AM:25-37 |

### Tooltips

Radius 6px, same frosted fill, 1px ring rgba(.11) plus 0 12px 32px rgba(0,0,0,.1), padding 6px 8px,
13px semibold / 18px white, 8px rotated-square arrow. Enters over 120ms from opacity 0, 2px down,
scale .96, origin at the arrow side (P:2369-2451). The rail uses a bigger tooltip: 14px semibold,
padding 8px 12px, arrow on the left (AS:761-791).

### Toasts and dialogs

| Part | Value | Cite |
|---|---|---|
| Toast | radius 14, fill #242424, 1px ring rgba(.035), padding 12px 16px, min-height 40px, 14px / 20px; title medium, description 13px #dcdcdc | P:1743-1830 |
| Toast motion | in 340ms ease-out, out 220ms ease-out (slide, fade, height) | P:1777-1784, T:360-361 |
| Dialog overlay | rgba(0,0,0,.1) plus 4px blur, fades 240ms | P:2482-2495, T:28 |
| Dialog card | radius 14, 1px ring rgba(255,255,255,.1) | P:2497-2501 |
| Modal open | 250ms cubic-bezier(.22,1,.36,1) from scale .96; close 150ms | S:159-163 |

## 7. Motion

| What | Property and timing | Cite |
|---|---|---|
| Any hover (rows, buttons, menu items, rail, tabs fill) | **0ms**: hover-duration token is 0, so hovers snap | T:354 |
| Row press | scale .99, 160ms ease | AS:2462, AS:2474 |
| Icon button press | scale .96 (sidebar) or .92 (header), 120 to 160ms ease-out | AS:1423, AS:1461 |
| Selection change in list | none, fill snaps | AS:2478 |
| Filter tab underline | none, jumps; text colour 250ms | ST:68, SL:33 |
| Segmented tabs pill (settings etc.) | slides 250ms cubic-bezier(.22,1,.36,1); content swaps 150ms with 4px lift and 2px blur | SL:56-110 |
| Assistant message appears | 280ms cubic-bezier(.2,.9,.3,1.15) (slight overshoot) from opacity 0, 8px down, scale .97, origin bottom-left | M:107-110, PL:38-47 |
| User message sent | 240ms ease-out(.23,1,.32,1), slides up 12px, no fade, origin bottom-right | M:112-120, PL:49-56 |
| Streaming text | each word fades in over 300ms cubic-bezier(.22,1,.36,1), a new word every 40ms, 400ms catch-up | MC:653-661, S:150-153 |
| Working line and steps | see section 4; panel grows with grid rows 240ms | M:666-718, SA:144-157 |
| Menu open / close | 150ms cubic-bezier(.16,1,.3,1), scale .95 | AM:19-20 |
| Tooltip | 120ms, translateY 2px, scale .96 | P:2386-2396 |
| Sidebar open / close and resize | grid columns 240ms cubic-bezier(.32,.72,0,1); header slides with it | AS:11-18, W:234-238 |
| Side panel in | 12px slide from the right with fade | PL:85-94 |
| Thread / page switch | **none**: the chat swaps instantly (view transitions are only used for the marketplace and theme change) | marketplace.css:1084 |
| Tab shape follow | 240ms ease-out with staggered edges | W:387-391 |
| Unread badge | see section 3 | FB |
| Toast | 340ms in, 220ms out | T:360-361 |
| Avatar breathe (idle agents) | 2.6s ease-in-out loop | AS:2700-2713 |
| Reduced motion | every animation above is switched off or cut to a fade | PL:96-140, AM:305-316 |

## 8. Scrollbars, focus, selection, text

| Item | Value | Cite |
|---|---|---|
| Scrollbars | not styled anywhere. Sidebar list, rail, tabs and pickers hide them (scrollbar-width none); the chat keeps the native macOS overlay bar | AS:1659-1664, PR, C:961-963 |
| Chat scroll rail | a column of ticks on the right edge, one per message: 4px x 2px, white at 18%, read 36%, current 8px #dcdcdc; widens to 12 to 16px and white on hover (240ms ease-out); hidden until the pointer is near | scroll-rail.css:1-110 |
| Focus | 1px ring in muted #979797 via box-shadow (or 1px outline, 1px offset on small icon buttons); never a coloured glow | T:373, AS:1427-1430 |
| Text selection in messages | rgba(0,124,247,.34), text keeps its colour | MC:244-249 |
| Font | -apple-system, BlinkMacSystemFont first, then Inter Variable (bundled), Segoe UI | T:268-269, S:1-2 |
| Smoothing | -webkit-font-smoothing antialiased on body | base.css:15-19 |
| Rendering | text-rendering geometricPrecision, font-synthesis none | S:194-196 |
| Numbers | tabular numbers on every count, time and badge | AS:1848, ST:99 |

## What a person would notice first (versus a typical dark app)

1. The content is one rounded 14px panel inset on a near-black #0d0d0d frame, with the title bar on the frame.
2. The active thread tab is cut from the panel itself, with concave bottom corners, like a browser tab.
3. Both user and assistant messages are big 22px-radius bubbles, only 3 grey steps apart (#242424 vs #212121).
4. Almost no visible borders: edges are 3.5 to 4.5 percent white, so layers read by fill, not line.
5. Hover never fades: every hover is 0ms, while entries, menus and badges animate with springy ease-out.
6. Thread rows are tall (62px) with 46px round avatars and a felt-textured plum unread pill on the avatar.
7. White is reserved for the main action: the round new-chat "+" and the round send button.
8. Muted text has two greys: #979797 for previews and a translucent 52 percent white for labels and times.
9. The chat column is effectively full width; bubbles, not the column, cap the line length.
10. Tool steps are quiet 13px grey lines that expand under a 1px rule, with a shimmer on the live step.
