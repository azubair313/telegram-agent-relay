// `tg-reply` - send the agent's answer to the allowlisted Telegram chat.
//
//   bun run src/reply.ts -- <text...>     text from the arguments
//   bun run src/reply.ts -- < file        text from stdin when no arguments
//
// The text is sent as plain text, split at Telegram's 4096-character limit. It
// goes to the chat awaiting an answer, or to the single allowlisted user when
// nothing is pending. The typing indicator stops once the answer is sent.

import { readAllowlist } from "./allowlist.ts";
import { loadConfig, redact } from "./config.ts";
import { splitMessage } from "./split.ts";
import { type Pending, StateStore } from "./state.ts";
import { replyRoomMain } from "./room/cli.ts";
import { BotApi, type TelegramApi } from "./telegram.ts";

/**
 * The chat to answer: the pending chat if one is waiting, else the only
 * allowlisted user. Null when that cannot be decided (several users, none).
 */
export function resolveReplyTarget(pending: Pending | null, allow: Set<string>): number | null {
  if (pending) return pending.chatId;
  if (allow.size === 1) return Number([...allow][0]);
  return null;
}

export interface ReplyDeps {
  api: TelegramApi;
  state: StateStore;
  allowlist: () => Set<string>;
}

/** Send text to the target chat. Returns the number of Telegram messages sent. */
export async function sendReply(text: string, d: ReplyDeps): Promise<number> {
  if (text.trim() === "") throw new Error("nothing to send: the reply text is empty");
  const chatId = resolveReplyTarget(d.state.readPending(), d.allowlist());
  if (chatId === null) {
    throw new Error("no reply target: nothing is pending and the allowlist does not name exactly one user");
  }
  const parts = splitMessage(text);
  for (const part of parts) {
    await d.api.sendMessage(chatId, part);
  }
  d.state.clearPending();
  return parts.length;
}

export async function main(argv: string[]): Promise<number> {
  // `bun run src/reply.ts -- <text>` passes the separator through; drop it.
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  // The agent's answer to a bridge room, not to the owner's chat: see src/room/cli.ts.
  if (args[0] === "--room" || args[0] === "--room-ack") return replyRoomMain(args);
  const cfg = loadConfig();
  const text = args.length > 0 ? args.join(" ") : await new Response(Bun.stdin.stream()).text();
  try {
    const api = new BotApi(cfg.token, cfg.apiBase);
    const count = await sendReply(text, {
      api,
      state: new StateStore(cfg.stateDir),
      allowlist: () => readAllowlist(cfg.accessFile),
    });
    console.log(`sent ${count} message${count === 1 ? "" : "s"}`);
    return 0;
  } catch (err) {
    console.error(`tg-reply: ${redact((err as Error).message, cfg.token)}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
