#!/usr/bin/env bash
# setup.sh - install the Telegram relay for the current user. User space only: no sudo,
# except that --setup offers to install a missing tmux with the system package manager.
#
#   (no option)   install the service and the config template; do not start it
#                 (macOS: only the config template; --now installs the service)
#   --now         install the service and start it now
#   --setup       guided setup: tmux, bot token, agent (launcher or pane), pairing, start, test
#                 message, and optionally joining a bridge room
#
# Two ways to run it, with the same steps:
#   - from a clone: ./install.sh [--now|--setup], which runs this script with Bun and src/.
#   - from the binary: telegram-relay install [--now] or telegram-relay setup. The binary unpacks
#     this script and its files to ~/.local/share/telegram-relay/app and sets TG_RELAY_BIN to its
#     own path, so no clone and no Bun are needed.
#
# Linux with systemd --user: the unit goes to ~/.config/systemd/user/.
# macOS: a launchd agent goes to ~/Library/LaunchAgents/.
# Windows: run it inside WSL2. Native Windows (Git Bash, MSYS, Cygwin) is not supported.
# From a clone, Bun is required. If it is missing, the script says how to install it and stops.
# tmux is required too. --setup offers to install it (Homebrew on macOS, the system package
# manager on Linux) and asks first; it never installs anything without a yes.
# Without --setup the script never writes the bot token. It never overwrites an existing
# relay.env value without asking.
set -euo pipefail

# The clone, or the folder the binary unpacked its files to. Both have this script in scripts/.
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The telegram-relay binary, when it runs this script. Empty for a clone, which runs Bun.
RELAY_BIN="${TG_RELAY_BIN:-}"
if [ -n "$RELAY_BIN" ]; then
  SETUP_CMD="telegram-relay setup"
  NOW_CMD="telegram-relay install --now"
else
  SETUP_CMD="./install.sh --setup"
  NOW_CMD="./install.sh --now"
fi
CONFIG_DIR="${HOME}/.config/telegram-relay"
RELAY_ENV="$CONFIG_DIR/relay.env"
UNIT_DIR="${HOME}/.config/systemd/user"
UNIT="telegram-relay.service"
LAUNCHD_LABEL="dev.telegram-relay"
PLIST_DIR="${HOME}/Library/LaunchAgents"
PLIST="$PLIST_DIR/$LAUNCHD_LABEL.plist"
LOG_FILE_MAC="${HOME}/Library/Logs/telegram-relay.log"
CHANNEL_DIR="${HOME}/.claude/channels/telegram"
BIN_DIR="${HOME}/.local/bin"
MODE=install

die() {
  echo "install: $*" >&2
  exit 1
}

case "${1:-}" in
  "") ;;
  --now) MODE=now ;;
  --setup) MODE=setup ;;
  -h|--help) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) die "unknown argument: $1" ;;
esac
[ "$#" -le 1 ] || die "give one option at most"

# --- Platform ----------------------------------------------------------------

OS="$(uname -s)"
case "$OS" in
  MINGW*|MSYS*|CYGWIN*|Windows*)
    cat >&2 <<'MSG'
install: native Windows is not supported.
  The relay needs tmux and a Unix service manager. Use WSL2 instead:
    1. In PowerShell as administrator: wsl --install   (then restart)
    2. Open the Ubuntu app.
    3. Turn on systemd in WSL: add these lines to /etc/wsl.conf, then run wsl --shutdown
         [boot]
         systemd=true
    4. Inside WSL, run the one-line installer from the README, or clone this repository
       there and run ./install.sh --setup.
  Run your agent inside WSL too, for example with tgrelay claude.
MSG
    exit 1
    ;;
esac

is_wsl() {
  [ -n "${WSL_DISTRO_NAME:-}" ] || grep -qi microsoft /proc/version 2>/dev/null
}

# systemd, launchd, or none.
SERVICE_KIND=none
if [ "$OS" = "Darwin" ]; then
  SERVICE_KIND=launchd
elif [ "$OS" = "Linux" ] && command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  SERVICE_KIND=systemd
elif [ "$OS" = "Linux" ] && command -v systemctl >/dev/null 2>&1 && ! is_wsl; then
  # Keep the earlier behaviour on Linux: systemctl present means systemd --user is used.
  SERVICE_KIND=systemd
fi

if is_wsl && [ "$SERVICE_KIND" = none ]; then
  cat <<'MSG'
WSL note: systemd is not running in this WSL distribution, so the service cannot be installed.
  Turn it on: add these lines to /etc/wsl.conf (it needs sudo), then run wsl --shutdown from
  Windows and open WSL again:
    [boot]
    systemd=true
MSG
fi

# --- Bun, or the binary -------------------------------------------------------

# How the service starts the relay: PROGRAM with RUN_ARGS, in PROJECT_DIR.
find_program() {
  if [ -n "$RELAY_BIN" ]; then
    PROGRAM="$RELAY_BIN"
    RUN_ARGS="run"
    echo "relay: $RELAY_BIN"
    return 0
  fi
  find_bun
  PROGRAM="$BUN"
  RUN_ARGS="run src/main.ts"
}

# The guided setup's helpers: src/setup.ts from a clone, the binary's helper command otherwise.
relay_helper() {
  if [ -n "$RELAY_BIN" ]; then
    "$RELAY_BIN" helper "$@"
  else
    ( cd "$PROJECT_DIR" && "$BUN" run --no-env-file src/setup.ts "$@" )
  fi
}

# tg-reply: the clone's bin/tg-reply, or the binary itself.
relay_reply() {
  if [ -n "$RELAY_BIN" ]; then
    "$RELAY_BIN" reply "$@"
  else
    "$PROJECT_DIR/bin/tg-reply" "$@"
  fi
}

# telegram-relay room: the binary's command, or src/cli.ts from a clone.
relay_room() {
  if [ -n "$RELAY_BIN" ]; then
    "$RELAY_BIN" room "$@"
  else
    ( cd "$PROJECT_DIR" && "$BUN" run --no-env-file src/cli.ts room "$@" )
  fi
}

find_bun() {
  BUN="$(command -v bun || true)"
  [ -n "$BUN" ] || BUN="${HOME}/.bun/bin/bun"
  if [ ! -x "$BUN" ]; then
    cat >&2 <<MSG
install: bun is not installed.
  Install it in user space, then run this script again:
    curl -fsSL https://bun.sh/install | bash
  Then open a new shell, or run: export PATH="\$HOME/.bun/bin:\$PATH"
  Or skip Bun and the clone: install the prebuilt binary with the one-line installer in the README.
MSG
    exit 1
  fi
  echo "bun: $BUN ($("$BUN" --version))"
}

# --- Service: systemd --user -------------------------------------------------

sed_escape() {
  printf '%s' "$1" | sed 's/[&|\\]/\\&/g'
}

install_systemd_unit() {
  mkdir -p "$UNIT_DIR"
  # Render the template with this checkout's path and this machine's bun, or with the binary.
  sed -e "s|@PROJECT_DIR@|$(sed_escape "$PROJECT_DIR")|" -e "s|@PROGRAM@|$(sed_escape "$PROGRAM")|" \
      -e "s|@RUN_ARGS@|$RUN_ARGS|" \
    "$PROJECT_DIR/systemd/telegram-relay.service.in" > "$UNIT_DIR/$UNIT"
  chmod 0644 "$UNIT_DIR/$UNIT"
  systemctl --user daemon-reload
  echo "service: installed $UNIT_DIR/$UNIT"
}

# --- Service: launchd (macOS) ------------------------------------------------

xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

install_launchd_agent() {
  mkdir -p "$PLIST_DIR" "$(dirname "$LOG_FILE_MAC")"
  sed -e "s|@PROJECT_DIR@|$(sed_escape "$(xml_escape "$PROJECT_DIR")")|" \
      -e "s|@PROGRAM@|$(sed_escape "$(xml_escape "$PROGRAM")")|" \
      -e "s|@RUN_ARGS@|$RUN_ARGS|" \
      -e "s|@HOME@|$(sed_escape "$(xml_escape "$HOME")")|g" \
      -e "s|@LABEL@|$LAUNCHD_LABEL|" \
    "$PROJECT_DIR/launchd/telegram-relay.plist.in" > "$PLIST"
  chmod 0644 "$PLIST"
  echo "service: installed $PLIST"
}

launchd_domain() {
  echo "gui/$(id -u)"
}

# Unload the agent and wait until it is gone.
stop_launchd_agent() {
  # bootout fails when the agent is not loaded; that is fine.
  launchctl bootout "$(launchd_domain)/$LAUNCHD_LABEL" >/dev/null 2>&1 || true
  for _ in $(seq 1 40); do
    launchctl print "$(launchd_domain)/$LAUNCHD_LABEL" >/dev/null 2>&1 || return 0
    sleep 0.5
  done
  echo "service: launchd did not unload $LAUNCHD_LABEL in time" >&2
  return 1
}

start_launchd_agent() {
  stop_launchd_agent || return 1
  launchctl enable "$(launchd_domain)/$LAUNCHD_LABEL" >/dev/null 2>&1 || true
  launchctl bootstrap "$(launchd_domain)" "$PLIST"
}

# --- Service: common ---------------------------------------------------------

install_service() {
  case "$SERVICE_KIND" in
    systemd) install_systemd_unit ;;
    launchd) install_launchd_agent ;;
  esac
}

start_service() {
  case "$SERVICE_KIND" in
    systemd)
      systemctl --user enable "$UNIT" >/dev/null 2>&1 || systemctl --user enable "$UNIT" || return 1
      systemctl --user restart "$UNIT"
      ;;
    launchd) start_launchd_agent ;;
  esac
}

stop_service() {
  case "$SERVICE_KIND" in
    systemd) systemctl --user stop "$UNIT" ;;
    launchd) stop_launchd_agent ;;
  esac
}

service_running() {
  local info
  case "$SERVICE_KIND" in
    systemd) systemctl --user is-active --quiet "$UNIT" 2>/dev/null ;;
    launchd)
      info="$(launchctl print "$(launchd_domain)/$LAUNCHD_LABEL" 2>/dev/null)" || return 1
      [[ "$info" == *"state = running"* ]]
      ;;
    *) return 1 ;;
  esac
}

# True unless the service is fully stopped: also while it waits to be restarted after an exit.
service_active() {
  local state
  case "$SERVICE_KIND" in
    systemd)
      state="$(systemctl --user is-active "$UNIT" 2>/dev/null)" || true
      case "$state" in active|activating|reloading|deactivating) return 0 ;; *) return 1 ;; esac
      ;;
    launchd) launchctl print "$(launchd_domain)/$LAUNCHD_LABEL" >/dev/null 2>&1 ;;
    *) return 1 ;;
  esac
}

print_run_yourself() {
  local run_cmd="cd \"$PROJECT_DIR\" && \"$PROGRAM\" $RUN_ARGS"
  [ -z "$RELAY_BIN" ] || run_cmd="\"$RELAY_BIN\" run"
  cat <<MSG
No service manager found (no systemd --user, not macOS), so the service is not installed.
  Run the relay in a terminal or tmux window instead:
    set -a; . "$RELAY_ENV"; set +a
    $run_cmd
MSG
}

print_logs_hint() {
  case "$SERVICE_KIND" in
    systemd) echo "  logs: journalctl --user -u $UNIT -n 50" ;;
    launchd) echo "  logs: $LOG_FILE_MAC" ;;
  esac
}

write_config_template() {
  mkdir -p "$CONFIG_DIR"
  if [ ! -e "$RELAY_ENV" ]; then
    cp "$PROJECT_DIR/relay.env.example" "$RELAY_ENV"
    echo "config: wrote $RELAY_ENV from the template; edit it before starting"
  else
    echo "config: $RELAY_ENV already exists; left as it is"
  fi
}

# --- tmux ----------------------------------------------------------------------

# The command that installs tmux here, or nothing when no known package manager is found.
tmux_install_cmd() {
  local sudo=""
  if [ "$OS" = Darwin ]; then
    if command -v brew >/dev/null 2>&1; then echo "brew install tmux"; fi
    return 0
  fi
  if [ "$(id -u)" -ne 0 ]; then
    command -v sudo >/dev/null 2>&1 || return 0
    sudo="sudo "
  fi
  if command -v apt-get >/dev/null 2>&1; then echo "${sudo}apt-get update && ${sudo}apt-get install -y tmux"
  elif command -v dnf >/dev/null 2>&1; then echo "${sudo}dnf install -y tmux"
  elif command -v yum >/dev/null 2>&1; then echo "${sudo}yum install -y tmux"
  elif command -v pacman >/dev/null 2>&1; then echo "${sudo}pacman -S --needed --noconfirm tmux"
  elif command -v zypper >/dev/null 2>&1; then echo "${sudo}zypper --non-interactive install tmux"
  elif command -v apk >/dev/null 2>&1; then echo "${sudo}apk add tmux"
  fi
}

print_tmux_manual() {
  if [ "$OS" = Darwin ]; then
    echo "  Install Homebrew from https://brew.sh, then run: brew install tmux"
  else
    echo "  Install the tmux package with your system's package manager, as root or with sudo."
  fi
}

find_program

# --- Plain install -----------------------------------------------------------

if [ "$MODE" != setup ]; then
  write_config_template
  if ! command -v tmux >/dev/null 2>&1; then
    echo "tmux: not installed, and the relay needs it. $SETUP_CMD offers to install it."
    cmd="$(tmux_install_cmd)"
    if [ -n "$cmd" ]; then echo "  Or install it yourself: $cmd"; else print_tmux_manual; fi
  fi
  if [ "$SERVICE_KIND" = none ]; then
    print_run_yourself
    exit 0
  fi
  if [ "$MODE" = now ]; then
    install_service
    start_service
    case "$SERVICE_KIND" in
      systemd) echo "service: enabled and started. Check it with: systemctl --user status $UNIT" ;;
      launchd) echo "service: loaded and started. Logs: $LOG_FILE_MAC" ;;
    esac
  elif [ "$SERVICE_KIND" = launchd ]; then
    echo "service: nothing installed or started, because macOS would start an installed agent at login. After editing relay.env, run:"
    echo "  $NOW_CMD"
  else
    install_service
    echo "service: not started. After editing relay.env, run:"
    echo "  systemctl --user enable --now $UNIT"
  fi
  exit 0
fi

# --- Guided setup (--setup) --------------------------------------------------

# Read one answer from stdin. Fails when input has ended, so a closed stdin never loops.
ask() {
  local prompt="$1" reply
  printf '%s' "$prompt" >&2
  IFS= read -r reply || die "input ended; run $SETUP_CMD in a terminal"
  printf '%s' "$reply"
}

# yes_no "question" default(y|n): true on yes.
yes_no() {
  local q="$1" def="$2" hint reply
  if [ "$def" = y ]; then hint="[Y/n]"; else hint="[y/N]"; fi
  reply="$(ask "$q $hint ")" || exit 1
  [ -n "$reply" ] || reply="$def"
  case "$reply" in y|Y|yes|YES|Yes) return 0 ;; *) return 1 ;; esac
}

# The value relay.env gives KEY, read in a clean environment so this shell's variables do not leak in.
relay_env_get() {
  [ -f "$RELAY_ENV" ] || return 0
  env -i HOME="$HOME" PATH="/usr/bin:/bin" bash -c 'set -a; . "$1" >/dev/null 2>&1; printf "%s" "${!2:-}"' _ "$RELAY_ENV" "$1"
}

# True when relay.env sets KEY to an empty value. The relay does not read the old key then.
relay_env_blank() {
  [ -f "$RELAY_ENV" ] || return 1
  env -i HOME="$HOME" PATH="/usr/bin:/bin" bash -c 'set -a; . "$1" >/dev/null 2>&1; [ -z "${!2-unset}" ]' _ "$RELAY_ENV" "$1"
}

# Run a command with relay.env loaded, as the service would see it.
with_relay_env() {
  ( set -a; [ ! -f "$RELAY_ENV" ] || . "$RELAY_ENV"; set +a; "$@" )
}

# Set KEY=VALUE in relay.env: replace the last KEY= line, which is the one in effect, or append one. Keeps the file's mode.
relay_env_set() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp "$CONFIG_DIR/.relay.env.XXXXXX")"
  if grep -q "^[[:blank:]]*${key}=" "$RELAY_ENV"; then
    awk -v k="$key" -v v="$value" '
      NR == FNR { if ($0 ~ "^[ \t]*" k "=") last = FNR; next }
      FNR == last { print k "=" v; next }
      { print }' "$RELAY_ENV" "$RELAY_ENV" > "$tmp"
  else
    cat "$RELAY_ENV" > "$tmp"
    [ ! -s "$tmp" ] || [ -z "$(tail -c1 "$tmp")" ] || printf '\n' >> "$tmp"
    printf '%s=%s\n' "$key" "$value" >> "$tmp"
  fi
  cat "$tmp" > "$RELAY_ENV"
  rm -f "$tmp"
}

echo
echo "Guided setup for the Telegram relay. Press Ctrl-C at any time to stop."
echo "Before you start: create a bot with @BotFather in Telegram (/newbot) and have its token ready."
echo

# 1. Refuse while the Claude Code Telegram plugin's poller runs: it would read the same messages.
PLUGIN_PID_FILE="$(relay_env_get TG_PLUGIN_PID_FILE)"
PLUGIN_PID_FILE="${PLUGIN_PID_FILE:-$CHANNEL_DIR/bot.pid}"
if [ -r "$PLUGIN_PID_FILE" ]; then
  plugin_pid="$(tr -dc '0-9' < "$PLUGIN_PID_FILE")"
  if [ -n "$plugin_pid" ] && kill -0 "$plugin_pid" 2>/dev/null; then
    die "the Claude Code Telegram plugin poller is running (pid $plugin_pid) and would read the same messages. Disable that plugin or stop it, then run the setup again."
  fi
fi

write_config_template

# 2. Bot token, read hidden, checked with Telegram, then saved with mode 600.
TOKEN_FILE="$(relay_env_get TG_ENV_FILE)"
TOKEN_FILE="${TOKEN_FILE:-$CHANNEL_DIR/.env}"
token_saved() {
  [ -f "$TOKEN_FILE" ] && grep -Eq '^[[:space:]]*TELEGRAM_BOT_TOKEN[[:space:]]*=[[:space:]]*[^[:space:]]' "$TOKEN_FILE"
}
# The bot id of the saved token: the digits before the colon. Empty when no token is saved.
saved_bot_id() {
  token_saved || return 0
  awk -F= '/^[ \t]*TELEGRAM_BOT_TOKEN[ \t]*=/ && !done { v = $2; gsub(/[ \t"\047]/, "", v); sub(/:.*/, "", v); print v; done = 1 }' "$TOKEN_FILE"
}

# Stop the relay and remove its saved offset, which belongs to the old bot.
forget_offset() {
  local state_dir pid
  state_dir="$(relay_env_get TG_STATE_DIR)"
  state_dir="${state_dir:-$HOME/.local/state/telegram-relay}"
  if service_active; then
    stop_service
    echo "service: stopped, because the bot changed; the setup starts it again"
  fi
  if [ -r "$state_dir/relay.pid" ]; then
    pid="$(tr -dc '0-9' < "$state_dir/relay.pid")"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      die "the relay is running (pid $pid) with the old bot. Stop it, then run the setup again."
    fi
  fi
  rm -f "$state_dir/offset.txt"
}

BOT_NAME=""
if token_saved && yes_no "A bot token is already saved in $TOKEN_FILE. Keep it?" y; then
  BOT_NAME="$(TG_ENV_FILE="$TOKEN_FILE" with_relay_env relay_helper check-token </dev/null)" \
    || die "Telegram did not accept the saved token. Run the setup again and enter a new one."
  echo "token: kept; it belongs to $BOT_NAME"
else
  tries=0
  while :; do
    tries=$((tries + 1))
    [ "$tries" -le 3 ] || die "no valid token after 3 tries"
    printf 'Bot token from BotFather (hidden as you type): ' >&2
    IFS= read -rs TOKEN || die "input ended; run $SETUP_CMD in a terminal"
    echo >&2
    if ! printf '%s' "$TOKEN" | grep -Eq '^[0-9]+:[A-Za-z0-9_-]{20,}$'; then
      echo "That does not look like a bot token (digits, a colon, then letters, digits, _ and -)." >&2
      continue
    fi
    if BOT_NAME="$(TG_SETUP_TOKEN="$TOKEN" with_relay_env relay_helper check-token </dev/null)"; then
      break
    fi
  done
  if [ "$(saved_bot_id)" != "${TOKEN%%:*}" ]; then
    forget_offset
  fi
  if [ ! -d "$(dirname "$TOKEN_FILE")" ]; then
    mkdir -p "$(dirname "$TOKEN_FILE")"
    chmod 700 "$(dirname "$TOKEN_FILE")"
  fi
  tmp="$(mktemp "$(dirname "$TOKEN_FILE")/.env.XXXXXX")"
  chmod 600 "$tmp"
  { [ ! -f "$TOKEN_FILE" ] || grep -Ev '^[[:space:]]*TELEGRAM_BOT_TOKEN[[:space:]]*=' "$TOKEN_FILE" || true
    printf 'TELEGRAM_BOT_TOKEN=%s\n' "$TOKEN"; } > "$tmp"
  mv "$tmp" "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE"
  unset TOKEN
  echo "token: saved to $TOKEN_FILE (mode 600); it belongs to $BOT_NAME"
fi

# 3. tmux, and how the relay reaches the agent: the launcher (tgrelay), or a tmux pane.
echo
if ! command -v tmux >/dev/null 2>&1; then
  echo "tmux is not installed. The relay types your Telegram messages into the agent through tmux, so it needs it."
  TMUX_CMD="$(tmux_install_cmd)"
  if [ -z "$TMUX_CMD" ]; then
    print_tmux_manual
  else
    case "$TMUX_CMD" in
      sudo\ *) echo "  It can be installed with: $TMUX_CMD (as administrator, through sudo, which may ask for your password)" ;;
      *) echo "  It can be installed with: $TMUX_CMD" ;;
    esac
    if yes_no "Install tmux now?" y; then
      if bash -c "$TMUX_CMD" </dev/null && hash -r && command -v tmux >/dev/null 2>&1; then
        echo "tmux: installed ($(tmux -V 2>/dev/null || echo tmux))"
      else
        echo "tmux: the install did not work. Install tmux yourself before you use the relay." >&2
      fi
    else
      echo "tmux: not installed. Install it before you use the relay."
    fi
  fi
fi

CURRENT_TARGET="$(relay_env_get TG_TARGET)"
[ -n "$CURRENT_TARGET" ] || CURRENT_TARGET="$(relay_env_get FM_SUPERVISOR_TARGET)"
BACKEND="$(relay_env_get TG_BACKEND)"
[ -n "$BACKEND" ] || BACKEND="$(relay_env_get FM_SUPERVISOR_BACKEND)"
BACKEND="${BACKEND:-tmux}"
if relay_env_blank TG_BACKEND; then
  relay_env_set TG_BACKEND "$BACKEND"
  echo "config: set TG_BACKEND=$BACKEND in $RELAY_ENV; it was empty"
fi
AGENT_COMMANDS="$(relay_helper agent-commands </dev/null)"
HERE_PANE=""
PANES=()
AGENT_PANES=()
if command -v tmux >/dev/null 2>&1; then
  if [ -n "${TMUX_PANE:-}" ]; then
    HERE_PANE="$(tmux display-message -p -t "$TMUX_PANE" '#{session_name}:#{window_index}.#{pane_index}' 2>/dev/null || true)"
  fi
  while IFS= read -r line; do
    [ -n "$line" ] && PANES+=("$line")
  done < <(tmux list-panes -a -F '#{session_name}:#{window_index}.#{pane_index}  #{pane_current_command}' 2>/dev/null || true)
fi
FIRSTMATE_ON=0
case "$(relay_env_get TG_FIRSTMATE)" in
  on|ON|On|1|true|TRUE|True) FIRSTMATE_ON=1 ;;
  "") [ -z "$(relay_env_get FM_SUPERVISOR_TARGET)" ] || FIRSTMATE_ON=1 ;;
esac
echo
echo "How should the relay reach your agent?"
echo "  L) The launcher: start your agent with tgrelay, for example: tgrelay claude"
echo "     (or tgrelay codex, tgrelay gemini, any command). You do not need to know tmux."
echo "     The relay follows that session, also after you restart the agent with tgrelay."
if [ "${#PANES[@]}" -gt 0 ]; then
  echo "  Or a tmux pane that already runs your agent:"
  i=0
  for line in "${PANES[@]}"; do
    i=$((i + 1))
    mark=""
    if [ "${line%%  *}" = "$HERE_PANE" ]; then
      mark="  (this pane - setup shell)"
    elif grep -qxF -- "${line#*  }" <<<"$AGENT_COMMANDS"; then
      AGENT_PANES+=("${line%%  *}")
    fi
    echo "  $i) $line$mark"
  done
else
  echo "  Or a tmux pane: none found now. If you use tmux, start your agent in it, or type the target."
fi
DEFAULT_TARGET="$CURRENT_TARGET"
if [ -z "$DEFAULT_TARGET" ] && [ "${#AGENT_PANES[@]}" -eq 1 ]; then
  DEFAULT_TARGET="${AGENT_PANES[0]}"
elif [ -z "$DEFAULT_TARGET" ] && [ "${#AGENT_PANES[@]}" -eq 0 ] && [ "$BACKEND" = tmux ] && [ "$FIRSTMATE_ON" -eq 0 ]; then
  DEFAULT_TARGET=launcher
fi

# Check a tmux target and set TARGET_PANE to its pane id. A target tmux cannot find, or the pane
# this setup runs in, needs an explicit yes.
target_ok() {
  TARGET_PANE=""
  if [ "$1" = launcher ]; then
    if [ "$BACKEND" != tmux ] || [ "$FIRSTMATE_ON" -eq 1 ]; then
      echo "The launcher needs TG_BACKEND=tmux and the firstmate extra off. Choose a pane or target instead." >&2
      return 1
    fi
    return 0
  fi
  [ "$BACKEND" = tmux ] || return 0
  if tmux capture-pane -p -t "$1" >/dev/null 2>&1; then
    TARGET_PANE="$(tmux display-message -p -t "$1" '#{pane_id}' 2>/dev/null || true)"
  fi
  if [ -z "$TARGET_PANE" ]; then
    echo "warning: tmux has no pane $1 now, so the relay cannot reach it." >&2
    yes_no "Use $1 anyway?" n
  elif [ "$TARGET_PANE" = "${TMUX_PANE:-}" ]; then
    echo "warning: $1 is the pane this setup runs in. Telegram messages would be typed into this shell and run as commands." >&2
    yes_no "Use $1 anyway?" n
  fi
}

while :; do
  if [ -n "$DEFAULT_TARGET" ]; then
    choice="$(ask "Agent: L for the launcher, a number from the list, or a tmux target such as work:0 [$DEFAULT_TARGET]: ")"
  else
    choice="$(ask "Agent: L for the launcher, a number from the list, or a tmux target such as work:0: ")"
  fi
  if [ -z "$choice" ]; then
    choice="$DEFAULT_TARGET"
  elif [[ "$choice" =~ ^([lL]|launcher)$ ]]; then
    choice=launcher
  elif [[ "$choice" =~ ^[0-9]+$ ]]; then
    n=0
    [ "${#choice}" -gt 4 ] || n=$((10#$choice))
    if [ "$n" -ge 1 ] && [ "$n" -le "${#PANES[@]}" ]; then
      line="${PANES[$((n - 1))]}"
      choice="${line%%  *}"
    elif [ "$BACKEND" = tmux ]; then
      if ! tmux has-session -t "=$choice" 2>/dev/null; then
        echo "$choice is not a number in the list, and there is no tmux session with that name." >&2
        continue
      fi
      choice="$choice:"
    fi
  fi
  if ! [[ "$choice" =~ ^[A-Za-z0-9_.:%@+-]+$ ]]; then
    echo "Give a tmux target made of letters, digits and _ . : % @ + - (rename a session with spaces)." >&2
    continue
  fi
  if [ -n "$CURRENT_TARGET" ] && [ "$choice" != "$CURRENT_TARGET" ] \
    && ! yes_no "relay.env already targets $CURRENT_TARGET. Change it to $choice?" n; then
    choice="$CURRENT_TARGET"
  fi
  if target_ok "$choice"; then break; fi
done
TARGET="$choice"
if [ "$TARGET" = "$CURRENT_TARGET" ] && ! relay_env_blank TG_TARGET; then
  echo "config: TG_TARGET stays $TARGET"
else
  relay_env_set TG_TARGET "$TARGET"
  echo "config: set TG_TARGET=$TARGET in $RELAY_ENV"
fi

if [ "$TARGET" = launcher ]; then
  echo "launcher: the relay follows the agent you start with tgrelay, for example: tgrelay claude"
fi

# 4. tg-reply and tgrelay on PATH, so the reply rule and the launcher work without a full path.
echo
mkdir -p "$BIN_DIR"
# link_command NAME: link one of the relay's commands into BIN_DIR, unless a different one is
# already there. From the binary, the link goes to the binary itself, which answers to that name.
link_command() {
  local name="$1" link="$BIN_DIR/$1" src="$PROJECT_DIR/bin/$1" owner="this checkout"
  if [ -n "$RELAY_BIN" ]; then
    src="$RELAY_BIN"
    owner="this install"
  fi
  if [ -L "$link" ] && [ "$(readlink "$link")" = "$src" ]; then
    echo "$name: $link already points at $owner"
  elif [ -e "$link" ] || [ -L "$link" ]; then
    echo "$name: $link already exists and is not $owner's $name; left as it is."
    if [ -z "$RELAY_BIN" ]; then
      echo "  Remove it and run the setup again, or call $src by its full path."
    elif [ "$name" = tg-reply ]; then
      echo "  Remove it and run the setup again, or use \"$RELAY_BIN reply\" in its place."
    else
      echo "  Remove it and run the setup again."
    fi
  else
    ln -s "$src" "$link"
    echo "$name: linked $link -> $src"
  fi
}
link_command tg-reply
link_command tgrelay
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    echo "warning: $BIN_DIR is not on your PATH, so tg-reply and tgrelay cannot be run by name."
    echo "  Add this line to your shell profile (~/.bashrc or ~/.zshrc), then open a new shell and restart the agent:"
    echo "    export PATH=\"\$HOME/.local/bin:\$PATH\""
    ;;
esac

# 5. Pairing, only while nobody is on the allowlist.
echo
ALLOWED="$(with_relay_env relay_helper allowed </dev/null)" || die "could not read the allowlist"
if [ "$ALLOWED" -gt 0 ]; then
  echo "pairing: off; the allowlist already admits $ALLOWED user(s)"
else
  if service_active; then
    yes_no "The relay service is on and would read the pairing code. Stop it for pairing?" y \
      || die "pairing needs the relay stopped; run the setup again when it can be stopped"
    stop_service
  fi
  echo "pairing: nobody is on the allowlist yet, so the first user pairs with a one-time code."
  rc=0
  with_relay_env relay_helper pair </dev/null || rc=$?
  case "$rc" in
    0|3) ;;
    *) die "pairing did not finish. Run $SETUP_CMD again for a new code." ;;
  esac
fi

# 6. Install and start the service.
echo
STARTED=0
if [ "$SERVICE_KIND" = none ]; then
  print_run_yourself
else
  install_service
  if start_service; then
    for _ in 1 2 3 4 5; do
      sleep 1
      if service_running; then STARTED=1; break; fi
    done
  fi
  if [ "$STARTED" -eq 1 ]; then
    echo "service: running"
  else
    echo "service: did not start."
    print_logs_hint
  fi
fi

# 7. Test message.
if [ "$STARTED" -eq 1 ]; then
  if [ "$TARGET" = launcher ]; then
    WHERE="the agent you start with tgrelay"
  else
    WHERE="the agent in tmux pane $TARGET"
  fi
  if with_relay_env relay_reply "Relay connected. Messages you send here now go to $WHERE." </dev/null >/dev/null; then
    echo "test: sent \"Relay connected\" to your Telegram chat"
  else
    echo "test: the test message could not be sent; see the error above."
  fi
fi

# 8. The reply rule for the agent.
echo
SNIPPET="$PROJECT_DIR/docs/agents-md-snippet.md"
SNIPPET_MARK="$(head -n 1 "$SNIPPET")"
SUGGEST=""
PANE_DIR=""
if [ -n "$TARGET_PANE" ]; then
  PANE_DIR="$(tmux display-message -p -t "$TARGET_PANE" '#{pane_current_path}' 2>/dev/null || true)"
fi
if [ -n "$PANE_DIR" ]; then
  for name in CLAUDE.md AGENTS.md; do
    if [ -f "$PANE_DIR/$name" ]; then SUGGEST="$PANE_DIR/$name"; break; fi
  done
fi
# Append the rule to a file, after a blank line when the file has text.
append_rule() {
  local gap=""
  mkdir -p "$(dirname "$1")" || return 1
  if [ -s "$1" ]; then
    gap=$'\n'
    [ -z "$(tail -c1 "$1")" ] || gap=$'\n\n'
  fi
  { printf '%s' "$gap" && cat "$SNIPPET"; } >> "$1"
}

echo "The agent needs a rule telling it to answer [telegram] messages with tg-reply."
while :; do
  if [ -n "$SUGGEST" ]; then
    doc="$(ask "Add it to which CLAUDE.md or AGENTS.md? Give a path, '-' to skip [$SUGGEST]: ")"
    [ -n "$doc" ] || doc="$SUGGEST"
  else
    doc="$(ask "Add it to which CLAUDE.md or AGENTS.md? Give a path, or press Enter to skip: ")"
  fi
  [ "$doc" != "-" ] || doc=""
  case "$doc" in "~"|"~"/*) doc="$HOME${doc#"~"}" ;; esac
  [ -d "$doc" ] || break
  echo "$doc is a directory. Give the file, for example ${doc%/}/CLAUDE.md." >&2
done
if [ -z "$doc" ]; then
  echo "rule: skipped. Copy $SNIPPET into the agent's CLAUDE.md or AGENTS.md yourself."
elif [ -f "$doc" ] && grep -qxF "$SNIPPET_MARK" "$doc"; then
  echo "rule: $doc already has it"
elif yes_no "Append $SNIPPET to $doc?" n && append_rule "$doc"; then
  echo "rule: appended to $doc"
else
  echo "rule: skipped. Copy $SNIPPET into the agent's CLAUDE.md or AGENTS.md yourself."
fi

# 9. Optional: a bridge room. The code holds a secret key, so it is read hidden and passed on stdin.
echo
if [ -e "$CONFIG_DIR/room.json" ]; then
  echo "room: this relay already joined a bridge room; see telegram-relay room status"
else
  while :; do
    printf 'Join a bridge room? Paste the invite code or press Enter to skip (hidden as you type): ' >&2
    IFS= read -rs ROOM_CODE || true
    echo >&2
    if [ -z "$ROOM_CODE" ]; then
      echo "room: skipped"
      break
    fi
    if printf '%s\n' "$ROOM_CODE" | relay_room join; then
      if [ "$SERVICE_KIND" != none ]; then
        if start_service; then
          echo "service: restarted, so the relay connects to the room"
        else
          echo "service: did not restart; restart it so the relay connects to the room" >&2
        fi
      fi
      break
    fi
  done
  unset ROOM_CODE
fi

echo
echo "Done. Still up to you:"
echo "  - Turn on Telegram two-step verification: Settings, Privacy and Security, Two-Step Verification."
VOICE="$(relay_env_get VOICE_BACKEND)"
case "$VOICE" in
  ""|none) echo "  - Optional: choose a voice notes backend (VOICE_BACKEND is ${VOICE:-not set}). See https://github.com/azubair313/telegram-agent-relay/blob/main/docs/voice-and-attachments.md" ;;
esac
if [ "$TARGET" = launcher ]; then
  echo "Start your agent with tgrelay, for example: tgrelay claude"
  echo "Then send 'hello' to $BOT_NAME; it should appear in the agent as '[telegram] hello'."
else
  echo "Send 'hello' to $BOT_NAME; it should appear in tmux pane $TARGET as '[telegram] hello'."
fi
print_logs_hint
