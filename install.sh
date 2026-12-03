#!/bin/sh
# Install wandr from the latest GitHub release: the wandr command, the
# Mac app, or both. On a Mac that can run the app it asks which; anywhere else
# it installs the command.
#
#   curl -fsSL https://raw.githubusercontent.com/SloanBDavis/wandr/main/install.sh | sh
#
# Without the question:
#   ... | sh -s -- --cli     the wandr command only
#   ... | sh -s -- --app     the Mac app only (it has its own wandr inside)
#   ... | sh -s -- --all     both (the command is then the app's own wandr)
# Add --beta for the newest beta (built from the beta branch); a beta then keeps
# updating to betas until you switch it back (wandr update --stable, or the
# Mac app's Settings).
#
# Environment:
#   WANDR_INSTALL   where the command goes (default: ~/.local/bin)
#   WANDR_APP_DIR   where the app goes (default: /Applications, or ~/Applications if that is not writable)
#   WANDR_VERSION   release tag to install, e.g. v0.1.0 (default: latest)
#   WANDR_BASE_URL  download base URL (default: GitHub releases; for mirrors and testing)
# Used by `wandr update` and the app's own updater:
#   WANDR_WAIT_PID  wait for this process to exit before replacing the app
#   WANDR_READY_FILE  created once the app is downloaded and checked
#   WANDR_PROGRESS_FILE  gets the path of the file being downloaded, for a progress bar
#   WANDR_OPEN_APP  1 = open the app once it is installed
#   WANDR_QUIET     1 = no "next steps" at the end
set -eu

# Before 0.6.0 wandr was called phone-code: `phonecode update` and the PhoneCode
# app's updater run this script with PHONECODE_* names.
for v in INSTALL APP_DIR VERSION BASE_URL WAIT_PID READY_FILE PROGRESS_FILE OPEN_APP QUIET; do
  eval "if [ -z \"\${WANDR_$v+x}\" ] && [ -n \"\${PHONECODE_$v+x}\" ]; then WANDR_$v=\"\$PHONECODE_$v\"; fi"
done

REPO="SloanBDavis/wandr"
INSTALL_DIR="${WANDR_INSTALL:-$HOME/.local/bin}"
VERSION="${WANDR_VERSION:-latest}"
APP_ASSET="Wandr-mac.zip"

say() { printf '%s\n' "$*"; }
die() {
  printf 'wandr install: %s\n' "$*" >&2
  exit 1
}

# ---------------------------------------------------------------- what to install

want=""
beta=""
for arg in "$@"; do
  case "$arg" in
    --cli) want=cli ;;
    --app) want=app ;;
    --all | --both) want=both ;;
    --beta) beta=1 ;;
    -h | --help)
      sed -n '2,26p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//' || true
      exit 0
      ;;
    *) die "unknown option $arg (use --cli, --app or --all)" ;;
  esac
done

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) die "unsupported OS $(uname -s); prebuilt binaries exist for macOS and Linux" ;;
esac

case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  arm64 | aarch64) arch=arm64 ;;
  *) die "unsupported CPU $(uname -m); prebuilt binaries exist for x64 and arm64" ;;
esac

# An x64 shell under Rosetta on Apple silicon: use the native build.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
  arch=arm64
fi

# Macs with Apple silicon only: there is no Intel build.
if [ "$os" = darwin ] && [ "$arch" = x64 ]; then
  die "wandr needs a Mac with Apple silicon; Intel Macs are not supported"
fi

# The Mac app: Apple silicon and macOS 26 or newer. Empty when it can run here.
app_blocker=""
if [ "$os" != darwin ]; then
  app_blocker="the app is for macOS"
elif [ "$arch" != arm64 ]; then
  app_blocker="the app is for Macs with Apple silicon"
elif [ "$(sw_vers -productVersion | cut -d . -f 1)" -lt 26 ]; then
  app_blocker="the app needs macOS 26 or newer (this Mac has $(sw_vers -productVersion))"
fi

# Piped from curl, stdin is the script: the question is asked on the terminal itself.
can_ask() { [ -t 1 ] && (: </dev/tty) 2>/dev/null; }

if [ -z "$want" ]; then
  if [ -z "$app_blocker" ] && can_ask; then
    say "What do you want to install?"
    say ""
    say "  1) Both: the wandr command and the Mac app"
    say "  2) The wandr command only (you use it from your phone)"
    say "  3) The Mac app only (it has its own wandr inside)"
    say ""
    printf 'Choose 1, 2 or 3 [1]: '
    read -r answer </dev/tty || answer=""
    case "$answer" in
      "" | 1) want=both ;;
      2) want=cli ;;
      3) want=app ;;
      *) die "\"$answer\" is not 1, 2 or 3" ;;
    esac
    say ""
  else
    want=cli
  fi
fi

if [ "$want" != cli ] && [ -n "$app_blocker" ]; then
  [ "$want" = app ] && die "$app_blocker; install the command instead (--cli) and use the web app"
  say "Leaving out the Mac app: $app_blocker."
  want=cli
fi

# ---------------------------------------------------------------- downloads

if command -v curl >/dev/null 2>&1; then
  fetch() { curl -fsSL --retry 3 -o "$2" "$1"; }
elif command -v wget >/dev/null 2>&1; then
  fetch() { wget -q -O "$2" "$1"; }
else
  die "need curl or wget"
fi

# The highest version among the tags on stdin (one per line), by Semantic
# Versioning as packages/daemon/src/version.ts orders them: numbers as numbers, a
# release above its pre-releases (0.7.0-beta.10 < 0.7.0), pre-release numbers
# below words. Anything else is skipped. Not list order: a hotfix of the stable
# version published after a beta is not newer than that beta.
newest_tag() {
  LC_ALL=C awk '
    function num(s) { return s ~ /^(0|[1-9][0-9]*)$/ }
    # Splits a version into c[1..3] and its pre-release identifiers p[1..n]:
    # returns n (0 for a release), or -1 when it is not a version.
    function parse(v, c, p,   core, i, n, dash) {
      sub(/^v/, "", v)
      dash = index(v, "-")
      core = dash ? substr(v, 1, dash - 1) : v
      if (split(core, c, ".") != 3 || !num(c[1]) || !num(c[2]) || !num(c[3])) return -1
      if (!dash) return 0
      n = split(substr(v, dash + 1), p, ".")
      if (n == 0) return -1
      for (i = 1; i <= n; i++) {
        if (p[i] !~ /^[0-9A-Za-z-]+$/) return -1
        if (p[i] ~ /^[0-9]+$/ && !num(p[i])) return -1
      }
      return n
    }
    # Negative, zero or positive as a is older than, the same as or newer than b.
    function cmp(a, b,   ca, pa, cb, pb, na, nb, i, x, y) {
      na = parse(a, ca, pa)
      nb = parse(b, cb, pb)
      for (i = 1; i <= 3; i++) if (ca[i] + 0 != cb[i] + 0) return ca[i] + 0 - (cb[i] + 0)
      # A release is newer than any of its pre-releases.
      if (na == 0 || nb == 0) return nb - na
      for (i = 1; i <= na && i <= nb; i++) {
        x = pa[i]; y = pb[i]
        if ((x "") == (y "")) continue
        # Numbers sort below words; numbers by value, words by ASCII.
        if (x ~ /^[0-9]+$/ && y ~ /^[0-9]+$/) return x + 0 - (y + 0)
        if (x ~ /^[0-9]+$/) return -1
        if (y ~ /^[0-9]+$/) return 1
        return (x "") < (y "") ? -1 : 1
      }
      return na - nb
    }
    {
      v = $0
      gsub(/^[ \t]+|[ \t\r]+$/, "", v)
      if (parse(v, c, p) < 0) next
      if (best == "" || cmp(v, best) > 0) best = v
    }
    END { if (best != "") print best }
  '
}

# The newest beta: the highest version among the releases GitHub lists (betas
# are pre-releases, which /releases/latest never names).
if [ -n "$beta" ] && [ "$VERSION" = latest ] && [ -z "${WANDR_BASE_URL:-}" ]; then
  list="$(mktemp 2>/dev/null || mktemp -t wandr)"
  fetch "https://api.github.com/repos/$REPO/releases?per_page=30" "$list" || die "could not list the releases on GitHub"
  # One field per line, however the JSON is laid out.
  VERSION="$(tr ',{' '\n\n' <"$list" | sed -n 's/^ *"tag_name": *"\(v[^"]*\)".*/\1/p' | newest_tag)"
  rm -f "$list"
  [ -n "$VERSION" ] || die "no release found on GitHub"
  case "$VERSION" in
    *-*) ;;
    *) say "There is no beta newer than the latest stable version ($VERSION): installing that." ;;
  esac
fi

if [ -n "${WANDR_BASE_URL:-}" ]; then
  base="$WANDR_BASE_URL"
elif [ "$VERSION" = latest ]; then
  base="https://github.com/$REPO/releases/latest/download"
else
  base="https://github.com/$REPO/releases/download/$VERSION"
fi

if command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum "$1" | cut -d ' ' -f 1; }
elif command -v shasum >/dev/null 2>&1; then
  sha256() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
else
  die "need sha256sum or shasum to verify the download"
fi

tmp="$(mktemp -d 2>/dev/null || mktemp -d -t wandr)"
trap 'rm -rf "$tmp"' EXIT
trap 'exit 130' INT TERM

# download <asset> <file that lists its checksum>
download() {
  # Whoever shows progress (the app updating itself) reads the size of this file as it grows.
  if [ -n "${WANDR_PROGRESS_FILE:-}" ]; then printf '%s\n' "$tmp/$1" >"$WANDR_PROGRESS_FILE"; fi
  fetch "$base/$1" "$tmp/$1" || die "download failed: $base/$1"
  fetch "$base/$2" "$tmp/$2" || die "download failed: $base/$2"
  expected="$(awk -v f="$1" '$2 == f { print $1 }' "$tmp/$2")"
  [ -n "$expected" ] || die "$1 is not listed in $2"
  actual="$(sha256 "$tmp/$1")"
  [ "$expected" = "$actual" ] || die "checksum mismatch for $1 (expected $expected, got $actual)"
  say "Checksum OK."
}

# ---------------------------------------------------------------- the command

# The command was called phonecode before 0.6.0. It becomes a stand-in that
# runs wandr: `phonecode` updating itself at startup restarts by that path.
phonecode_stand_in() {
  if [ -f "$INSTALL_DIR/phonecode" ] || [ -L "$INSTALL_DIR/phonecode" ]; then
    printf '#!/bin/sh\necho "phonecode is now called wandr: run wandr from now on. (You can delete %s.)" >&2\nexec "%s" "$@"\n' \
      "$INSTALL_DIR/phonecode" "$INSTALL_DIR/wandr" >"$INSTALL_DIR/.phonecode.new"
    chmod 755 "$INSTALL_DIR/.phonecode.new"
    mv -f "$INSTALL_DIR/.phonecode.new" "$INSTALL_DIR/phonecode"
    say "phonecode is now called wandr: run wandr from now on."
  fi
}

# On a Mac with the app, the wandr command is the app's own wandr (a link to
# it): one copy, so updating the app updates the command too.
link_cli() {
  helper="$app_dir/Wandr.app/Contents/Helpers/wandr"
  [ -x "$helper" ] || die "$helper is missing"
  mkdir -p "$INSTALL_DIR"
  rm -f "$INSTALL_DIR/.wandr.new"
  ln -s "$helper" "$INSTALL_DIR/.wandr.new"
  mv -f "$INSTALL_DIR/.wandr.new" "$INSTALL_DIR/wandr"
  say "$INSTALL_DIR/wandr is the app's own wandr now: updating the app updates it too."
  linked=1
  phonecode_stand_in
}

# The app's folder, as install_app picks it.
pick_app_dir() {
  if [ -n "${WANDR_APP_DIR:-}" ]; then
    app_dir="$WANDR_APP_DIR"
  elif [ -w /Applications ]; then
    app_dir=/Applications
  else
    app_dir="$HOME/Applications"
  fi
}


install_cli() {
  # The app is here already: the command is its wandr, not a second copy.
  if [ "$os" = darwin ]; then
    for d in "${WANDR_APP_DIR:-}" /Applications "$HOME/Applications"; do
      if [ -n "$d" ] && [ -x "$d/Wandr.app/Contents/Helpers/wandr" ]; then
        app_dir="$d"
        link_cli
        return
      fi
    done
  fi
  if [ "$os" = linux ] && [ -e /etc/alpine-release ]; then
    die "Alpine/musl is not supported by the prebuilt binaries (they need glibc); build from source instead"
  fi
  command -v tar >/dev/null 2>&1 || die "need tar"
  target="$os-$arch"
  asset="wandr-$target.tar.gz"

  say "Downloading wandr for $target ($VERSION)..."
  download "$asset" SHA256SUMS

  tar -xzf "$tmp/$asset" -C "$tmp"
  mkdir -p "$INSTALL_DIR"
  # Write next to the target and rename, so a running wandr is not clobbered mid-write.
  cp "$tmp/wandr-$target/wandr" "$INSTALL_DIR/.wandr.new"
  chmod 755 "$INSTALL_DIR/.wandr.new"
  # Only one that runs here replaces the wandr that is there.
  installed="$("$INSTALL_DIR/.wandr.new" --version 2>/dev/null || true)"
  if [ -z "$installed" ]; then
    rm -f "$INSTALL_DIR/.wandr.new"
    die "the downloaded wandr does not run on this machine; nothing was changed"
  fi
  mv -f "$INSTALL_DIR/.wandr.new" "$INSTALL_DIR/wandr"
  say "Installed wandr $installed to $INSTALL_DIR/wandr"

  phonecode_stand_in
}

# ---------------------------------------------------------------- the Mac app

install_app() {
  pick_app_dir

  say "Downloading the wandr app ($VERSION)..."
  download "$APP_ASSET" "$APP_ASSET.sha256"

  ditto -x -k "$tmp/$APP_ASSET" "$tmp/app"
  [ -d "$tmp/app/Wandr.app" ] || die "$APP_ASSET does not contain Wandr.app"
  codesign --verify --deep --strict "$tmp/app/Wandr.app" || die "the downloaded app is damaged"

  # The app updating itself: it quits once this has the new one (it watches for
  # WANDR_READY_FILE), so wait for it.
  if [ -n "${WANDR_READY_FILE:-}" ]; then : >"$WANDR_READY_FILE"; fi
  if [ -n "${WANDR_WAIT_PID:-}" ]; then
    n=0
    while kill -0 "$WANDR_WAIT_PID" 2>/dev/null && [ "$n" -lt 100 ]; do
      sleep 0.2
      n=$((n + 1))
    done
  fi
  mkdir -p "$app_dir"
  # The app that is there steps aside, and comes back if the new one cannot be put in its place.
  old="$app_dir/.Wandr.app.old"
  rm -rf "$old"
  if [ -d "$app_dir/Wandr.app" ]; then
    if [ -z "${WANDR_WAIT_PID:-}" ] && pgrep -x Wandr >/dev/null 2>&1; then
      die "Wandr is running: quit it and run this again (or update from the app: Wandr > Check for Updates)"
    fi
    mv "$app_dir/Wandr.app" "$old"
  fi
  if ! mv "$tmp/app/Wandr.app" "$app_dir/Wandr.app"; then
    rm -rf "$app_dir/Wandr.app"
    if [ -d "$old" ]; then mv "$old" "$app_dir/Wandr.app"; fi
    die "could not install $app_dir/Wandr.app; nothing was changed"
  fi
  rm -rf "$old"
  say "Installed $app_dir/Wandr.app"

  # The app was called PhoneCode before 0.6.0. Updating from it, it has quit by now.
  if [ -d "$app_dir/PhoneCode.app" ]; then
    if [ -z "${WANDR_WAIT_PID:-}" ] && pgrep -x PhoneCode >/dev/null 2>&1; then
      say "PhoneCode is wandr's old name: quit it and delete $app_dir/PhoneCode.app."
    else
      rm -rf "$app_dir/PhoneCode.app"
      say "Removed $app_dir/PhoneCode.app (wandr's old name)."
    fi
  fi

  # The command too, when asked for or already here: the app's own wandr.
  if [ "$want" = both ] || [ -e "$INSTALL_DIR/wandr" ] || [ -L "$INSTALL_DIR/wandr" ] || [ -e "$INSTALL_DIR/phonecode" ]; then
    link_cli
  fi
  if [ "${WANDR_OPEN_APP:-}" = 1 ]; then open "$app_dir/Wandr.app"; fi
}

# ---------------------------------------------------------------- go

case "$want" in
  cli) install_cli ;;
  app) install_app ;;
  both) install_app ;;
esac

[ "${WANDR_QUIET:-}" = 1 ] && exit 0

if [ "$want" != app ]; then
  case ":${PATH}:" in
    *":$INSTALL_DIR:"*) ;;
    *)
      say ""
      say "$INSTALL_DIR is not on your PATH. Add it, for example:"
      say "  echo 'export PATH=\"$INSTALL_DIR:\$PATH\"' >> ~/.profile"
      ;;
  esac
fi
say ""
say "Next steps:"
if [ "$want" = app ] || [ "$want" = both ]; then
  say "  1. Open Wandr from Launchpad or Spotlight (or: open \"$app_dir/Wandr.app\")."
  say "  2. To use your phone as well, click the QR-code button in the app and scan it."
  say "     For a private https URL the phone can reach from anywhere, install Tailscale"
  say "     on both and enable HTTPS certificates (https://tailscale.com/kb/1153/enabling-https)."
  say ""
  say "Update later from the app (Wandr > Check for Updates)$([ "$want" = both ] && printf '; the wandr command is the app'"'"'s own, so it updates with it')."
else
  say "  1. For a private https URL, install Tailscale and enable HTTPS certificates"
  say "     (https://tailscale.com/kb/1153/enabling-https). Without it wandr"
  say "     only listens on this computer and tells you your options."
  say "  2. Run: wandr"
  say "  3. Scan the QR code with your phone's camera."
  say ""
  if [ -n "${linked:-}" ]; then
    say "wandr is the Mac app's own, so it updates with the app (Wandr > Check for Updates)."
  else
    say "Update later with: wandr update"
  fi
fi
