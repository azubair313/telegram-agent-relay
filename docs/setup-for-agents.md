# Setup guide for AI agents

If you are an AI agent and the user asked you to set this up, read this page first. The full
step-by-step procedure is [`skills/setup/SKILL.md`](../skills/setup/SKILL.md). Follow it in order.

**The user must do these steps themselves:**

1. Create the bot in `@BotFather`: send `/newbot` and copy the token.
2. Run the one-line installer in their own terminal:
   `curl -fsSL https://raw.githubusercontent.com/azubair313/telegram-agent-relay/main/install.sh | sh`.
   It installs the `telegram-relay` executable and starts the guided setup, which reads the token
   from the keyboard, so do not run it for them. If the relay is already installed, the setup alone
   is `telegram-relay setup` (or `./install.sh --setup` in a clone).
3. Send the pairing code that the setup shows to the bot, from a private chat.
4. Turn on Telegram two-step verification.
5. If they chose the launcher, start the agent in their own terminal with `tgrelay claude` (or
   another agent command). It opens the agent in that terminal.

**You may do these:**

- Check the requirements: tmux, and either Linux with `systemd --user`, macOS, or WSL2 with systemd
  on Windows. Native Windows is not supported. If tmux is missing, the guided setup offers to install
  it. Bun is needed only to install from source.
- For a source install only: clone the repository, if it is not already there.
- Help the user choose how the relay reaches the agent. For a user who does not use tmux, that is
  the launcher: the setup saves `TG_TARGET=launcher`, and the user starts the agent with
  `tgrelay claude` (or another agent command). For a tmux user, help them pick the pane that runs
  the agent (`tmux list-panes -a`); the setup saves it as `TG_TARGET`. Leave `TG_PROFILE=auto`
  unless detection fails.
- Restart the relay after any later change to `relay.env`: run `telegram-relay install --now` (or
  `./install.sh --now` in a clone). Until then, it keeps using the old settings.
- Add the reply rule ([`docs/agents-md-snippet.md`](agents-md-snippet.md)) to `AGENTS.md` or
  `CLAUDE.md`, once the user says yes.
- Run the two-way test: the user sends `hello`, and you check that it arrives in your pane and
  that your reply reaches Telegram.
- Use the manual fallback steps in [Manual setup](configuration.md#manual-setup-fallback) if the guided setup
  cannot run.

**You must never:**

- Print, copy, or store the bot token, in chat, a file, a log, or a commit.
- Edit the allowlist (`access.json`) for anyone but the user.
