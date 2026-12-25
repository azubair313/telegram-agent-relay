#!/usr/bin/env bash
# build-release.sh - build the self-contained telegram-relay executables for a release.
#
#   scripts/build-release.sh <version> [target...]
#
# Targets: darwin-arm64, darwin-x64, linux-x64, linux-arm64 (default: all four). Linux covers WSL2.
# For each target it writes dist/telegram-relay-<target>.tar.gz, holding one executable named
# telegram-relay, then dist/SHA256SUMS for every archive in dist/. Each executable carries Bun,
# the relay, tg-reply, tgrelay and the setup files, so the machine it runs on needs neither Bun nor
# a clone.
# The x64 builds use Bun's baseline runtime, which also runs on CPUs without AVX2.
# On macOS, the darwin builds are signed ad hoc with codesign, which Apple silicon requires.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST="$ROOT/dist"
ALL_TARGETS=(darwin-arm64 darwin-x64 linux-x64 linux-arm64)

die() {
  echo "build-release: $*" >&2
  exit 1
}

[ "$#" -ge 1 ] || die "usage: scripts/build-release.sh <version> [target...]"
version="$1"
shift
[[ "$version" =~ ^v?[0-9][0-9A-Za-z.+-]*$ ]] || die "not a version: $version"
targets=("$@")
[ "${#targets[@]}" -gt 0 ] || targets=("${ALL_TARGETS[@]}")

bun_target() {
  case "$1" in
    darwin-arm64) echo bun-darwin-arm64 ;;
    darwin-x64) echo bun-darwin-x64-baseline ;;
    linux-x64) echo bun-linux-x64-baseline ;;
    linux-arm64) echo bun-linux-arm64 ;;
    *) die "unknown target: $1 (use ${ALL_TARGETS[*]})" ;;
  esac
}

sha256_lines() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

BUN="$(command -v bun || true)"
[ -n "$BUN" ] || BUN="$HOME/.bun/bin/bun"
[ -x "$BUN" ] || die "bun is not installed"

mkdir -p "$DIST"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

for t in "${targets[@]}"; do
  bt="$(bun_target "$t")"
  mkdir -p "$WORK/$t"
  out="$WORK/$t/telegram-relay"
  echo "build: $t ($bt)"
  "$BUN" build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
    --target="$bt" --define "RELAY_VERSION=\"$version\"" \
    "$ROOT/src/cli.ts" --outfile "$out"
  if [[ "$t" == darwin-* ]]; then
    if [ "$(uname -s)" = Darwin ]; then
      codesign --force --sign - "$out"
    else
      echo "build: warning: $t is not signed, so Apple silicon may refuse it; build it on macOS for a release" >&2
    fi
  fi
  tar -czf "$DIST/telegram-relay-$t.tar.gz" -C "$WORK/$t" telegram-relay
done

( cd "$DIST" && sha256_lines telegram-relay-*.tar.gz > SHA256SUMS )
echo "build: wrote $DIST"
cat "$DIST/SHA256SUMS"
