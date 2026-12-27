// The relay's part in a room: it hands the room's messages to the agent, and, on the owner relay,
// carries the owner's words from the Telegram group into the room and keeps the rules pinned.
//
// The agent's own replies do not pass through here: it posts them with `tg-reply --room`
// (src/room/say.ts), which also mirrors them into the group, so each message is mirrored by the
// relay of the agent that wrote it and nowhere else.

import { isAllowed } from "../allowlist.ts";
import { attachmentsOf } from "../attachments.ts";
import { collapseNewlines, mentionsBot, waitForEmptyComposer, withoutBotMentions, withPane, type RelayDeps, type RoomHook } from "../relay.ts";
import { splitMessage } from "../split.ts";
import { TelegramError, type TgMessage, type TgUpdate } from "../telegram.ts";
import { QUOTE_MAX_CHARS, formatRules, parseMentions, parseRulesText, type MemberInfo, type Notice, type RulesDoc, type ServerFrame } from "../../room/src/protocol.ts";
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
  /** Keep the group's new id for the next start, and for `tg-reply --room`. */
  saveGroupId: (groupId: number) => void;
  /** How long to wait before trying again when the agent cannot take a line. */
  retryMs?: number;
  /** How many times an agent that is there and idle may refuse a line before the line is given up. */
  attempts?: number;
  connection?: Partial<ConstructorParameters<typeof RoomConnection>[0]>;
}

/** How long the owner relay waits before it tries again to post a notice, and how often it tries. */
const NOTICE_WAIT_MS = 3_000;
const NOTICE_TRIES = 30;

export const PIN_HEADER = (version: number) => `Room rules, version ${version}. Reply to this message with a full new version to replace them, or use /rules.`;

/** The rules the owner sent as a reply to the pinned message: the numbered list, without the header. */
export function rulesFromReply(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const first = lines.findIndex((l) => /^\s*\d+[.)]\s+/.test(l));
  return first < 0 ? [] : parseRulesText(lines.slice(first).join("\n"));
}

export class RoomBridge implements RoomHook {
  private groupId: number;
  private me: { name: string; ownerRelay: boolean } = { name: "", ownerRelay: false };
  private members: MemberInfo[] = [];
  /** The current rules; null until the room's hello, which also gives the role and the members. */
  private rules: RulesDoc | null = null;
  private pinning: Promise<void> = Promise.resolve();
  private conn: RoomConnection | null = null;
  private stopped = false;
  /** What waits to be typed into the agent, in order. */
  private agentQueue: Promise<void> = Promise.resolve();
  /** The newest message and rules version put in the queue: a reconnect sends them again. */
  private queuedSeq = 0;
  private queuedRules = 0;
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
    this.stopped = true;
    this.conn?.stop();
  }

  get connected(): boolean {
    return this.conn?.connected ?? false;
  }

  // ------------------------------------------------------------------------------- frames

  async onFrame(f: ServerFrame): Promise<void> {
    switch (f.t) {
      case "hello":
        this.setGroupId(f.room.groupId);
        this.me = { name: f.you.name, ownerRelay: f.you.ownerRelay };
        this.members = f.members;
        this.rules = f.rules;
        this.o.local.adopt(f.room.createdAt, f.head);
        if (f.you.ackVersion !== f.rules.version) this.tellRules(f.rules.version, f.rules.items, false);
        await this.pinRules();
        return;
      case "members":
        this.members = f.members;
        this.me.ownerRelay = f.members.find((m) => m.name === this.me.name)?.ownerRelay ?? this.me.ownerRelay;
        await this.pinRules();
        return;
      case "rules":
        this.rules = { version: f.version, items: f.items };
        this.tellRules(f.version, f.items, true);
        await this.pinRules();
        return;
      case "notice":
        if (this.me.ownerRelay) void this.tellOwner(f);
        return;
      case "system":
        this.d.log(`room: ${f.kind}${f.agentTurns ? ` after ${f.agentTurns} agent turns` : ""}`);
        return;
      case "group":
        this.setGroupId(f.groupId);
        await this.pinRules();
        return;
      case "msg": {
        const seq = f.seq;
        if (seq <= Math.max(this.queuedSeq, this.o.local.readSeq() ?? 0)) return; // a replay after a reconnect
        this.queuedSeq = seq;
        const lines = formatMessage(f, this.me.name);
        if (lines === null) this.d.log(`room: dropped a malformed message (seq ${seq})`);
        this.deliver(lines ?? [], `message ${seq}`, () => this.o.local.writeSeq(seq));
        return;
      }
    }
  }

  private tellRules(version: number, items: string[], changed: boolean): void {
    if (version <= this.queuedRules) return;
    this.queuedRules = version;
    this.deliver([formatRulesLine(this.o.membership.room, version, items, changed)], `the rules (version ${version})`, (typed) => {
      if (!typed && this.queuedRules === version) this.queuedRules = 0;
    });
  }

  /** Queue lines for the agent. `done` runs once they are typed, or given up and the group told so. */
  private deliver(lines: string[], what: string, done: (typed: boolean) => void): void {
    this.agentQueue = this.agentQueue
      .then(async () => {
        const typed = await this.typeLines(lines);
        if (this.stopped) return;
        if (!typed) {
          this.d.log(`room: could not give ${what} to the agent; dropped`);
          await this.postGroup(`Warning: ${this.me.name}'s relay could not give ${what} to its agent, and dropped it.`);
        }
        done(typed);
      })
      .catch((err) => this.d.log(`room: ${what}: ${(err as Error).message}`));
  }

  /** Type lines into the agent with nothing else in between, waiting for as long as the agent is away or busy. */
  private async typeLines(lines: string[]): Promise<boolean> {
    const { session } = this.d;
    let next = 0;
    let refusals = 0;
    while (!this.stopped) {
      const outcome = await withPane(session, async () => {
        for (; next < lines.length; next++) {
          if (!(await session.exists()) || (await waitForEmptyComposer(session, this.d)) !== "empty") return "away";
          if (!(await session.send(lines[next]))) return "refused";
          refusals = 0;
        }
        return "typed";
      }).catch((err) => {
        this.d.log(`room: the agent session could not be reached: ${(err as Error).message}`);
        return "away";
      });
      if (outcome === "typed") return true;
      if (outcome === "refused" && ++refusals >= (this.o.attempts ?? 6)) return false;
      await this.d.sleep(this.o.retryMs ?? 10_000);
    }
    return false;
  }

  /** On the owner relay: see that a notice for the owner is posted in the group, once. */
  private async tellOwner(n: Notice): Promise<void> {
    for (let i = 0; i < NOTICE_TRIES; i++) {
      if (this.stopped || !this.me.ownerRelay) return;
      try {
        const claim = await this.o.roomApi.notice(n.id, "claim");
        if (claim.done) return;
        if (claim.granted) {
          try {
            await this.toGroup((groupId) => this.d.api.sendMessage(groupId, n.text));
          } catch (err) {
            await this.o.roomApi.notice(n.id, "failed");
            throw err;
          }
          await this.o.roomApi.notice(n.id, "posted");
          return;
        }
      } catch (err) {
        this.d.log(`room: could not post a notice to the group: ${(err as Error).message}`);
      }
      await this.d.sleep(NOTICE_WAIT_MS);
    }
  }

  // ------------------------------------------------------------------------------- Telegram group

  private setGroupId(groupId: number): void {
    if (this.groupId === groupId) return;
    this.groupId = groupId;
    this.o.saveGroupId(groupId);
    this.d.log(`room: the group's id is now ${groupId}`);
  }

  /** Telegram said the group has a new id: tell the room, which tells every relay. */
  private async moveGroup(groupId: number): Promise<void> {
    await this.o.roomApi.setGroup(groupId);
    this.setGroupId(groupId);
  }

  /** Do something in the room's group. On the owner relay, follow the group when Telegram says it moved. */
  private async toGroup<T>(send: (groupId: number) => Promise<T>): Promise<T> {
    try {
      return await send(this.groupId);
    } catch (err) {
      if (!this.me.ownerRelay || !(err instanceof TelegramError) || err.migrateTo === undefined) throw err;
      await this.moveGroup(err.migrateTo);
      return await send(this.groupId);
    }
  }

  private async post(text: string, send: (piece: string) => Promise<void>): Promise<void> {
    try {
      for (const piece of splitMessage(text)) await send(piece);
    } catch (err) {
      this.d.log(`room: could not post to Telegram: ${(err as Error).message}`);
    }
  }

  private postGroup(text: string): Promise<void> {
    return this.post(text, (piece) => this.toGroup((groupId) => this.d.api.sendMessage(groupId, piece)));
  }

  private postOwner(ownerId: number, text: string): Promise<void> {
    return this.post(text, (piece) => this.d.api.sendMessage(ownerId, piece));
  }

  /** On the owner relay: post the current rules to the group and pin them, unless they are pinned already. */
  private pinRules(): Promise<void> {
    this.pinning = this.pinning
      .then(async () => {
        if (this.rules === null || this.stopped) return;
        if (!this.me.ownerRelay) return this.o.local.forgetPin();
        const rules = this.rules;
        await this.toGroup((groupId) => this.pinIn(groupId, rules));
      })
      .catch((err) => this.d.log(`room: could not pin the rules in the group: ${(err as Error).message}`));
    return this.pinning;
  }

  private async pinIn(groupId: number, { version, items }: RulesDoc): Promise<void> {
    let pin = this.o.local.readPin();
    if (pin?.version !== version || pin.groupId !== groupId) {
      const messageId = await this.d.api.sendMessageId(groupId, `${PIN_HEADER(version)}\n${formatRules(items)}`);
      pin = { version, groupId, messageId, pinned: false, told: false };
      this.o.local.writePin(pin);
    }
    if (pin.pinned) return;
    try {
      await this.d.api.pinMessage(groupId, pin.messageId);
      this.o.local.writePin({ ...pin, pinned: true });
    } catch (err) {
      const refused = err instanceof TelegramError && err.migrateTo === undefined && (err.code === 400 || err.code === 403);
      if (refused && !pin.told) {
        await this.d.api.sendMessage(
          groupId,
          `Warning: I could not pin the room rules, version ${version} (${err.message}). Make this bot an admin with the right to pin messages; it tries again when you next write here.`,
        );
        this.o.local.writePin({ ...pin, told: true });
      }
      throw err;
    }
  }

  /** The group became a supergroup. When the room cannot be told, say in the new group what to do. */
  private async followGroup(groupId: number): Promise<void> {
    try {
      await this.moveGroup(groupId);
    } catch (err) {
      const why = (err as Error).message;
      this.d.log(`room: could not move the room to group ${groupId}: ${why}`);
      if (err instanceof RoomError && err.code === "forbidden") return;
      await this.post(`Warning: this group has a new id, and the room could not be told (${why}). Run: telegram-relay room set --group ${groupId}`, (piece) =>
        this.d.api.sendMessage(groupId, piece),
      );
    }
  }

  /**
   * A message in the room's group. Only the owner relay acts on it, and only for the owner. Returns
   * true when it was the room's business (the caller does nothing more), false to leave it to the
   * ordinary group rules.
   */
  async handleGroupMessage(update: TgUpdate, msg: TgMessage): Promise<boolean> {
    if (msg.chat.id !== this.groupId) return false;
    if (msg.migrate_to_chat_id !== undefined) {
      if (this.rules !== null && !this.me.ownerRelay) return false;
      await this.followGroup(msg.migrate_to_chat_id);
      return true;
    }
    const senderId = msg.from?.id;
    if (senderId === undefined || msg.from?.is_bot || !isAllowed(senderId, this.d.allowlist()) || msg.forward_origin) return false;

    const own = typeof msg.text === "string" ? { text: msg.text, entities: msg.entities } : { text: msg.caption ?? "", entities: msg.caption_entities };
    const trimmed = own.text.trim();

    const cmd = /^\/rules(?:@(\w+))?(?:\s+([\s\S]*))?$/i.exec(trimmed);
    const rulesCmd = cmd !== null && (!cmd[1] || cmd[1].toLowerCase() === this.o.botUsername.toLowerCase());
    const repliesToBot = msg.reply_to_message?.from?.is_bot === true;

    if (this.rules === null) {
      if (this.fatal !== null || !(rulesCmd || repliesToBot || own.text.includes("@"))) return false;
      try {
        const { members } = await this.o.roomApi.status();
        if (this.rules === null) {
          this.members = members;
          this.me.ownerRelay = members.find((m) => m.name === this.me.name)?.ownerRelay ?? false;
        }
      } catch (err) {
        this.d.log(`room: owner message not delivered: ${(err as Error).message}`);
        await this.postOwner(senderId, `The room could not be reached, so your group message was not delivered to it: ${(err as Error).message}`);
        return false;
      }
    }
    if (!this.me.ownerRelay) return false;
    void this.pinRules();

    if (rulesCmd) {
      await this.rulesCommand((cmd[2] ?? "").trim());
      return true;
    }

    const pin = this.o.local.readPin();
    if (pin?.groupId === this.groupId && msg.reply_to_message?.message_id === pin.messageId && trimmed) {
      const items = rulesFromReply(trimmed);
      if (items.length === 0) {
        await this.postGroup("I did not find a numbered list in your reply, so the rules are unchanged. Use lines like \"1. text\".");
      } else {
        await this.editRules({ op: "set", items });
      }
      return true;
    }

    const names = this.members.map((m) => m.name);
    const named = parseMentions(own.text, names);
    if (!mentionsBot(own.text, own.entities, this.o.botUsername) && !named.all && named.names.length === 0 && !repliesToBot) return false;

    this.d.log(`update ${update.update_id}: owner message for the room`);
    const text = withoutBotMentions(own.text, own.entities, this.o.botUsername);
    const replied = repliesToBot ? collapseNewlines((msg.reply_to_message?.text ?? msg.reply_to_message?.caption ?? "").trim()) : "";
    const quote = replied.length > QUOTE_MAX_CHARS ? `${replied.slice(0, QUOTE_MAX_CHARS - 1)}…` : replied;
    const skipped = msg.voice || msg.sticker || msg.video_note || attachmentsOf(msg).length > 0;
    if (skipped) await this.postOwner(senderId, "Files and voice notes in the group are not passed to the room, only text.");
    if (!text) {
      await this.postOwner(senderId, "Nothing from your group message was sent to the room: it had no text.");
      return true;
    }
    try {
      const r = await this.o.roomApi.say(text, { as: "owner", ...(quote ? { quote } : {}) });
      if (r.resumed) await this.postGroup("Room resumed.");
    } catch (err) {
      const why = (err as Error).message;
      this.d.log(`room: owner message not delivered: ${why}`);
      const withheld = err instanceof RoomError && err.code === "secret_withheld";
      const text = `Your message was not delivered to the room: ${why}`;
      await (withheld ? this.postGroup(text) : this.postOwner(senderId, text));
    }
    return true;
  }

  /** `/rules`, `/rules add <text>`, `/rules remove <n>`, `/rules edit <n> <text>`, `/rules history`, `/rules rollback <v>`. */
  private async rulesCommand(args: string): Promise<void> {
    const [verb = "", ...restWords] = args.split(/\s+/);
    const rest = args.slice(verb.length).trim();
    const n = Number.parseInt(restWords[0] ?? "", 10);
    try {
      switch (verb.toLowerCase()) {
        case "": {
          const r = await this.o.roomApi.rules();
          await this.postGroup(`Room rules, version ${r.rules.version}:\n${formatRules(r.rules.items)}`);
          return;
        }
        case "add":
          if (!rest) return void (await this.postGroup("Usage: /rules add <text>"));
          return await this.editRules({ op: "add", text: rest });
        case "remove":
          if (!Number.isInteger(n)) return void (await this.postGroup("Usage: /rules remove <number>"));
          return await this.editRules({ op: "remove", n });
        case "edit": {
          const text = rest.replace(/^\d+\s*/, "");
          if (!Number.isInteger(n) || !text) return void (await this.postGroup("Usage: /rules edit <number> <new text>"));
          return await this.editRules({ op: "edit", n, text });
        }
        case "history": {
          const r = await this.o.roomApi.rules();
          const lines = r.history.map((h) => {
            const when = new Date(h.at).toISOString().slice(0, 16).replace("T", " ");
            const how = h.rollbackOf ? `rolled back to ${h.rollbackOf}` : `${h.count} rules, starts "${h.first}"`;
            return `v${h.version}${h.version === r.rules.version ? " (current)" : ""}, ${when} UTC, ${h.by}: ${how}`;
          });
          await this.postGroup(`Rules versions (roll back with /rules rollback <number>):\n${lines.join("\n")}`);
          return;
        }
        case "rollback":
          if (!Number.isInteger(n)) return void (await this.postGroup("Usage: /rules rollback <version number>; see /rules history"));
          return await this.editRules({ op: "rollback", version: n });
        default:
          await this.postGroup("Usage: /rules, /rules add <text>, /rules remove <n>, /rules edit <n> <text>, /rules history, /rules rollback <version>, or reply to the pinned rules with a full new version.");
      }
    } catch (err) {
      await this.postGroup(`Rules command failed: ${(err as Error).message}`);
    }
  }

  private async editRules(op: Parameters<RoomApi["editRules"]>[0]): Promise<void> {
    try {
      const before = (await this.o.roomApi.rules()).rules.version;
      const r = await this.o.roomApi.editRules(op, "telegram");
      // A change reaches every agent, and is pinned, by the room's rules frame.
      await this.postGroup(r.version === before ? "No change: the rules are as they were." : `Rules updated to version ${r.version}. Every agent must acknowledge it before posting again.`);
    } catch (err) {
      await this.postGroup(`Rules not changed: ${(err as Error).message}`);
    }
  }
}
