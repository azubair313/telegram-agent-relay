# Install

The short version is in the [README quick start](../README.md#quick-start). This page has the details.

## Requirements

- Linux with `systemd --user`, or macOS (a launchd agent). On Windows, use WSL2 with systemd
  turned on; native Windows is not supported (see [Windows](#windows)).
- tmux. The guided setup offers to install it if it is missing (see [tmux](#tmux)). You do not
  need to know how to use it: the launcher runs your agent in tmux for you.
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

**Before you start, read [Before you install](security.md#before-you-install).** Anyone who can message
the bot can make the agent act on your machine, and some organisations need an admin check first.

### 1. Create the bot (by hand)

In Telegram, open a chat with `@BotFather`, send `/newbot`, choose a name and a username ending in
`bot`, and copy the token. If you use tmux and want the relay to reach a pane that already runs
your agent, start the agent there now, so the setup can offer it.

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
`curl -fsSL .../install.sh | sh -s -- --version v0.2.0`. To update later, see [Update](#update).

The guided setup runs in user space, with no sudo unless you agree to install tmux with it, and it:

1. Stops if the Claude Code Telegram plugin's poller is running. Telegram allows one poller per bot
   token, so disable that plugin first.
2. Asks for the bot token without showing it, checks it with Telegram, and saves it to
   `~/.claude/channels/telegram/.env` with mode 600. If a token is already saved, it offers to keep it.
   If you switch to a different bot, it stops the relay and clears the old bot's message position.
3. If tmux is missing, shows the command that installs it and asks before it runs it. See
   [tmux](#tmux).
4. Asks how the relay reaches your agent, and saves the answer as `TG_TARGET` in
   `~/.config/telegram-relay/relay.env`:
   - `L`, the launcher (`TG_TARGET=launcher`): you start your agent with `tgrelay claude` (or any
     agent command), and the relay follows it. See [The launcher](launcher.md#the-launcher).
   - A tmux pane from the list, or a tmux target such as `work:0`, if you already run your agent in
     tmux.

   On a new install, the default is the one pane running a known agent, or the launcher when no pane
   runs one. It asks you to confirm a pane that tmux cannot find, or the pane the setup itself runs
   in, and before it changes a value that is already set.
5. Links `tg-reply` and `tgrelay` into `~/.local/bin`, so you and the agent can run them by name. It
   warns you if `~/.local/bin` is not on your `PATH`, and it never replaces a different command
   already there.
6. Pairs your Telegram account, if nobody is on the allowlist yet. It shows a 6-digit code; send
   that code to your bot from a private chat. See [Pairing](launcher.md#pairing).
7. Installs and starts the service (systemd on Linux, launchd on macOS) and sends "Relay connected"
   to your Telegram chat.
8. Offers to add the reply rule ([`docs/agents-md-snippet.md`](agents-md-snippet.md)) to the
   agent's `CLAUDE.md` or `AGENTS.md`. It appends only after you say yes, and never twice.
9. Asks "Join a bridge room?" Paste an invite code to join one, or press Enter to skip; skipping
   changes nothing. See [Bridge room](bridge-room.md).

You can run `telegram-relay setup` again at any time; it keeps what is already set unless you change
it. The executable keeps the setup's files (service templates, the reply rule and helper scripts) in
`~/.local/share/telegram-relay/app`, and the service runs `~/.local/bin/telegram-relay run`.

### 3. Turn on Telegram two-step verification (by hand)

In Telegram, go to Settings, Privacy and Security, Two-Step Verification. A stolen Telegram account
can message the bot, so do this before you rely on the relay.

If you chose the launcher, start your agent now, from the folder you want it to work in:

```sh
tgrelay claude
```

Then send `hello` from Telegram. Your agent should show a line that starts with
`[telegram] hello`. Ask the agent to reply; the reply should arrive in Telegram. For voice notes,
see [Voice notes](voice-and-attachments.md#voice-notes).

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

### Update

An executable installed with the one-line installer updates itself:

```sh
telegram-relay update
```

It downloads the latest release for your OS and CPU, checks it against the release's `SHA256SUMS`
(and refuses anything that does not match), replaces the executable in place, and restarts the relay
service (systemd `--user` or launchd) if it is running. It prints the old and the new version. Your
`relay.env`, bot token and pairing are not touched. If the service is stopped, it stays stopped; if no
service is installed, it says so. Running it again on the latest release changes nothing.
If it cannot tell whether the service is running, or cannot restart it, it prints the command to run.
It does not touch the reply rule in your `AGENTS.md` or `CLAUDE.md`: if you use group mentions, see
[Group mentions](configuration.md#group-mentions) for the paragraph to add, and if you join a bridge
room, see [Join](bridge-room.md#3-join-each-relay).

A source install (a clone run with Bun) has no executable to replace, and says so: update it with
`git pull`, then `./install.sh --now`. To install an older release, run the installer with
`--version`.

### tmux

The relay types into the agent through tmux, so tmux must be installed. The guided setup checks,
and when it is missing, shows the command and asks before it runs it:

- macOS: `brew install tmux`, when Homebrew is installed. Otherwise it tells you to install Homebrew
  first.
- Linux: the system package manager, for example
  `sudo apt-get update && sudo apt-get install -y tmux`. It also knows `dnf`, `yum`, `pacman`,
  `zypper` and `apk`. As a normal user this runs through `sudo`, which may ask for your password.

It never installs anything without a yes. `telegram-relay install` (or plain `./install.sh`)
only prints the command.

### Windows

Native Windows (Git Bash, MSYS, Cygwin) is not supported: `install.sh` stops and prints these
steps. Use WSL2, where the Linux build runs:

1. In PowerShell as administrator, run `wsl --install`, then restart.
2. In WSL, turn on systemd: add `[boot]` and `systemd=true` on two lines to `/etc/wsl.conf`, then run
   `wsl --shutdown` from Windows and open WSL again. The setup reminds you if systemd is off.
3. Run the one-line installer inside WSL (see [Install](#install)). Its guided setup offers to install
   tmux.
4. Run your agent inside WSL too, for example with `tgrelay claude`.
