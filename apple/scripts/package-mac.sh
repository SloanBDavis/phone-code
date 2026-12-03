#!/bin/sh
# Builds the Mac app for a release: Wandr.app for Apple silicon, with its
# own wandr inside (build-daemon.sh), zipped next to its checksum.
#
#   apple/scripts/package-mac.sh [output directory]   (default: release/)
#
# Signed with wandr's own certificate when WANDR_SIGN_IDENTITY names it (a
# release: see the Mac app job in .github/workflows/release.yml), ad hoc when
# not. macOS keeps what a user allowed the app (Documents, Photos, ...) for code
# signed by the same certificate, so an update keeps it; ad hoc, every build is
# a new app to it and asks again. The certificate is self-signed, not Apple's,
# so the app is not notarized: a copy downloaded in a browser is held back by
# macOS until it is allowed in System Settings; install-app.sh downloads it with
# curl, which macOS does not hold back.
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT_DIR="${1:-$ROOT/release}"
DERIVED="${DERIVED_DATA:-$ROOT/DerivedData/mac-release}"
NAME="Wandr-mac.zip"

command -v bun >/dev/null 2>&1 || {
  echo "error: bun is needed to build the wandr that goes inside the app" >&2
  exit 1
}

# The version is wandr's (packages/daemon/package.json; a beta release stamps it
# there): numbers only for the bundle's short version, all of it for the updater.
VERSION="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$ROOT/packages/daemon/package.json" | head -n 1)"
[ -n "$VERSION" ] || {
  echo "error: no version in packages/daemon/package.json" >&2
  exit 1
}

xcodebuild build \
  -project "$ROOT/apple/Wandr.xcodeproj" -scheme Wandr -configuration Release \
  -destination 'generic/platform=macOS' -derivedDataPath "$DERIVED" \
  -skipPackagePluginValidation -skipMacroValidation \
  ARCHS=arm64 ONLY_ACTIVE_ARCH=NO COMPILATION_CACHE_ENABLE_CACHING=YES \
  CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= ENABLE_HARDENED_RUNTIME=NO \
  PC_BUNDLE_ID_PREFIX=io.github.sloanbdavis \
  MARKETING_VERSION="${VERSION%%-*}" WANDR_VERSION="$VERSION"

APP="$DERIVED/Build/Products/Release/Wandr.app"
HELPER="$APP/Contents/Helpers/wandr"
[ -x "$HELPER" ] || {
  echo "error: the app was built without its own wandr" >&2
  exit 1
}
if [ -n "${WANDR_SIGN_IDENTITY:-}" ]; then
  # Inside out: the code the app holds, then the app. Each keeps its identifier and
  # entitlements; what it is checked against becomes the certificate, not this build.
  for code in "$APP"/Contents/Helpers/* "$APP"/Contents/Frameworks/* "$APP"/Contents/PlugIns/*; do
    [ -e "$code" ] || continue
    codesign --force --sign "$WANDR_SIGN_IDENTITY" --timestamp=none \
      --preserve-metadata=identifier,entitlements,flags "$code"
  done
  codesign --force --sign "$WANDR_SIGN_IDENTITY" --timestamp=none \
    --preserve-metadata=identifier,entitlements,flags "$APP"
  for code in "$APP" "$HELPER"; do
    codesign -dvv "$code" 2>&1 | grep -qx 'Authority=Wandr Release Signing' || {
      echo "error: $code is not signed with the certificate" >&2
      exit 1
    }
  done
fi
codesign --verify --deep --strict --verbose=2 "$APP"
lipo -archs "$APP/Contents/MacOS/Wandr"
lipo -archs "$HELPER"
test "$("$HELPER" --version)" = "$VERSION" || {
  echo "error: the app's wandr is not $VERSION" >&2
  exit 1
}
test "$(/usr/libexec/PlistBuddy -c 'Print :WandrVersion' "$APP/Contents/Info.plist")" = "$VERSION" || {
  echo "error: the app's WandrVersion is not $VERSION" >&2
  exit 1
}

mkdir -p "$OUT_DIR"
rm -f "$OUT_DIR/$NAME"
ditto -c -k --sequesterRsrc --keepParent "$APP" "$OUT_DIR/$NAME"
(cd "$OUT_DIR" && shasum -a 256 "$NAME" > "$NAME.sha256" && cat "$NAME.sha256")
