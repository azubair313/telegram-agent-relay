# Voice notes, attachments and the reply command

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
  `telegram-relay voice --backend whisper-local --model small` (or `medium`).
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
[telegram] attachment: ~/.local/state/telegram-relay/files/2026-12-19/9041-42-Report_Q1.pdf (application/pdf, 183204 bytes) caption: see attached
```

- **Where:** `<TG_STATE_DIR>/files/YYYY-MM-DD/`, one folder per UTC day. The folder is mode 0700 and
  each file 0600.
- **Names:** `<update id>-<message id>-<sanitised name>`. The sender's name keeps only its last path
  component, loses leading dots and dashes, has other unsafe characters replaced by `_`, and is
  capped at 100 characters with its extension kept. Photos are named `photo.jpg`. A file is never
  written outside its day folder, and an existing file is never overwritten.
- **Limit:** Telegram's 20 MB bot download limit. A larger file, or one whose download fails, is not
  saved or announced. The sender gets a short reply saying why.
- **Access:** only files the allowlisted user sends are downloaded, plus, with group mentions on,
  files in a group message that user quotes. See [Group mentions](configuration.md#group-mentions).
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
Text is sent plain (no Markdown parsing) and split at Telegram's 4096-character limit. It exits 1 when
the send failed or was incomplete, with the error on stderr and no token in it; part of a long text may
already have arrived. `tg-reply --help` (or `-h`) prints the usage and
sends nothing. `tg-reply --room` answers a bridge room instead; see
[Bridge room](bridge-room.md#how-a-conversation-works).

### Sending images, files and voice notes

Give one file option, and optionally `--caption`:

```sh
tg-reply --photo design.png --caption "first sketch of the login screen"
tg-reply --document report.pdf
tg-reply --voice answer.ogg
tg-reply --audio episode.mp3 --caption "the recording"
```

| Option | Telegram method | Shown as | Limit |
| --- | --- | --- | --- |
| `--photo FILE` | `sendPhoto` | an image, inline (Telegram recompresses it) | 10 MB |
| `--document FILE` | `sendDocument` | a file, byte for byte; use it for a PNG you want unchanged | 50 MB |
| `--voice FILE` | `sendVoice` | a voice note with a waveform; OGG with Opus audio only (`.ogg`, `.oga`, `.opus`) | 50 MB |
| `--audio FILE` | `sendAudio` | a track in the music player (MP3, M4A and similar) | 50 MB |

- **Same chat as text:** the chat awaiting an answer, or the single allowlisted user. The file counts
  as the answer, so the typing indicator stops.
- **Caption:** `--caption TEXT`, up to 1024 characters, sent as plain text. Use one file
  option per command, and send text with a separate `tg-reply "..."`. A caption longer than 1024
  characters is refused, not cut.
- **Option syntax:** put the option first and its value in the next argument (`--photo FILE`);
  `--photo=FILE` is refused. So is an unknown option in first place (`--image`), or a file option or
  `--caption` after text.
  Text passed as one quoted argument that contains spaces, or on stdin, may mention options freely.
- **Relative paths** are read from the folder you run `tg-reply` in.
- **Errors with exit status 1 and nothing sent:** the file is missing, is not a
  regular file, is empty or cannot be read; it is over the limit; a voice file is not named
  `.ogg`/`.oga`/`.opus`; the caption is too long; or Telegram refuses it (for example a photo with
  extreme proportions: send it with `--document`).
- **Uncertain uploads:** an upload that times out or loses its connection also exits 1, but the file may
  have arrived. Check before you send it again.
- **Token:** all errors go to stderr, and the bot token never appears in an error.
- **Not covered:** `tg-reply --room` sends text only. A file cannot be sent to a bridge room.
- **Voice from text:** the relay does not synthesise speech. Make the OGG/Opus file first, for
  example `ffmpeg -i in.wav -c:a libopus out.ogg`.
