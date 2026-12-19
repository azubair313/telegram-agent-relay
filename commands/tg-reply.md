---
description: Send a reply to the allowlisted Telegram user
argument-hint: <text to send>
allowed-tools: Bash(*/bin/tg-reply:*)
---

Send this text to the Telegram chat that is waiting for an answer, with the
plugin's `tg-reply` command. Pass the whole text as one quoted argument, and
report the command's output (for example `sent 1 message`) or its error line.

Text to send: $ARGUMENTS

Run: `"${CLAUDE_PLUGIN_ROOT}/bin/tg-reply" "<text to send>"`
