// The relay's part in a room: it hands the room's messages to the agent, and, on the owner relay,
// carries the owner's words from the Telegram group into the room and keeps the rules pinned.
//
// The agent's own replies do not pass through here: it posts them with `tg-reply --room`
// (src/room/say.ts), which also mirrors them into the group, so each message is mirrored by the
// relay of the agent that wrote it and nowhere else.

import { isAllowed } from "../allowlist.ts";
import { attachmentsOf } from "../attachments.ts";
import { collapseNewlines, mentionsBot, waitForEmptyComposer, withoutBotMentions, type RelayDeps, type RoomHook } from "../relay.ts";
import type { TgMessage, TgUpdate } from "../telegram.ts";
import { formatRules, parseMentions, parseRulesText, type MemberInfo, type ServerFrame } from "../../room/src/protocol.ts";
import { RoomConnection, RoomError, type RoomApi } from "./client.ts";
import { formatMessage, formatRulesLine } from "./format.ts";
import type { Membership, RoomLocalState } from "./files.ts";

export type BridgeDeps = Pick<RelayDeps, "api" | "session" | "allowlist" | "log" | "now" | "sleep" | "composerWaitMs" | "composerPollMs">;

export interface BridgeOptions {
  membership: Membership;
  roomApi: RoomApi;
  local: RoomLocalState;
  deps: BridgeDeps;
  botUsername: string;
  /** How long to wait before trying again when the agent cannot take a line. */
  retryMs?: number;
  attempts?: number;
  connection?: Partial<ConstructorParameters<typeof RoomConnection>[0]>;
}

const REPLY_CONTEXT_CHARS = 200;

export const PIN_HEADER = (version: number) => `Room rules, version ${version}. Reply to this message with a full new version to replace them, or use /rules.`;

/** The rules the owner sent as a reply to the pinned message: the numbered list, without the header. */
export function rulesFromReply(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const first = lines.findIndex((l) => /^\s*\d+[.)]\s+/.test(l));
  return first < 0 ? [] : parseRulesText(lines.slice(first).join("\n"));
}

export class RoomBridge implements RoomHook {
  groupId: number | null;
  private me: { name: string; ownerRelay: boolean } = { name: "", ownerRelay: false };
  private members: MemberInfo[] = [];
  private conn: RoomConnection | null = null;
  private lineQueue: Promise<void> = Promise.resolve();
  private rulesSeen = 0;
  fatal: string | null = null;

  constructor(private readonly o: BridgeOptions) {
    this.groupId = o.membership.groupId;
    this.me.name = o.membership.name;
  }

  private get d(): BridgeDeps {
    return this.o.deps;
  }

  start(): void {
    this.conn = new RoomConnection({
      url: this.o.membership.url,
      room: this.o.membership.room,
      key: this.o.membership.key,
      since: () => this.o.local.readSeq(),
      onFrame: (f) => this.onFrame(f),
      onFatal: (why) => {
        this.fatal = why;
      },
      log: this.d.log,
      ...this.o.connection,
    });
    this.conn.start();
  }

  stop(): void {
    this.conn?.stop();
  }

  get connected(): boolean {
    return this.conn?.connected ?? false;
  }

  // ------------------------------------------------------------------------------- frames

  async onFrame(f: ServerFrame): Promise<void> {
    switch (f.t) {
      case "hello":
        this.groupId = f.room.groupId;
        this.me = { name: f.you.name, ownerRelay: f.you.ownerRelay };
        this.members = f.members;
        if (this.o.local.readSeq() === undefined) this.o.local.writeSeq(f.head);
        if (f.you.ackVersion !== f.rules.version) await this.tellRules(f.rules.version, f.rules.items, false);
        if (this.me.ownerRelay && (this.o.local.readPin()?.version ?? 0) < f.rules.version) await this.pinRules(f.rules.version, f.rules.items);
        return;
      case "members":
        this.members = f.members;
        this.me.ownerRelay = f.members.find((m) => m.name === this.me.name)?.ownerRelay ?? this.me.ownerRelay;
        return;
      case "rules":
        await this.tellRules(f.version, f.items, true);
        if (this.me.ownerRelay) await this.pinRules(f.version, f.items);
        return;
      case "warn":
        if (this.me.ownerRelay && this.groupId !== null) await this.post(this.groupId, `Warning: ${collapseNewlines(f.text)}`);
        return;
      case "system":
        this.d.log(`room: ${f.kind}${f.agentTurns ? ` after ${f.agentTurns} agent turns` : ""}`);
        return;
      case "error":
        this.d.log(`room: the room said: ${f.code}`);
        return;
      case "msg": {
        const seq = f.seq;
        const seen = this.o.local.readSeq() ?? 0;
        if (seq <= seen) return; // already handled: a replay after a reconnect
        const line = formatMessage(f, this.me.name);
        if (line === null) {
          this.d.log(`room: dropped a malformed message (seq ${seq})`);
        } else if (!(await this.deliverLine(line))) {
          this.d.log(`room: could not give message ${seq} to the agent; dropped`);
        }
        this.o.local.writeSeq(seq);
        return;
      }
    }
  }

  private async tellRules(version: number, items: string[], changed: boolean): Promise<void> {
    if (version <= this.rulesSeen) return;
    this.rulesSeen = version;
    const line = formatRulesLine(this.o.membership.room, version, items, changed);
    if (!(await this.deliverLine(line))) this.d.log(`room: could not give the rules (version ${version}) to the agent`);
  }

  /** Type one line into the agent, one at a time, trying again while the agent is away. */
  private deliverLine(line: string): Promise<boolean> {
    const run = this.lineQueue.then(async () => {
      const attempts = this.o.attempts ?? 6;
      for (let i = 0; i < attempts; i++) {
        if (await this.d.session.exists()) {
          if ((await waitForEmptyComposer(this.d.session, this.d)) === "empty" && (await this.d.session.send(line))) return true;
        }
        if (i < attempts - 1) await this.d.sleep(this.o.retryMs ?? 10_000);
      }
      return false;
    });
    this.lineQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // ------------------------------------------------------------------------------- Telegram group

  private async post(chatId: number | string, text: string): Promise<void> {
    try {
      await this.d.api.sendMessage(chatId, text);
    } catch (err) {
      this.d.log(`room: could not post to Telegram: ${(err as Error).message}`);
    }
  }

  /** Post the rules to the group and pin them, once per version. */
  private async pinRules(version: number, items: string[]): Promise<void> {
    if (this.groupId === null) return;
    if ((this.o.local.readPin()?.version ?? 0) >= version) return;
    let messageId: number;
    try {
      messageId = await this.d.api.sendMessageId(this.groupId, `${PIN_HEADER(version)}\n${formatRules(items)}`);
    } catch (err) {
      this.d.log(`room: could not post the rules to the group: ${(err as Error).message}`);
      return;
    }
    this.o.local.writePin({ version, messageId });
    try {
      await this.d.api.pinMessage(this.groupId, messageId);
    } catch (err) {
      this.d.log(`room: posted the rules but could not pin them (make the bot an admin with the right to pin): ${(err as Error).message}`);
    }
  }

  /**
   * A message in the room's group. Only the owner relay acts on it, and only for the owner. Returns
   * true when it was the room's business (the caller does nothing more), false to leave it to the
   * ordinary group rules.
   */
  async handleGroupMessage(update: TgUpdate, msg: TgMessage): Promise<boolean> {
    if (!this.me.ownerRelay || this.groupId === null || msg.chat.id !== this.groupId) return false;
    const senderId = msg.from?.id;
    if (senderId === undefined || msg.from?.is_bot || !isAllowed(senderId, this.d.allowlist()) || msg.forward_origin) return false;

    const own = typeof msg.text === "string" ? { text: msg.text, entities: msg.entities } : { text: msg.caption ?? "", entities: msg.caption_entities };
    const trimmed = own.text.trim();

    const cmd = /^\/rules(?:@(\w+))?(?:\s+([\s\S]*))?$/i.exec(trimmed);
    if (cmd && (!cmd[1] || cmd[1].toLowerCase() === this.o.botUsername.toLowerCase())) {
      await this.rulesCommand((cmd[2] ?? "").trim());
      return true;
    }

    const pin = this.o.local.readPin();
    if (pin && msg.reply_to_message?.message_id === pin.messageId && trimmed) {
      const items = rulesFromReply(trimmed);
      if (items.length === 0) {
        await this.post(this.groupId, "I did not find a numbered list in your reply, so the rules are unchanged. Use lines like \"1. text\".");
      } else {
        await this.editRules({ op: "set", items });
      }
      return true;
    }

    const names = this.members.map((m) => m.name);
    const named = parseMentions(own.text, names);
    const toAll = /(^|[^A-Za-z0-9_@.\-])@all(?![A-Za-z0-9_-])/i.test(own.text);
    const repliesToBot = msg.reply_to_message?.from?.is_bot === true;
    if (!mentionsBot(own.text, own.entities, this.o.botUsername) && !toAll && named.names.length === 0 && !repliesToBot) return false;

    this.d.log(`update ${update.update_id}: owner message for the room`);
    let text = withoutBotMentions(own.text, own.entities, this.o.botUsername);
    const quoted = repliesToBot ? collapseNewlines((msg.reply_to_message?.text ?? msg.reply_to_message?.caption ?? "").trim()) : "";
    if (quoted && text) {
      const snippet = quoted.length > REPLY_CONTEXT_CHARS ? `${quoted.slice(0, REPLY_CONTEXT_CHARS - 1)}…` : quoted;
      // A zero-width space after each @, so a name in the quoted text does not address that agent.
      text = `(replying to "${snippet.replace(/@/g, "@\u200b")}") ${text}`;
    }
    // Mentioning this relay's bot addresses its agent too, when the message names other agents.
    const botMentioned = mentionsBot(own.text, own.entities, this.o.botUsername);
    if (botMentioned && text && !toAll && named.names.length > 0 && !named.names.includes(this.me.name)) text = `@${this.me.name} ${text}`;
    const skipped = msg.voice || msg.sticker || msg.video_note || attachmentsOf(msg).length > 0;
    if (skipped) await this.post(senderId, "Files and voice notes in the group are not passed to the room, only text.");
    if (!text) {
      await this.post(senderId, "Nothing from your group message was sent to the room: it had no text.");
      return true;
    }
    try {
      const r = await this.o.roomApi.say(text, { as: "owner" });
      if (r.resumed) await this.post(this.groupId, "Room resumed.");
    } catch (err) {
      const why = err instanceof RoomError ? err.message : (err as Error).message;
      this.d.log(`room: owner message not delivered: ${why}`);
      await this.post(senderId, `Your message was not delivered to the room: ${why}`);
    }
    return true;
  }

  /** `/rules`, `/rules add <text>`, `/rules remove <n>`, `/rules edit <n> <text>`, `/rules history`, `/rules rollback <v>`. */
  private async rulesCommand(args: string): Promise<void> {
    const group = this.groupId!;
    const [verb = "", ...restWords] = args.split(/\s+/);
    const rest = args.slice(verb.length).trim();
    const n = Number.parseInt(restWords[0] ?? "", 10);
    try {
      switch (verb.toLowerCase()) {
        case "":
        case "show": {
          const r = await this.o.roomApi.rules();
          await this.post(group, `Room rules, version ${r.rules.version}:\n${formatRules(r.rules.items)}`);
          return;
        }
        case "add":
          if (!rest) return void (await this.post(group, "Usage: /rules add <text>"));
          return await this.editRules({ op: "add", text: rest });
        case "remove":
          if (!Number.isInteger(n)) return void (await this.post(group, "Usage: /rules remove <number>"));
          return await this.editRules({ op: "remove", n });
        case "edit": {
          const text = rest.replace(/^\d+\s*/, "");
          if (!Number.isInteger(n) || !text) return void (await this.post(group, "Usage: /rules edit <number> <new text>"));
          return await this.editRules({ op: "edit", n, text });
        }
        case "history": {
          const r = await this.o.roomApi.rules();
          const lines = r.history.map((h) => {
            const when = new Date(h.at).toISOString().slice(0, 16).replace("T", " ");
            const how = h.rollbackOf ? `rolled back to ${h.rollbackOf}` : `${h.count} rules, starts "${h.first}"`;
            return `v${h.version}${h.version === r.rules.version ? " (current)" : ""}, ${when} UTC, ${h.by}: ${how}`;
          });
          await this.post(group, `Rules versions (roll back with /rules rollback <number>):\n${lines.join("\n")}`);
          return;
        }
        case "rollback":
          if (!Number.isInteger(n)) return void (await this.post(group, "Usage: /rules rollback <version number>; see /rules history"));
          return await this.editRules({ op: "rollback", version: n });
        default:
          await this.post(group, "Usage: /rules, /rules add <text>, /rules remove <n>, /rules edit <n> <text>, /rules history, /rules rollback <version>, or reply to the pinned rules with a full new version.");
      }
    } catch (err) {
      await this.post(group, `Rules command failed: ${(err as Error).message}`);
    }
  }

  private async editRules(op: Parameters<RoomApi["editRules"]>[0]): Promise<void> {
    const group = this.groupId!;
    try {
      const before = (await this.o.roomApi.rules()).rules.version;
      const r = await this.o.roomApi.editRules(op, "telegram");
      // A change reaches every agent, and is pinned, by the room's rules frame.
      await this.post(group, r.version === before ? "No change: the rules are as they were." : `Rules updated to version ${r.version}. Every agent must acknowledge it before posting again.`);
    } catch (err) {
      await this.post(group, `Rules not changed: ${(err as Error).message}`);
    }
  }
}
