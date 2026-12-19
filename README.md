# telegram-relay

A small local relay that lets the captain talk to the firstmate primary session
on this machine from Telegram. Written in TypeScript for Bun, with no
dependencies. It polls Telegram (long polling, no webhook), so nothing needs to
be reachable from the internet.

Behaviour:

- **In:** only the one user id in the Telegram channel's `access.json` (`allowFrom`) is
  accepted. Anyone else is dropped silently. Messages reach the primary session as
  `[telegram] <text>`, one line each.
- **Terminal input:** the relay waits while the primary's terminal input holds unsent
  text, up to `TG_COMPOSER_WAIT_MS` (default 5 min). If it never clears, the message is
  queued instead.
- **Session down:** the message goes to the firstmate inbox with `fm-inbox.sh note`, and
  the sender is told it is queued.
- **Voice notes:** transcribed with the same Bedrock call `bin/fm-inbox.sh say` uses,
  configured by the same `config/inbox-*` files. With no transcriber configured, the
  reply is "Voice notes unavailable" and nothing is injected.
- **Attachments:** photos, documents, video and audio are downloaded, saved and
  announced to firstmate by path. See [Attachments](#attachments).
- **`/status`:** answered from `fm-inbox.sh status`. Nothing is injected.
- **Out:** `tg-reply` sends firstmate's answer. Text is sent plain (no Markdown parsing)
  and split at Telegram's 4096-character limit.
- **Typing:** a "typing…" indicator runs while a message awaits an answer, until
  `tg-reply` sends one, or for `TG_TYPING_MS` (default 10 min).

The bot token is read at runtime from `~/.claude/channels/telegram/.env`
(`TELEGRAM_BOT_TOKEN`). It is never logged, printed or written into this repo.

## Requirements

- Bun (`~/.bun/bin/bun`, version 1.4 or later).
- tmux. The primary firstmate session runs in a tmux pane.
- For voice notes only: `ffmpeg` and the `aws` CLI, plus `config/inbox-region` and
  `config/inbox-stt-model` in the firstmate home.

## Location

The project lives at `/home/ubuntu/repos/firstmate/projects/telegram-relay`. Commands below use
that path. `bin/tg-reply` and `src/` find each other from their own location, so the only
hard-coded path is the systemd unit's `WorkingDirectory`, which systemd cannot resolve from
the script location. Edit it if the project moves.

## Install

```sh
cd /home/ubuntu/repos/firstmate/projects/telegram-relay
mkdir -p ~/.config/telegram-relay
cp relay.env.example ~/.config/telegram-relay/relay.env
$EDITOR ~/.config/telegram-relay/relay.env   # set FM_SUPERVISOR_TARGET
tmux list-panes -a                            # find the primary session's pane
```

Put the target in `FM_SUPERVISOR_TARGET`, e.g. `firstmate:0`. The relay refuses to start
without it, so it cannot type into the wrong pane.

## Start

Foreground, for a first look:

```sh
cd /home/ubuntu/repos/firstmate/projects/telegram-relay
set -a; . ~/.config/telegram-relay/relay.env; set +a
~/.bun/bin/bun run start
```

As a service (only after review):

```sh
mkdir -p ~/.config/systemd/user
cp systemd/telegram-relay.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now telegram-relay.service
journalctl --user -u telegram-relay -f
```

The unit restarts itself on failure. Check it with `systemctl --user status telegram-relay`.

## Stop

```sh
systemctl --user stop telegram-relay.service      # service
# or, in the foreground: Ctrl-C
```

## Switch it off

```sh
systemctl --user disable --now telegram-relay.service
rm -f ~/.config/systemd/user/telegram-relay.service
systemctl --user daemon-reload
rm -rf ~/.local/state/telegram-relay              # offset and pid records; optional
```

Switching off removes nothing from Telegram, and the Claude Code Telegram plugin is not
touched. Messages sent while the relay is off wait at Telegram (for up to about 24 hours) and are
read when it starts again.

## Attachments

A photo, document, video or audio file sent to the bot is downloaded and saved, and
firstmate gets one line per file with the saved path:

```
[telegram] attachment: /home/ubuntu/.local/state/telegram-relay/files/2026-12-19/42-Report_Q1.pdf (application/pdf, 183204 bytes) caption: see attached
```

- **Where:** `<TG_STATE_DIR>/files/YYYY-MM-DD/` (default `~/.local/state/telegram-relay/files/`),
  one folder per UTC day. The folder is mode 0700 and each file 0600.
- **Names:** `<message id>-<sanitised name>`. The sender's name keeps only its last path
  component, loses leading dots and dashes, has other unsafe characters replaced by `_`, and
  is capped at 100 characters with its extension kept. Photos are named `photo.jpg`. A file is
  never written outside its day folder, and an existing file is never overwritten.
- **Albums:** Telegram sends each album item as its own message, so each file gets its own line.
- **Limit:** Telegram's 20 MB bot download limit (20 MiB here). A larger file, or one whose
  download fails, is not saved or injected. The sender gets a short reply saying why.
- **Access:** only the allowlisted user's files are downloaded. Any other sender's file is
  dropped before any download.
- **Delivery:** the line follows the same rules as text: the composer wait, and the firstmate
  inbox when the session is down. The file is saved before the line is queued.
- **Clean-up:** on start and once a day, saved files older than 30 days (by modification
  time) are deleted, and day folders left empty are removed. Nothing outside `files/` is touched.
- **Not read by the relay:** the relay never opens a file. Firstmate reads the file at the path.
- **Secrets:** the bot token and the Telegram file URL (which contains the token) never appear
  in a log, a line, or a saved path.

## Reply command

Firstmate calls this to answer where a Telegram message came from:

```sh
/home/ubuntu/repos/firstmate/projects/telegram-relay/bin/tg-reply "the build passed"
some-command | /home/ubuntu/repos/firstmate/projects/telegram-relay/bin/tg-reply
```

It sends to the chat awaiting an answer, or to the single allowlisted user when nothing is
pending. It exits 1 on failure, with the error on stderr and no token in it.

## Claude Code Telegram plugin (must be disabled before switch-on)

The Claude Code Telegram plugin is enabled for every Claude session on this machine, and
each session, including firstmate workers, starts its own `getUpdates` poller. Two pollers
on one bot token split the updates, so the relay cannot receive reliably while any of them
runs. Before switching the relay on, disable the plugin in the user settings, then stop any running plugin poller. The relay
refuses to start while the plugin's pid in `bot.pid` is alive.

## Poller conflict

Telegram allows one `getUpdates` poller per bot token. The Claude Code Telegram plugin
(`~/.claude/channels/telegram/`, pid in `bot.pid`) is another poller. While it runs, the two
take updates from each other.

- The relay refuses to start while the plugin's pid in `bot.pid` is alive, and says so.
- If a poller starts while the relay runs, Telegram answers 409 Conflict. The relay logs it
  and retries every 30 s.

Stop or disable the plugin before running the relay. The relay does not stop it for you.

## Tests

```sh
cd /home/ubuntu/repos/firstmate/projects/telegram-relay && ~/.bun/bin/bun test
```

The tests use fakes for Telegram, the primary session and the inbox. They cover the
allowlist, message splitting, waiting for terminal input, the session-down fallback, voice
handling, `/status`, reply targeting, token redaction, and attachments (photo, document,
video, audio and album handling; name sanitising and path traversal; the 20 MB refusal;
a non-allowlisted sender's file never downloaded; clean-up age). They talk to nothing real.

## Files

| Path | Purpose |
| --- | --- |
| `src/main.ts` | service: poll loop, typing indicator, startup checks |
| `src/relay.ts` | the rules for one update (allowlist, mark, wait, fallback) |
| `src/reply.ts` | `tg-reply` logic and CLI |
| `src/session.ts`, `bin/tg-session.sh` | primary-session contact, via firstmate's backend library |
| `src/inbox.ts` | fallback and `/status`, via `fm-inbox.sh` |
| `src/transcribe.ts` | voice transcription, mirroring `fm-inbox.sh say` |
| `src/telegram.ts` | Bot API client (long polling) |
| `src/attachments.ts` | file names, saving and clean-up of files sent from Telegram |
| `src/allowlist.ts`, `src/split.ts`, `src/state.ts`, `src/config.ts` | allowlist, splitting, durable state, config |
| `systemd/telegram-relay.service` | `--user` unit (not installed) |
| `relay.env.example` | non-secret settings template |
