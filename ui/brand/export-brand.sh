#!/bin/sh
# Renders the brand PNGs from their SVG sources with a local headless Chrome (no npm dependency):
#   ui/public/brand/logo-512.svg -> logo-512.png (512x512, transparent corners)
#   ui/public/brand/og-image.svg -> og-image.png (1200x630)
# Set CHROME to another Chrome/Chromium binary if needed.
set -eu
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
DIR="$(cd "$(dirname "$0")/../public/brand" && pwd)"
render() {
  "$CHROME" --headless --disable-gpu --hide-scrollbars --default-background-color=00000000 \
    --window-size="$3" --screenshot="$DIR/$2" "file://$DIR/$1" >/dev/null 2>&1
}
render logo-512.svg logo-512.png 512,512
render og-image.svg og-image.png 1200,630
echo "wrote $DIR/logo-512.png and $DIR/og-image.png"
