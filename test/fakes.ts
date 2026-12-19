// Test doubles for Telegram, the primary session and the firstmate inbox.

import type { ComposerState, PrimarySession } from "../src/session.ts";
import type { Inbox } from "../src/inbox.ts";
import type { TelegramApi, TgUpdate } from "../src/telegram.ts";

export class FakeApi implements TelegramApi {
  sent: { chatId: number | string; text: string }[] = [];
  typing: (number | string)[] = [];
  updates: TgUpdate[] = [];
  files = new Map<string, Uint8Array>();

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
  async downloadFileByFileId(fileId: string): Promise<Uint8Array> {
    const f = this.files.get(fileId);
    if (!f) throw new Error(`no file ${fileId}`);
    return f;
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
