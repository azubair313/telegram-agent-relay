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

/**
 * Post a notice for the owner in the room's group, unless another relay has or is about to. True once
 * it is posted, false while another relay is posting it. Throws when this relay could not post it.
 */
export async function postNotice(n: Notice, groupId: number, d: { api: RoomApi; tg: TelegramApi }): Promise<boolean> {
  const claim = await d.api.notice(n.id, "claim");
  if (!claim.granted) return claim.done;
  try {
    await d.tg.sendMessage(groupId, n.text);
  } catch (err) {
    await d.api.notice(n.id, "failed");
    throw err;
  }
  await d.api.notice(n.id, "posted");
  return true;
}

export interface SayDeps {
  membership: Membership;
  api: RoomApi;
  tg: TelegramApi | null;
}

/** Post what a request to the room gave this relay to tell the owner. When it cannot, the owner relay does. */
async function tellOwner(notice: Notice | undefined, d: SayDeps): Promise<void> {
  if (notice && d.tg) await postNotice(notice, d.membership.groupId, { api: d.api, tg: d.tg }).catch(() => undefined);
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

/** Post one message to the room, then mirror it. Throws RoomError when the room refuses it. */
export async function roomSay(text: string, attachmentUrls: string[], d: SayDeps): Promise<SayOutcome> {
  const attachments: Attachment[] = attachmentUrls.map((url) => ({ url }));
  const res = await warningOwner(d, () => d.api.say(text, { attachments }));
  const out: SayOutcome = { ...res, mirrored: false };
  if (!d.tg) {
    out.mirrorError = "no Telegram bot token is set up on this machine";
    return out;
  }
  try {
    for (const piece of splitMessage(mirrorText(d.membership.name, text.trim(), attachments))) {
      await d.tg.sendMessage(d.membership.groupId, piece);
    }
    out.mirrored = true;
  } catch (err) {
    out.mirrorError = (err as Error).message;
  }
  await tellOwner(res.notice, d);
  return out;
}

/** Say that the rules at this version were read. */
export async function roomAck(version: number, d: { api: RoomApi }): Promise<number> {
  await d.api.ack(version);
  return version;
}

export { RoomError };
