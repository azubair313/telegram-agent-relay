// Minimal Telegram Bot API client using long polling (getUpdates). No webhook,
// so nothing needs to be reachable from the internet. Every error message is
// redacted so the bot token cannot reach a log.

import { redact } from "./config.ts";

export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
}

export interface TgChat {
  id: number;
  type: string;
}

export interface TgVoice {
  file_id: string;
  duration?: number;
  mime_type?: string;
}

export interface TgPhotoSize {
  file_id: string;
  width: number;
  height: number;
  file_size?: number;
}

/** A document, video or audio file. Only the fields the relay reads are listed. */
export interface TgFileRef {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

/** A marked-up span of a message. Offsets are in UTF-16 code units, as in JavaScript strings. */
export interface TgEntity {
  type: string;
  offset: number;
  length: number;
}

export interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: TgChat;
  date?: number;
  text?: string;
  caption?: string;
  entities?: TgEntity[];
  caption_entities?: TgEntity[];
  /** The message this one replies to. Telegram does not nest it further. */
  reply_to_message?: TgMessage;
  /** Set instead of reply_to_message when the replied-to message is in another chat. */
  external_reply?: object;
  /** Set when the message was forwarded: `from` is who forwarded it, not who wrote it. */
  forward_origin?: object;
  /** Set on the service message that says this group became a supergroup, with its new id. */
  migrate_to_chat_id?: number;
  /** Set on the service message that opened a forum topic. */
  forum_topic_created?: object;
  /** Messages sent as one album share this id; Telegram sends each item as its own message. */
  media_group_id?: string;
  voice?: TgVoice;
  sticker?: object;
  video_note?: object;
  photo?: TgPhotoSize[];
  document?: TgFileRef;
  video?: TgFileRef;
  audio?: TgFileRef;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
}

export class TelegramError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    /** The group's new id, when Telegram refused because the group became a supergroup. */
    readonly migrateTo?: number,
  ) {
    super(message);
    this.name = "TelegramError";
  }
}

/** What tg-reply can upload: sendPhoto, sendDocument, sendVoice (OGG/Opus), sendAudio. */
export type MediaKind = "photo" | "document" | "voice" | "audio";

/** A local file to upload. `name` is the file name Telegram shows. */
export interface MediaFile {
  path: string;
  name: string;
}

/** The subset of the Bot API the relay uses. Tests supply a fake of this. */
export interface TelegramApi {
  getUpdates(offset: number, timeoutSec: number): Promise<TgUpdate[]>;
  sendMessage(chatId: number | string, text: string): Promise<void>;
  sendTyping(chatId: number | string): Promise<void>;
  /** Like sendMessage, for one message that fits the limit, and returns its id. */
  sendMessageId(chatId: number | string, text: string): Promise<number>;
  /** Pin a message in a chat, without notifying anyone. The bot needs the right to pin. */
  pinMessage(chatId: number | string, messageId: number): Promise<void>;
  downloadFileByFileId(fileId: string): Promise<Uint8Array>;
  /** Upload one file to a chat, with an optional caption. */
  sendMedia(chatId: number | string, kind: MediaKind, file: MediaFile, caption?: string): Promise<void>;
}

const MEDIA_METHOD: Record<MediaKind, string> = {
  photo: "sendPhoto",
  document: "sendDocument",
  voice: "sendVoice",
  audio: "sendAudio",
};

export class BotApi implements TelegramApi {
  constructor(
    private readonly token: string,
    private readonly base: string = "https://api.telegram.org",
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private scrub(text: string): string {
    return redact(text, this.token);
  }

  private async call<T>(method: string, body: Record<string, unknown> | FormData, timeoutMs: number): Promise<T> {
    let res: Response;
    try {
      // A FormData body sets its own multipart content-type, with the boundary.
      res = await this.fetchFn(`${this.base}/bot${this.token}/${method}`, {
        method: "POST",
        ...(body instanceof FormData
          ? { body }
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new TelegramError(this.scrub(`${method} request failed: ${(err as Error).message}`), null);
    }
    let payload: { ok?: boolean; result?: T; error_code?: number; description?: string; parameters?: { migrate_to_chat_id?: number } };
    try {
      payload = (await res.json()) as typeof payload;
    } catch {
      throw new TelegramError(`${method} returned a non-JSON response (HTTP ${res.status})`, res.status);
    }
    if (!payload.ok) {
      const desc = this.scrub(payload.description ?? "unknown error");
      throw new TelegramError(`${method} failed: ${desc}`, payload.error_code ?? res.status, payload.parameters?.migrate_to_chat_id);
    }
    return payload.result as T;
  }

  /** The bot's own account. Used by the guided setup to check a token. */
  async getMe(): Promise<{ id: number; username?: string }> {
    return this.call<{ id: number; username?: string }>("getMe", {}, 15_000);
  }

  async getUpdates(offset: number, timeoutSec: number): Promise<TgUpdate[]> {
    return this.call<TgUpdate[]>(
      "getUpdates",
      { offset, timeout: timeoutSec, allowed_updates: ["message"] },
      (timeoutSec + 15) * 1000,
    );
  }

  async sendMessage(chatId: number | string, text: string): Promise<void> {
    // No parse_mode: the text is sent literally, so Markdown characters
    // from firstmate are shown as written and cannot break the message.
    await this.call("sendMessage", { chat_id: chatId, text }, 30_000);
  }

  async sendMessageId(chatId: number | string, text: string): Promise<number> {
    const sent = await this.call<{ message_id: number }>("sendMessage", { chat_id: chatId, text }, 30_000);
    return sent.message_id;
  }

  async pinMessage(chatId: number | string, messageId: number): Promise<void> {
    await this.call("pinChatMessage", { chat_id: chatId, message_id: messageId, disable_notification: true }, 15_000);
  }

  async sendMedia(chatId: number | string, kind: MediaKind, file: MediaFile, caption?: string): Promise<void> {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    // The caption is sent literally, like message text: no parse_mode.
    if (caption) form.append("caption", caption);
    // Wrapped in a File so Telegram sees the plain name, not the local path.
    form.append(kind, new File([Bun.file(file.path)], file.name));
    try {
      await this.call(MEDIA_METHOD[kind], form, 180_000);
    } catch (err) {
      // Telegram answers an oversize upload with HTTP 413, often without a JSON body.
      if (err instanceof TelegramError && err.code === 413) {
        throw new TelegramError(`${MEDIA_METHOD[kind]} failed: Telegram refused the file as too large`, 413);
      }
      throw err;
    }
  }

  async sendTyping(chatId: number | string): Promise<void> {
    await this.call("sendChatAction", { chat_id: chatId, action: "typing" }, 15_000);
  }

  async downloadFileByFileId(fileId: string): Promise<Uint8Array> {
    const info = await this.call<{ file_path?: string }>("getFile", { file_id: fileId }, 30_000);
    if (!info.file_path) throw new TelegramError("getFile returned no file_path", null);
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}/file/bot${this.token}/${info.file_path}`, {
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      throw new TelegramError(this.scrub(`file download failed: ${(err as Error).message}`), null);
    }
    if (!res.ok) throw new TelegramError(`file download failed (HTTP ${res.status})`, res.status);
    return new Uint8Array(await res.arrayBuffer());
  }
}
