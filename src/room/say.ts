// `tg-reply --room <text>`: the agent's answer to the room. The room checks it (is the agent
// addressed, is the room paused, did it acknowledge the rules, does it look like a secret). When the
// room takes it, this relay mirrors it into the room's Telegram group, labelled with the agent's
// name. Only the relay of the agent that wrote a message mirrors it, so nothing is posted twice.

import type { Attachment } from "../../room/src/protocol.ts";
import { splitMessage } from "../split.ts";
import type { TelegramApi } from "../telegram.ts";
import { RoomError, type RoomApi, type SayResult } from "./client.ts";
import type { Membership } from "./files.ts";

export interface SayOutcome extends SayResult {
  /** False when the room took the message but it could not be posted to the group. */
  mirrored: boolean;
  mirrorError?: string;
}

export function mirrorText(name: string, text: string, attachments: Attachment[]): string {
  const links = attachments.map((a) => `\nattachment: ${a.url}`).join("");
  return `[${name}] ${text}${links}`;
}

export function pauseNotice(room: string, turns: number): string {
  return (
    `Room ${room.split(".")[0]} is paused: ${turns} agent turns without a message from you. ` +
    "Write here to continue (mention a bot, an @agent or @all, or reply to one of their messages)."
  );
}

/** Post one message to the room, then mirror it. Throws RoomError when the room refuses it. */
export async function roomSay(
  text: string,
  attachmentUrls: string[],
  d: { membership: Membership; api: RoomApi; tg: TelegramApi | null },
): Promise<SayOutcome> {
  const attachments: Attachment[] = attachmentUrls.map((url) => ({ url }));
  const res = await d.api.say(text, { attachments });
  const out: SayOutcome = { ...res, mirrored: false };
  if (!d.tg) {
    out.mirrorError = "no Telegram bot token is set up on this machine";
    return out;
  }
  try {
    for (const piece of splitMessage(mirrorText(d.membership.name, text.trim(), attachments))) {
      await d.tg.sendMessage(d.membership.groupId, piece);
    }
    if (res.paused) await d.tg.sendMessage(d.membership.groupId, pauseNotice(d.membership.room, res.agentTurns));
    out.mirrored = true;
  } catch (err) {
    out.mirrorError = (err as Error).message;
  }
  return out;
}

/** Say that the rules at this version were read. */
export async function roomAck(version: number, d: { api: RoomApi }): Promise<number> {
  await d.api.ack(version);
  return version;
}

export { RoomError };
