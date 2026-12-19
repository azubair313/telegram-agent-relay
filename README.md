# telegram-relay

Message a terminal AI agent from Telegram, and get its replies back.

You send a message to your own Telegram bot. The relay types it into the tmux pane where your
agent is running. The agent answers with `tg-reply`, and the answer arrives in your Telegram chat.
The relay polls Telegram (long polling), so nothing needs to be reachable from the internet.

## What it is, and what it is not

- **It is** a small service for one Telegram user. Only that user's messages are accepted; anyone
  else is ignored.
- **It works with** any agent that runs in a tmux pane. Profiles ship for Claude Code, Codex CLI,
  Gemini CLI, opencode, Aider and Cursor CLI. Any other terminal agent works in generic mode, which
  types only once the screen has stopped changing.
- **It does not work with** agents that run only in a desktop or IDE window. The relay types into
  tmux panes, so an agent with no pane cannot receive input.
- **Optional:** the firstmate extra (`TG_FIRSTMATE=on`) adds firstmate's inbox fallback, its
  `/status` command and its pane helpers. Most people do not need it.

## Requirements

- Linux with `systemd --user` for the service. macOS works too, but you run the relay yourself
  (see [Running it](#running-it)).
- [Bun](https://bun.sh) 1.4 or later. No other dependencies.
- tmux, with your agent running in a pane.
- A Telegram account and a bot token from BotFather.
- Optional, for voice notes: a local Whisper install (no sudo), or a cloud speech service with your
  own key, or AWS Bedrock with the firstmate extra.
- Access to this repository. It is private for now, so you need GitHub access to clone it or to
  install the plugin from it.

## Install

There are two parts: the relay service, which you always need, and the Claude Code plugin, which is
optional and only adds a setup skill and a `/tg-reply` command.

### 1. Get the code

```sh
git clone https://github.com/sylergy-zubair/telegram-agent-relay.git ~/telegram-relay
cd ~/telegram-relay
```

Use a folder you will keep. The systemd service runs from this checkout, so moving it later means
running `./install.sh` again.

### 2. Install the service (manual)

```sh
./install.sh            # writes the config template and the systemd unit; does not start it
```

Do not start the service yet. It needs the token, the allowlist and `TG_TARGET` from the setup
steps below, and setup step 8 starts it.

`install.sh` runs in user space, with no sudo. It needs Bun on your `PATH` or at `~/.bun/bin/bun`.
If Bun is missing, it prints the install command and stops. It never writes your bot token, and it
does not overwrite an existing `relay.env`.

### 3. Install the Claude Code plugin (optional)

From Claude Code:

```
/plugin marketplace add sylergy-zubair/telegram-agent-relay
/plugin install telegram-relay@telegram-agent-relay
```

To install from your local checkout instead, give `/plugin marketplace add` the checkout's path.
The plugin gives you the `telegram-relay:setup` skill and the `/tg-reply` command.
It does not register an MCP server or a channel, and it does not start the relay. Install the
service in step 2 for that.

## Setup, in order

You can follow these steps yourself, or ask your agent to follow the guide in
[`skills/setup/SKILL.md`](skills/setup/SKILL.md).

**Before you start, read these two warnings:**

- **A Telegram message carries the same weight as the keyboard.** Anyone who can message the bot can
  make the agent act on your machine. Keep the allowlist to your own Telegram id, and keep the bot
  token secret.
- **The relay works without the Claude org Channels feature.** If your organisation turned Channels
  off on purpose, check with your admin before you set this up.

Then:

1. **Create the bot.** In Telegram, open a chat with `@BotFather`, send `/newbot`, choose a name and
   a username ending in `bot`, and copy the token.
2. **Store the token** in `~/.claude/channels/telegram/.env`, as the line
   `TELEGRAM_BOT_TOKEN=<token>`. Then run `chmod 600 ~/.claude/channels/telegram/.env`. The token is
   read from this file and never from the repo.
3. **Find your Telegram id.** Message `@userinfobot`; it replies with your numeric id. A group chat id
   is negative and is never accepted, so use your personal id.
4. **Write the allowlist** to `~/.claude/channels/telegram/access.json`:

   ```json
   {"allowFrom": ["<your id>"]}
   ```

5. **Write the config.** Edit `~/.config/telegram-relay/relay.env`, which `install.sh` wrote from
   `relay.env.example` (it never overwrites an existing one).
   Set `TG_TARGET` to your agent's pane. Find it with `tmux list-panes -a`; it looks like `work:0`.
   Leave `TG_PROFILE=auto` unless detection fails. See [Configuration](#configuration).
6. **Choose the target session.** Start your agent in that tmux pane. With `TG_PROFILE=auto`, the
   profile is detected on the first message where the agent is recognised, and kept until the relay
   restarts. If you change the agent or the pane, restart the relay.
7. **Turn off the Claude Code Telegram plugin's poller** if you have it enabled. Telegram allows only
   one poller per bot token. The relay refuses to start while the plugin's poller runs.
8. **Install and start the service.** Run `./install.sh --now` (or `./install.sh` and then
   `systemctl --user enable --now telegram-relay`). Check it with
   `systemctl --user status telegram-relay`. The log should show `profile:` and `relay started`.
9. **Choose voice notes.** Leave `VOICE_BACKEND=none` for no voice, or pick one option from
   [Voice notes](#voice-notes). Restart the relay after any change.
10. **Turn on Telegram two-step verification.** In Telegram, go to Settings, Privacy and Security,
    Two-Step Verification. A stolen Telegram account can message the bot, so do this before you rely
    on the relay.
11. **Add the reply rule to your agent.** Copy [`docs/agents-md-snippet.md`](docs/agents-md-snippet.md)
    into the agent's `AGENTS.md` (or `CLAUDE.md` for Claude Code). The snippet calls `tg-reply` by
    name, but it is not on your `PATH`, so replace `tg-reply` with the full path of this checkout's
    `bin/tg-reply`, for example `/home/you/telegram-relay/bin/tg-reply`.
12. **Run a two-way test.** Send `hello` from Telegram. Your agent's pane should show a line that
    starts with `[telegram] hello`. Ask the agent to reply; the reply should arrive in Telegram. If
    voice is on, send a voice note and check for `Heard: …`.

## Configuration

Settings live in `~/.config/telegram-relay/relay.env`. They are not secrets. The bot token is never
in this repo or in that file. Restart the relay after any change.

| Key | Default | Meaning |
| --- | --- | --- |
| `TG_TARGET` | none (required) | The agent's tmux pane, e.g. `work:0`. The relay refuses to start without it. |
| `TG_BACKEND` | `tmux` | `tmux`. `herdr` and other firstmate backends need `TG_FIRSTMATE=on`. |
| `TG_PROFILE` | `auto` | `auto`, a profile name (see [Agent profiles](#agent-profiles)), or `generic`. |
| `TG_SCREEN_STABLE_MS` | `1500` | Generic profile: how long the screen must stay unchanged before it counts as idle. |
| `TG_FIRSTMATE` | `off` | `on` turns on the firstmate extra. It needs `FM_HOME`. |
| `FM_HOME` | `~/repos/firstmate` | Firstmate home. Used only when `TG_FIRSTMATE=on`. |
| `VOICE_BACKEND` | `none` | Voice notes: `none`, `whisper-local`, `openai-compatible`, `bedrock`. |
| `TG_COMPOSER_WAIT_MS` | `300000` | How long to wait for the agent to be idle, or for unsent input to clear, before giving up. |
| `TG_TYPING_MS` | `600000` | How long the typing indicator runs after a message is sent. |
| `TG_STATE_DIR` | `~/.local/state/telegram-relay` | Offset, pid and attachment files. |
| `TG_ENV_FILE` | `~/.claude/channels/telegram/.env` | Where `TELEGRAM_BOT_TOKEN` is read. |
| `TG_ACCESS_FILE` | `~/.claude/channels/telegram/access.json` | The allowlist (`allowFrom`), read on every message. |
| `TG_PLUGIN_PID_FILE` | `~/.claude/channels/telegram/bot.pid` | The Claude Code Telegram plugin's pid file, checked at start. |

### Renamed keys (migration)

Earlier versions used firstmate-specific keys. They still work, so an existing `relay.env` keeps
running unchanged. To move to the new names:

| Old key | New key | Notes |
| --- | --- | --- |
| `FM_SUPERVISOR_TARGET` | `TG_TARGET` | The old key is read when `TG_TARGET` is unset. |
| `FM_SUPERVISOR_BACKEND` | `TG_BACKEND` | The old key is read when `TG_BACKEND` is unset. |
| (none) | `TG_FIRSTMATE=on` | New. Without it, a set `FM_SUPERVISOR_TARGET` still turns the firstmate extra on, for compatibility. Set it explicitly. |
| (none) | `TG_PROFILE`, `TG_SCREEN_STABLE_MS` | New. The defaults keep the old behaviour. |

`FM_HOME` keeps its name and meaning, but is used only when `TG_FIRSTMATE=on`.

## Agent profiles

A profile says how one agent shows that it is busy, that its prompt is empty, and that the prompt
holds unsent text. The relay types only when the prompt is empty and no unsent text is waiting.
Claude Code queues input typed while it works, so for `claude-code` an empty prompt is enough.
The profile also gives the key that submits (`Enter` for all of them).

| Profile | Detected by | Verified |
| --- | --- | --- |
| `claude-code` | process `claude`, or "Claude Code" and its prompt on screen | yes: bordered `│ > │` box or `❯` prompt, and "esc to interrupt" |
| `codex` | process `codex`, or "OpenAI Codex" and its prompt on screen | yes: `›` prompt |
| `gemini` | process `gemini`, or "Gemini CLI" and its prompt on screen | no, best effort |
| `opencode` | process `opencode`, or "opencode" and its prompt on screen | no, best effort |
| `aider` | process `aider`, or "aider v<version>" and its prompt on screen | no, best effort (Aider has no busy marker) |
| `cursor` | process `cursor-agent`, or "Cursor Agent" and its prompt on screen | no, best effort |
| `generic` | none | the screen must stay unchanged for `TG_SCREEN_STABLE_MS` |

With `auto`, the relay detects the profile from the pane's process name, then from the screen. A
screen match needs both the agent's name and its prompt on screen. A pane whose process is a shell is
never matched from the screen. Until an agent is recognised, the relay uses `generic` and tries again
on the next message. Set the profile explicitly if detection is wrong.

A screen with a live clock or spinner may never look stable, so generic mode may hold or refuse
messages. Use a named profile in that case.

Only the profiles marked "yes" have been checked against that agent's real screen. For the others,
run the two-way test in step 12 before you rely on them.

## Voice notes

A voice note sent to the bot is transcribed. The sender gets the transcript back as `Heard: …`, and
the agent gets one line: `[telegram] (voice) <text>`. Only the allowlisted user's voice notes are
downloaded. A note that cannot be transcribed is reported, and nothing is typed.

Set `VOICE_BACKEND` in `relay.env`, then restart the relay. `scripts/install-voice.sh` prints the
lines to add.

| `VOICE_BACKEND` | What it does | Settings |
| --- | --- | --- |
| `none` | Voice off. The reply is "Voice notes unavailable". **The default.** | none |
| `whisper-local` | faster-whisper on this machine, CPU, int8. The model loads once in a helper process. | `WHISPER_MODEL` (`small` default, or `medium`); `WHISPER_LANGUAGE` (unset or `auto` detects it) |
| `openai-compatible` | A cloud service with the OpenAI transcription API, e.g. Groq or OpenAI. | `VOICE_API_BASE`, `VOICE_API_MODEL`, `VOICE_API_KEY_ENV` (the **name** of the variable that holds the key) |
| `bedrock` | The AWS path that firstmate's `bin/fm-inbox.sh say` uses. Needs the firstmate extra. | the `config/inbox-*` files of the firstmate home; needs `ffmpeg` and `aws` |

If `VOICE_BACKEND` is not set at all, the relay uses `bedrock` only when the firstmate home already
has speech-to-text config. Otherwise voice is off.

**Choosing:**

- **Off** (`none`): nothing to install, nothing leaves your machine.
- **Local Whisper** (`whisper-local`): audio stays on your machine. Install it with
  `scripts/install-voice.sh --backend whisper-local --model small` (or `medium`).
- **Cloud** (`openai-compatible`): audio goes to the provider you choose, and it bills your own
  account per minute of audio.

**Speed, measured:** `whisper-local` with `small` took about 5 s for an 11 s note on 6 CPU cores
(about 5 s for later notes), and about 8 s for the first note after a start, which loads the model.
`medium` is slower and was not measured here. `small` was tested on English only; `medium` is the
better choice for less common languages, but its accuracy for them was not measured here.

**Local Whisper, in detail:**

- The venv is at `~/.local/share/telegram-relay/whisper-venv`. The script installs `faster-whisper`
  1.2.1 and PyAV 14.2.0 (PyAV 19 is not compatible with faster-whisper 1.2.1), and downloads the
  model. No sudo.
- The worker is `src/voice/whisper_worker.py`. It starts on the first note and stays running. It is
  restarted after a timeout or a crash.

**Keeping a cloud key out of `relay.env`:** the service does not see variables exported in your
shell. Put the key in a private systemd drop-in instead: run `systemctl --user edit telegram-relay`,
add a `[Service]` section with `Environment=<NAME>=<the key>` (where `<NAME>` is the value of
`VOICE_API_KEY_ENV`), save, then run `chmod 600` on the drop-in file it created under
`~/.config/systemd/user/telegram-relay.service.d/`. The drop-in survives re-running `install.sh`.
On macOS, export the variable in the shell that runs the relay.

**Failures:** every failure gets a short reply and injects nothing. The backend is not set up, the
download fails, the service or model fails, the transcript is empty, or the note takes longer than
120 s. The reply gives the reason. It never contains a key or a token.

## Attachments

A photo, document, video or audio file sent to the bot is downloaded and saved. The agent gets one
line per file with the saved path:

```
[telegram] attachment: ~/.local/state/telegram-relay/files/2026-12-19/42-Report_Q1.pdf (application/pdf, 183204 bytes) caption: see attached
```

- **Where:** `<TG_STATE_DIR>/files/YYYY-MM-DD/`, one folder per UTC day. The folder is mode 0700 and
  each file 0600.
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

## Security

- **Allowlist.** Only the one Telegram id in `allowFrom` is accepted. Group chats are never accepted.
  Messages from anyone else are dropped without a reply.
- **Token.** Keep the bot token in `~/.claude/channels/telegram/.env` with mode 600. Never paste it
  into chat, a commit, or an issue. The relay never logs or prints it.
- **Two-step verification.** Turn it on for your Telegram account (see step 10).
- **What a message can do.** A message is typed into your agent as if you typed it. The agent may
  run commands, edit files and spend money on your accounts. Only send what you would type yourself.
- **Voice and attachments.** Audio and files leave the machine only when you choose a cloud voice
  backend, and then only to that provider. Saved attachments are kept for 7 days.

## Troubleshooting

Check the log first:

```sh
journalctl --user -u telegram-relay -n 50        # Linux
```

| Symptom | Cause and fix |
| --- | --- |
| The relay exits at start with `TG_TARGET is not set` | Set `TG_TARGET` in `relay.env` to the agent's pane, e.g. `work:0`, then restart. |
| `no TELEGRAM_BOT_TOKEN found` | The token is missing from `~/.claude/channels/telegram/.env`. Check the line and the path. |
| `another relay is running (pid N)` | An older relay is still running. Stop it with `systemctl --user stop telegram-relay`, then start again. |
| `the Claude Code Telegram plugin poller is running` | Disable the plugin, or stop its poller, then start the relay. |
| Log shows `getUpdates conflict` (409) | Another poller uses the same bot token. Stop it. The relay retries every 30 s. |
| Messages are not reaching the agent | Check that `TG_TARGET` points at the agent's pane (`tmux list-panes -a`), and that the agent is running there. |
| `The agent session is not reachable (session not running)` | The pane is gone. Start the agent in that pane. |
| `agent busy or unsent input did not clear` | The agent was busy, or text was typed in its prompt, for longer than `TG_COMPOSER_WAIT_MS`. Send the message again when it is idle. |
| The wrong profile is used, or none is found | Set `TG_PROFILE` to the agent's name, or `generic`. Restart the relay after starting the agent. |
| The agent gets the message but `tg-reply` fails with "command not found" | Use the full path to `bin/tg-reply` in the agent's `AGENTS.md`. |
| `Voice notes unavailable` | `VOICE_BACKEND` is `none`, or the backend is not set up. The log names the reason. |
| `Status needs the firstmate extra` | `/status` is a firstmate feature. Set `TG_FIRSTMATE=on` and `FM_HOME` if you want it. |
| `TG_BACKEND "herdr" needs the firstmate extra` | Set `TG_FIRSTMATE=on`, or use `TG_BACKEND=tmux`. |
| macOS: the service does not start | macOS has no `systemd --user`. Run the relay in a terminal or tmux window. See [Running it](#running-it). |

## Running it

- **Linux with systemd --user:** `./install.sh --now`. The unit is written to
  `~/.config/systemd/user/telegram-relay.service`, with this checkout's path and your `bun`.
  Logs: `journalctl --user -u telegram-relay -f`. Stop: `systemctl --user stop telegram-relay`.
- **macOS:** `install.sh` writes the config but does not install a service. Run the relay in a
  terminal or tmux window:

  ```sh
  set -a; . ~/.config/telegram-relay/relay.env; set +a
  cd ~/telegram-relay && ~/.bun/bin/bun run src/main.ts
  ```

  Or write a launchd agent yourself. This path was not tested on macOS.
- **Foreground, for a first look:** the same commands as above, from the checkout.

Switch it off with `systemctl --user disable --now telegram-relay`. Nothing is removed from Telegram.
Messages sent while the relay is off wait at Telegram for up to about 24 hours, and are read when it
starts again.

## Tests

```sh
bun test
```

The tests use fakes for Telegram, the agent pane (a fake tmux), the session and the inbox. They cover
the allowlist, message splitting, profile detection and screen classification, the tmux session
(typing, submitting, the generic idle-wait), waiting for terminal input, the session-down fallback,
voice handling, `/status`, reply targeting, token redaction, attachments, and config migration. They
talk to nothing real.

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
