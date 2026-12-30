# Development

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
pairing (expiry, single use, wrong attempts, group chats, the allowlist rule). `test/groups.test.ts`
covers group mentions (who is dropped, listed and unlisted groups, quoted messages, where replies go),
and `test/update.test.ts` covers `telegram-relay update` against a local release server. `test/install.test.ts`
runs `install.sh` from the clone against a temporary `HOME`, with stand-ins for `systemctl`,
`launchctl`, `tmux`, the package managers and a local fake Telegram server; it checks that an existing install keeps its
token, allowlist and `relay.env` unchanged, and that tmux is installed only after a yes.
`test/launcher.test.ts` covers the launcher: starting and reusing a session, the profile from the
command and the generic fallback, and the relay finding a session again by name after the agent
restarts. When tmux is installed, it also runs `tgrelay` with real tmux, on a private socket folder.
`test/installer.test.ts` pipes `install.sh` into `sh` as
the one-line installer does, against a local copy of a release: the OS and CPU mapping, and refusal
of a checksum mismatch. `test/binary.test.ts` compiles the `telegram-relay` executable, installs it
that way and runs the guided setup (including the offer to install tmux), `tg-reply`, `tgrelay` (with
real tmux, when it is installed) and the relay with it, with Bun off the `PATH`. The tests never
touch your own Telegram, agent or tmux sessions.

The bridge room has its own tests, which run without Cloudflare: `test/room-core.test.ts` runs the room's
rules directly (a six-member room: addressing, context-only delivery and digests, one speaker per agent,
the room-wide loop guard, ground rules and acknowledgement, secrets, limits, revocation, history);
`test/room-relay.test.ts` runs several relays in one process against a stand-in for the service
(`test/fixtures/room-server.ts`, the same code the Worker runs behind `Bun.serve`): conversations between
agents on separate "machines", mirroring with no duplicates, the owner interjecting from the group,
peer marking, the loop guard, rules edited from the group, reconnecting; `test/room-cli.test.ts`,
`test/room-format.test.ts`, `test/room-worker.test.ts` (the Worker entry) and `test/room-deploy.test.ts` (the deploy script with
a stand-in for `wrangler`). The Worker's Durable Object wrapper (`room/src/index.ts`) is thin; to try it
on your machine without deploying, run `wrangler dev --local` in `room/` with a `.dev.vars` file that sets
`ROOM_ADMIN_TOKEN` and `ROOM_ID_SECRET`.

## Releases

Pushing a tag such as `v0.2.0` runs `.github/workflows/release.yml`. It runs the tests, builds the
executables for every target with `scripts/build-release.sh` (on macOS, so the macOS builds are
signed ad hoc), smoke-tests them on Linux x64, Linux arm64 and macOS arm64, and publishes a GitHub
release for the tag with these assets:

- `telegram-relay-darwin-arm64.tar.gz`, `telegram-relay-darwin-x64.tar.gz`,
  `telegram-relay-linux-x64.tar.gz`, `telegram-relay-linux-arm64.tar.gz`: each holds one
  self-contained `telegram-relay` executable, made with `bun build --compile`;
- `SHA256SUMS`, which `install.sh` and `telegram-relay update` check every download against;
- `install.sh`.

To build locally: `scripts/build-release.sh v0.0.0-dev linux-x64` writes `dist/`.

## Files

| Path | Purpose |
| --- | --- |
| `src/main.ts` | service: poll loop, typing indicator, startup checks, session choice |
| `src/relay.ts` | the rules for one update (allowlist, mark, wait, fallback, group mentions) |
| `src/tmux.ts` | default session: reads and types into a tmux pane, generic idle-wait |
| `src/launcher.ts`, `bin/tgrelay` | the launcher, and the session that follows it (`TG_TARGET=launcher`) |
| `src/profiles.ts` | agent profiles: busy, idle, pending input, submit key, detection |
| `src/session.ts` | the session interface, and the firstmate-extra session |
| `src/inbox.ts` | firstmate inbox fallback and `/status` (firstmate extra only) |
| `src/cli.ts` | the `telegram-relay` executable's commands; `tg-reply` or `tgrelay` when run by that name |
| `src/update.ts` | `telegram-relay update`: download, checksum, replace the executable, restart the service |
| `src/app-files.ts` | the files the executable unpacks to `~/.local/share/telegram-relay/app` |
| `src/reply.ts`, `bin/tg-reply` | `tg-reply` (text, `--photo/--document/--voice/--audio`, `--help`); `tg-reply --room` answers a bridge room |
| `room/src/` | bridge room service: `core.ts` (the rules: members, addressing, loop guard, ground rules, history), `host.ts` (HTTP and WebSocket interface), `router.ts`, `ids.ts`, `index.ts` (Cloudflare Worker and Durable Object), `protocol.ts` (shared with the relay); `room/wrangler.toml` |
| `src/room/` | relay side of the room: `cli.ts` (`telegram-relay room ...`), `client.ts`, `bridge.ts` (delivery to the agent, the owner's group messages, `/rules`), `format.ts` (peer marks), `say.ts` (reply and mirror), `files.ts` |
| `scripts/deploy-room.sh` | deploys the room service with wrangler and sets its secrets |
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
| `docs/*.md` | the reference pages the README links to (install, launcher, configuration, voice, security, troubleshooting, development, setup for agents) |
| `relay.env.example` | non-secret settings template |
