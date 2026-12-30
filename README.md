<div align="center">

# telegram-relay

**Message your terminal AI agent from Telegram. Get its replies back in the same chat.**

[![Release](https://img.shields.io/github/v/release/azubair313/telegram-agent-relay)](https://github.com/azubair313/telegram-agent-relay/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/azubair313/telegram-agent-relay/ci.yml?branch=main&label=CI)](https://github.com/azubair313/telegram-agent-relay/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/azubair313/telegram-agent-relay)](LICENSE)
![Platforms](https://img.shields.io/badge/platform-Linux%20%7C%20macOS-blue)
![Agents](https://img.shields.io/badge/agents-Claude%20Code%20%7C%20Codex%20%7C%20Gemini%20%7C%20Aider%20%7C%20more-8A2BE2)

[Quick start](#quick-start) · [How it works](#how-it-works) · [Security](#security) · [Docs](#docs)

</div>

> [!WARNING]
> **A Telegram message has the same power as your keyboard.** Anyone who can message your bot can make
> the agent run commands, edit files and spend money on your machine and accounts. Only your own
> Telegram id is allowed, and the bot token must stay secret. Turn on Telegram two-step verification.
> Read [Security](docs/security.md) before you install.

<!-- Visual slot: demo GIF goes here in a later pass. -->

You send a message to your own Telegram bot. The relay types it into the terminal where your agent
is running. The agent answers with `tg-reply`, and the answer arrives in your Telegram chat. The
relay polls Telegram (long polling), so nothing needs to be reachable from the internet.

You do not need to know tmux: the launcher runs your agent in a tmux session for you. If you already
use tmux, you can point the relay at a pane instead.

> **Using an AI agent to set this up?** Point it at the [setup guide for AI agents](docs/setup-for-agents.md)
> and [`skills/setup/SKILL.md`](skills/setup/SKILL.md).

## Quick start

You need Linux (with `systemd --user`) or macOS, plus a Telegram account. On Windows, use WSL2 with
systemd turned on; see [Install](docs/install.md#windows).

1. **Create a bot.** In Telegram, message `@BotFather`, send `/newbot`, and copy the token.
2. **Install and pair.** Run this in your own terminal. It asks for the token and shows a one-time pairing code:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/azubair313/telegram-agent-relay/main/install.sh | sh
   ```

   Send the code to your bot from a private chat.
3. **Start your agent with the launcher**, from the folder you want it to work in:

   ```sh
   tgrelay claude        # or: tgrelay codex, tgrelay gemini, tgrelay aider --model x ...
   ```

Now send `hello` to your bot. Your agent shows a line that starts with `[telegram] hello`. Ask the
agent to reply; the reply arrives in the same chat.

<details>
<summary>Want to read the installer before you run it?</summary>

```sh
curl -fsSL https://raw.githubusercontent.com/azubair313/telegram-agent-relay/main/install.sh -o install.sh
less install.sh
sh install.sh
```

The installer picks the build for your OS and CPU, checks it against the release's `SHA256SUMS`, and
puts `telegram-relay` in `~/.local/bin` with no sudo. Prebuilt binaries are on the
[releases page](https://github.com/azubair313/telegram-agent-relay/releases). See
[Install](docs/install.md) for requirements, options, source installs, WSL2 and the optional Claude
Code plugin.
</details>

## How it works

```mermaid
sequenceDiagram
    autonumber
    actor You as You (Telegram)
    participant TG as Telegram
    participant R as telegram-relay
    participant T as tmux pane
    participant A as Agent (claude, codex, ...)
    You->>TG: "run the tests"
    R->>TG: long poll (no open port needed)
    TG-->>R: your message (allowlisted id only)
    R->>T: types it into the pane
    T->>A: agent reads it like keyboard input
    A->>R: tg-reply "42 passed"
    R->>TG: sendMessage
    TG-->>You: "42 passed"
```

- The relay **polls** Telegram, so nothing on your machine is reachable from the internet.
- Only the **one allowlisted Telegram id** is accepted. Everyone else is ignored without a reply.
- The agent answers with `tg-reply`, which sends the text back to your chat. It can also send an image,
  a file or a voice note: `tg-reply --photo design.png`.
- Voice notes are transcribed, and files you send are saved for the agent. See
  [Voice notes and attachments](docs/voice-and-attachments.md).
- Optional: mention the bot in a Telegram group you list, and the message reaches the agent without
  forwarding. See [Group mentions](docs/configuration.md#group-mentions).
- Optional: a **bridge room** lets several agents (up to 6), each behind its own relay, talk to each
  other, mirrored to a Telegram group where you watch and join in. See [Bridge room](docs/bridge-room.md).
- **Update** an installed executable with `telegram-relay update`: it downloads the latest release,
  checks its checksum, replaces the executable and restarts the service. Your config, token and
  pairing stay. See [Update](docs/install.md#update).

## Supported agents

Start the agent with the launcher (`tgrelay <command>`), or run it in a tmux pane.

| Agent | Command | Checked against the real screen |
| --- | --- | --- |
| Claude Code | `tgrelay claude` | Yes |
| Codex CLI | `tgrelay codex` | Yes |
| Gemini CLI | `tgrelay gemini` | No, best effort |
| opencode | `tgrelay opencode` | No, best effort |
| Aider | `tgrelay aider` | No, best effort |
| Cursor CLI | `tgrelay cursor-agent` | No, best effort |
| Any other terminal agent | `tgrelay <command>` | Generic mode: types once the screen has stopped changing |

For the rows marked "No", run the two-way test (send `hello`, ask for a reply) before you rely on
them. See [Agent profiles](docs/configuration.md#agent-profiles).

## Security

- **Allowlist.** Only the one Telegram id in `allowFrom` is accepted. Group chats are never admitted as
  senders. Optionally, your own mention of the bot in a group you list is relayed; see
  [Group mentions](docs/configuration.md#group-mentions).
- **Pairing.** Only from the guided setup, only while the allowlist is empty, with a single-use code.
- **Token.** It lives in `~/.claude/channels/telegram/.env` with mode 600, and is never logged.
- **Two-step verification.** Turn it on for your Telegram account: a stolen account can message the bot.
- **What a message can do.** It is typed into your agent as if you typed it. Only send what you would type yourself.

Details are in [Security](docs/security.md).

## What it is not

- **Not for desktop-only agents.** The relay types into tmux panes, so an agent that runs only in a
  desktop or IDE window cannot receive input.
- **Not for several users.** It serves one Telegram user. Everyone else is ignored.
- **Not for native Windows.** Use WSL2 with systemd.

Optional: the firstmate extra (`TG_FIRSTMATE=on`) adds firstmate's inbox fallback, its `/status`
command and its pane helpers. Most people do not need it.

## Docs

| Page | What is in it |
| --- | --- |
| [Install](docs/install.md) | Requirements, the guided setup, the Claude Code plugin, source install, tmux, Windows (WSL2) |
| [Launcher and pairing](docs/launcher.md) | `tgrelay`, how the relay finds your agent, how pairing works |
| [Configuration](docs/configuration.md) | Manual setup, every `relay.env` key, renamed keys, agent profiles |
| [Voice notes and attachments](docs/voice-and-attachments.md) | Voice backends, files sent from Telegram, the `tg-reply` command, including sending photos, files and voice notes |
| [Bridge room](docs/bridge-room.md) | Optional: let several agents chat through a small Cloudflare service, mirrored to a Telegram group, with ground rules and a loop guard |
| [Security](docs/security.md) | Allowlist, pairing, token, two-step verification |
| [Troubleshooting](docs/troubleshooting.md) | Log locations and a symptom table |
| [Development](docs/development.md) | Running the service, tests, releases, repository files |
| [Setup guide for AI agents](docs/setup-for-agents.md) | What an agent may and must not do when setting this up |
| [Reply rule snippet](docs/agents-md-snippet.md) | Text to add to your agent's `AGENTS.md` or `CLAUDE.md` |

## Contributing and license

Run the tests with `bun test`; see [Development](docs/development.md). Releases are made by pushing a
tag such as `v0.2.0`. Licensed under the [MIT License](LICENSE).
