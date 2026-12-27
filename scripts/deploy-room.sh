#!/usr/bin/env bash
# deploy-room.sh - deploy the bridge room service (room/) to your own Cloudflare account.
#
#   scripts/deploy-room.sh [--name <worker name>] [--url <address>] [--reset-secrets]
#
# It runs `wrangler deploy` in room/, then sets two secrets on the Worker:
#   ROOM_ADMIN_TOKEN  needed to create a room (`telegram-relay room create`)
#   ROOM_ID_SECRET    signs room ids, so nobody can make the service start rooms by guessing ids
# Both are generated here and sent to Cloudflare on stdin, never on a command line. The admin token
# is also saved, mode 600, in ~/.config/telegram-relay/room-service.json, with the service's
# address, so `room create` finds them. Neither secret is printed, and neither goes in the repo.
#
# Run it again to redeploy new code: the secrets already set are kept. --reset-secrets makes new
# ones, which makes every existing room's id invalid, so rooms must be created again.
#
# Needs wrangler (https://developers.cloudflare.com/workers/wrangler/), signed in with
# `wrangler login`. WRANGLER="npx wrangler" or another command overrides how it is run.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG_DIR="${TG_ROOM_CONFIG_DIR:-$HOME/.config/telegram-relay}"
SERVICE_FILE="$CONFIG_DIR/room-service.json"

die() {
  echo "deploy-room: $*" >&2
  exit 1
}

name=""
url=""
reset=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --name) [ "$#" -ge 2 ] || die "--name needs a value"; name="$2"; shift 2 ;;
    --url) [ "$#" -ge 2 ] || die "--url needs a value"; url="$2"; shift 2 ;;
    --reset-secrets) reset=1; shift ;;
    -h | --help) sed -n '2,19p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
[ -z "$name" ] || [[ "$name" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || die "a worker name is lower-case letters, digits and -"
[ -z "$url" ] || [[ "$url" =~ ^https://[^/[:space:]]+$ ]] || die "--url must look like https://name.account.workers.dev"

if [ -n "${WRANGLER:-}" ]; then
  # shellcheck disable=SC2206
  wr=($WRANGLER)
elif command -v wrangler >/dev/null 2>&1; then
  wr=(wrangler)
elif command -v npx >/dev/null 2>&1; then
  wr=(npx --yes wrangler)
else
  die "wrangler is not installed. Install Node.js, then run: npm install -g wrangler"
fi
name_args=()
[ -z "$name" ] || name_args=(--name "$name")

random_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 33 | tr '+/' '-_' | tr -d '=\n'
  else
    head -c 33 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n'
  fi
}

cd "$ROOT/room"

echo "deploy-room: checking that wrangler is signed in to Cloudflare"
"${wr[@]}" whoami >/dev/null 2>&1 || die "wrangler is not signed in. Run: wrangler login"

echo "deploy-room: deploying the Worker (room/)"
log="$(mktemp)"
trap 'rm -f "$log"' EXIT
"${wr[@]}" deploy "${name_args[@]}" 2>&1 | tee "$log" || die "wrangler deploy failed (see above)"
if [ -z "$url" ]; then
  url="$(grep -Eo 'https://[A-Za-z0-9.-]+\.workers\.dev' "$log" | head -n 1 || true)"
fi
[ -n "$url" ] || die "could not read the Worker's address from wrangler's output. Run again with --url https://<your worker>.workers.dev"

mkdir -p "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR" 2>/dev/null || true

if [ "$reset" -eq 1 ] || [ ! -f "$SERVICE_FILE" ]; then
  [ "$reset" -eq 0 ] || echo "deploy-room: making new secrets; every existing room's id stops working"
  admin="$(random_secret)"
  idsecret="$(random_secret)"
  [ -n "$admin" ] && [ -n "$idsecret" ] || die "could not make random secrets"
  echo "deploy-room: setting the Worker's secrets"
  printf '%s' "$admin" | "${wr[@]}" secret put ROOM_ADMIN_TOKEN "${name_args[@]}" >/dev/null || die "could not set ROOM_ADMIN_TOKEN"
  printf '%s' "$idsecret" | "${wr[@]}" secret put ROOM_ID_SECRET "${name_args[@]}" >/dev/null || die "could not set ROOM_ID_SECRET"
  umask 077
  printf '{\n  "url": "%s",\n  "adminToken": "%s"\n}\n' "$url" "$admin" >"$SERVICE_FILE"
  chmod 600 "$SERVICE_FILE"
  unset admin idsecret
else
  echo "deploy-room: keeping the secrets already set"
  # Keep the saved admin token; only the address may have changed.
  token="$(sed -n 's/.*"adminToken": *"\([^"]*\)".*/\1/p' "$SERVICE_FILE")"
  [ -n "$token" ] || die "$SERVICE_FILE is damaged; run again with --reset-secrets"
  umask 077
  printf '{\n  "url": "%s",\n  "adminToken": "%s"\n}\n' "$url" "$token" >"$SERVICE_FILE"
  chmod 600 "$SERVICE_FILE"
  unset token
fi

echo
echo "deploy-room: done. The service is at $url"
echo "deploy-room: its admin token is saved in $SERVICE_FILE (mode 600); it is not shown"
echo "next: telegram-relay room create <name> --group <your Telegram group's id>"
