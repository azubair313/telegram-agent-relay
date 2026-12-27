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
# Run it again to redeploy new code: the secrets the Worker already has are kept. --reset-secrets
# makes new ones, which makes every existing room's id invalid, so rooms must be created again.
# room-service.json holds one Worker's token: to deploy a second Worker with --name, move it away first.
#
# Needs wrangler (https://developers.cloudflare.com/workers/wrangler/), signed in with
# `wrangler login`. WRANGLER="npx wrangler" or another command overrides how it is run.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG_DIR="$HOME/.config/telegram-relay"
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
    -h | --help) sed -n '2,18p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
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
worker="${name:-telegram-relay-room}" # the default is the name in room/wrangler.toml

random_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 33 | tr '+/' '-_' | tr -d '=\n'
  else
    head -c 33 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n'
  fi
}

# The value of one field of room-service.json, or nothing.
saved() {
  [ ! -f "$SERVICE_FILE" ] || sed -n "s/.*\"$1\": *\"\([^\"]*\)\".*/\1/p" "$SERVICE_FILE"
}
saved_worker="$(saved worker)"
[ -z "$saved_worker" ] || [ "$saved_worker" = "$worker" ] ||
  die "$SERVICE_FILE holds the admin token of the Worker $saved_worker. Move it to a safe place first, then run this again to deploy $worker"

cd "$ROOT/room"

echo "deploy-room: checking that wrangler is signed in to Cloudflare"
"${wr[@]}" whoami >/dev/null 2>&1 || die "wrangler is not signed in. Run: wrangler login"

echo "deploy-room: deploying the Worker (room/)"
log="$(mktemp)"
trap 'rm -f "$log"' EXIT
"${wr[@]}" deploy ${name_args[@]+"${name_args[@]}"} 2>&1 | tee "$log" || die "wrangler deploy failed (see above)"
if [ -z "$url" ]; then
  url="$(grep -Eo 'https://[A-Za-z0-9.-]+\.workers\.dev' "$log" | head -n 1 || true)"
fi
[ -n "$url" ] || die "could not read the Worker's address from wrangler's output. Run again with --url https://<your worker>.workers.dev"

set_secret() {
  printf '%s' "$2" | "${wr[@]}" secret put "$1" ${name_args[@]+"${name_args[@]}"} >/dev/null || die "could not set $1"
}
secrets="$("${wr[@]}" secret list ${name_args[@]+"${name_args[@]}"})" || die "could not read which secrets the Worker has"
has_secret() {
  [ "$reset" -eq 0 ] && [[ "$secrets" == *"\"$1\""* ]]
}

token="$(saved adminToken)"
if has_secret ROOM_ADMIN_TOKEN && { [ -z "$token" ] || [ -z "$saved_worker" ]; }; then
  die "the new code is deployed, but the Worker $worker already has an admin token and $SERVICE_FILE does not hold it. Copy that file from the machine that first deployed the Worker, or run again with --reset-secrets to make new secrets (every existing room's id then stops working)"
fi
[ "$reset" -eq 0 ] || echo "deploy-room: making new secrets; every existing room's id stops working"
if has_secret ROOM_ID_SECRET; then
  echo "deploy-room: keeping the room id secret already set"
else
  idsecret="$(random_secret)"
  [ -n "$idsecret" ] || die "could not make a random secret"
  echo "deploy-room: setting the room id secret"
  set_secret ROOM_ID_SECRET "$idsecret"
  unset idsecret
fi
if has_secret ROOM_ADMIN_TOKEN; then
  echo "deploy-room: keeping the admin token already set"
else
  token="$(random_secret)"
  [ -n "$token" ] || die "could not make a random secret"
  echo "deploy-room: setting the admin token"
  set_secret ROOM_ADMIN_TOKEN "$token"
fi

mkdir -p "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR" 2>/dev/null || true
umask 077
printf '{\n  "url": "%s",\n  "worker": "%s",\n  "adminToken": "%s"\n}\n' "$url" "$worker" "$token" >"$SERVICE_FILE"
chmod 600 "$SERVICE_FILE"
unset token

echo
echo "deploy-room: done. The service is at $url"
echo "deploy-room: its admin token is saved in $SERVICE_FILE (mode 600); it is not shown"
echo "next: telegram-relay room create <name> --group <your Telegram group's id>"
