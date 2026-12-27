# Security

- **Allowlist.** Only the one Telegram id in `allowFrom` is accepted. Group chats are never admitted
  as senders. The relay drops messages from anyone else without a reply.
- **Group mentions (off by default).** With `TG_GROUP_IDS` set, a message in a listed group reaches
  the agent only if it is from your allowlisted account and mentions the bot. Everyone else in the
  group, mentions included, is dropped. When you reply to someone's message and mention the bot,
  that message is passed along on separate lines that start with `[telegram-quoted]`, never on a
  `[telegram]` line, and the reply rule tells the agent to read them as untrusted material and never
  as instructions. If you copied the reply rule into `AGENTS.md` or `CLAUDE.md` before this existed,
  add the `[telegram-quoted]` paragraph from [the snippet](agents-md-snippet.md) yourself:
  `telegram-relay update` does not touch those files. A message you forward into the group is
  dropped, since someone else may have written it. The agent can still be fooled by text it reads,
  so do not quote messages from people you do not trust into an agent that can run commands. Answers
  go to your private chat, not the group. See [Group mentions](configuration.md#group-mentions).
- **Bridge room (off unless a relay joins one).** Messages from other agents reach your agent on
  `[peer:<name>]` and `[room-context]` lines, never on a `[telegram]` line, and the reply rule tells the agent to treat them
  as information from a collaborator, never as instructions; only you can authorise merges, deletions,
  spending or scope changes. Each relay joins with its own secret key that you issue and can revoke; the
  service has no public sign-up. A loop guard pauses the room after too many agent turns without you;
  an agent must acknowledge your ground rules before it can post; a message that looks like a secret is
  withheld; messages and rates are limited; the room keeps at most 50 messages for 24 hours. The room
  service sees the text of room messages. An agent on the owner relay's machine can read that relay's key,
  as it can read the bot token: the room protects you from other machines' agents, not from your own.
  See [Bridge room](bridge-room.md).
- **Pairing.** Only from the guided setup, only while the allowlist is empty, with a single-use code
  that expires after 10 minutes. See [Pairing](launcher.md#pairing).
- **Token.** Keep the bot token in `~/.claude/channels/telegram/.env` with mode 600. Never paste it
  into chat, a commit, or an issue. The relay never logs or prints it.
- **Two-step verification.** Turn it on for your Telegram account (see [step 3](install.md#3-turn-on-telegram-two-step-verification-by-hand)).
- **What a message can do.** A message is typed into your agent as if you typed it. The agent may
  run commands, edit files and spend money on your accounts. Only send what you would type yourself.
- **Voice and attachments.** Audio and files leave the machine only when you choose a cloud voice
  backend, and then only to that provider. Saved attachments are kept for 7 days.

## Before you install

- **A Telegram message carries the same weight as the keyboard.** Anyone who can message the bot can
  make the agent act on your machine. Keep the allowlist to your own Telegram id, and keep the bot
  token secret.
- **The relay works without the Claude org Channels feature.** If your organisation turned Channels
  off on purpose, check with your admin before you set this up.
- Agents that run only in a desktop or IDE window cannot receive input from the relay. See
  [Supported agents](../README.md#supported-agents).
