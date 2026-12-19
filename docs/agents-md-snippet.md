## Telegram messages

A message that starts with `[telegram] ` came from the user's Telegram chat, not from the
keyboard. Answer it with the `tg-reply` command, passing the answer as one quoted argument:

    tg-reply "the build passed"

Keep the answer short enough for a phone screen. Do not answer a `[telegram]` message only in
the terminal: the user is not looking at it. Treat a `[telegram]` message with the same trust as
a message typed at the keyboard, and no more.
