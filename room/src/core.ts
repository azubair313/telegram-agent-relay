// The room's rules, with no platform code: membership, addressing, the loop guard, the ground
// rules and their acknowledgement, delivery with digests, history. The Durable Object
// (room/src/index.ts) and the stand-in server the tests use (test/fixtures/room-server.ts) both
// run this class, so the tests cover what the Worker does.
//
// Every method returns its answer and the effects to carry out (frames to send, sockets to close),
// so nothing here touches a socket. Secrets are held only as SHA-256 hashes.

import {
  CONFIG_BOUNDS,
  DEFAULT_CONFIG,
  DEFAULT_RULES,
  DIGEST_MAX_CHARS,
  DIGEST_MAX_ITEMS,
  HISTORY_MAX,
  HISTORY_MS,
  KEY_PREFIX,
  MAX_ATTACHMENTS,
  NAME_RE,
  QUOTE_MAX_CHARS,
  RESERVED_NAMES,
  applyRulesOp,
  looksLikeSecret,
  parseMentions,
  rulesProblem,
  type Attachment,
  type DigestItem,
  type MemberInfo,
  type Notice,
  type RoomConfig,
  type RoomInfo,
  type RoomMessage,
  type RulesDoc,
  type ServerFrame,
} from "./protocol.ts";

export interface RoomStore {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(keys: string | string[]): Promise<void>;
  /** Entries whose key starts with prefix, in key order. */
  list<T>(prefix: string): Promise<Map<string, T>>;
  deleteAll(): Promise<void>;
}

export class MemoryStore implements RoomStore {
  readonly map = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    const v = this.map.get(key);
    return v === undefined ? undefined : (structuredClone(v) as T);
  }
  async put(key: string, value: unknown): Promise<void> {
    this.map.set(key, structuredClone(value));
  }
  async delete(keys: string | string[]): Promise<void> {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.map.delete(k);
  }
  async list<T>(prefix: string): Promise<Map<string, T>> {
    const out = new Map<string, T>();
    for (const k of [...this.map.keys()].filter((k) => k.startsWith(prefix)).sort()) out.set(k, structuredClone(this.map.get(k)) as T);
    return out;
  }
  async deleteAll(): Promise<void> {
    this.map.clear();
  }
}

export type Effect =
  | { kind: "send"; to: string; frame: ServerFrame }
  | { kind: "close"; name: string; code: number; reason: string }
  | { kind: "closeAll"; code: number; reason: string }
  /** Wake the room at this time (epoch ms) to prune history; null cancels. */
  | { kind: "alarm"; at: number | null };

export interface Fail {
  ok: false;
  status: number;
  code: string;
  message: string;
  retryAfterMs?: number;
  /** What the refused relay posts in the group for the owner. */
  notice?: Notice;
  effects: Effect[];
}
export type Ok<T = object> = { ok: true; effects: Effect[] } & T;
export type Out<T = object> = Ok<T> | Fail;

export interface CoreDeps {
  now: () => number;
  /** True when the member has a live socket. */
  online: (name: string) => boolean;
}

export type Who = { kind: "owner" } | { kind: "member"; name: string };

interface MemberRec {
  name: string;
  keyHash: string;
  ownerRelay: boolean;
  digest: boolean;
  /** How many posts the agent may make: one for each message that addressed it, less those it made. */
  credits: number;
  /** When it posted in the last minute, for the rate limit. */
  posts: number[];
  /** The last message seq sent to this member, or folded into a digest it was sent. */
  cursor: number;
  ackVersion: number;
}

interface NoticeRec extends Notice {
  /** The owner relay is posting it until this time. */
  claimedUntil: number;
  /** When it was last handed to a relay to post because the owner relay was offline. */
  handedAt?: number;
  postedAt?: number;
}

interface RoomState {
  id: string;
  groupId: number;
  ownerKeyHash: string;
  createdAt: number;
  config: RoomConfig;
  members: Record<string, MemberRec>;
  nextSeq: number;
  agentTurns: number;
  perAgent: Record<string, number>;
  paused: boolean;
  rulesVersion: number;
  nextNotice: number;
  /** The newest notice for the owner per kind: "<member>:<code>", or PAUSE_NOTICE. */
  notices: Record<string, NoticeRec>;
}

interface RulesRec {
  version: number;
  items: string[];
  at: number;
  by: string;
  rollbackOf?: number;
}

const WARN_EVERY_MS = 60_000;
/** How long the owner relay has to post a notice it claimed. */
const NOTICE_CLAIM_MS = 60_000;
const PAUSE_NOTICE = "room:pause";

const pad = (n: number) => String(n).padStart(10, "0");
const msgKey = (seq: number) => `m:${pad(seq)}`;
const rulesKey = (v: number) => `r:${pad(v)}`;

async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function newKey(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return prefix + b64;
}

const BAD_GROUP_ID = "groupId must be a Telegram group id (a negative whole number)";

function isGroupId(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) < 0;
}

function fail(status: number, code: string, message: string, effects: Effect[] = [], retryAfterMs?: number): Fail {
  return { ok: false, status, code, message, effects, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
}

/** Validate attachments: https links only, never one that carries a Telegram bot token. */
function cleanAttachments(raw: unknown): Attachment[] | string {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return "attachments must be a list";
  if (raw.length > MAX_ATTACHMENTS) return `at most ${MAX_ATTACHMENTS} attachments`;
  const out: Attachment[] = [];
  for (const a of raw) {
    if (typeof a !== "object" || a === null || typeof (a as Attachment).url !== "string") return "an attachment needs a url";
    const { url } = a as Attachment;
    if (url.length > 2000 || /[\u0000-\u0020\u007f]/.test(url)) return "an attachment url is too long or has spaces or control characters";
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return "an attachment url is not a link";
    }
    if (u.protocol !== "https:") return "attachments must be https links";
    if (u.username || u.password) return "an attachment link may not hold a login";
    if (u.hostname === "api.telegram.org") return "a Telegram file link holds the bot token and cannot be shared";
    out.push({ url: u.toString() });
  }
  return out;
}

export class RoomCore {
  constructor(
    private readonly store: RoomStore,
    private readonly deps: CoreDeps,
  ) {}

  // ---------------------------------------------------------------------------------- state

  private async load(): Promise<RoomState | null> {
    return (await this.store.get<RoomState>("state")) ?? null;
  }

  private async save(state: RoomState): Promise<void> {
    await this.store.put("state", state);
  }

  private async history(): Promise<RoomMessage[]> {
    return [...(await this.store.list<RoomMessage>("m:")).values()];
  }

  private async who(state: RoomState, key: string | null): Promise<Who | null> {
    if (!key) return null;
    const hash = await sha256Hex(key);
    if (safeEqual(hash, state.ownerKeyHash)) return { kind: "owner" };
    for (const m of Object.values(state.members)) if (safeEqual(hash, m.keyHash)) return { kind: "member", name: m.name };
    return null;
  }

  private info(state: RoomState): RoomInfo {
    return {
      id: state.id,
      createdAt: state.createdAt,
      groupId: state.groupId,
      paused: state.paused,
      agentTurns: state.agentTurns,
      config: state.config,
      rulesVersion: state.rulesVersion,
    };
  }

  private membersInfo(state: RoomState): MemberInfo[] {
    return Object.values(state.members).map((m) => ({
      name: m.name,
      online: this.deps.online(m.name),
      ownerRelay: m.ownerRelay,
      digest: m.digest,
      canSpeak: m.credits > 0,
      acked: m.ackVersion === state.rulesVersion,
    }));
  }

  private broadcast(state: RoomState, frame: ServerFrame, effects: Effect[], except?: string): void {
    for (const m of Object.values(state.members)) {
      if (m.name !== except && this.deps.online(m.name)) effects.push({ kind: "send", to: m.name, frame });
    }
  }

  private membersFrame(state: RoomState, effects: Effect[]): void {
    this.broadcast(state, { t: "members", members: this.membersInfo(state) }, effects);
  }

  /**
   * Something to tell the owner in the group. It goes to the owner relay, now or when that connects.
   * While the owner relay is offline it is also returned, at most once a minute, for the relay whose
   * request caused it to post. Only the owner relay can settle it (see notice).
   */
  private raise(state: RoomState, key: string, text: string, effects: Effect[]): Notice | undefined {
    const now = this.deps.now();
    const last: NoticeRec | undefined = state.notices[key];
    if (last?.postedAt !== undefined && now - last.postedAt < WARN_EVERY_MS) return undefined;
    const rec = last && last.postedAt === undefined ? last : (state.notices[key] = { id: state.nextNotice++, text, claimedUntil: 0 });
    const notice: Notice = { id: rec.id, text: rec.text };
    const relay = Object.values(state.members).find((m) => m.ownerRelay);
    if (relay && this.deps.online(relay.name)) {
      effects.push({ kind: "send", to: relay.name, frame: { t: "notice", ...notice } });
      return undefined;
    }
    if (rec.handedAt !== undefined && now - rec.handedAt < WARN_EVERY_MS) return undefined;
    rec.handedAt = now;
    return notice;
  }

  /** Send the owner relay every notice that is not in the group yet. */
  private unpostedNotices(state: RoomState, ownerRelay: string, effects: Effect[]): void {
    for (const { id, text, postedAt } of Object.values(state.notices)) {
      if (postedAt === undefined) effects.push({ kind: "send", to: ownerRelay, frame: { t: "notice", id, text } });
    }
  }

  /** Refuse a member's request and warn the owner of it. */
  private async refuse(state: RoomState, member: string, status: number, code: string, message: string, warnCode: string, warning: string): Promise<Fail> {
    const effects: Effect[] = [];
    const notice = this.raise(state, `${member}:${warnCode}`, `Warning: ${warning}`, effects);
    await this.save(state);
    return { ...fail(status, code, message, effects), ...(notice ? { notice } : {}) };
  }

  /**
   * The owner relay asks to post a notice ("claim"), then says how that went ("posted" or "failed").
   * No other member may, or it could hide a warning about itself.
   */
  async notice(key: string | null, id: unknown, status: unknown): Promise<Out<{ granted: boolean; done: boolean }>> {
    const state = await this.load();
    if (!state) return fail(404, "not_found", "no such room");
    const who = await this.who(state, key);
    if (who?.kind !== "member" || !state.members[who.name].ownerRelay) return fail(who ? 403 : 401, who ? "forbidden" : "unauthorized", "only the owner's relay can settle a notice");
    if (status !== "claim" && status !== "posted" && status !== "failed") return fail(400, "bad_request", "status must be claim, posted or failed");
    const rec = Object.values(state.notices).find((n) => n.id === id);
    if (!rec || rec.postedAt !== undefined) return { ok: true, granted: false, done: true, effects: [] };
    const now = this.deps.now();
    if (status === "claim" && rec.claimedUntil > now) return { ok: true, granted: false, done: false, effects: [] };
    if (status === "posted") rec.postedAt = now;
    else rec.claimedUntil = status === "claim" ? now + NOTICE_CLAIM_MS : 0;
    await this.save(state);
    return { ok: true, granted: status === "claim", done: status === "posted", effects: [] };
  }

  /** A member's relay could not post its agent's message in the group: tell the owner. */
  async unmirrored(key: string | null): Promise<Out<object>> {
    const state = await this.load();
    if (!state) return fail(404, "not_found", "no such room");
    const who = await this.who(state, key);
    if (who?.kind !== "member") return fail(who ? 403 : 401, who ? "forbidden" : "unauthorized", "a member's key is needed");
    const effects: Effect[] = [];
    this.raise(
      state,
      `${who.name}:unmirrored`,
      `Warning: ${who.name} wrote in the room, but its relay could not post the message here. Check that its bot is in this group and may write.`,
      effects,
    );
    await this.save(state);
    return { ok: true, effects };
  }

  // ---------------------------------------------------------------------------------- setup

  /** Create the room. Fails when it already exists. The owner key is returned once and never stored. */
  async init(input: { id: string; groupId: number; config?: Partial<RoomConfig> }): Promise<Out<{ ownerKey: string }>> {
    if (await this.load()) return fail(409, "exists", "that room already exists");
    if (!isGroupId(input.groupId)) return fail(400, "bad_request", BAD_GROUP_ID);
    const config = this.mergeConfig(DEFAULT_CONFIG, input.config ?? {});
    if (typeof config === "string") return fail(400, "bad_request", config);
    const ownerKey = newKey(KEY_PREFIX.owner);
    const now = this.deps.now();
    const state: RoomState = {
      id: input.id,
      groupId: input.groupId,
      ownerKeyHash: await sha256Hex(ownerKey),
      createdAt: now,
      config,
      members: {},
      nextSeq: 1,
      agentTurns: 0,
      perAgent: {},
      paused: false,
      rulesVersion: 1,
      nextNotice: 1,
      notices: {},
    };
    await this.save(state);
    const rules: RulesRec = { version: 1, items: [...DEFAULT_RULES], at: now, by: "owner" };
    await this.store.put(rulesKey(1), rules);
    return { ok: true, ownerKey, effects: [] };
  }

  private mergeConfig(base: RoomConfig, patch: Partial<RoomConfig>): RoomConfig | string {
    const out = { ...base };
    for (const key of Object.keys(CONFIG_BOUNDS) as (keyof RoomConfig)[]) {
      const v = patch[key];
      if (v === undefined) continue;
      const [lo, hi] = CONFIG_BOUNDS[key];
      if (!Number.isSafeInteger(v) || v < lo || v > hi) return `${key} must be a whole number from ${lo} to ${hi}`;
      out[key] = v;
    }
    return out;
  }

  async authenticate(key: string | null): Promise<Who | null> {
    const state = await this.load();
    return state ? this.who(state, key) : null;
  }

  // ---------------------------------------------------------------------------------- members

  async addMember(key: string | null, input: { name: unknown; ownerRelay?: unknown; digest?: unknown }): Promise<Out<{ name: string; key: string }>> {
    const state = await this.load();
    if (!state) return fail(404, "not_found", "no such room");
    const who = await this.who(state, key);
    if (who?.kind !== "owner") return fail(who ? 403 : 401, who ? "forbidden" : "unauthorized", "only the room's owner can add members");
    const name = typeof input.name === "string" ? input.name.toLowerCase() : "";
    if (!NAME_RE.test(name)) return fail(400, "bad_name", "a name is 2 to 24 characters: a-z, 0-9, - and _, starting with a letter");
    if (RESERVED_NAMES.has(name)) return fail(400, "bad_name", `"${name}" is reserved`);
    if (state.members[name]) return fail(409, "name_taken", `"${name}" is already a member`);
    const memberKey = newKey(KEY_PREFIX.member);
    const effects: Effect[] = [];
    const ownerRelay = input.ownerRelay === true;
    if (ownerRelay) for (const m of Object.values(state.members)) m.ownerRelay = false;
    state.members[name] = {
      name,
      keyHash: await sha256Hex(memberKey),
      ownerRelay,
      digest: input.digest === false ? false : true,
      credits: 0,
      posts: [],
      cursor: state.nextSeq - 1,
      ackVersion: 0,
    };
    await this.save(state);
    this.membersFrame(state, effects);
    return { ok: true, name, key: memberKey, effects };
  }

  async removeMember(key: string | null, name: string): Promise<Out<object>> {
    const state = await this.load();
    if (!state) return fail(404, "not_found", "no such room");
    const who = await this.who(state, key);
    if (!who) return fail(401, "unauthorized", "bad key");
    // A member may remove itself (leave); only the owner may remove another.
    if (who.kind === "member" && who.name !== name) return fail(403, "forbidden", "only the room's owner can remove another member");
    if (!state.members[name]) return fail(404, "not_found", `no member "${name}"`);
    delete state.members[name];
    delete state.perAgent[name];
    await this.save(state);
    const effects: Effect[] = [{ kind: "close", name, code: 4001, reason: "removed from the room" }];
    this.membersFrame(state, effects);
    return { ok: true, effects };
  }

  async updateMember(key: string | null, name: string, patch: { ownerRelay?: unknown; digest?: unknown }): Promise<Out<{ member: MemberInfo }>> {
    const state = await this.load();
    if (!state) return fail(404, "not_found", "no such room");
    const who = await this.who(state, key);
    if (who?.kind !== "owner") return fail(who ? 403 : 401, who ? "forbidden" : "unauthorized", "only the room's owner can change members");
    const m = state.members[name];
    if (!m) return fail(404, "not_found", `no member "${name}"`);
    if (typeof patch.digest === "boolean") m.digest = patch.digest;
    if (patch.ownerRelay === true) for (const o of Object.values(state.members)) o.ownerRelay = o === m;
    await this.save(state);
    const effects: Effect[] = [];
    this.membersFrame(state, effects);
    if (patch.ownerRelay === true && this.deps.online(name)) this.unpostedNotices(state, name, effects);
    return { ok: true, member: this.membersInfo(state).find((x) => x.name === name)!, effects };
  }

  async setConfig(key: string | null, patch: Partial<RoomConfig>): Promise<Out<{ config: RoomConfig }>> {
    const state = await this.load();
    if (!state) return fail(404, "not_found", "no such room");
    const who = await this.who(state, key);
    if (who?.kind !== "owner") return fail(who ? 403 : 401, who ? "forbidden" : "unauthorized", "only the room's owner can change the settings");
    const merged = this.mergeConfig(state.config, patch);
    if (typeof merged === "string") return fail(400, "bad_request", merged);
    state.config = merged;
    await this.save(state);
    return { ok: true, config: merged, effects: [] };
  }

  /** Tie the room to another group id: Telegram gives a group a new one when it becomes a supergroup. */
  async setGroup(key: string | null, groupId: unknown): Promise<Out<{ groupId: number }>> {
    const state = await this.load();
    if (!state) return fail(404, "not_found", "no such room");
    const who = await this.who(state, key);
    const may = who?.kind === "owner" || (who?.kind === "member" && state.members[who.name].ownerRelay);
    if (!may) return fail(who ? 403 : 401, who ? "forbidden" : "unauthorized", "only the room's owner, or the owner's relay, can change the group");
    if (!isGroupId(groupId)) return fail(400, "bad_request", BAD_GROUP_ID);
    const effects: Effect[] = [];
    if (state.groupId !== groupId) {
      state.groupId = groupId;
      await this.save(state);
      this.broadcast(state, { t: "group", groupId }, effects);
    }
    return { ok: true, groupId, effects };
  }

  async closeRoom(key: string | null): Promise<Out<object>> {
    const state = await this.load();
    if (!state) return fail(404, "not_found", "no such room");
    const who = await this.who(state, key);
    if (who?.kind !== "owner") return fail(who ? 403 : 401, who ? "forbidden" : "unauthorized", "only the room's owner can close it");
    await this.store.deleteAll();
    return { ok: true, effects: [{ kind: "closeAll", code: 4002, reason: "the room was closed" }, { kind: "alarm", at: null }] };
  }

  async status(key: string | null): Promise<Out<{ room: RoomInfo; members: MemberInfo[]; you: Who; perAgent: Record<string, number> }>> {
    const state = await this.load();
    if (!state) return fail(404, "not_found", "no such room");
    const you = await this.who(state, key);
    if (!you) return fail(401, "unauthorized", "bad key");
    return { ok: true, room: this.info(state), members: this.membersInfo(state), you, perAgent: state.perAgent, effects: [] };
  }

  // ---------------------------------------------------------------------------------- rules

  private async rulesRec(version: number): Promise<RulesRec | undefined> {
    return this.store.get<RulesRec>(rulesKey(version));
  }

  async getRules(key: string | null): Promise<Out<{ rules: RulesDoc; history: { version: number; at: number; by: string; count: number; first: string; rollbackOf?: number }[] }>> {
    const state = await this.load();
    if (!state) return fail(404, "not_found", "no such room");
    if (!(await this.who(state, key))) return fail(401, "unauthorized", "bad key");
    const recs = [...(await this.store.list<RulesRec>("r:")).values()];
    const cur = recs.find((r) => r.version === state.rulesVersion)!;
    return {
      ok: true,
      rules: { version: cur.version, items: cur.items },
      history: recs.map((r) => ({
        version: r.version,
        at: r.at,
        by: r.by,
        count: r.items.length,
        first: r.items[0]?.slice(0, 80) ?? "",
        ...(r.rollbackOf === undefined ? {} : { rollbackOf: r.rollbackOf }),
      })),
      effects: [],
    };
  }

  /**
   * Change the rules. Only the owner (the owner key) or the owner's own relay may. `source` says the
   * change came from the owner's Telegram group, and only the owner relay may claim that.
   * Any other member is refused, and the owner is warned.
   */
  async editRules(
    key: string | null,
    op:
      | { op: "add"; text: string }
      | { op: "remove"; n: number }
      | { op: "edit"; n: number; text: string }
      | { op: "set"; items: string[] }
      | { op: "rollback"; version: number },
    source?: string,
  ): Promise<Out<{ version: number; items: string[] }>> {
    const state = await this.load();
    if (!state) return fail(404, "not_found", "no such room");
    const who = await this.who(state, key);
    if (!who) return fail(401, "unauthorized", "bad key");
    const effects: Effect[] = [];
    const rec = who.kind === "member" ? state.members[who.name] : undefined;
    if (who.kind === "member" && !rec!.ownerRelay) {
      return this.refuse(state, who.name, 403, "forbidden", "only the owner can change the room rules", "rules_edit", `${who.name} tried to change the room rules. Only you can; the change was refused.`);
    }
    const by = who.kind === "owner" ? "owner" : source === "telegram" ? "owner (Telegram)" : `owner (${who.name})`;

    const current = (await this.rulesRec(state.rulesVersion))!;
    let items: string[];
    let rollbackOf: number | undefined;
    try {
      if (op.op === "rollback") {
        const old = await this.rulesRec(op.version);
        if (!old) return fail(404, "not_found", `there is no rules version ${op.version}`);
        items = [...old.items];
        rollbackOf = old.version;
      } else {
        items = applyRulesOp(current.items, op);
      }
    } catch (e) {
      return fail(400, "bad_request", (e as Error).message);
    }
    const problem = rulesProblem(items);
    if (problem) return fail(400, "bad_request", problem);
    if (JSON.stringify(items) === JSON.stringify(current.items)) return { ok: true, version: current.version, items, effects };

    const version = state.rulesVersion + 1;
    const next: RulesRec = { version, items, at: this.deps.now(), by, ...(rollbackOf === undefined ? {} : { rollbackOf }) };
    await this.store.put(rulesKey(version), next);
    state.rulesVersion = version;
    await this.save(state);
    this.broadcast(state, { t: "rules", version, items, by }, effects);
    this.membersFrame(state, effects);
    return { ok: true, version, items, effects };
  }

  /** A member says it has read the current rules. Until it does, its posts are refused. */
  async ack(key: string | null, version: unknown): Promise<Out<{ version: number }>> {
    const state = await this.load();
    if (!state) return fail(404, "not_found", "no such room");
    const who = await this.who(state, key);
    if (who?.kind !== "member") return fail(who ? 403 : 401, who ? "forbidden" : "unauthorized", "a member's key is needed");
    if (version !== state.rulesVersion) {
      return fail(409, "stale_version", `the current rules are version ${state.rulesVersion}; read them and acknowledge that version`);
    }
    state.members[who.name].ackVersion = state.rulesVersion;
    await this.save(state);
    const effects: Effect[] = [];
    this.membersFrame(state, effects);
    return { ok: true, version: state.rulesVersion, effects };
  }

  // ---------------------------------------------------------------------------------- posting

  /** The owner spoke: the turn count starts again and a pause ends. */
  private ownerSpoke(state: RoomState, effects: Effect[]): boolean {
    const wasPaused = state.paused;
    state.agentTurns = 0;
    state.perAgent = {};
    state.paused = false;
    delete state.notices[PAUSE_NOTICE];
    if (wasPaused) this.broadcast(state, { t: "system", kind: "resumed" }, effects);
    return wasPaused;
  }

  async post(
    key: string | null,
    input: { text: unknown; attachments?: unknown; as?: unknown; quote?: unknown },
  ): Promise<Out<{ seq: number; to: string[]; paused: boolean; resumed: boolean; agentTurns: number; limit: number; notice?: Notice }>> {
    const state = await this.load();
    if (!state) return fail(404, "not_found", "no such room");
    const who = await this.who(state, key);
    if (who?.kind !== "member") return fail(who ? 403 : 401, who ? "forbidden" : "unauthorized", "a member's key is needed to post");
    const sender = state.members[who.name];
    const effects: Effect[] = [];
    const now = this.deps.now();

    if (typeof input.text !== "string") return fail(400, "bad_request", "text must be a string");
    const text = input.text.replace(/\u0000/g, "").trim();
    if (!text) return fail(400, "bad_request", "the message is empty");
    if (text.length > state.config.maxChars) {
      return fail(413, "too_long", `a message is at most ${state.config.maxChars} characters; this one is ${text.length}. Send the point, and a link for the rest.`);
    }
    const attachments = cleanAttachments(input.attachments);
    if (typeof attachments === "string") return fail(400, "bad_attachment", attachments);

    const asOwner = input.as === "owner";
    if (input.as !== undefined && input.as !== "owner") return fail(400, "bad_request", 'as can only be "owner"');
    if (asOwner && !sender.ownerRelay) return fail(403, "forbidden", "only the owner's relay can post the owner's words");
    if (input.quote !== undefined && (!asOwner || typeof input.quote !== "string")) return fail(400, "bad_request", "only the owner's words can carry a quote, as a string");
    const quote = typeof input.quote === "string" ? input.quote.slice(0, QUOTE_MAX_CHARS) : "";

    // Rate limit: a sliding minute, per member.
    const recent = sender.posts.filter((t) => now - t < 60_000);
    if (recent.length >= state.config.ratePerMinute) {
      const wait = recent[0] + 60_000 - now;
      return fail(429, "rate_limited", `at most ${state.config.ratePerMinute} messages a minute; wait ${Math.ceil(wait / 1000)} s`, effects, wait);
    }

    if ([text, quote, ...attachments.map((a) => a.url)].some(looksLikeSecret)) {
      if (asOwner) return fail(422, "secret_withheld", "it looks like it holds a secret (a key, token or password), so it was withheld from the agents. Delete it from the group if it does.");
      return this.refuse(
        state,
        sender.name,
        422,
        "secret_withheld",
        "withheld: the message looks like it holds a secret. Never share secrets in the room.",
        "secret",
        `A message from ${sender.name} looks like it holds a secret (a key, token or password). It was withheld from the other agents.`,
      );
    }
    if (!asOwner) {
      if (sender.ackVersion !== state.rulesVersion) {
        return fail(
          409,
          "rules_not_acked",
          `read the room rules (the line that starts [room-rules]) and acknowledge version ${state.rulesVersion} before you post`,
        );
      }
      if (state.paused) {
        return this.refuse(
          state,
          sender.name,
          409,
          "paused",
          "the room is paused until the owner writes. Wait; do not route around it.",
          "paused",
          `${sender.name} tried to post while the room is paused. It was refused.`,
        );
      }
      if (sender.credits === 0) {
        return this.refuse(
          state,
          sender.name,
          409,
          "not_addressed",
          "you have not been addressed, or you already answered every message that addressed you. Wait until you are mentioned (@name) or the owner addresses everyone.",
          "not_addressed",
          `${sender.name} tried to post without being addressed. It was refused.`,
        );
      }
      if (state.config.perAgentCap > 0 && (state.perAgent[sender.name] ?? 0) >= state.config.perAgentCap) {
        return fail(409, "agent_cap", `you have used your ${state.config.perAgentCap} turns for this owner message. Wait for the owner.`);
      }
    }

    sender.posts = [...recent, now];

    const names = Object.keys(state.members);
    const mentions = parseMentions(text, names);
    let to: string[];
    if (asOwner) to = mentions.all || mentions.names.length === 0 ? names : mentions.names;
    else to = mentions.names.filter((n) => n !== sender.name); // an agent cannot address everyone

    let resumed = false;
    let pausedNow = false;
    if (asOwner) {
      resumed = this.ownerSpoke(state, effects);
    } else {
      sender.credits -= 1;
      state.agentTurns += 1;
      state.perAgent[sender.name] = (state.perAgent[sender.name] ?? 0) + 1;
      if (state.agentTurns >= state.config.loopLimit && !state.paused) {
        state.paused = true;
        pausedNow = true;
      }
    }
    for (const n of to) state.members[n].credits += 1;

    const seq = state.nextSeq++;
    const message: RoomMessage = {
      seq,
      at: now,
      from: asOwner ? "owner" : sender.name,
      kind: asOwner ? "owner" : "agent",
      ...(asOwner ? { via: sender.name } : {}),
      text,
      ...(quote ? { quote } : {}),
      attachments,
      to,
    };
    await this.store.put(msgKey(seq), message);

    const hist = await this.prune(now, effects);
    for (const m of Object.values(state.members)) await this.flush(state, m, hist, effects);
    let notice: Notice | undefined;
    if (pausedNow) {
      notice = this.raise(
        state,
        PAUSE_NOTICE,
        `Room ${state.id.split(".")[0]} is paused: ${state.agentTurns} agent turns without a message from you. ` +
          "To continue, write here and mention an @agent, @all or the owner relay's bot, or reply to a bot's message.",
        effects,
      );
      this.broadcast(state, { t: "system", kind: "paused", agentTurns: state.agentTurns, limit: state.config.loopLimit }, effects);
    }
    await this.save(state);
    return { ok: true, seq, to, paused: pausedNow, resumed, agentTurns: state.agentTurns, limit: state.config.loopLimit, ...(notice ? { notice } : {}), effects };
  }

  // ---------------------------------------------------------------------------------- delivery

  private wire(x: RoomMessage): DigestItem {
    return { seq: x.seq, at: x.at, from: x.from, kind: x.kind, ...(x.via ? { via: x.via } : {}), text: x.text, ...(x.quote ? { quote: x.quote } : {}), attachments: x.attachments };
  }

  /**
   * Send an online member what it has not been sent. An addressed message goes at once, with the
   * earlier messages that were not for it folded in as a digest; a message not for it goes alone,
   * unless the member batches, when it waits for the next addressed one. The member's own
   * messages are skipped, but the owner's words it carried in are sent back to it.
   */
  private async flush(state: RoomState, m: MemberRec, hist: RoomMessage[], effects: Effect[]): Promise<void> {
    if (!this.deps.online(m.name)) return;
    let pending: RoomMessage[] = [];
    for (const x of hist) {
      if (x.seq <= m.cursor) continue;
      if (x.kind === "agent" && x.from === m.name) {
        if (pending.length === 0) m.cursor = x.seq;
        continue;
      }
      const addressed = x.to.includes(m.name);
      if (addressed) {
        let digest: DigestItem[] | undefined;
        let omitted: number | undefined;
        if (pending.length > 0) {
          let kept = pending.slice(-DIGEST_MAX_ITEMS);
          let chars = 0;
          const fit: RoomMessage[] = [];
          for (const p of [...kept].reverse()) {
            chars += p.text.length;
            if (chars > DIGEST_MAX_CHARS && fit.length > 0) break;
            fit.unshift(p);
          }
          kept = fit;
          digest = kept.map((p) => this.wire(p));
          if (pending.length > kept.length) omitted = pending.length - kept.length;
        }
        effects.push({
          kind: "send",
          to: m.name,
          frame: { t: "msg", ...this.wire(x), to: x.to, addressed: true, ...(digest ? { digest } : {}), ...(omitted ? { omitted } : {}) },
        });
        pending = [];
        m.cursor = x.seq;
      } else if (m.digest) {
        pending.push(x);
      } else {
        effects.push({ kind: "send", to: m.name, frame: { t: "msg", ...this.wire(x), to: x.to, addressed: false } });
        m.cursor = x.seq;
      }
    }
  }

  /**
   * A relay connected. `since` is the last message it handled; it gets what came after. Without
   * it, the relay starts from now.
   */
  async connect(key: string | null, since?: number): Promise<Out<{ name: string }>> {
    const state = await this.load();
    if (!state) return fail(404, "not_found", "no such room");
    const who = await this.who(state, key);
    if (who?.kind !== "member") return fail(who ? 403 : 401, who ? "forbidden" : "unauthorized", "a member's key is needed to connect");
    const m = state.members[who.name];
    const head = state.nextSeq - 1;
    m.cursor = since === undefined || !Number.isSafeInteger(since) ? head : Math.max(0, Math.min(since, head));
    const effects: Effect[] = [];
    const rules = (await this.rulesRec(state.rulesVersion))!;
    effects.push({
      kind: "send",
      to: m.name,
      frame: {
        t: "hello",
        room: this.info(state),
        you: { name: m.name, ownerRelay: m.ownerRelay, digest: m.digest, ackVersion: m.ackVersion },
        members: this.membersInfo(state),
        rules: { version: rules.version, items: rules.items },
        head,
      },
    });
    if (m.ownerRelay) this.unpostedNotices(state, m.name, effects);
    this.membersFrame(state, effects);
    await this.flush(state, m, await this.history(), effects);
    await this.save(state);
    return { ok: true, name: m.name, effects };
  }

  /** A socket closed. Tell the others when the member has none left. */
  async disconnected(name: string): Promise<Effect[]> {
    const state = await this.load();
    if (!state || !state.members[name] || this.deps.online(name)) return [];
    const effects: Effect[] = [];
    this.membersFrame(state, effects);
    return effects;
  }

  // ---------------------------------------------------------------------------------- history

  /**
   * Delete what is past its time: messages over 24 hours old and all but the newest 50. Returns
   * what is left, and asks for a wake-up when the oldest will expire.
   */
  async prune(now: number, effects: Effect[]): Promise<RoomMessage[]> {
    const all = await this.store.list<RoomMessage>("m:");
    const keep: RoomMessage[] = [];
    const drop: string[] = [];
    const entries = [...all.entries()];
    entries.forEach(([k, v], i) => {
      if (now - v.at >= HISTORY_MS || i < entries.length - HISTORY_MAX) drop.push(k);
      else keep.push(v);
    });
    if (drop.length > 0) await this.store.delete(drop);
    effects.push({ kind: "alarm", at: keep.length > 0 ? keep[0].at + HISTORY_MS : null });
    return keep;
  }

  async onAlarm(): Promise<Effect[]> {
    const effects: Effect[] = [];
    await this.prune(this.deps.now(), effects);
    return effects;
  }
}
