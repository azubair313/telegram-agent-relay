#!/bin/sh
# install.sh - install the Telegram relay for the current user. User space only: no sudo, except
# that the guided setup offers to install a missing tmux (see scripts/setup.sh).
#
# Without a clone or Bun, in one line:
#   curl -fsSL https://raw.githubusercontent.com/azubair313/telegram-agent-relay/main/install.sh | sh
# It downloads the telegram-relay executable for this OS and CPU from the latest GitHub release,
# checks its SHA-256 checksum, puts it in ~/.local/bin, and starts the guided setup.
#   ... | sh -s -- --version v0.2.0    install that release instead of the latest
#   ... | sh -s -- --no-setup          install the executable only; run: telegram-relay setup
# Builds: macOS (arm64, x64) and Linux (x64, arm64, glibc). Windows: run it inside WSL2.
#
# From a clone (contributors), it installs from source with Bun instead:
#   ./install.sh              install the service and the config template; do not start it
#   ./install.sh --now        install the service and start it now
#   ./install.sh --setup      guided setup: tmux, bot token, agent (launcher or pane), pairing,
#                             start, test message
# See scripts/setup.sh. Without --setup it never writes the bot token.
set -eu

# --- From a clone: the source install ---------------------------------------

# When run as a file inside a clone, hand over to the source install. When piped into sh, $0 is
# the shell's name, not a file, so this is skipped.
if [ -f "$0" ]; then
  here="$(cd "$(dirname "$0")" && pwd)"
  if [ -f "$here/scripts/setup.sh" ] && [ -f "$here/src/main.ts" ]; then
    exec bash "$here/scripts/setup.sh" "$@"
  fi
fi

# --- From a release: download the executable ----------------------------------

REPO="azubair313/telegram-agent-relay"
# Tests point this at a local copy of the release layout.
RELEASES="${TG_RELAY_RELEASES_URL:-https://github.com/$REPO/releases}"
VERSION=latest
BIN_DIR="${HOME}/.local/bin"
SETUP=1

die() {
  echo "install: $*" >&2
  exit 1
}

usage() {
  cat <<'MSG'
usage: install.sh [--version vX.Y.Z] [--no-setup]
  Downloads telegram-relay for this OS and CPU from the latest GitHub release (or the given one),
  checks its SHA-256 checksum, puts it in ~/.local/bin, and starts the guided setup.
  --no-setup installs the executable only; run "telegram-relay setup" later.
MSG
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      [ "$#" -ge 2 ] || die "--version needs a release tag, such as v0.2.0"
      VERSION="$2"
      shift 2
      ;;
    --version=*) VERSION="${1#--version=}"; shift ;;
    --no-setup) SETUP=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (this is not a clone, so only --version and --no-setup apply)" ;;
  esac
done

case "$VERSION" in
  latest) ;;
  v[0-9]*)
    case "$VERSION" in
      *[!A-Za-z0-9.+-]*) die "not a release tag: $VERSION" ;;
    esac
    ;;
  *) die "not a release tag: $VERSION (give one such as v0.2.0, or latest)" ;;
esac

# The release asset name for this machine: darwin-arm64, darwin-x64, linux-x64 or linux-arm64.
detect_target() {
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    MINGW*|MSYS*|CYGWIN*|Windows*)
      cat >&2 <<'MSG'
install: native Windows is not supported.
  The relay needs tmux and a Unix service manager. Use WSL2 instead:
    1. In PowerShell as administrator: wsl --install   (then restart)
    2. Open the Ubuntu app.
    3. Turn on systemd in WSL: add these lines to /etc/wsl.conf, then run wsl --shutdown
         [boot]
         systemd=true
    4. Run this installer again inside WSL.
  Run your agent inside WSL too, for example with tgrelay claude.
MSG
      exit 1
      ;;
    *) die "no build for $os. Builds exist for macOS and Linux; or install from source (see the README)." ;;
  esac
  case "$arch" in
    x86_64|amd64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) die "no build for the $arch CPU on $os. Builds exist for x64 and arm64; or install from source (see the README)." ;;
  esac
  # A shell under Rosetta reports x86_64 on Apple silicon; the native build is the right one.
  if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
    arch=arm64
  fi
  # The Linux builds need glibc. Alpine and other musl systems cannot run them.
  if [ "$os" = linux ] && ldd --version 2>&1 | grep -qi musl; then
    die "this Linux uses musl libc, and the builds need glibc. Install from source instead (see the README)."
  fi
  echo "$os-$arch"
}

asset_url() {
  if [ "$VERSION" = latest ]; then
    echo "$RELEASES/latest/download/$1"
  else
    echo "$RELEASES/download/$VERSION/$1"
  fi
}

# fetch URL FILE
fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --proto-redir =https --retry 2 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1"
  else
    die "neither curl nor wget is installed"
  fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{ print $1 }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  else
    die "neither sha256sum nor shasum is installed, so the download cannot be checked"
  fi
}

TARGET="$(detect_target)"
ASSET="telegram-relay-$TARGET.tar.gz"
echo "install: telegram-relay for $TARGET, release $VERSION"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/telegram-relay-install.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
trap 'exit 130' INT TERM

fetch "$(asset_url SHA256SUMS)" "$TMP/SHA256SUMS" || die "could not download SHA256SUMS for release $VERSION"
fetch "$(asset_url "$ASSET")" "$TMP/$ASSET" || die "could not download $ASSET for release $VERSION"

# Refuse anything that does not match the published checksum.
want="$(awk -v f="$ASSET" '$2 == f || $2 == "*" f { print $1; exit }' "$TMP/SHA256SUMS" | tr 'A-F' 'a-f')"
[ -n "$want" ] || die "SHA256SUMS has no checksum for $ASSET; refusing to install"
got="$(sha256_of "$TMP/$ASSET")"
[ "$got" = "$want" ] || die "checksum mismatch for $ASSET (expected $want, got $got); refusing to install"
echo "install: checksum ok"

mkdir "$TMP/x"
tar -xzf "$TMP/$ASSET" -C "$TMP/x" || die "could not unpack $ASSET"
[ -f "$TMP/x/telegram-relay" ] || die "$ASSET does not contain telegram-relay"

# Copy next to the old one, then rename over it, so a running relay keeps its file until restart.
mkdir -p "$BIN_DIR"
cp "$TMP/x/telegram-relay" "$BIN_DIR/.telegram-relay.new.$$"
chmod 755 "$BIN_DIR/.telegram-relay.new.$$"
mv -f "$BIN_DIR/.telegram-relay.new.$$" "$BIN_DIR/telegram-relay"
RELAY="$BIN_DIR/telegram-relay"
echo "install: installed $RELAY ($("$RELAY" version 2>/dev/null || echo "version unknown"))"

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    echo "install: $BIN_DIR is not on your PATH. Add this line to your shell profile (~/.bashrc or"
    echo "  ~/.zshrc), then open a new shell:"
    echo "    export PATH=\"\$HOME/.local/bin:\$PATH\""
    ;;
esac

rm -rf "$TMP"
trap - EXIT

# The guided setup reads the keyboard. Piped into sh, stdin is this script, so use the terminal.
if [ "$SETUP" = 0 ]; then
  echo "install: next, run the guided setup in your terminal: $RELAY setup"
elif [ -t 0 ]; then
  exec "$RELAY" setup
elif (exec </dev/tty) 2>/dev/null; then
  exec "$RELAY" setup </dev/tty
else
  echo "install: no terminal to ask questions in. Run the guided setup in your terminal: $RELAY setup"
fi
