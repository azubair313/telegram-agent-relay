// The room's HTTP and WebSocket interface, on top of RoomCore, with no platform code. The Durable
// Object and the test stand-in give it a store and a SocketHub and call fetch(), onSocketClose()
// and onAlarm().
//
// Every path is below /r/<room id>, as the client sent it.
//
//   GET    /ws?since=N        WebSocket; Authorization: Bearer <member key>
//   POST   /say               {text, attachments?, as?, quote?}  member
//   POST   /ack               {version}                          member
//   POST   /notice            {id, status: claim|posted|failed}  the owner relay
//   POST   /unmirrored                                           member
//   GET    /status                                               any key
//   POST   /leave                                                member
//   GET    /rules                                                any key
//   POST   /rules             {op: add|remove|edit|set|rollback, ..., source?}  owner, or the owner relay
//   POST   /members           {name, ownerRelay?, digest?}       owner
//   PATCH  /members/<name>    {ownerRelay?: true, digest?}             owner
//   DELETE /members/<name>                                       owner
//   PATCH  /config            {loopLimit?, perAgentCap?, ratePerMinute?, maxChars?}  owner
//   PATCH  /group             {groupId}                        owner, or the owner relay
//   DELETE /room                                                 owner

import { RoomCore, type Effect, type Out, type RoomStore } from "./core.ts";
import { MAX_REQUEST_BYTES, type RoomConfig, type ServerFrame } from "./protocol.ts";

export interface SocketHub {
  /** Accept the WebSocket upgrade for this member, closing any older socket the member has. */
  upgrade(req: Request, name: string): Response | undefined;
  send(name: string, frame: ServerFrame): void;
  close(name: string, code: number, reason: string): void;
  closeAll(code: number, reason: string): void;
  online(name: string): boolean;
  setAlarm(at: number | null): void;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
}

function bearer(req: Request): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  return m ? m[1] : null;
}

export class RoomHost {
  readonly core: RoomCore;
  /** One piece of work on the room's state at a time, so the in-memory counters and the stored state never interleave. */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    store: RoomStore,
    private readonly hub: SocketHub,
    now: () => number = Date.now,
  ) {
    this.core = new RoomCore(store, { now, online: (n) => hub.online(n) });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => undefined);
    return run;
  }

  private apply(effects: Effect[]): void {
    for (const e of effects) {
      try {
        if (e.kind === "send") this.hub.send(e.to, e.frame);
        else if (e.kind === "close") this.hub.close(e.name, e.code, e.reason);
        else if (e.kind === "closeAll") this.hub.closeAll(e.code, e.reason);
        else this.hub.setAlarm(e.at);
      } catch {
        // A socket that went away mid-send is not an error for the others.
      }
    }
  }

  private reply<T extends object>(out: Out<T>, pick?: (ok: Extract<Out<T>, { ok: true }>) => unknown): Response {
    this.apply(out.effects);
    if (out.ok) {
      const { effects: _effects, ok: _ok, ...rest } = out as Record<string, unknown>;
      return json(200, pick ? pick(out) : { ok: true, ...rest });
    }
    const headers: Record<string, string> = out.retryAfterMs ? { "retry-after": String(Math.ceil(out.retryAfterMs / 1000)) } : {};
    return json(out.status, { ok: false, error: { code: out.code, message: out.message, ...(out.retryAfterMs ? { retryAfterMs: out.retryAfterMs } : {}), ...(out.notice ? { notice: out.notice } : {}) } }, headers);
  }

  async fetch(req: Request): Promise<Response | undefined> {
    let body: Record<string, unknown> = {};
    if (req.method === "POST" || req.method === "PATCH") {
      const known = await this.serial(() => this.core.status(bearer(req)));
      if (!known.ok) return this.reply(known);
      const read = await this.readBody(req);
      if (read instanceof Response) return read;
      body = read;
    }
    return this.serial(() => this.route(req, body));
  }

  /** The request's JSON object, or the refusal. Never call it inside serial(): a client can take for ever to send it. */
  private async readBody(req: Request): Promise<Record<string, unknown> | Response> {
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (declared > MAX_REQUEST_BYTES) return json(413, { ok: false, error: { code: "too_large", message: "request too large" } });
    const raw = await req.text();
    if (raw.length > MAX_REQUEST_BYTES) return json(413, { ok: false, error: { code: "too_large", message: "request too large" } });
    if (raw.trim() === "") return {};
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
      return parsed as Record<string, unknown>;
    } catch {
      return json(400, { ok: false, error: { code: "bad_request", message: "the body must be a JSON object" } });
    }
  }

  private async route(req: Request, body: Record<string, unknown>): Promise<Response | undefined> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/r\/[^/]+/, "").replace(/\/+$/, "") || "/";
    const key = bearer(req);
    const method = req.method;

    if (path === "/ws") {
      if (method !== "GET" || req.headers.get("upgrade")?.toLowerCase() !== "websocket") return json(426, { ok: false, error: { code: "upgrade_required", message: "this is a WebSocket endpoint" } });
      const who = await this.core.authenticate(key);
      if (who?.kind !== "member") return json(who ? 403 : 401, { ok: false, error: { code: who ? "forbidden" : "unauthorized", message: "a member's key is needed" } });
      const sinceRaw = url.searchParams.get("since");
      const since = sinceRaw !== null && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : undefined;
      const resp = this.hub.upgrade(req, who.name);
      const out = await this.core.connect(key, since);
      this.apply(out.effects);
      if (!out.ok) this.hub.close(who.name, 4003, out.message);
      return resp;
    }

    if (path === "/say" && method === "POST") return this.reply(await this.core.post(key, body));
    if (path === "/ack" && method === "POST") return this.reply(await this.core.ack(key, body.version));
    if (path === "/notice" && method === "POST") return this.reply(await this.core.notice(key, body.id, body.status));
    if (path === "/unmirrored" && method === "POST") return this.reply(await this.core.unmirrored(key));
    if (path === "/status" && method === "GET") return this.reply(await this.core.status(key));
    if (path === "/leave" && method === "POST") {
      const who = await this.core.authenticate(key);
      if (who?.kind !== "member") return json(who ? 403 : 401, { ok: false, error: { code: who ? "forbidden" : "unauthorized", message: "a member's key is needed" } });
      return this.reply(await this.core.removeMember(key, who.name));
    }
    if (path === "/rules" && method === "GET") return this.reply(await this.core.getRules(key));
    if (path === "/rules" && method === "POST") {
      const source = typeof body.source === "string" ? body.source : undefined;
      let op: Parameters<RoomCore["editRules"]>[1];
      switch (body.op) {
        case "add":
          op = { op: "add", text: String(body.text ?? "") };
          break;
        case "remove":
          op = { op: "remove", n: Number(body.n) };
          break;
        case "edit":
          op = { op: "edit", n: Number(body.n), text: String(body.text ?? "") };
          break;
        case "set":
          if (!Array.isArray(body.items)) return json(400, { ok: false, error: { code: "bad_request", message: "items must be a list" } });
          op = { op: "set", items: body.items.map((i) => String(i)) };
          break;
        case "rollback":
          op = { op: "rollback", version: Number(body.version) };
          break;
        default:
          return json(400, { ok: false, error: { code: "bad_request", message: "op must be add, remove, edit, set or rollback" } });
      }
      return this.reply(await this.core.editRules(key, op, source));
    }
    if (path === "/members" && method === "POST") return this.reply(await this.core.addMember(key, body as { name: unknown }));
    const member = /^\/members\/([a-z0-9_-]+)$/.exec(path);
    if (member && method === "PATCH") return this.reply(await this.core.updateMember(key, member[1], body));
    if (member && method === "DELETE") return this.reply(await this.core.removeMember(key, member[1]));
    if (path === "/config" && method === "PATCH") return this.reply(await this.core.setConfig(key, body as Partial<RoomConfig>));
    if (path === "/group" && method === "PATCH") return this.reply(await this.core.setGroup(key, body.groupId));
    if (path === "/room" && method === "DELETE") return this.reply(await this.core.closeRoom(key));
    return json(404, { ok: false, error: { code: "not_found", message: "no such endpoint" } });
  }

  /** The Worker calls this to create the room, after it has checked the admin token. */
  init(input: { id: string; groupId: number; config?: Partial<RoomConfig> }): Promise<Response> {
    return this.serial(async () => {
      const out = await this.core.init(input);
      return this.reply(out, (ok) => ({ ok: true, id: input.id, ownerKey: (ok as { ownerKey: string }).ownerKey }));
    });
  }

  onSocketClose(name: string): Promise<void> {
    return this.serial(async () => this.apply(await this.core.disconnected(name)));
  }

  onAlarm(): Promise<void> {
    return this.serial(async () => this.apply(await this.core.onAlarm()));
  }
}
