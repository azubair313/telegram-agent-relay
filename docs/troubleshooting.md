# Troubleshooting

Check the log first:

```sh
journalctl --user -u telegram-relay -n 50        # Linux
tail -n 50 ~/Library/Logs/telegram-relay.log     # macOS
```

| Symptom | Cause and fix |
| --- | --- |
| The relay exits at start with `TG_TARGET is not set` | Set `TG_TARGET` in `relay.env` to `launcher`, or to the agent's pane, e.g. `work:0`, then restart. |
| `no TELEGRAM_BOT_TOKEN found` | The token is missing from `~/.claude/channels/telegram/.env`. Check the line and the path. |
| `another relay is running (pid N)` | An older relay is still running. Stop it (see [Running it](development.md#running-it)), then start again. |
| `the Claude Code Telegram plugin poller is running` | Disable the plugin, or stop its poller, then start the relay. |
| Log shows `getUpdates conflict` (409) | Another poller uses the same bot token. Stop it. The relay retries every 30 s. |
| Messages are not reaching the agent | With the launcher, check that `TG_TARGET=launcher` and that you started the agent with `tgrelay`. With a pane, check that `TG_TARGET` points at the agent's pane (`tmux list-panes -a`), and that the agent is running there. |
| `The agent session is not reachable (session not running)` | The agent is not running. Start it again with `tgrelay <command>`, or in the pane `TG_TARGET` names. |
| `tgrelay: <command> exited immediately` | The agent stopped as soon as it started. Run the same command without `tgrelay` to see its error. |
| `tgrelay: tmux is not installed` | Run `telegram-relay setup` (or `./install.sh --setup`); it offers to install tmux. See [tmux](install.md#tmux). |
| `tgrelay: note: the relay sends messages to work:0` | `relay.env` targets a pane. Run `telegram-relay setup` (or `./install.sh --setup`) and choose `L`, or set `TG_TARGET=launcher` and restart the relay. |
| `TG_TARGET=launcher works only with TG_BACKEND=tmux` | The launcher needs `TG_BACKEND=tmux` and `TG_FIRSTMATE=off`. |
| `agent busy or unsent input did not clear` | The agent was busy, or text was typed in its prompt, for longer than `TG_COMPOSER_WAIT_MS`. Send the message again when it is idle. |
| The wrong profile is used, or none is found | Set `TG_PROFILE` to the agent's name, or `generic`. Restart the relay after starting the agent. |
| The agent gets the message but `tg-reply` fails with "command not found" | Run `telegram-relay setup` (or `./install.sh --setup`) to link it into `~/.local/bin`, and put `~/.local/bin` on the agent's `PATH`. Or use `~/.local/bin/telegram-relay reply` in the agent's `AGENTS.md`. The same `PATH` line is needed for `tgrelay` in your own shell. |
| `telegram-relay: command not found` after the one-line install | `~/.local/bin` is not on your `PATH`. Add `export PATH="$HOME/.local/bin:$PATH"` to `~/.bashrc` or `~/.zshrc`, or run `~/.local/bin/telegram-relay` by its full path. |
| The installer says `checksum mismatch` | The download is not the file the release published. Nothing was installed. Try again later; if it keeps happening, open an issue. |
| Pairing says `the code expired` or `too many wrong codes` | Run `telegram-relay setup` (or `./install.sh --setup`) again for a new code. |
| Pairing never starts: `pairing: off` | Someone is already on the allowlist. Pairing is only for a new install; edit `access.json` by hand to change the user. |
| `native Windows is not supported` | Run the relay inside WSL2. See [Windows](install.md#windows). |
| `Voice notes unavailable` | `VOICE_BACKEND` is `none`, or the backend is not set up. The log names the reason. |
| `Status needs the firstmate extra` | `/status` is a firstmate feature. Set `TG_FIRSTMATE=on` and `FM_HOME` if you want it. |
| `TG_BACKEND "herdr" needs the firstmate extra` | Set `TG_FIRSTMATE=on`, or use `TG_BACKEND=tmux`. |
| macOS: the service does not start | Check `~/Library/Logs/telegram-relay.log`, then run `telegram-relay install --now` (or `./install.sh --now`) to load the launchd agent again. |
| WSL: `systemd is not running` | Turn on systemd in `/etc/wsl.conf`. See [Windows](install.md#windows). |
