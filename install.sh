#!/usr/bin/env bash
# install.sh - install the Telegram relay for the current user. User space only: no sudo.
#
#   ./install.sh            install the systemd --user unit and the config template
#   ./install.sh --now      also start the service now
#
# Linux with systemd --user: the unit goes to ~/.config/systemd/user/.
# macOS: no systemd. The script prints how to run the relay instead.
# Bun is required. If it is missing, the script says how to install it and stops.
# The script never writes the bot token, and it never overwrites an existing relay.env.
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="${HOME}/.config/telegram-relay"
UNIT_DIR="${HOME}/.config/systemd/user"
UNIT="telegram-relay.service"
START_NOW=0

die() {
  echo "install: $*" >&2
  exit 1
}

case "${1:-}" in
  "") ;;
  --now) START_NOW=1 ;;
  -h|--help) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) die "unknown argument: $1" ;;
esac

BUN="$(command -v bun || true)"
[ -n "$BUN" ] || BUN="${HOME}/.bun/bin/bun"
if [ ! -x "$BUN" ]; then
  cat >&2 <<MSG
install: bun is not installed.
  Install it in user space, then run this script again:
    curl -fsSL https://bun.sh/install | bash
  Then open a new shell, or run: export PATH="\$HOME/.bun/bin:\$PATH"
MSG
  exit 1
fi
echo "bun: $BUN ($("$BUN" --version))"

mkdir -p "$CONFIG_DIR"
if [ ! -e "$CONFIG_DIR/relay.env" ]; then
  cp "$PROJECT_DIR/relay.env.example" "$CONFIG_DIR/relay.env"
  echo "config: wrote $CONFIG_DIR/relay.env from the template; edit it before starting"
else
  echo "config: $CONFIG_DIR/relay.env already exists; left as it is"
fi

if [ "$(uname -s)" != "Linux" ] || ! command -v systemctl >/dev/null 2>&1; then
  cat <<MSG
macOS note: this machine has no systemd --user, so the service is not installed.
  Run the relay in a terminal or tmux window instead:
    set -a; . "$CONFIG_DIR/relay.env"; set +a
    cd "$PROJECT_DIR" && "$BUN" run src/main.ts
  Or write a launchd agent that runs the same command. This path was not tested on macOS.
MSG
  exit 0
fi

mkdir -p "$UNIT_DIR"
# Render the template with this checkout's path and this machine's bun.
PROJECT_ESC="$(printf '%s' "$PROJECT_DIR" | sed 's/[&|\\]/\\&/g')"
BUN_ESC="$(printf '%s' "$BUN" | sed 's/[&|\\]/\\&/g')"
sed -e "s|@PROJECT_DIR@|$PROJECT_ESC|" -e "s|@BUN@|$BUN_ESC|" \
  "$PROJECT_DIR/systemd/telegram-relay.service.in" > "$UNIT_DIR/$UNIT"
chmod 0644 "$UNIT_DIR/$UNIT"
systemctl --user daemon-reload
echo "service: installed $UNIT_DIR/$UNIT"

if [ "$START_NOW" -eq 1 ]; then
  systemctl --user enable --now "$UNIT"
  echo "service: enabled and started. Check it with: systemctl --user status $UNIT"
else
  echo "service: not started. After editing relay.env, run:"
  echo "  systemctl --user enable --now $UNIT"
fi
