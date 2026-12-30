// Test doubles for Telegram, the primary session and the firstmate inbox.

import type { ComposerState, PrimarySession } from "../src/session.ts";
import type { Inbox } from "../src/inbox.ts";
import { TelegramError, type MediaFile, type MediaKind, type TelegramApi, type TgMessage, type TgUpdate } from "../src/telegram.ts";

export class FakeApi implements TelegramApi {
  sent: { chatId: number | string; text: string }[] = [];
  typing: (number | string)[] = [];
  updates: TgUpdate[] = [];
  /** Bytes per file id. An id not listed here downloads as one byte, unless it is in failIds. */
  files = new Map<string, Uint8Array>();
  /** File ids whose download fails. */
  failIds = new Set<string>();
  /** Every file id asked for, so tests can prove a file was never downloaded. */
  downloads: string[] = [];

  async getUpdates(): Promise<TgUpdate[]> {
    const out = this.updates;
    this.updates = [];
    return out;
  }
  async sendMessage(chatId: number | string, text: string): Promise<void> {
    this.sent.push({ chatId, text });
  }
  async sendTyping(chatId: number | string): Promise<void> {
    this.typing.push(chatId);
  }
  /** Ids given to messages sent with sendMessageId; they also appear in `sent`. */
  nextId = 1000;
  pinned: { chatId: number | string; messageId: number }[] = [];
  pinFails = false;
  async sendMessageId(chatId: number | string, text: string): Promise<number> {
    this.sent.push({ chatId, text });
    return this.nextId++;
  }
  async pinMessage(chatId: number | string, messageId: number): Promise<void> {
    if (this.pinFails) throw new TelegramError("pinChatMessage failed: Bad Request: not enough rights to manage pinned messages in the chat", 400);
    this.pinned.push({ chatId, messageId });
  }
  /** Files uploaded with sendMedia. */
  media: { chatId: number | string; kind: MediaKind; file: MediaFile; caption?: string }[] = [];
  async sendMedia(chatId: number | string, kind: MediaKind, file: MediaFile, caption?: string): Promise<void> {
    this.media.push({ chatId, kind, file, caption });
  }
  async downloadFileByFileId(fileId: string): Promise<Uint8Array> {
    this.downloads.push(fileId);
    if (this.failIds.has(fileId)) throw new Error(`no file ${fileId}`);
    return this.files.get(fileId) ?? new Uint8Array([0]);
  }
}

/** A session whose composer answers from a script; the last answer repeats. */
export class FakeSession implements PrimarySession {
  injected: string[] = [];
  composerStates: ComposerState[];
  constructor(
    public up = true,
    composer: ComposerState[] = ["empty"],
    public sendOk = true,
  ) {
    this.composerStates = composer;
  }
  async exists(): Promise<boolean> {
    return this.up;
  }
  async composer(): Promise<ComposerState> {
    const s = this.composerStates.length > 1 ? this.composerStates.shift()! : this.composerStates[0];
    return s;
  }
  async send(text: string): Promise<boolean> {
    if (this.sendOk) this.injected.push(text);
    return this.sendOk;
  }
}

export class FakeInbox implements Inbox {
  available = true;
  notes: { body: string; requestId: string }[] = [];
  statusText = "=== firstmate status ===\n";
  noteOk = true;
  statusFails = false;
  async note(body: string, requestId: string): Promise<boolean> {
    this.notes.push({ body, requestId });
    return this.noteOk;
  }
  async status(): Promise<string> {
    if (this.statusFails) throw new Error("status down");
    return this.statusText;
  }
}

export function textUpdate(id: number, from: number, text: string, chat = from): TgUpdate {
  return {
    update_id: id,
    message: { message_id: id, from: { id: from }, chat: { id: chat, type: "private" }, text },
  };
}

export function voiceUpdate(id: number, from: number, fileId: string): TgUpdate {
  return {
    update_id: id,
    message: { message_id: id, from: { id: from }, chat: { id: from, type: "private" }, voice: { file_id: fileId } },
  };
}

/** A message carrying files: pass the Telegram fields (photo, document, video, audio, caption, media_group_id). */
export function fileUpdate(id: number, from: number, fields: Partial<TgMessage>): TgUpdate {
  return {
    update_id: id,
    message: { message_id: id, from: { id: from }, chat: { id: from, type: "private" }, ...fields },
  };
}
