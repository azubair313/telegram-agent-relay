// `tg-reply --room <text>`: the agent's answer to the room. The room checks it (is the agent
// addressed, is the room paused, did it acknowledge the rules, does it look like a secret). When the
// room takes it, this relay mirrors it into the room's Telegram group, labelled with the agent's
// name. Only the relay of the agent that wrote a message mirrors it, so nothing is posted twice.

import type { Attachment, Notice } from "../../room/src/protocol.ts";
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

export interface SayDeps {
  membership: Membership;
  api: RoomApi;
  tg: TelegramApi | null;
}

/** Post what a request to the room gave this relay to tell the owner, which it does while the owner relay is offline. */
async function tellOwner(notice: Notice | undefined, d: SayDeps): Promise<void> {
  if (notice && d.tg) await d.tg.sendMessage(d.membership.groupId, notice.text).catch(() => undefined);
}

/** Run a request to the room. When the room refuses it with a warning for the owner, post that in the group. */
export async function warningOwner<T>(d: SayDeps, request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (err) {
    if (err instanceof RoomError) await tellOwner(err.notice, d);
    throw err;
  }
}

/** Post one message to the room, then mirror it, or have the owner told that it is not in the group. Throws RoomError when the room refuses it. */
export async function roomSay(text: string, attachmentUrls: string[], d: SayDeps): Promise<SayOutcome> {
  const attachments: Attachment[] = attachmentUrls.map((url) => ({ url }));
  const res = await warningOwner(d, () => d.api.say(text, { attachments }));
  const out: SayOutcome = { ...res, mirrored: false };
  try {
    if (!d.tg) throw new Error("no Telegram bot token is set up on this machine");
    for (const piece of splitMessage(mirrorText(d.membership.name, text.trim(), attachments))) {
      await d.tg.sendMessage(d.membership.groupId, piece);
    }
    out.mirrored = true;
  } catch (err) {
    out.mirrorError = (err as Error).message;
    await d.api.unmirrored().catch(() => undefined);
  }
  await tellOwner(res.notice, d);
  return out;
}

/** Say that the rules at this version were read. */
export async function roomAck(version: number, d: { api: RoomApi }): Promise<number> {
  await d.api.ack(version);
  return version;
}
