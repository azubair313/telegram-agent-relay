#!/usr/bin/env bash
# install-voice.sh - optional voice-note setup. The executable runs it as: telegram-relay voice
#
# Usage:
#   scripts/install-voice.sh --backend none
#   scripts/install-voice.sh --backend whisper-local [--model small|medium]
#   scripts/install-voice.sh --backend openai-compatible
#   scripts/install-voice.sh --backend bedrock
#   scripts/install-voice.sh                  (asks, when run in a terminal)
#
# whisper-local creates a user-space Python venv at
# ~/.local/share/telegram-relay/whisper-venv, installs faster-whisper into it, and
# downloads the model. No sudo, no system ffmpeg: faster-whisper reads OGG/Opus
# through PyAV. The other choices install nothing; they print the relay.env lines.
#
# This script never edits relay.env. It prints the lines to add, and you add them.

set -euo pipefail

VENV="${HOME}/.local/share/telegram-relay/whisper-venv"
FASTER_WHISPER_VERSION="1.2.1"
# faster-whisper 1.2.1 calls av.open(metadata_errors=...), which PyAV 19 no longer accepts.
PYAV_VERSION="14.2.0"

usage() {
  sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
}

die() {
  echo "install-voice: $*" >&2
  exit 2
}

backend=""
model="small"

while [ $# -gt 0 ]; do
  case "$1" in
    --backend)
      [ $# -ge 2 ] || die "--backend needs a value"
      backend="$2"
      shift 2
      ;;
    --model)
      [ $# -ge 2 ] || die "--model needs a value"
      model="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      die "unknown argument: $1"
      ;;
  esac
done

if [ -z "$backend" ]; then
  if [ ! -t 0 ]; then
    die "no --backend given; choose one of: none, whisper-local, openai-compatible, bedrock"
  fi
  echo "Voice notes are optional. Choose one:"
  echo "  1) off                 - no voice notes; the relay says so."
  echo "  2) local Whisper       - runs on this machine; audio stays here. Slower on CPU:"
  echo "                           small is fast, medium is more accurate for Bangla/Urdu."
  echo "  3) cloud (Groq/OpenAI) - hosted Whisper with your own API key. Fast and cheap,"
  echo "                           but the audio leaves this machine."
  printf 'Choice [1-3]: '
  read -r choice
  case "$choice" in
    1) backend="none" ;;
    2) backend="whisper-local" ;;
    3) backend="openai-compatible" ;;
    *) die "no valid choice made" ;;
  esac
  if [ "$backend" = "whisper-local" ]; then
    printf 'Model, small or medium [small]: '
    read -r model_answer
    model="${model_answer:-small}"
  fi
fi

case "$backend" in
  none|whisper-local|openai-compatible|bedrock) ;;
  *) die "unknown backend: $backend (use none, whisper-local, openai-compatible or bedrock)" ;;
esac

if [ "$backend" = "whisper-local" ]; then
  case "$model" in
    small|medium) ;;
    *) die "unknown model: $model (use small or medium)" ;;
  esac
fi

install_whisper_local() {
  command -v python3 >/dev/null 2>&1 || die "python3 is not installed"

  if [ ! -x "$VENV/bin/python" ]; then
    echo "creating venv at $VENV"
    mkdir -p "$(dirname "$VENV")"
    if ! python3 -m venv "$VENV"; then
      rm -rf "$VENV"
      die "could not create a venv; on Debian/Ubuntu install the python3-venv package, then rerun"
    fi
  fi

  echo "installing faster-whisper $FASTER_WHISPER_VERSION (PyAV $PYAV_VERSION)"
  "$VENV/bin/python" -m pip install --quiet "faster-whisper==$FASTER_WHISPER_VERSION" "av==$PYAV_VERSION"

  echo "downloading model '$model' (CPU, int8)"
  "$VENV/bin/python" - "$model" <<'PY'
import sys
from faster_whisper import WhisperModel

WhisperModel(sys.argv[1], device="cpu", compute_type="int8")
print("model ready")
PY

  echo ""
  echo "Done. Add these lines to ~/.config/telegram-relay/relay.env, then restart the relay:"
  echo ""
  echo "VOICE_BACKEND=whisper-local"
  echo "WHISPER_MODEL=$model"
  echo "# WHISPER_LANGUAGE=en    (leave unset to detect the language)"
}

case "$backend" in
  none)
    echo "Voice notes stay off. Add this line to ~/.config/telegram-relay/relay.env:"
    echo ""
    echo "VOICE_BACKEND=none"
    ;;
  whisper-local)
    install_whisper_local
    ;;
  openai-compatible)
    echo "Nothing to install. Export your key in the relay's environment (never in the repo),"
    echo "then add these lines to ~/.config/telegram-relay/relay.env. Groq example shown:"
    echo ""
    echo "VOICE_BACKEND=openai-compatible"
    echo "VOICE_API_BASE=https://api.groq.com/openai/v1"
    echo "VOICE_API_MODEL=whisper-large-v3-turbo"
    echo "VOICE_API_KEY_ENV=GROQ_API_KEY"
    echo ""
    echo "Audio is sent to the service you choose. For OpenAI use VOICE_API_BASE=https://api.openai.com/v1."
    ;;
  bedrock)
    for tool in ffmpeg aws; do
      command -v "$tool" >/dev/null 2>&1 || echo "warning: $tool is not installed; bedrock voice notes need it" >&2
    done
    echo "Nothing to install. Bedrock uses config/inbox-region and config/inbox-stt-model in the"
    echo "firstmate home. Add this line to ~/.config/telegram-relay/relay.env:"
    echo ""
    echo "VOICE_BACKEND=bedrock"
    ;;
esac
