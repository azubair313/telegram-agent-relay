#!/usr/bin/env bash
# tg-session.sh - the relay's contact with the primary firstmate session.
#
# Sources firstmate's own backend library read-only and calls the same
# primitives bin/fm-supervise-daemon.sh uses to type into the primary pane:
# fm_backend_target_exists, fm_backend_composer_state and
# fm_backend_send_text_submit. Nothing in the firstmate home is written.
#
# Usage:
#   tg-session.sh exists  <backend> <target>      exit 0 when the endpoint exists
#   tg-session.sh composer <backend> <target>     prints empty|pending|pending-unproven|unknown
#   tg-session.sh send <backend> <target> <text>  prints the verdict; exit 0 only when it is "empty"
#
# FM_HOME names the firstmate home (default: $HOME/repos/firstmate).
set -o pipefail

FM_HOME="${FM_HOME:-$HOME/repos/firstmate}"
BACKEND_LIB="$FM_HOME/bin/fm-backend.sh"

# Retry and timing match bin/fm-supervise-daemon.sh's INJECT_CONFIRM_* defaults.
CONFIRM_RETRIES=3
CONFIRM_SLEEP=0.5

if [ ! -r "$BACKEND_LIB" ]; then
  echo "tg-session: firstmate backend library not readable: $BACKEND_LIB" >&2
  exit 2
fi
# shellcheck source=/dev/null
. "$BACKEND_LIB"

cmd=${1:-}
case "$cmd" in
  exists)
    [ "$#" -eq 3 ] || { echo "usage: tg-session.sh exists <backend> <target>" >&2; exit 2; }
    fm_backend_target_exists "$2" "$3"
    ;;
  composer)
    [ "$#" -eq 3 ] || { echo "usage: tg-session.sh composer <backend> <target>" >&2; exit 2; }
    state=$(fm_backend_composer_state "$2" "$3" 2>/dev/null)
    printf '%s\n' "${state:-unknown}"
    ;;
  send)
    [ "$#" -eq 4 ] || { echo "usage: tg-session.sh send <backend> <target> <text>" >&2; exit 2; }
    # Refuse before typing unless the composer is affirmatively empty. The
    # primitive below types whatever it is given, so this guard must come first.
    state=$(fm_backend_composer_state "$2" "$3" 2>/dev/null)
    if [ "$state" != empty ]; then
      printf '%s\n' "${state:-unknown}"
      exit 1
    fi
    verdict=$(fm_backend_send_text_submit "$2" "$3" "$4" "$CONFIRM_RETRIES" "$CONFIRM_SLEEP" "$CONFIRM_SLEEP" 2>/dev/null)
    rc=$?
    printf '%s\n' "$verdict"
    [ "$rc" -eq 0 ] && [ "$verdict" = empty ]
    ;;
  *)
    echo "usage: tg-session.sh {exists|composer|send} ..." >&2
    exit 2
    ;;
esac
