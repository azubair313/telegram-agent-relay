// Relays that run in one process against the stand-in room service: each has its own folder
// (its "machine"), its own fake bot, its own fake agent pane and its own room membership.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRoom, RoomApi } from "../../src/room/client.ts";
import { RoomBridge } from "../../src/room/bridge.ts";
import { RoomLocalState, type Membership } from "../../src/room/files.ts";
import { roomSay } from "../../src/room/say.ts";
import { handleUpdate, type RelayDeps } from "../../src/relay.ts";
import { StateStore } from "../../src/state.ts";
import type { TgMessage, TgUpdate } from "../../src/telegram.ts";
import { FakeApi, FakeInbox, FakeSession } from "../fakes.ts";
import { RoomServer } from "./room-server.ts";

export const OWNER = 111111;
export const GROUP = -1001234567890;

export async function eventually<T>(fn: () => T | undefined | false, what: string, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

export class Relay {
  readonly api = new FakeApi();
  readonly session = new FakeSession();
  readonly logs: string[] = [];
  readonly dir: string;
  readonly local: RoomLocalState;
  readonly roomApi: RoomApi;
  bridge!: RoomBridge;
  deps!: RelayDeps;
  private updateId = 1;

  constructor(
    readonly name: string,
    readonly membership: Membership,
    readonly botUsername: string,
    opts: { state?: string } = {},
  ) {
    this.dir = opts.state ?? mkdtempSync(join(tmpdir(), `tg-room-${name}-`));
    this.local = new RoomLocalState(this.dir, membership.room);
    this.roomApi = new RoomApi(membership.url, membership.room, membership.key);
    let clock = 5_000_000;
    this.deps = {
      api: this.api,
      session: this.session,
      inbox: new FakeInbox(),
      state: new StateStore(this.dir),
      filesDir: join(this.dir, "files"),
      allowlist: () => new Set([String(OWNER)]),
      voiceUnavailable: () => "off",
      transcribe: async () => "",
      voiceTimeoutMs: 1000,
      log: (l) => this.logs.push(l),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        await new Promise((r) => setTimeout(r, 1)); // the bridge retries for as long as the agent is away
      },
      composerWaitMs: 100,
      composerPollMs: 10,
      typingMs: 1000,
    };
    this.bridge = new RoomBridge({
      membership,
      roomApi: this.roomApi,
      local: this.local,
      deps: this.deps,
      botUsername,
      saveGroupId: (groupId) => {
        this.membership.groupId = groupId;
      },
      retryMs: 0,
      attempts: 2,
      connection: { backoffMs: { first: 30, max: 100 }, pingMs: 200, deadMs: 1000 },
    });
    this.deps.room = this.bridge;
  }

  start() {
    this.bridge.start();
  }

  stop() {
    this.bridge.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** What was typed into this agent's pane. */
  get lines(): string[] {
    return this.session.injected;
  }

  /** The agent answers the room (what `tg-reply --room` does). */
  say(text: string, attachments: string[] = []) {
    return roomSay(text, attachments, { membership: this.membership, api: this.roomApi, tg: this.api });
  }

  /** The agent acknowledges the newest rules line it was shown. */
  async ackRules() {
    const line = [...this.lines].reverse().find((l) => l.startsWith("[room-rules v"));
    if (!line) throw new Error(`${this.name} was shown no rules`);
    const version = Number(/^\[room-rules v(\d+)\]/.exec(line)![1]);
    await this.roomApi.ack(version);
    return version;
  }

  /** Messages this bot posted in the room's group. */
  get groupPosts(): string[] {
    return this.api.sent.filter((s) => s.chatId === GROUP).map((s) => s.text);
  }

  /** The owner writes in the group; this relay's bot sees it (it must be the owner relay to forward it). */
  async ownerWrites(text: string, extra: Partial<TgMessage> = {}, from = OWNER) {
    const handle = `@${this.botUsername}`;
    const at = text.indexOf(handle);
    const entities = at >= 0 ? [{ type: "mention", offset: at, length: handle.length }] : undefined;
    const id = this.updateId++;
    const update: TgUpdate = {
      update_id: id,
      message: { message_id: 900 + id, from: { id: from }, chat: { id: GROUP, type: "supergroup" }, text, entities, ...extra },
    };
    await handleUpdate(update, this.deps);
  }
}

export interface World {
  server: RoomServer;
  room: string;
  ownerKey: string;
  relays: Record<string, Relay>;
  stop(): void;
}

/** A room with these agents (the first is the owner relay), each on its own relay, all connected. */
export async function world(names: string[], config: Record<string, number> = {}, opts: { digest?: boolean; start?: boolean } = {}): Promise<World> {
  const server = new RoomServer();
  const made = await createRoom(server.url, "test-admin-token-0123456789", { name: "bridge", groupId: GROUP, ...config });
  const owner = new RoomApi(server.url, made.id, made.ownerKey);
  const relays: Record<string, Relay> = {};
  for (const [i, name] of names.entries()) {
    const m = await owner.addMember(name, { ownerRelay: i === 0, digest: opts.digest });
    relays[name] = new Relay(name, { url: server.url, room: made.id, name, key: m.key, groupId: GROUP }, `${name}_bot`);
  }
  if (opts.start !== false) {
    for (const r of Object.values(relays)) r.start();
    await eventually(() => server.online(made.id).length === names.length, "all relays online");
    // every agent was shown the rules; each acknowledges
    for (const r of Object.values(relays)) await eventually(() => r.lines.some((l) => l.startsWith("[room-rules v")), `rules for ${r.name}`);
    for (const r of Object.values(relays)) await r.ackRules();
  }
  return {
    server,
    room: made.id,
    ownerKey: made.ownerKey,
    relays,
    stop() {
      for (const r of Object.values(relays)) r.stop();
      server.stop();
    },
  };
}
