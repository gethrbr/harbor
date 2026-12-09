#!/bin/sh
# Builds the desktop app's icons from the Harbor mark, with macOS's own tools
# (sips draws the SVG, iconutil packs the .icns); nothing to install.
#
#   icons/icon.icns, icons/icon.png   the Dock and app icon: the mark in white on
#                                     a near-black rounded square, on Apple's
#                                     1024 grid (an 824 body, 100 of margin)
#   assets/trayTemplate.png, @2x      the menu bar: the mark in black on
#                                     transparent, which macOS tints for light
#                                     and dark menu bars (a "Template" image)
#   assets/tray.png, @2x              Windows and Linux tray: the app icon at
#                                     16 and 32, drawn as it is
#
# The mark is the path in packages/frontend/app/assets/svg/logo_black.svg, the
# one the app's sidebar shows. Run from anywhere: sh packages/desktop/scripts/build-icons.sh
set -eu

here=$(cd "$(dirname "$0")/.." && pwd)
mark_svg="$here/../frontend/app/assets/svg/logo_black.svg"
out="$here/icons"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

if [ "$(uname)" != "Darwin" ]; then
  echo "build-icons: needs macOS (sips and iconutil)." >&2
  exit 1
fi

# The one path of the mark (viewBox 0 0 690 690).
mark=$(sed -n 's/.* d="\([^"]*\)".*/\1/p' "$mark_svg")
if [ -z "$mark" ]; then
  echo "build-icons: found no path in $mark_svg." >&2
  exit 1
fi

# The app icon. The body is 824 square from 100,100 with Apple's corner of
# about 185; a light from the top, and a faint top edge, give it depth. The
# mark sits optically centred at 470 of the 824.
cat > "$work/app.svg" <<SVG
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="body" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#2B2D31"/>
      <stop offset="0.55" stop-color="#18191B"/>
      <stop offset="1" stop-color="#111213"/>
    </linearGradient>
    <linearGradient id="edge" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#FFFFFF" stop-opacity="0.22"/>
      <stop offset="0.25" stop-color="#FFFFFF" stop-opacity="0.04"/>
      <stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <rect x="100" y="100" width="824" height="824" rx="185" fill="url(#body)"/>
  <rect x="101" y="101" width="822" height="822" rx="184" fill="none" stroke="url(#edge)" stroke-width="2"/>
  <g transform="translate(277 277) scale(0.6812)">
    <path fill="#F4F5F6" fill-rule="evenodd" d="$mark"/>
  </g>
</svg>
SVG

# The menu bar: the mark alone, a pixel in from each side.
cat > "$work/tray.svg" <<SVG
<svg xmlns="http://www.w3.org/2000/svg" width="690" height="690" viewBox="-43 -43 776 776">
  <path fill="#000000" fill-rule="evenodd" d="$mark"/>
</svg>
SVG

draw() { # svg size out
  sips -s format png -z "$2" "$2" "$1" --out "$3" >/dev/null
}

mkdir -p "$out" "$work/icon.iconset"
for size in 16 32 128 256 512; do
  draw "$work/app.svg" "$size" "$work/icon.iconset/icon_${size}x${size}.png"
  draw "$work/app.svg" $((size * 2)) "$work/icon.iconset/icon_${size}x${size}@2x.png"
done
iconutil -c icns "$work/icon.iconset" -o "$out/icon.icns"
draw "$work/app.svg" 1024 "$out/icon.png"

draw "$work/tray.svg" 18 "$here/assets/trayTemplate.png"
draw "$work/tray.svg" 36 "$here/assets/trayTemplate@2x.png"
# Windows taskbars and Linux panels draw the tray image as it is: the app icon.
draw "$work/app.svg" 16 "$here/assets/tray.png"
draw "$work/app.svg" 32 "$here/assets/tray@2x.png"

echo "build-icons: wrote icons/icon.icns, icons/icon.png, assets/trayTemplate.png, assets/tray.png and their @2x."
