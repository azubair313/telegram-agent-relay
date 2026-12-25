// Pairing: admit the first Telegram user by a short code instead of a hand-written allowlist.
//
// Pairing runs only from the guided setup (`telegram-relay setup` or `./install.sh --setup`),
// never from the relay service, and only while the allowlist is empty or missing. The setup
// shows a random code in the terminal; the user sends it to the bot from a private chat. The
// first correct code writes that sender's id to access.json and ends pairing. The code is
// single use, expires after PAIRING_TTL_MS, and a few wrong attempts end pairing. The code is
// compared in constant time and is never logged.

import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseAllowlist } from "./allowlist.ts";
import type { TgMessage } from "./telegram.ts";

/** How long a pairing code is valid. */
export const PAIRING_TTL_MS = 10 * 60 * 1000;
/** Wrong codes allowed before pairing ends. */
export const PAIRING_MAX_ATTEMPTS = 5;
/** Digits in a pairing code. */
export const PAIRING_CODE_DIGITS = 6;

/** A random code of PAIRING_CODE_DIGITS digits, from a cryptographic source. */
export function newPairingCode(): string {
  let code = "";
  for (let i = 0; i < PAIRING_CODE_DIGITS; i++) code += String(randomInt(0, 10));
  return code;
}

/** Constant-time equality. Both sides are hashed first, so their lengths do not leak either. */
export function codesMatch(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/** What one message did to the pairing. */
export type PairingOutcome =
  | { kind: "paired"; userId: number; chatId: number }
  /** A private-chat text that is not the code. attemptsLeft is 0 when pairing just ended. */
  | { kind: "wrong"; chatId: number; attemptsLeft: number }
  /** Not a pairing attempt: a group chat, a bot, no text, /start, or sent before pairing began. */
  | { kind: "ignored"; reason: string }
  /** Pairing is over: paired already, expired, or too many wrong attempts. */
  | { kind: "closed"; reason: PairingEnd };

export type PairingEnd = "paired" | "expired" | "locked";

export interface PairingOptions {
  code: string;
  /** Epoch ms when pairing began; an earlier message is not counted as a wrong code. */
  startedAt: number;
}

/** The state of one pairing: one code, one success at most. Pure; the caller does the I/O. */
export class Pairing {
  private readonly code: string;
  readonly startedAt: number;
  readonly expiresAt: number;
  private attemptsLeft = PAIRING_MAX_ATTEMPTS;
  private ended: PairingEnd | null = null;

  constructor(opts: PairingOptions) {
    if (!/^\d{6,}$/.test(opts.code)) throw new Error("a pairing code must be at least 6 digits");
    this.code = opts.code;
    this.startedAt = opts.startedAt;
    this.expiresAt = opts.startedAt + PAIRING_TTL_MS;
  }

  /** Null while pairing is open, else why it ended. Checks expiry against now. */
  end(now: number): PairingEnd | null {
    if (this.ended === null && now >= this.expiresAt) this.ended = "expired";
    return this.ended;
  }

  /** Consider one incoming message at time now. */
  consider(msg: TgMessage | undefined, now: number): PairingOutcome {
    const ended = this.end(now);
    if (ended) return { kind: "closed", reason: ended };
    if (!msg) return { kind: "ignored", reason: "not a message" };
    const from = msg.from;
    // Only a person in a private chat with the bot can pair. A group chat has a negative id,
    // and in a private chat the chat id equals the sender's id.
    if (msg.chat.type !== "private") return { kind: "ignored", reason: "not a private chat" };
    if (!from || from.is_bot) return { kind: "ignored", reason: "no human sender" };
    if (!Number.isSafeInteger(from.id) || from.id <= 0 || msg.chat.id !== from.id) {
      return { kind: "ignored", reason: "not a private chat" };
    }
    if (typeof msg.text !== "string") return { kind: "ignored", reason: "no text" };

    const given = msg.text.replace(/\s+/g, "");
    if (codesMatch(given, this.code)) {
      this.ended = "paired";
      return { kind: "paired", userId: from.id, chatId: msg.chat.id };
    }
    if (/^\/start(\s|$)/.test(msg.text)) return { kind: "ignored", reason: "start command" };
    if (typeof msg.date === "number" && msg.date * 1000 < this.startedAt - 1000 && !/^\d+$/.test(given)) {
      return { kind: "ignored", reason: "sent before pairing began" };
    }
    this.attemptsLeft -= 1;
    if (this.attemptsLeft <= 0) {
      this.attemptsLeft = 0;
      this.ended = "locked";
    }
    return { kind: "wrong", chatId: msg.chat.id, attemptsLeft: this.attemptsLeft };
  }
}

/** The access.json document, or {} when the file is missing. Throws when it is not a JSON object. */
function readAccessDoc(accessFile: string): Record<string, unknown> {
  if (!existsSync(accessFile)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(accessFile, "utf8"));
  } catch {
    throw new Error(`${accessFile} is not valid JSON; fix or remove it, then run the setup again`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${accessFile} is not a JSON object; fix or remove it, then run the setup again`);
  }
  return parsed as Record<string, unknown>;
}

/** How many users the allowlist admits. Pairing may start only at 0. Throws when the file is malformed. */
export function allowedCount(accessFile: string): number {
  return parseAllowlist(readAccessDoc(accessFile)).size;
}

/**
 * Write userId as the only allowlisted id, mode 600. Other keys already in the file are kept.
 * Refuses when the allowlist already admits someone, or when the file exists but is not a JSON
 * object (so a hand-edited file is never replaced).
 */
export function writePairedUser(accessFile: string, userId: number): void {
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error("only a positive user id can be paired");
  const doc = readAccessDoc(accessFile);
  if (parseAllowlist(doc).size > 0) throw new Error("the allowlist already admits someone; pairing is off");
  doc.allowFrom = [String(userId)];
  mkdirSync(dirname(accessFile), { recursive: true, mode: 0o700 });
  const tmp = `${accessFile}.pairing.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, accessFile);
}
