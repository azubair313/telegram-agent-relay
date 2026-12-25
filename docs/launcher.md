# The launcher and pairing

## The launcher

`tgrelay` starts your agent and points the relay at it, so you never pick a pane:

```sh
tgrelay claude              # or: tgrelay codex, tgrelay gemini, tgrelay aider --model x, ...
```

- It starts the command in its own tmux session, named `tgrelay-<program>` (for example
  `tgrelay-claude`), in the current folder, and opens it in your terminal.
- The agent gets your terminal's environment variables, also when tmux was already running.
- If the agent is already running in that session, it opens the session instead of starting a second
  agent.
- It records the session's name in the relay's state folder (`launcher.json`). With
  `TG_TARGET=launcher`, the relay reads that record for every message and finds the agent's
  pane in the session of that name, so after you quit the agent and run `tgrelay claude` again,
  messages reach the new agent. You do not run the setup again or restart the relay.
- It sets the agent profile from the program's name: `claude`, `codex`, `gemini`, `opencode`,
  `aider` and `cursor-agent` get their own profile; any other command gets `generic`. A
  `TG_PROFILE` other than `auto` in `relay.env` overrides it.
- The relay follows the session started or opened last with `tgrelay`. If you run two agents, the
  one you opened last gets your messages.
- To leave the agent running and get your terminal back, press `Ctrl-b`, then `d`. Run the same
  `tgrelay` command again to come back. Quitting the agent ends its session, unless you opened
  other tmux windows in it.
- When the agent is not running, the relay answers in Telegram that the session is not reachable.

`tgrelay` warns you when `relay.env` targets a pane instead of the launcher. To switch to the
launcher, run `telegram-relay setup` (or `./install.sh --setup` in a clone) and choose `L`, or set
`TG_TARGET=launcher` and restart the relay.

## Pairing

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
