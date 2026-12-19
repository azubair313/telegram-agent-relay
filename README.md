# telegram-relay

Message a terminal AI agent from Telegram, and get its replies back.

The relay polls Telegram (long polling, no webhook), so nothing needs to be reachable from the
internet. It accepts messages from one Telegram user, types them into the agent's tmux pane, and
the agent answers with `tg-reply`. Written for Bun, with no dependencies.

## What it supports

- **Terminal agents in tmux.** Any agent that runs in a tmux pane can receive messages. Profiles
  ship for Claude Code, Codex CLI, Gemini CLI, opencode, Aider and Cursor CLI. A generic mode works
  with any other terminal agent: it types only when the screen has stopped changing.
- **Not supported:** agents that only run in a desktop or IDE window. The relay types into tmux
  panes, so an agent that has no pane cannot receive input.
- **Optional firstmate extra.** With `TG_FIRSTMATE=on`, the relay uses firstmate's inbox fallback,
  its `/status` command, and its pane helpers (including herdr). Without it, the relay uses only
  tmux and no firstmate code.

## Quick start

The setup guide is in [`skills/setup/SKILL.md`](skills/setup/SKILL.md). An agent can follow it to
walk you through the steps. In short:

1. Create a bot with BotFather and keep its token in `~/.claude/channels/telegram/.env`
   (`TELEGRAM_BOT_TOKEN=...`).
2. Find your Telegram id (for example with `@userinfobot`) and put it in
   `~/.claude/channels/telegram/access.json` as `{"allowFrom": ["<id>"]}`.
3. Copy `relay.env.example` to `~/.config/telegram-relay/relay.env` and set `TG_TARGET` to your
   agent's tmux pane (find it with `tmux list-panes -a`, e.g. `work:0`).
4. Run `./install.sh --now`. It needs Bun (`curl -fsSL https://bun.sh/install | bash`).
5. Turn on Telegram two-step verification, add the reply rule to your agent's `AGENTS.md`
   (see [`docs/agents-md-snippet.md`](docs/agents-md-snippet.md); replace `tg-reply` in it with
   the absolute path of this checkout's `bin/tg-reply`, as it is not on `PATH`), and send a test
   message.

**Before you start:**

- A Telegram message carries the same weight as the keyboard. Anyone who can message the bot can
  make the agent act on your machine. Keep the allowlist to your own id.
- The relay works without the Claude org Channels feature. If your organisation turned Channels off
  on purpose, check with your admin first.
- Disable the Claude Code Telegram plugin, or stop its poller. Telegram allows one poller per token.
  The relay refuses to start while that plugin's poller runs.

## Configuration

Settings live in `~/.config/telegram-relay/relay.env` (non-secret) and in the environment. The bot
token is never in this repo or in that file. Restart the relay after any change.

| Key | Default | Meaning |
| --- | --- | --- |
| `TG_TARGET` | none (required) | Agent pane, e.g. `work:0`. The relay refuses to start without it. |
| `TG_BACKEND` | `tmux` | `tmux`. `herdr` (and other firstmate backends) need `TG_FIRSTMATE=on`. |
| `TG_PROFILE` | `auto` | `auto`, a profile name (see below), or `generic`. |
| `TG_SCREEN_STABLE_MS` | `1500` | Generic profile: how long the screen must stay unchanged. |
| `TG_FIRSTMATE` | `off` | `on` turns on the firstmate extra. It needs `FM_HOME`. |
| `FM_HOME` | `~/repos/firstmate` | Firstmate home. Used only when `TG_FIRSTMATE=on`. |
| `VOICE_BACKEND` | `none` | Voice notes: `none`, `whisper-local`, `openai-compatible`, `bedrock`. See Voice notes. |
| `TG_COMPOSER_WAIT_MS` | `300000` | How long to wait for the agent to be idle and the prompt to clear. |
| `TG_TYPING_MS` | `600000` | How long the typing indicator runs after a message is sent. |
| `TG_STATE_DIR` | `~/.local/state/telegram-relay` | Offset, pid and attachment files. |
| `TG_ENV_FILE` | `~/.claude/channels/telegram/.env` | Where `TELEGRAM_BOT_TOKEN` is read. |
| `TG_ACCESS_FILE` | `~/.claude/channels/telegram/access.json` | Allowlist (`allowFrom`), read on every message. |

### Renamed keys (migration)

Earlier versions used firstmate-specific keys. They still work, so an existing `relay.env` keeps
running unchanged. To move to the new names:

| Old key | New key | Notes |
| --- | --- | --- |
| `FM_SUPERVISOR_TARGET` | `TG_TARGET` | Old key is read when `TG_TARGET` is unset. |
| `FM_SUPERVISOR_BACKEND` | `TG_BACKEND` | Old key is read when `TG_BACKEND` is unset. |
| (none) | `TG_FIRSTMATE=on` | New. Without it, a set `FM_SUPERVISOR_TARGET` still turns the firstmate extra on, for compatibility. Set it explicitly. |
| (none) | `TG_PROFILE`, `TG_SCREEN_STABLE_MS` | New. Defaults keep the old behaviour. |

`FM_HOME` keeps its name and meaning, but is used only when `TG_FIRSTMATE=on`.

## Agent profiles

A profile says how one agent shows that it is busy, that its prompt is empty, and that the prompt
holds unsent text. The relay types only when the agent is idle and the prompt is empty. Claude Code
queues input typed while it works, so for `claude-code` an empty prompt is enough. The profile
also gives the key that submits (`Enter` for all of them).

| Profile | Detected by | Verified |
| --- | --- | --- |
| `claude-code` | process `claude`, or "Claude Code" and its prompt on screen | yes, bordered `│ > │` box or `❯` prompt, and "esc to interrupt" |
| `codex` | process `codex`, or "OpenAI Codex" and its prompt on screen | yes, `›` prompt |
| `gemini` | process `gemini` | no, best effort |
| `opencode` | process `opencode` | no, best effort |
| `aider` | process `aider` | no, best effort (Aider has no busy marker) |
| `cursor` | process `cursor-agent` | no, best effort |
| `generic` | none | the screen must stay unchanged for `TG_SCREEN_STABLE_MS` |

With `auto`, the relay detects the profile from the pane's process name, then from the screen. A
screen match needs both the agent's name and its prompt on screen, and a pane whose process is a
shell is never matched from the screen. Until an agent is recognised it uses `generic` and tries
again on the next message, so the relay may start before the agent. Set the profile explicitly if
detection is wrong.
A screen with a live clock or spinner may never look stable, so the generic mode may queue or refuse
messages. Use a profile in that case.

## Voice notes

A voice note sent to the bot is transcribed, the sender gets the transcript back as `Heard: …`,
and the agent gets one line: `[telegram] (voice) <text>`. Only the allowlisted user's voice notes
are downloaded. A note that cannot be transcribed is reported, and nothing is typed.

Set `VOICE_BACKEND` in `relay.env`, then restart the relay. `scripts/install-voice.sh` prints the
lines to add.

| `VOICE_BACKEND` | What it does | Settings |
| --- | --- | --- |
| `none` | Voice off. The reply is "Voice notes unavailable". **The default for new installs.** | none |
| `whisper-local` | faster-whisper on this machine, CPU, int8. The model loads once in a helper process. | `WHISPER_MODEL` (`small` default, or `medium`); `WHISPER_LANGUAGE` (unset or `auto` detects it) |
| `openai-compatible` | A cloud service with the OpenAI transcription API, e.g. Groq or OpenAI. | `VOICE_API_BASE`, `VOICE_API_MODEL`, `VOICE_API_KEY_ENV` (the **name** of the variable that holds the key) |
| `bedrock` | The AWS path that firstmate's `bin/fm-inbox.sh say` uses. Needs the firstmate extra. | the `config/inbox-*` files of the firstmate home; needs `ffmpeg` and `aws` |

If `VOICE_BACKEND` is not set at all, the relay uses `bedrock` only when the firstmate home already
has speech-to-text config. Otherwise voice is off.

For `openai-compatible`, keep the key out of `relay.env`. The service does not see variables
exported in your shell, so put the key in a private drop-in: run `systemctl --user edit
telegram-relay`, add `[Service]` and `Environment=<NAME>=<the key>` (`<NAME>` is the value of
`VOICE_API_KEY_ENV`), save, and `chmod 600 ~/.config/systemd/user/telegram-relay.service.d/override.conf`.
The drop-in survives re-running `install.sh`. On macOS, export the variable in the shell that runs
the relay.

**Trade-offs**

- **Speed.** Measured: `whisper-local` with `small` took about 5 s for an 11 s note on 6 CPU cores
  (about 5 s for later notes), and about 8 s for the first note after a start, which loads the model.
  `medium` is slower; it was not measured here. A cloud service needs no local CPU.
- **Accuracy for non-English.** `small` is the fast choice and is tested on English. `medium` is the
  choice for less common languages, at the cost of speed. Accuracy for those was not measured here.
- **Privacy.** `whisper-local` keeps the audio on this machine. `openai-compatible` and the cloud
  service send each note to that provider. `bedrock` sends it to AWS.
- **Cost.** Local Whisper costs nothing to run. The cloud services and Bedrock bill per minute of
  audio, on your own account.

**Local Whisper, in detail**

- `scripts/install-voice.sh --backend whisper-local --model small|medium` creates a venv at
  `~/.local/share/telegram-relay/whisper-venv`, installs `faster-whisper` 1.2.1 and PyAV 14.2.0
  (PyAV 19 is not compatible with faster-whisper 1.2.1), and downloads the model. No sudo.
- The worker is `src/voice/whisper_worker.py`. It starts on the first note and is kept running.
  It is restarted after a timeout or a crash.

**Failures:** every failure gets a short reply and injects nothing: the backend is not set up, the
download fails, the service or model fails, the transcript is empty, or the note takes longer than
120 s. The reply gives the reason, and it never contains a key or a token.

## Attachments

A photo, document, video or audio file sent to the bot is downloaded and saved, and the agent gets
one line per file with the saved path:

```
[telegram] attachment: ~/.local/state/telegram-relay/files/2026-12-19/42-Report_Q1.pdf (application/pdf, 183204 bytes) caption: see attached
```

- **Where:** `<TG_STATE_DIR>/files/YYYY-MM-DD/` (default `~/.local/state/telegram-relay/files/`), one
  folder per UTC day. The folder is mode 0700 and each file 0600.
- **Names:** `<message id>-<sanitised name>`. The sender's name keeps only its last path component,
  loses leading dots and dashes, has other unsafe characters replaced by `_`, and is capped at 100
  characters with its extension kept. Photos are named `photo.jpg`. A file is never written outside
  its day folder, and an existing file is never overwritten.
- **Limit:** Telegram's 20 MB bot download limit. A larger file, or one whose download fails, is not
  saved or announced. The sender gets a short reply saying why.
- **Access:** only the allowlisted user's files are downloaded.
- **Clean-up:** on start and once a day, saved files older than 7 days (by modification time) are
  deleted, and empty day folders are removed. Nothing outside `files/` is touched.
- **Secrets:** the bot token and the Telegram file URL (which contains the token) never appear in a
  log, a line, or a saved path.

## Reply command

The agent answers with `tg-reply`:

```sh
/path/to/telegram-relay/bin/tg-reply "the build passed"
some-command | /path/to/telegram-relay/bin/tg-reply
```

It sends to the chat awaiting an answer, or to the single allowlisted user when nothing is pending.
Text is sent plain (no Markdown parsing) and split at Telegram's 4096-character limit. It exits 1 on
failure, with the error on stderr and no token in it.

## Claude Code plugin

This repo is also a Claude Code plugin (`.claude-plugin/plugin.json`). It adds the setup skill and
the `/tg-reply` command. It does not register an MCP server or a channel, and it does not run the
relay: the relay still runs as a user service from `install.sh`.

```
/plugin marketplace add sylergy-zubair/telegram-agent-relay
/plugin install telegram-relay@telegram-agent-relay
```

The repo is its own marketplace (`.claude-plugin/marketplace.json`). To install from a local
checkout instead, pass the checkout's path to `/plugin marketplace add`. The plugin's
`bin/tg-reply` is run by path, so it does not need the service to be running.

## Running it

- **Linux with systemd --user:** `./install.sh --now`. The unit is written to
  `~/.config/systemd/user/telegram-relay.service`, with this checkout's path and your `bun`.
  Logs: `journalctl --user -u telegram-relay -f`. Stop: `systemctl --user stop telegram-relay`.
- **macOS:** `install.sh` writes the config but does not install a service. Run the relay in a
  terminal or tmux window with `set -a; . ~/.config/telegram-relay/relay.env; set +a` and
  `bun run src/main.ts`, or write a launchd agent yourself. This was not tested on macOS.
- **Foreground, for a first look:** the same command as above, from the checkout.

Switch it off with `systemctl --user disable --now telegram-relay`. Nothing is removed from Telegram.
Messages sent while the relay is off wait at Telegram (for up to about 24 hours) and are read when it
starts again.

## Poller conflict

Telegram allows one `getUpdates` poller per bot token. The Claude Code Telegram plugin
(`~/.claude/channels/telegram/`, pid in `bot.pid`) is another poller. While it runs, the two take
updates from each other.

- The relay refuses to start while the plugin's pid in `bot.pid` is alive, and says so.
- If a poller starts while the relay runs, Telegram answers 409 Conflict. The relay logs it and
  retries every 30 s.

## Tests

```sh
bun test
```

The tests use fakes for Telegram, the agent pane (a fake tmux), the session and the inbox. They
cover the allowlist, message splitting, profile detection and screen classification, the tmux
session (typing, submitting, the generic idle-wait), waiting for terminal input, the session-down
fallback, voice handling, `/status`, reply targeting, token redaction, and attachments. They talk to
nothing real.

## Files

| Path | Purpose |
| --- | --- |
| `src/main.ts` | service: poll loop, typing indicator, startup checks, session choice |
| `src/relay.ts` | the rules for one update (allowlist, mark, wait, fallback) |
| `src/tmux.ts` | default session: reads and types into a tmux pane, generic idle-wait |
| `src/profiles.ts` | agent profiles: busy, idle, pending input, submit key, detection |
| `src/session.ts` | the session interface, and the firstmate-extra session |
| `src/inbox.ts` | firstmate inbox fallback and `/status` (firstmate extra only) |
| `src/reply.ts`, `bin/tg-reply` | `tg-reply` |
| `src/voice/*` | voice backends and their choice from `VOICE_BACKEND` |
| `src/telegram.ts` | Bot API client (long polling) |
| `src/attachments.ts` | file names, saving and clean-up of files sent from Telegram |
| `src/allowlist.ts`, `src/split.ts`, `src/state.ts`, `src/config.ts` | allowlist, splitting, durable state, config |
| `bin/tg-session.sh` | firstmate extra only: reaches firstmate's backend library |
| `install.sh`, `systemd/telegram-relay.service.in` | user-space install |
| `scripts/install-voice.sh` | optional voice setup: venv, model, and the `relay.env` lines |
| `skills/setup/SKILL.md` | setup guide for an agent to follow |
| `commands/tg-reply.md`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` | Claude Code plugin wrapper |
| `docs/agents-md-snippet.md` | the reply rule for an agent's `AGENTS.md` |
| `relay.env.example` | non-secret settings template |
