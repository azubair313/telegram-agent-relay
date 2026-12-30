// `tg-reply` - send the agent's answer to the allowlisted Telegram chat.
//
//   bun run src/reply.ts -- <text...>     text from the arguments
//   bun run src/reply.ts -- < file        text from stdin when no arguments
//   bun run src/reply.ts -- --photo FILE [--caption TEXT]     also --document, --voice, --audio
//   bun run src/reply.ts -- --help
//
// The text is sent as plain text, split at Telegram's 4096-character limit. It
// goes to the chat awaiting an answer, or to the single allowlisted user when
// nothing is pending. A file goes to the same chat. The typing indicator stops
// once the answer is sent.

import { accessSync, constants, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { readAllowlist } from "./allowlist.ts";
import { loadConfig, redact } from "./config.ts";
import { splitMessage } from "./split.ts";
import { type Pending, StateStore } from "./state.ts";
import { replyRoomMain } from "./room/cli.ts";
import { BotApi, type MediaKind, type TelegramApi } from "./telegram.ts";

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

export const USAGE = `usage: tg-reply <text...>          send text to your Telegram chat
       some-command | tg-reply      send the text read from stdin
       tg-reply --photo FILE        send an image, shown inline (up to 10 MB)
       tg-reply --document FILE     send any file, as it is (up to 50 MB)
       tg-reply --voice FILE        send a voice note: OGG with Opus audio (up to 50 MB)
       tg-reply --audio FILE        send an audio file for the music player (up to 50 MB)
       tg-reply --help              show this text and send nothing

A file option can be followed by --caption TEXT (up to 1024 characters).
Use only one file option at a time. Text and files go to the chat awaiting an answer, or to the
single allowlisted user. Text is split at 4096 characters.
Exit status 1 means the send failed or was incomplete: part of a long text, or a file whose upload
timed out or lost its connection, may still have arrived.
tg-reply --room "<text>" answers a bridge room instead; see docs/bridge-room.md.`;

const MB = 1024 * 1024;
/** Telegram's bot upload limits: 10 MB for a photo, 50 MB for anything else. */
const SIZE_LIMIT: Record<MediaKind, number> = { photo: 10 * MB, document: 50 * MB, voice: 50 * MB, audio: 50 * MB };
const CAPTION_LIMIT = 1024;
const MEDIA_FLAGS = new Set(["--photo", "--document", "--voice", "--audio"]);

export interface MediaRequest {
  kind: MediaKind;
  path: string;
  caption?: string;
}

/**
 * Read a file request from the arguments. Returns null when the arguments are
 * plain text: a file request starts with a file option or --caption. Throws,
 * with the reason, when a request is malformed, when the first argument is an
 * unknown option, or when a file option or --caption comes after text.
 */
export function parseMediaArgs(args: string[]): MediaRequest | null {
  const isMediaOption = (a: string): boolean => MEDIA_FLAGS.has(a) || a === "--caption";
  if (args.length === 0) return null;
  if (!isMediaOption(args[0])) {
    if (/^--[A-Za-z][A-Za-z0-9-]*(=\S*)?$/.test(args[0])) throw new Error(`unknown option ${args[0]}; see tg-reply --help`);
    const late = args.slice(1).find((a) => isMediaOption(a.split("=", 1)[0]));
    if (late) throw new Error(`${late} cannot follow text; put the words in --caption, or quote the whole text as one argument`);
    return null;
  }
  let kind: MediaKind | undefined;
  let path: string | undefined;
  let caption: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!isMediaOption(flag)) {
      throw new Error(
        flag.startsWith("--")
          ? `unknown option ${flag}; see tg-reply --help`
          : `unexpected text "${flag}" after a file option; put the words in --caption`,
      );
    }
    if (i + 1 >= args.length) throw new Error(`${flag} needs a value`);
    const value = args[++i];
    if (flag === "--caption") {
      if (caption !== undefined) throw new Error("--caption given twice");
      caption = value;
    } else {
      if (kind !== undefined) throw new Error(`give one file option only, not both --${kind} and ${flag}`);
      kind = flag.slice(2) as MediaKind;
      path = value;
    }
  }
  if (kind === undefined || path === undefined) throw new Error("--caption needs a file: add --photo, --document, --voice or --audio");
  if (path === "") throw new Error(`--${kind} needs a file path`);
  return { kind, path, caption };
}

/** Check the file and caption before anything is sent. Throws with the reason. */
export function checkMedia(req: MediaRequest): void {
  const { kind, path, caption } = req;
  let st;
  try {
    st = statSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new Error(`file not found: ${path}`);
    throw new Error(`cannot read ${path}: ${code ?? (err as Error).message}`);
  }
  if (!st.isFile()) throw new Error(`not a regular file: ${path}`);
  try {
    accessSync(path, constants.R_OK);
  } catch {
    throw new Error(`cannot read ${path}: permission denied`);
  }
  if (st.size === 0) throw new Error(`file is empty: ${path}`);
  if (st.size > SIZE_LIMIT[kind]) {
    const mb = (n: number) => (n / MB).toFixed(1);
    throw new Error(
      `${path} is ${mb(st.size)} MB; Telegram accepts at most ${SIZE_LIMIT[kind] / MB} MB for ${kind === "photo" ? "a photo" : "this kind of file"}` +
        (kind === "photo" && st.size <= SIZE_LIMIT.document ? "; send it with --document instead" : ""),
    );
  }
  if (kind === "voice" && !/\.(ogg|oga|opus)$/i.test(path)) {
    throw new Error(`a voice note must be OGG with Opus audio (.ogg, .oga or .opus): ${path}; for another format use --audio`);
  }
  if (caption !== undefined && [...caption].length > CAPTION_LIMIT) {
    throw new Error(`caption is ${[...caption].length} characters; Telegram allows at most ${CAPTION_LIMIT}`);
  }
}

/** Send one file, with its caption, to the target chat, then clear pending. */
export async function sendMediaReply(req: MediaRequest, d: ReplyDeps): Promise<void> {
  checkMedia(req);
  const chatId = resolveReplyTarget(d.state.readPending(), d.allowlist());
  if (chatId === null) {
    throw new Error("no reply target: nothing is pending and the allowlist does not name exactly one user");
  }
  await d.api.sendMedia(chatId, req.kind, { path: req.path, name: basename(req.path) }, req.caption || undefined);
  d.state.clearPending();
}

export async function main(argv: string[]): Promise<number> {
  // `bun run src/reply.ts -- <text>` passes the separator through; drop it.
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  // The agent's answer to a bridge room, not to the owner's chat: see src/room/cli.ts.
  if (args[0] === "--room" || args[0] === "--room-ack") return replyRoomMain(args);
  // Help sends nothing, and needs no config or token.
  if (args[0] === "--help" || args[0] === "-h") {
    console.log(USAGE);
    return 0;
  }
  let media: MediaRequest | null;
  try {
    media = parseMediaArgs(args);
    if (media) media.path = resolve(process.env.TG_REPLY_CWD ?? "", media.path);
  } catch (err) {
    console.error(`tg-reply: ${(err as Error).message}`);
    return 1;
  }
  const cfg = loadConfig();
  if (media) {
    try {
      await sendMediaReply(media, {
        api: new BotApi(cfg.token, cfg.apiBase),
        state: new StateStore(cfg.stateDir),
        allowlist: () => readAllowlist(cfg.accessFile),
      });
      console.log(`sent ${media.kind}`);
      return 0;
    } catch (err) {
      console.error(`tg-reply: ${redact((err as Error).message, cfg.token)}`);
      return 1;
    }
  }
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
