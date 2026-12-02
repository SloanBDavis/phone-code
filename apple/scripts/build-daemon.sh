#!/bin/sh
# Xcode build phase. Both platforms: Mermaid, for the diagrams in answers
# (Chat/DiagramView.swift), from the repository's node_modules. macOS: compile the
# wandr daemon with bun and put it inside the app as Contents/Helpers/wandr,
# so the Mac app is self contained: it starts its own wandr, no CLI install needed.
#
# Rebuilt only when the daemon, protocol or web sources changed. Without bun
# the app is built without them (diagrams show as their source; the Mac app then
# uses an installed wandr).
set -eu

REPO="$(cd "$SRCROOT/.." && pwd)"

BUN=""
for b in "$(command -v bun 2>/dev/null || true)" "$HOME/.bun/bin/bun" /opt/homebrew/bin/bun /usr/local/bin/bun; do
  if [ -n "$b" ] && [ -x "$b" ]; then BUN="$b"; break; fi
done

MERMAID="$REPO/packages/web/node_modules/mermaid/dist/mermaid.min.js"
if [ ! -f "$MERMAID" ] && [ -n "$BUN" ]; then (cd "$REPO" && "$BUN" install --frozen-lockfile); fi
if [ -f "$MERMAID" ]; then
  cp -f "$MERMAID" "$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/mermaid.min.js"
else
  echo "warning: mermaid not found (bun install): diagrams in answers show as their source"
fi

[ "${PLATFORM_NAME:-}" = "macosx" ] || exit 0

# Not Contents/MacOS: the file system is case-insensitive, and "wandr"
# there would be the app's own "Wandr" executable.
OUT_DIR="$TARGET_BUILD_DIR/$CONTENTS_FOLDER_PATH/Helpers"
OUT="$OUT_DIR/wandr"
CACHE="$DERIVED_FILE_DIR/wandr-daemon"
mkdir -p "$CACHE" "$OUT_DIR"

if [ -z "$BUN" ]; then
  echo "warning: bun not found: building the app without its own wandr (install bun from https://bun.sh)"
  exit 0
fi

# One binary per architecture being built, combined with lipo.
STAMP="$CACHE/stamp-$(echo "$ARCHS" | tr ' ' '-')"
# package.json: the version the binary reports (a beta release stamps its own).
SOURCES="$REPO/packages/daemon/src $REPO/packages/protocol/src $REPO/packages/daemon/scripts/build.ts $REPO/packages/daemon/package.json"
[ -d "$REPO/packages/web/dist" ] && SOURCES="$SOURCES $REPO/packages/web/dist"
# shellcheck disable=SC2086
if [ -f "$STAMP" ] && [ -f "$CACHE/wandr" ] && [ -z "$(find $SOURCES -newer "$STAMP" -type f -print -quit)" ]; then
  echo "wandr daemon is up to date"
else
  [ -d "$REPO/node_modules" ] || (cd "$REPO" && "$BUN" install --frozen-lockfile)
  # The web app, served to phones that use a browser instead of the app.
  [ -f "$REPO/packages/web/dist/index.html" ] || (cd "$REPO" && "$BUN" run --filter @wandr/web build)
  parts=""
  for arch in $ARCHS; do
    case "$arch" in
      arm64) target=bun-darwin-arm64 ;;
      x86_64) target=bun-darwin-x64 ;;
      *) echo "error: no bun target for $arch"; exit 1 ;;
    esac
    (cd "$REPO" && "$BUN" packages/daemon/scripts/build.ts --target="$target" --outfile="$CACHE/wandr-$arch")
    parts="$parts $CACHE/wandr-$arch"
  done
  # shellcheck disable=SC2086
  lipo -create $parts -output "$CACHE/wandr"
  touch "$STAMP"
fi

cp -f "$CACHE/wandr" "$OUT"
chmod 755 "$OUT"

# Sign it like the app. bun's JIT needs these entitlements under the hardened runtime.
IDENTITY="${EXPANDED_CODE_SIGN_IDENTITY:-}"
[ -n "$IDENTITY" ] || IDENTITY="-"
if [ "${ENABLE_HARDENED_RUNTIME:-NO}" = "YES" ]; then
  codesign --force --sign "$IDENTITY" --options runtime \
    --entitlements "$SRCROOT/Config/wandr-daemon.entitlements" "$OUT"
else
  codesign --force --sign "$IDENTITY" "$OUT"
fi
