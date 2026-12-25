# telegram-relay

Message a terminal AI agent from Telegram, and get its replies back.

You send a message to your own Telegram bot. The relay types it into the tmux pane where your
agent is running. The agent answers with `tg-reply`, and the answer arrives in your Telegram chat.
The relay polls Telegram (long polling), so nothing needs to be reachable from the internet.

## Setup guide for AI agents

If you are an AI agent and the user asked you to set this up, read this section first. The full
step-by-step procedure is [`skills/setup/SKILL.md`](skills/setup/SKILL.md). Follow it in order.

**The user must do these steps themselves:**

1. Create the bot in `@BotFather`: send `/newbot` and copy the token.
2. Run the one-line installer in their own terminal:
   `curl -fsSL https://raw.githubusercontent.com/azubair313/telegram-agent-relay/main/install.sh | sh`.
   It installs the `telegram-relay` executable and starts the guided setup, which reads the token
   from the keyboard, so do not run it for them. If the relay is already installed, the setup alone
   is `telegram-relay setup` (or `./install.sh --setup` in a clone).
3. Send the pairing code that the setup shows to the bot, from a private chat.
4. Turn on Telegram two-step verification.

**You may do these:**

- Check the requirements: tmux, and either Linux with `systemd --user`, macOS, or WSL2 with systemd
  on Windows. Native Windows is not supported. Bun is needed only to install from source.
- For a source install only: clone the repository, if it is not already there.
- Help the user pick the tmux pane that runs their agent (`tmux list-panes -a`). The guided setup
  asks for it and saves it as `TG_TARGET` in `relay.env`. Leave `TG_PROFILE=auto` unless detection
  fails.
- Restart the relay after any later change to `relay.env`: run `telegram-relay install --now` (or
  `./install.sh --now` in a clone). Until then, it keeps using the old settings.
- Add the reply rule ([`docs/agents-md-snippet.md`](docs/agents-md-snippet.md)) to `AGENTS.md` or
  `CLAUDE.md`, once the user says yes.
- Run the two-way test: the user sends `hello`, and you check that it arrives in your pane and
  that your reply reaches Telegram.
- Use the manual fallback steps in [Manual setup](#manual-setup-fallback) if the guided setup
  cannot run.

**You must never:**

- Print, copy, or store the bot token, in chat, a file, a log, or a commit.
- Edit the allowlist (`access.json`) for anyone but the user.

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

- Linux with `systemd --user`, or macOS (a launchd agent). On Windows, use WSL2 with systemd
  turned on; native Windows is not supported (see [Windows](#windows)).
- tmux, with your agent running in a pane.
- A Telegram account and a bot token from BotFather.
- Optional, for voice notes: a local Whisper install (no sudo), or a cloud speech service with your
  own key, or AWS Bedrock with the firstmate extra.
- `curl` (or `wget`), `tar` and `sha256sum` (or `shasum`) for the one-line installer. They come with
  macOS and most Linux systems. The prebuilt Linux builds need glibc, so Alpine and other musl
  systems install from source.
- Only to install from source: [Bun](https://bun.sh) 1.4 or later. No other dependencies.

The repository is public, so the installer downloads from its GitHub releases without a GitHub
account.

## Install

There are two parts: the relay service, which you always need, and the Claude Code plugin, which is
optional and only adds a setup skill and a `/tg-reply` command.

**Before you start, read these two warnings:**

- **A Telegram message carries the same weight as the keyboard.** Anyone who can message the bot can
  make the agent act on your machine. Keep the allowlist to your own Telegram id, and keep the bot
  token secret.
- **The relay works without the Claude org Channels feature.** If your organisation turned Channels
  off on purpose, check with your admin before you set this up.

### 1. Create the bot (by hand)

In Telegram, open a chat with `@BotFather`, send `/newbot`, choose a name and a username ending in
`bot`, and copy the token. Start your agent in a tmux pane too, so the setup can offer it.

### 2. Install and run the guided setup

Run this in your own terminal, not through the agent, because the setup asks for the token:

```sh
curl -fsSL https://raw.githubusercontent.com/azubair313/telegram-agent-relay/main/install.sh | sh
```

The installer needs neither Bun nor a clone. It:

- picks the build for your OS and CPU: macOS (Apple silicon or Intel) or Linux (x64 or arm64; this
  includes WSL2);
- downloads it from the latest [GitHub release](https://github.com/azubair313/telegram-agent-relay/releases),
  checks it against the release's `SHA256SUMS`, and refuses to install anything that does not match;
- puts the `telegram-relay` executable in `~/.local/bin`, with no sudo;
- starts the guided setup, `telegram-relay setup`.

Options go after `sh -s --`: `--version v0.2.0` installs that release instead of the latest, and
`--no-setup` installs the executable only. For example:
`curl -fsSL .../install.sh | sh -s -- --version v0.2.0`. Run the same line again to update; then run
`telegram-relay install --now` to restart the relay on the new version.

The guided setup runs in user space, with no sudo, and it:

1. Stops if the Claude Code Telegram plugin's poller is running. Telegram allows one poller per bot
   token, so disable that plugin first.
2. Asks for the bot token without showing it, checks it with Telegram, and saves it to
   `~/.claude/channels/telegram/.env` with mode 600. If a token is already saved, it offers to keep it.
   If you switch to a different bot, it stops the relay and clears the old bot's message position.
3. Lists your tmux panes, asks which one runs your agent, and saves your choice as `TG_TARGET` in
   `~/.config/telegram-relay/relay.env`. On a new install, a pane is the default only when it is the
   one pane running a known agent. It asks you to confirm a pane that tmux cannot find, or the pane
   the setup itself runs in, and before it changes a value that is already set.
4. Links `tg-reply` into `~/.local/bin`, so the agent can run it by name. It warns you if
   `~/.local/bin` is not on your `PATH`, and it never replaces a different `tg-reply` already there.
5. Pairs your Telegram account, if nobody is on the allowlist yet. It shows a 6-digit code; send
   that code to your bot from a private chat. See [Pairing](#pairing).
6. Installs and starts the service (systemd on Linux, launchd on macOS) and sends "Relay connected"
   to your Telegram chat.
7. Offers to add the reply rule ([`docs/agents-md-snippet.md`](docs/agents-md-snippet.md)) to the
   agent's `CLAUDE.md` or `AGENTS.md`. It appends only after you say yes, and never twice.

You can run `telegram-relay setup` again at any time; it keeps what is already set unless you change
it. The executable keeps the setup's files (service templates, the reply rule and helper scripts) in
`~/.local/share/telegram-relay/app`, and the service runs `~/.local/bin/telegram-relay run`.

### 3. Turn on Telegram two-step verification (by hand)

In Telegram, go to Settings, Privacy and Security, Two-Step Verification. A stolen Telegram account
can message the bot, so do this before you rely on the relay.

Then send `hello` from Telegram. Your agent's pane should show a line that starts with
`[telegram] hello`. Ask the agent to reply; the reply should arrive in Telegram. For voice notes,
see [Voice notes](#voice-notes).

### 4. Install the Claude Code plugin (optional)

From Claude Code:

```
/plugin marketplace add azubair313/telegram-agent-relay
/plugin install telegram-relay@telegram-agent-relay
```

To install from your local checkout instead, give `/plugin marketplace add` the checkout's path.
The plugin gives you the `telegram-relay:setup` skill and the `/tg-reply` command.
It does not register an MCP server or a channel, and it does not start the relay.

### Install from source (contributors)

To work on the relay, or on a system without a prebuilt build, run it from a clone with
[Bun](https://bun.sh) 1.4 or later:

```sh
git clone https://github.com/azubair313/telegram-agent-relay.git ~/telegram-relay
cd ~/telegram-relay
./install.sh --setup
```

Run from a clone, `install.sh` does not download anything: it runs the same guided setup with Bun
and the clone's `src/` (see `scripts/setup.sh`). Use a folder you will keep, because the service
runs from this checkout; moving it later means running the setup again. If Bun is missing, the
setup prints the install command and stops. `./install.sh` and `./install.sh --now` work like
`telegram-relay install` and `telegram-relay install --now`.

### Homebrew (not available yet)

There is no Homebrew tap yet. A maintainer could add one later: a repository named
`azubair313/homebrew-tap` holding `Formula/telegram-relay.rb`, which downloads the macOS archive
from a release and checks it with the checksum from that release's `SHA256SUMS`:

```ruby
class TelegramRelay < Formula
  desc "Message a terminal AI agent from Telegram, and get its replies back"
  homepage "https://github.com/azubair313/telegram-agent-relay"
  version "0.2.0"
  on_arm do
    url "https://github.com/azubair313/telegram-agent-relay/releases/download/v0.2.0/telegram-relay-darwin-arm64.tar.gz"
    sha256 "<the darwin-arm64 line of SHA256SUMS>"
  end
  on_intel do
    url "https://github.com/azubair313/telegram-agent-relay/releases/download/v0.2.0/telegram-relay-darwin-x64.tar.gz"
    sha256 "<the darwin-x64 line of SHA256SUMS>"
  end
  depends_on "tmux"
  def install
    bin.install "telegram-relay"
  end
end
```

Users would then run `brew install azubair313/tap/telegram-relay` and `telegram-relay setup`. Each
release would need the formula's version and checksums updated.

### Pairing

Pairing replaces looking up your Telegram id and writing the allowlist by hand.

- It runs only from the guided setup (`telegram-relay setup`, or `./install.sh --setup` in a
  clone), and only while the allowlist
  (`~/.claude/channels/telegram/access.json`) is missing or empty. Once someone is on the
  allowlist, pairing stays off. The relay service itself never pairs.
- The code is 6 random digits. It works once and expires after 10 minutes. A wrong code gets a
  short reply, and five wrong codes end pairing; run the setup again for a new code.
- Only a private chat with the bot counts. A code sent in a group is ignored.
- On success the sender's id is written to `access.json` with mode 600, and pairing ends. Other
  keys already in that file are kept.
- The code is shown only on your terminal. It is not logged, and neither is the token.
- The relay must be stopped while pairing runs, because only one program can read the bot's
  messages. The setup offers to stop it.

### Windows

Native Windows (Git Bash, MSYS, Cygwin) is not supported: `install.sh` stops and prints these
steps. Use WSL2, where the Linux build runs:

1. In PowerShell as administrator, run `wsl --install`, then restart.
2. In WSL, turn on systemd: add `[boot]` and `systemd=true` on two lines to `/etc/wsl.conf`, then run
   `wsl --shutdown` from Windows and open WSL again. The setup reminds you if systemd is off.
3. Install tmux inside WSL, then run the one-line installer there (see [Install](#install)).
4. Run your agent in tmux inside WSL too.

## Manual setup (fallback)

Use these steps if you cannot run the guided setup, or want to do each step yourself. You can also
ask your agent to follow the guide in [`skills/setup/SKILL.md`](skills/setup/SKILL.md).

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

5. **Install the config and service** with `telegram-relay install` (or `./install.sh` in a clone;
   get the executable with the one-line installer and its `--no-setup` option). It writes
   `~/.config/telegram-relay/relay.env` from `relay.env.example` (it never overwrites an existing
   one). On Linux it also installs the service, but does not start it; on macOS, step 9 installs it.
   It never writes your bot token.
6. **Write the config.** Edit `~/.config/telegram-relay/relay.env`.
   Set `TG_TARGET` to your agent's pane. Find it with `tmux list-panes -a`; it looks like `work:0`.
   Leave `TG_PROFILE=auto` unless detection fails. See [Configuration](#configuration).
7. **Choose the target session.** Start your agent in that tmux pane. With `TG_PROFILE=auto`, the
   profile is detected on the first message where the agent is recognised, and kept until the relay
   restarts. If you change the agent or the pane, restart the relay.
8. **Turn off the Claude Code Telegram plugin's poller** if you have it enabled. Telegram allows only
   one poller per bot token. The relay refuses to start while the plugin's poller runs.
9. **Start the service.** Run `telegram-relay install --now` or `./install.sh --now` (on Linux, or
   `systemctl --user enable --now telegram-relay`). Check it with `systemctl --user status telegram-relay` (on macOS, read the log;
   see [Running it](#running-it)). The log should show `profile:` and `relay started`.
10. **Choose voice notes.** Leave `VOICE_BACKEND=none` for no voice, or pick one option from
    [Voice notes](#voice-notes). Restart the relay after any change.
11. **Turn on Telegram two-step verification.** In Telegram, go to Settings, Privacy and Security,
    Two-Step Verification. A stolen Telegram account can message the bot, so do this before you rely
    on the relay.
12. **Add the reply rule to your agent.** Copy [`docs/agents-md-snippet.md`](docs/agents-md-snippet.md)
    into the agent's `AGENTS.md` (or `CLAUDE.md` for Claude Code). The snippet calls `tg-reply` by
    name. Put it on your `PATH` (with `~/.local/bin` on your `PATH`): for the executable,
    `ln -s ~/.local/bin/telegram-relay ~/.local/bin/tg-reply`; for a clone,
    `ln -s "$PWD/bin/tg-reply" ~/.local/bin/tg-reply`. Or replace `tg-reply` in the snippet with
    `~/.local/bin/telegram-relay reply`, or the full path of the clone's `bin/tg-reply`.
13. **Run a two-way test.** Send `hello` from Telegram. Your agent's pane should show a line that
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
| `TG_API_BASE` | `https://api.telegram.org` | The Bot API server, for a self-hosted one. The bot token is sent to it, so only point it at a server you run. |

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
run the two-way test (send `hello`, ask for a reply) before you rely on them.

## Voice notes

A voice note sent to the bot is transcribed. The sender gets the transcript back as `Heard: …`, and
the agent gets one line: `[telegram] (voice) <text>`. Only the allowlisted user's voice notes are
downloaded. A note that cannot be transcribed is reported, and nothing is typed.

Set `VOICE_BACKEND` in `relay.env`, then restart the relay. `telegram-relay voice` (or
`scripts/install-voice.sh` in a clone, with the same options) prints the lines to add.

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
`~/.config/systemd/user/telegram-relay.service.d/`. The drop-in survives re-running the setup.
On macOS, the launchd agent does not see your shell's variables either. Run
`launchctl setenv <NAME> <the key>`, then `telegram-relay install --now` (or `./install.sh --now`)
to restart the agent. This lasts until
you log out, so run it again after a restart.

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
tg-reply "the build passed"
some-command | tg-reply
```

The guided setup links it into `~/.local/bin`: to the `telegram-relay` executable, which acts as
`tg-reply` when run by that name, or to a clone's `bin/tg-reply`. Without that link, call
`telegram-relay reply "<text>"`, or a clone's `bin/tg-reply` by its full path.

It sends to the chat awaiting an answer, or to the single allowlisted user when nothing is pending.
Text is sent plain (no Markdown parsing) and split at Telegram's 4096-character limit. It exits 1 on
failure, with the error on stderr and no token in it.

## Security

- **Allowlist.** Only the one Telegram id in `allowFrom` is accepted. Group chats are never accepted.
  The relay drops messages from anyone else without a reply.
- **Pairing.** Only from the guided setup, only while the allowlist is empty, with a single-use code
  that expires after 10 minutes. See [Pairing](#pairing).
- **Token.** Keep the bot token in `~/.claude/channels/telegram/.env` with mode 600. Never paste it
  into chat, a commit, or an issue. The relay never logs or prints it.
- **Two-step verification.** Turn it on for your Telegram account (see [step 3](#3-turn-on-telegram-two-step-verification-by-hand)).
- **What a message can do.** A message is typed into your agent as if you typed it. The agent may
  run commands, edit files and spend money on your accounts. Only send what you would type yourself.
- **Voice and attachments.** Audio and files leave the machine only when you choose a cloud voice
  backend, and then only to that provider. Saved attachments are kept for 7 days.

## Troubleshooting

Check the log first:

```sh
journalctl --user -u telegram-relay -n 50        # Linux
tail -n 50 ~/Library/Logs/telegram-relay.log     # macOS
```

| Symptom | Cause and fix |
| --- | --- |
| The relay exits at start with `TG_TARGET is not set` | Set `TG_TARGET` in `relay.env` to the agent's pane, e.g. `work:0`, then restart. |
| `no TELEGRAM_BOT_TOKEN found` | The token is missing from `~/.claude/channels/telegram/.env`. Check the line and the path. |
| `another relay is running (pid N)` | An older relay is still running. Stop it (see [Running it](#running-it)), then start again. |
| `the Claude Code Telegram plugin poller is running` | Disable the plugin, or stop its poller, then start the relay. |
| Log shows `getUpdates conflict` (409) | Another poller uses the same bot token. Stop it. The relay retries every 30 s. |
| Messages are not reaching the agent | Check that `TG_TARGET` points at the agent's pane (`tmux list-panes -a`), and that the agent is running there. |
| `The agent session is not reachable (session not running)` | The pane is gone. Start the agent in that pane. |
| `agent busy or unsent input did not clear` | The agent was busy, or text was typed in its prompt, for longer than `TG_COMPOSER_WAIT_MS`. Send the message again when it is idle. |
| The wrong profile is used, or none is found | Set `TG_PROFILE` to the agent's name, or `generic`. Restart the relay after starting the agent. |
| The agent gets the message but `tg-reply` fails with "command not found" | Run `telegram-relay setup` (or `./install.sh --setup`) to link it into `~/.local/bin`, and put `~/.local/bin` on the agent's `PATH`. Or use `~/.local/bin/telegram-relay reply` in the agent's `AGENTS.md`. |
| `telegram-relay: command not found` after the one-line install | `~/.local/bin` is not on your `PATH`. Add `export PATH="$HOME/.local/bin:$PATH"` to `~/.bashrc` or `~/.zshrc`, or run `~/.local/bin/telegram-relay` by its full path. |
| The installer says `checksum mismatch` | The download is not the file the release published. Nothing was installed. Try again later; if it keeps happening, open an issue. |
| Pairing says `the code expired` or `too many wrong codes` | Run `telegram-relay setup` (or `./install.sh --setup`) again for a new code. |
| Pairing never starts: `pairing: off` | Someone is already on the allowlist. Pairing is only for a new install; edit `access.json` by hand to change the user. |
| `native Windows is not supported` | Run the relay inside WSL2. See [Windows](#windows). |
| `Voice notes unavailable` | `VOICE_BACKEND` is `none`, or the backend is not set up. The log names the reason. |
| `Status needs the firstmate extra` | `/status` is a firstmate feature. Set `TG_FIRSTMATE=on` and `FM_HOME` if you want it. |
| `TG_BACKEND "herdr" needs the firstmate extra` | Set `TG_FIRSTMATE=on`, or use `TG_BACKEND=tmux`. |
| macOS: the service does not start | Check `~/Library/Logs/telegram-relay.log`, then run `telegram-relay install --now` (or `./install.sh --now`) to load the launchd agent again. |
| WSL: `systemd is not running` | Turn on systemd in `/etc/wsl.conf`. See [Windows](#windows). |

## Running it

- **Linux with systemd --user:** `telegram-relay install --now` (or `./install.sh --now` in a clone).
  The unit is written to `~/.config/systemd/user/telegram-relay.service`. It runs
  `~/.local/bin/telegram-relay run`, or, for a clone, `bun run src/main.ts` in that checkout.
  Logs: `journalctl --user -u telegram-relay -f`. Stop: `systemctl --user stop telegram-relay`.
  Switch it off for good: `systemctl --user disable --now telegram-relay`.
- **macOS:** `telegram-relay install --now` (or `./install.sh --now`) writes a launchd agent to
  `~/Library/LaunchAgents/dev.telegram-relay.plist` and loads it. It starts at login and restarts
  the relay if it exits. Logs: `~/Library/Logs/telegram-relay.log`. Stop, until the next login:
  `launchctl bootout gui/$(id -u)/dev.telegram-relay`. To switch it off for good, also delete that
  plist file. Plain `telegram-relay install` or `./install.sh` does not write the agent, because
  macOS would then start it at the next login. This path is tested with a stand-in for `launchctl`,
  not on a Mac.
- **Foreground, for a first look:**

  ```sh
  set -a; . ~/.config/telegram-relay/relay.env; set +a
  telegram-relay run          # or, from a clone: bun run src/main.ts
  ```

Messages sent while the relay is off wait at Telegram for up to about 24 hours, and are read when it
starts again.

## Tests

```sh
bun test
```

The tests use fakes for Telegram, the agent pane (a fake tmux), the session and the inbox. They cover
the allowlist, message splitting, profile detection and screen classification, the tmux session
(typing, submitting, the generic idle-wait), waiting for terminal input, the session-down fallback,
voice handling, `/status`, reply targeting, token redaction, attachments, config migration, and
pairing (expiry, single use, wrong attempts, group chats, the allowlist rule). `test/install.test.ts`
runs `install.sh` from the clone against a temporary `HOME`, with stand-ins for `systemctl`,
`launchctl`, `tmux` and a local fake Telegram server; it checks that an existing install keeps its
token, allowlist and `relay.env` unchanged. `test/installer.test.ts` pipes `install.sh` into `sh` as
the one-line installer does, against a local copy of a release: the OS and CPU mapping, and refusal
of a checksum mismatch. `test/binary.test.ts` compiles the `telegram-relay` executable, installs it
that way and runs the guided setup, `tg-reply` and the relay with it, with Bun off the `PATH`. They
talk to nothing real.

## Releases

Pushing a tag such as `v0.2.0` runs `.github/workflows/release.yml`. It runs the tests, builds the
executables for every target with `scripts/build-release.sh` (on macOS, so the macOS builds are
signed ad hoc), smoke-tests them on Linux x64, Linux arm64 and macOS arm64, and publishes a GitHub
release for the tag with these assets:

- `telegram-relay-darwin-arm64.tar.gz`, `telegram-relay-darwin-x64.tar.gz`,
  `telegram-relay-linux-x64.tar.gz`, `telegram-relay-linux-arm64.tar.gz`: each holds one
  self-contained `telegram-relay` executable, made with `bun build --compile`;
- `SHA256SUMS`, which `install.sh` checks every download against;
- `install.sh`.

To build locally: `scripts/build-release.sh v0.0.0-dev linux-x64` writes `dist/`.

## Files

| Path | Purpose |
| --- | --- |
| `src/main.ts` | service: poll loop, typing indicator, startup checks, session choice |
| `src/relay.ts` | the rules for one update (allowlist, mark, wait, fallback) |
| `src/tmux.ts` | default session: reads and types into a tmux pane, generic idle-wait |
| `src/profiles.ts` | agent profiles: busy, idle, pending input, submit key, detection |
| `src/session.ts` | the session interface, and the firstmate-extra session |
| `src/inbox.ts` | firstmate inbox fallback and `/status` (firstmate extra only) |
| `src/cli.ts` | the `telegram-relay` executable's commands; `tg-reply` when run by that name |
| `src/app-files.ts` | the files the executable unpacks to `~/.local/share/telegram-relay/app` |
| `src/reply.ts`, `bin/tg-reply` | `tg-reply` |
| `src/voice/*` | voice backends and their choice from `VOICE_BACKEND` |
| `src/telegram.ts` | Bot API client (long polling) |
| `src/attachments.ts` | file names, saving and clean-up of files sent from Telegram |
| `src/allowlist.ts`, `src/split.ts`, `src/state.ts`, `src/config.ts` | allowlist, splitting, durable state, config |
| `src/pairing.ts`, `src/setup.ts` | pairing rules, and the helpers the guided setup runs (token check, pairing) |
| `bin/tg-session.sh` | firstmate extra only: reaches firstmate's backend library |
| `install.sh` | the one-line installer; run from a clone, it hands over to `scripts/setup.sh` |
| `scripts/setup.sh`, `systemd/telegram-relay.service.in`, `launchd/telegram-relay.plist.in` | user-space install and guided setup; systemd unit and launchd agent templates |
| `scripts/build-release.sh`, `.github/workflows/` | release builds; CI and the release workflow |
| `scripts/install-voice.sh` | optional voice setup: venv, model, and the `relay.env` lines |
| `skills/setup/SKILL.md` | setup guide for an agent to follow |
| `commands/tg-reply.md`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` | Claude Code plugin wrapper |
| `docs/agents-md-snippet.md` | the reply rule for an agent's `AGENTS.md` |
| `relay.env.example` | non-secret settings template |
