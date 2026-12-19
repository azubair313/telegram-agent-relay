// The relay's decision logic for one Telegram update. Every dependency is
// injected, so the rules can be tested with fakes for Telegram and the session.

import { attachmentsOf, ATTACHMENT_LIMIT_BYTES, safeMime, saveAttachment, type Attachment } from "./attachments.ts";
import { isAllowed } from "./allowlist.ts";
import type { Inbox } from "./inbox.ts";
import type { PrimarySession } from "./session.ts";
import { splitMessage } from "./split.ts";
import type { StateStore } from "./state.ts";
import type { TelegramApi, TgMessage, TgUpdate } from "./telegram.ts";
import { VoiceError } from "./voice/types.ts";

export const MARK = "[telegram] ";

/** Name of the agent session in replies, when the config does not set one. */
export const DEFAULT_AGENT_NAME = "firstmate";

/** Longest a voice note may take to transcribe before the sender is told and nothing is injected. */
export const VOICE_TIMEOUT_MS = 120_000;

export interface RelayDeps {
  api: TelegramApi;
  session: PrimarySession;
  inbox: Inbox;
  state: StateStore;
  /** Private folder where files sent from Telegram are saved. */
  filesDir: string;
  /** How replies name the agent: "firstmate", or "the agent" without the firstmate extra. */
  agentName?: string;
  /** The agent session as a noun phrase: "firstmate session", or "agent session". */
  agentSession?: string;
  /** Re-read on every update, so the allowlist can change without a restart. */
  allowlist: () => Set<string>;
  /** Null when voice notes can be transcribed, otherwise the reason they cannot. */
  voiceUnavailable: () => string | null;
  /** Transcribe downloaded OGG/Opus bytes. Honours the signal; throws when it cannot. */
  transcribe: (audio: Uint8Array, signal: AbortSignal) => Promise<string>;
  /** How long one voice note may take. */
  voiceTimeoutMs: number;
  log: (line: string) => void;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** How long to wait for unsent terminal input to clear before queueing instead. */
  composerWaitMs: number;
  composerPollMs: number;
  /** How long the typing indicator runs after an injection, if no reply is sent. */
  typingMs: number;
}

/** Flatten newlines so the injected text is one line, as the firstmate daemon does. */
export function collapseNewlines(text: string): string {
  return text.replace(/\r?\n/g, " - ");
}

/**
 * Wait until the composer holds no unsent text. Returns "empty" when it is safe
 * to type, "timeout" when it never cleared in time.
 */
export async function waitForEmptyComposer(
  session: PrimarySession,
  d: Pick<RelayDeps, "now" | "sleep" | "composerWaitMs" | "composerPollMs" | "log">,
): Promise<"empty" | "timeout"> {
  const start = d.now();
  let announced = false;
  for (;;) {
    if ((await session.composer()) === "empty") return "empty";
    if (!announced) {
      d.log("waiting: agent busy or unsent text in the terminal input");
      announced = true;
    }
    if (d.now() - start >= d.composerWaitMs) return "timeout";
    await d.sleep(d.composerPollMs);
  }
}

async function say(d: RelayDeps, chatId: number, text: string): Promise<void> {
  try {
    for (const piece of splitMessage(text)) {
      await d.api.sendMessage(chatId, piece);
    }
  } catch (err) {
    d.log(`send to Telegram failed: ${(err as Error).message}`);
  }
}

/** Queue into the firstmate inbox when the extra is on, and tell the sender what happened. */
async function queueInstead(d: RelayDeps, update: TgUpdate, chatId: number, body: string, why: string): Promise<void> {
  const session = d.agentSession ?? `${DEFAULT_AGENT_NAME} session`;
  const name = agentName(d);
  if (!d.inbox.available) {
    d.log(`update ${update.update_id}: ${why}; not queued (no inbox)`);
    await say(d, chatId, `The ${session} is not reachable (${why}). Send it again.`);
    return;
  }
  const ok = await d.inbox.note(body, `tg-${update.update_id}`);
  d.log(`update ${update.update_id}: ${why}; ${ok ? "queued in firstmate inbox" : "queueing FAILED"}`);
  await say(
    d,
    chatId,
    ok
      ? `The ${session} is not reachable (${why}). Your message is queued and ${name} will answer when it is back.`
      : `The ${session} is not reachable (${why}) and the message could not be queued. Send it again.`,
  );
}

function agentName(d: RelayDeps): string {
  return d.agentName ?? DEFAULT_AGENT_NAME;
}

async function sendStatus(d: RelayDeps, chatId: number): Promise<void> {
  if (!d.inbox.available) {
    await say(d, chatId, "Status needs the firstmate extra (TG_FIRSTMATE=on).");
    return;
  }
  try {
    const out = (await d.inbox.status()).trimEnd();
    await say(d, chatId, out || "(no status output)");
  } catch (err) {
    d.log(`status failed: ${(err as Error).message}`);
    await say(d, chatId, "Status is unavailable right now.");
  }
}

/** Inject one line into the agent session, or queue it when the session cannot take it. */
async function deliver(d: RelayDeps, update: TgUpdate, chatId: number, body: string): Promise<void> {
  if (!(await d.session.exists())) {
    await queueInstead(d, update, chatId, body, "session not running");
    return;
  }

  if ((await waitForEmptyComposer(d.session, d)) !== "empty") {
    await queueInstead(d, update, chatId, body, "agent busy or unsent input did not clear");
    return;
  }

  if (await d.session.send(body)) {
    const now = d.now();
    d.state.writePending({ chatId, since: now, deadline: now + d.typingMs });
    d.log(`update ${update.update_id}: injected`);
    return;
  }
  await queueInstead(d, update, chatId, body, "input was not confirmed");
}

/**
 * Save each file of one message and inject one `attachment:` line per file.
 * A file that is too large or cannot be downloaded or saved is not injected;
 * the sender is told why, and the other files still go through.
 */
async function relayAttachments(d: RelayDeps, update: TgUpdate, msg: TgMessage, files: Attachment[]): Promise<void> {
  const chatId = msg.chat.id;
  const caption = (msg.caption ?? "").trim();
  const captionText = caption ? collapseNewlines(caption) : "none";
  const tooLarge = `Attachment is over the 20 MB limit: nothing was sent to ${agentName(d)}.`;

  for (const file of files) {
    if (file.fileSize !== undefined && file.fileSize > ATTACHMENT_LIMIT_BYTES) {
      d.log(`update ${update.update_id}: attachment refused, ${file.fileSize} bytes`);
      await say(d, chatId, tooLarge);
      continue;
    }

    let bytes: Uint8Array;
    try {
      bytes = await d.api.downloadFileByFileId(file.fileId);
    } catch (err) {
      d.log(`update ${update.update_id}: attachment download failed: ${(err as Error).message}`);
      await say(d, chatId, `Attachment could not be downloaded: nothing was sent to ${agentName(d)}.`);
      continue;
    }
    if (bytes.length > ATTACHMENT_LIMIT_BYTES) {
      d.log(`update ${update.update_id}: attachment refused, ${bytes.length} bytes`);
      await say(d, chatId, tooLarge);
      continue;
    }

    let path: string;
    try {
      path = saveAttachment(d.filesDir, bytes, msg.message_id, file, d.now());
    } catch (err) {
      d.log(`update ${update.update_id}: attachment save failed: ${(err as Error).message}`);
      await say(d, chatId, `Attachment could not be saved: nothing was sent to ${agentName(d)}.`);
      continue;
    }

    const type = safeMime(file.mime, file.kind);
    await deliver(d, update, chatId, `${MARK}attachment: ${path} (${type}, ${bytes.length} bytes) caption: ${captionText}`);
  }
}

/**
 * Download, transcribe and relay one voice note. The sender is told the transcript,
 * so they see what was heard. A failure or timeout is reported and nothing is injected.
 */
async function relayVoice(d: RelayDeps, update: TgUpdate, msg: TgMessage): Promise<void> {
  const chatId = msg.chat.id;
  const unavailable = d.voiceUnavailable();
  if (unavailable) {
    d.log(`update ${update.update_id}: voice note refused, ${unavailable}`);
    await say(d, chatId, `Voice notes unavailable: nothing was sent to ${agentName(d)}.`);
    return;
  }

  let audio: Uint8Array;
  try {
    audio = await d.api.downloadFileByFileId(msg.voice!.file_id);
  } catch (err) {
    d.log(`update ${update.update_id}: voice download failed: ${(err as Error).message}`);
    await say(d, chatId, `Voice note could not be downloaded: nothing was sent to ${agentName(d)}.`);
    return;
  }

  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctl.abort();
      reject(new VoiceError(`timed out after ${d.voiceTimeoutMs / 1000} s`));
    }, d.voiceTimeoutMs);
  });

  let text: string;
  try {
    text = await Promise.race([d.transcribe(audio, ctl.signal), timedOut]);
  } catch (err) {
    const reason = err instanceof VoiceError ? err.message : "transcription failed";
    d.log(`update ${update.update_id}: transcription failed: ${reason}`);
    await say(d, chatId, `Voice note could not be transcribed (${reason}): nothing was sent to ${agentName(d)}.`);
    return;
  } finally {
    clearTimeout(timer);
  }

  text = text.trim();
  if (!text) {
    d.log(`update ${update.update_id}: transcription came back empty`);
    await say(d, chatId, `Voice note could not be transcribed (transcription came back empty): nothing was sent to ${agentName(d)}.`);
    return;
  }
  d.log(`update ${update.update_id}: voice transcribed, ${text.length} characters`);
  await say(d, chatId, `Heard: ${text}`);
  await deliver(d, update, chatId, `${MARK}(voice) ${collapseNewlines(text)}`);
}

/** Handle one Telegram update. Silently drops anything not from the allowlisted private chat. */
export async function handleUpdate(update: TgUpdate, d: RelayDeps): Promise<void> {
  const msg = update.message;
  if (!msg) return;

  const senderId = msg.from?.id;
  if (msg.chat.type !== "private" || msg.chat.id !== senderId || !isAllowed(senderId, d.allowlist())) {
    d.log(`update ${update.update_id}: dropped, sender not on the allowlist`);
    return;
  }
  const chatId = msg.chat.id;

  let text: string;
  if (typeof msg.text === "string") {
    text = msg.text;
  } else if (msg.voice) {
    await relayVoice(d, update, msg);
    return;
  } else {
    const files = attachmentsOf(msg);
    if (files.length > 0) {
      await relayAttachments(d, update, msg, files);
      return;
    }
    await say(d, chatId, `Only text, voice notes, photos, documents, video and audio reach ${agentName(d)}.`);
    return;
  }

  text = text.trim();
  if (!text) return;

  if (text === "/status") {
    await sendStatus(d, chatId);
    return;
  }

  await deliver(d, update, chatId, `${MARK}${collapseNewlines(text)}`);
}
