---
name: telegram-relay-setup
description: Set up the Telegram relay so the user can message their terminal agent session (tmux) from Telegram and get replies. Use when the user asks to set up, install, configure, or test the Telegram relay, or to message their agent from Telegram.
---

# Set up the Telegram relay

The relay lets one Telegram user talk to one terminal agent session. Messages from Telegram are
typed into the agent. Replies are sent back with `tg-reply`. The agent runs in tmux: either started
by the launcher (`tgrelay claude`), which needs no tmux knowledge, or in a tmux pane the user picks.

**Prefer the guided setup.** Ask the user to create the bot (step 1 below), and then run this in
their own terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/azubair313/telegram-agent-relay/main/install.sh | sh
```

It needs neither Bun nor a clone: it downloads the `telegram-relay` executable for their OS and
CPU from the latest GitHub release, checks its SHA-256 checksum, puts it in `~/.local/bin`, and
starts the guided setup. If `telegram-relay` is already installed, the setup alone is
`telegram-relay setup`. From a clone of this repository, `./install.sh --setup` runs the same setup
with Bun instead.

The setup asks for the token without showing it, offers to install tmux if it is missing
(and asks before it runs anything with sudo), asks whether to use the launcher (`L`) or which tmux pane runs the
agent (not the pane the setup runs in), links `tg-reply` and `tgrelay` into `~/.local/bin`, pairs
their Telegram account with a one-time code sent to the bot (only while the allowlist is empty),
starts the service (systemd on Linux, launchd on macOS), sends a "Relay connected" test
message, offers to add the reply rule to the agent's `CLAUDE.md` or `AGENTS.md`, and asks for an
optional bridge room invite code (Enter skips it; see `docs/bridge-room.md`). Do not run it
for them: it reads the token from the keyboard.
If they chose the launcher, ask them to start the agent in their own terminal with
`tgrelay claude` (or `tgrelay codex`, `tgrelay gemini`, any agent command): it opens the agent in
that terminal. Afterwards, do steps 7 (voice) and 8 (two-step verification) with them, then the
test in step 10.
On native Windows, tell them to use WSL2; `install.sh` prints the steps.
In the steps below, `telegram-relay install --now` and `telegram-relay voice` are the executable's
forms of a clone's `./install.sh --now` and `scripts/install-voice.sh`.

Use the manual steps below only if the guided setup cannot run. Follow them in order. Stop and
ask the user when a step needs them: creating the bot, reading their own Telegram id, or choosing
an option. Never print, copy or store the bot token: not in chat, a file, a log or a commit.

**Check the requirements first:** tmux (`tmux -V`; the guided setup offers to install it), and an OS
the relay supports: Linux with `systemd --user`, macOS, or WSL2 with systemd on Windows. Native
Windows is not supported. Bun 1.4 or later (`bun --version`) is needed only for an install from a clone.

**Warnings to give the user before step 1:**

- A Telegram message carries the same weight as the keyboard. Anyone who can
  message the bot can make the agent act on this machine. Keep the allowlist to the one user.
- The relay works without the Claude org Channels feature. If the user's organisation turned
  Channels off on purpose, ask the admin before setting this up.
- Only terminal agents are supported, started with `tgrelay` or running in a tmux pane. Agents
  that run only in a desktop or IDE window cannot receive input from the relay.

## 1. Create the bot with BotFather

Ask the user to do this in Telegram:

1. Open a chat with `@BotFather` and send `/newbot`.
2. Choose a display name and a username that ends in `bot`.
3. Copy the token BotFather gives. The user keeps it. Do not ask them to paste it into chat.

The token goes in `~/.claude/channels/telegram/.env` as a line `TELEGRAM_BOT_TOKEN=...`.
Ask the user to create or edit that file themselves. Then check the file mode is private:
`chmod 600 ~/.claude/channels/telegram/.env`.

## 2. Find the user's Telegram id

The allowlist needs the numeric id of the one user who may send messages.

1. Ask the user to message `@userinfobot` on Telegram. It replies with their id.
2. Ask them to write the number back to you. It is a positive integer.

Do not use a group chat id. Group ids are negative and are never admitted.

## 3. Write the config

Write the config template with `telegram-relay install` (or `./install.sh` from a clone). It writes
`~/.config/telegram-relay/relay.env` from `relay.env.example` and never overwrites an existing one;
if the user already has one, edit it in place. Get the executable first, if needed, with the
one-line installer above, ending in `| sh -s -- --no-setup` instead of `| sh`.

Create the access file for the Claude Telegram channel with the user's id. Its
content is exactly:

```json
{"allowFrom": ["<the user id from step 2>"]}
```

Save it to `~/.claude/channels/telegram/access.json`. Keep the id as a JSON string or number,
and keep only that one id in the list. Never add or change an id for anyone but the user. The
guided setup writes this file through pairing instead, so skip this step there.

## 4. Choose the target session

1. Ask the user whether they use tmux. If not, use the launcher: set `TG_TARGET=launcher` in
   `~/.config/telegram-relay/relay.env`, link the command with
   `ln -s ~/.local/bin/telegram-relay ~/.local/bin/tgrelay` (or, for a clone,
   `ln -s <the checkout>/bin/tgrelay ~/.local/bin/tgrelay`), and ask the user to start the agent
   in their own terminal with `tgrelay claude` (or another agent command). The relay follows that
   session by name, also after the agent is restarted with `tgrelay`.
2. Otherwise, ask which tmux pane runs their agent. Run `tmux list-panes -a` and let them pick.
   The target looks like `work:0`. Set `TG_TARGET` in `relay.env` to that target.
3. Set `TG_PROFILE`. Use `auto` unless detection fails. With the launcher, `auto` takes the
   profile from the agent command. The profiles are `claude-code`, `codex`,
   `gemini`, `opencode`, `aider` and `cursor`. Use `generic` for any other terminal agent. The
   generic mode waits until the screen stops changing before it types.
4. Leave `TG_FIRSTMATE=off` unless the user runs the firstmate supervisor.

Restart the relay after any change to `relay.env`. With `auto`, the relay keeps trying to detect the
agent until it sees it, so the agent may start after the relay.

## 5. Stop the other Telegram poller

Telegram allows one poller per bot token. The Claude Code Telegram plugin is another poller.
If it is enabled, disable it in the user's settings, and stop any running copy. The relay refuses
to start while that plugin's `bot.pid` process is alive, and says so.

## 6. Install the service

```sh
telegram-relay install --now
```

From a clone, run `./install.sh --now` in the checkout instead. That needs Bun; if it reports
that Bun is missing, the user installs it with `curl -fsSL https://bun.sh/install | bash`, opens a
new shell, and runs the script again. On macOS either one installs and loads a launchd agent
instead of a systemd unit.

Check it: `systemctl --user status telegram-relay` and `journalctl --user -u telegram-relay -n 20`,
or on macOS `tail -n 20 ~/Library/Logs/telegram-relay.log`.
The log should show `profile:` and `relay started`. It must not show the token.

## 7. Choose voice notes

Ask the user which option they want. Set `VOICE_BACKEND` in `relay.env` to match.

- `none`: no voice notes. This is the default.
- `whisper-local`: transcribed on this machine. Run
  `telegram-relay voice --backend whisper-local --model small` (or `medium`, which is slower
  and better for less common languages). Audio stays on the machine.
- `openai-compatible`: a cloud service with the user's own key. Set `VOICE_API_BASE`,
  `VOICE_API_MODEL`, and `VOICE_API_KEY_ENV`, which names the environment variable holding the key.
  Never write the key into `relay.env`. The service does not see variables exported in the
  user's shell, so give the key to the service in a private drop-in: run
  `systemctl --user edit telegram-relay`, add the two lines `[Service]` and
  `Environment=<NAME>=<the key>` (where `<NAME>` is the value of `VOICE_API_KEY_ENV`), save, then
  `chmod 600 ~/.config/systemd/user/telegram-relay.service.d/override.conf`. The drop-in survives
  re-running the setup. On macOS, run `launchctl setenv <NAME> <the key>` and then
  `telegram-relay install --now`; this lasts until the user logs out.

Restart the relay after changing voice settings.

## 8. Turn on Telegram two-step verification

Ask the user to turn on two-step verification for their Telegram account (Settings, Privacy and
Security, Two-Step Verification). A stolen account can message the bot, so this matters as much as
the token. Confirm they have done it before continuing.

## 9. Add the reply rule to the agent

Add the snippet from `docs/agents-md-snippet.md` to the agent's instructions file: `AGENTS.md`,
or `CLAUDE.md` for Claude Code. Messages that start with `[telegram]` are answered with `tg-reply`.
If `tg-reply` is not on `PATH` (the guided setup links it into `~/.local/bin`), either link it
with `ln -s ~/.local/bin/telegram-relay ~/.local/bin/tg-reply` (or, for a clone,
`ln -s <the checkout>/bin/tg-reply ~/.local/bin/tg-reply`), or, in the copy you add, replace each
`tg-reply` command with `~/.local/bin/telegram-relay reply`, for example
`~/.local/bin/telegram-relay reply "the build passed"`.

## 10. Run a two-way test

1. Ask the user to send `hello` from Telegram to the bot.
2. Confirm the agent receives a line that starts with `[telegram] hello`.
3. Ask the agent to reply. The reply must arrive in Telegram.
4. Ask the user to send a voice note if voice is on. The reply shows `Heard: ...`.

If step 2 fails, check the log and the target. If step 3 fails, check that the agent has the
rule from step 9 and that `tg-reply` runs (`tg-reply "test"`).

Finish by telling the user what was set up: the target, the profile, the voice choice, and where
`relay.env` lives.
