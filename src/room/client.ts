// The relay's side of the wire: HTTP calls to the room, and the WebSocket that delivers messages.
// Errors never hold the key. The key goes only in an Authorization header, never in a URL.

import type { Attachment, MemberInfo, Notice, RoomConfig, RoomInfo, RulesDoc, ServerFrame } from "../../room/src/protocol.ts";

export class RoomError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
    readonly retryAfterMs?: number,
    /** What this relay is to post in the group for the owner, as the owner relay is offline. */
    readonly notice?: Notice,
  ) {
    super(message);
    this.name = "RoomError";
  }
}

export interface SayResult {
  seq: number;
  to: string[];
  paused: boolean;
  resumed: boolean;
  agentTurns: number;
  limit: number;
  /** Set when this message paused the room while the owner relay is offline: what to post in the group for the owner. */
  notice?: Notice;
}

export interface StatusResult {
  room: RoomInfo;
  members: MemberInfo[];
  you: { kind: "owner" } | { kind: "member"; name: string };
  perAgent: Record<string, number>;
}

export interface RulesHistoryItem {
  version: number;
  at: number;
  by: string;
  count: number;
  first: string;
  rollbackOf?: number;
}

export type RulesOp =
  | { op: "add"; text: string }
  | { op: "remove"; n: number }
  | { op: "edit"; n: number; text: string }
  | { op: "set"; items: string[] }
  | { op: "rollback"; version: number };

async function request<T>(fetchFn: typeof fetch, method: string, url: string, key: string | null, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      method,
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new RoomError(`the room service could not be reached: ${(err as Error).message}`, "unreachable", 0);
  }
  let doc: { ok?: boolean; error?: { code?: string; message?: string; retryAfterMs?: number; notice?: Notice } } & Record<string, unknown>;
  try {
    doc = (await res.json()) as typeof doc;
  } catch {
    throw new RoomError(`the room service sent a reply that is not JSON (HTTP ${res.status})`, "bad_reply", res.status);
  }
  if (!res.ok || doc.ok === false) {
    throw new RoomError(doc.error?.message ?? `the room service refused the request (HTTP ${res.status})`, doc.error?.code ?? "error", res.status, doc.error?.retryAfterMs, doc.error?.notice);
  }
  return doc as T;
}

/** Create a room with the service's admin token. Returns the signed room id and the owner key (shown once). */
export async function createRoom(
  url: string,
  adminToken: string,
  body: { name: string; groupId: number } & Partial<RoomConfig>,
  fetchFn: typeof fetch = fetch,
): Promise<{ id: string; ownerKey: string }> {
  return request(fetchFn, "POST", `${url}/rooms`, adminToken, body);
}

export class RoomApi {
  constructor(
    readonly url: string,
    readonly room: string,
    private readonly key: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private call<T>(method: string, path: string, body?: unknown): Promise<T> {
    return request<T>(this.fetchFn, method, `${this.url}/r/${encodeURIComponent(this.room)}${path}`, this.key, body);
  }

  say(text: string, opts: { attachments?: Attachment[]; as?: "owner"; quote?: string } = {}): Promise<SayResult> {
    return this.call("POST", "/say", { text, ...opts });
  }
  ack(version: number): Promise<{ version: number }> {
    return this.call("POST", "/ack", { version });
  }
  notice(id: number, status: "claim" | "posted" | "failed"): Promise<{ granted: boolean; done: boolean }> {
    return this.call("POST", "/notice", { id, status });
  }
  unmirrored(): Promise<unknown> {
    return this.call("POST", "/unmirrored");
  }
  status(): Promise<StatusResult> {
    return this.call("GET", "/status");
  }
  leave(): Promise<unknown> {
    return this.call("POST", "/leave");
  }
  rules(): Promise<{ rules: RulesDoc; history: RulesHistoryItem[] }> {
    return this.call("GET", "/rules");
  }
  editRules(op: RulesOp, source?: "telegram"): Promise<{ version: number; items: string[] }> {
    return this.call("POST", "/rules", { ...op, ...(source ? { source } : {}) });
  }
  addMember(name: string, opts: { ownerRelay?: boolean; digest?: boolean } = {}): Promise<{ name: string; key: string }> {
    return this.call("POST", "/members", { name, ...opts });
  }
  updateMember(name: string, patch: { ownerRelay?: true; digest?: boolean }): Promise<unknown> {
    return this.call("PATCH", `/members/${encodeURIComponent(name)}`, patch);
  }
  removeMember(name: string): Promise<unknown> {
    return this.call("DELETE", `/members/${encodeURIComponent(name)}`);
  }
  setConfig(patch: Partial<RoomConfig>): Promise<{ config: RoomConfig }> {
    return this.call("PATCH", "/config", patch);
  }
  setGroup(groupId: number): Promise<{ groupId: number }> {
    return this.call("PATCH", "/group", { groupId });
  }
  close(): Promise<unknown> {
    return this.call("DELETE", "/room");
  }
}

// ---------------------------------------------------------------------------------------------

export interface ConnectionOptions {
  url: string;
  room: string;
  key: string;
  /** The last message seq handled; sent on connect so nothing is missed or repeated. */
  since: () => number | undefined;
  /** Handle one frame. Frames are handled one at a time, in order. */
  onFrame: (frame: ServerFrame) => Promise<void>;
  /** Called when the room will not take this relay back: its key was revoked or the room closed. */
  onFatal: (reason: string) => void;
  log: (line: string) => void;
  WebSocketImpl?: typeof WebSocket;
  fetchFn?: typeof fetch;
  pingMs?: number;
  /** No frame (not even a pong) for this long: the connection is dead. */
  deadMs?: number;
  backoffMs?: { first: number; max: number };
}

export function websocketUrl(base: string, room: string, since: number | undefined): string {
  const u = new URL(base);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = `/r/${encodeURIComponent(room)}/ws`;
  if (since !== undefined) u.searchParams.set("since", String(since));
  return u.toString();
}

/** Holds the WebSocket open, reconnecting with a growing wait, until stopped. */
export class RoomConnection {
  private stopped = false;
  private ws: WebSocket | null = null;
  private chain: Promise<void> = Promise.resolve();
  private wake: (() => void) | null = null;
  connected = false;

  constructor(private readonly o: ConnectionOptions) {}

  start(): void {
    void this.loop();
  }

  stop(): void {
    this.stopped = true;
    this.wake?.();
    try {
      this.ws?.close(1000, "relay stopping");
    } catch {
      // already closed
    }
  }

  private async loop(): Promise<void> {
    const back = this.o.backoffMs ?? { first: 1000, max: 30_000 };
    let wait = back.first;
    while (!this.stopped) {
      const startedAt = Date.now();
      let fatal: string | null = null;
      try {
        fatal = await this.once();
      } catch (err) {
        this.o.log(`room: connection failed: ${(err as Error).message}`);
      }
      this.connected = false;
      if (this.stopped) return;
      if (fatal === null) fatal = await this.checkKey();
      if (fatal !== null) {
        this.o.log(`room: ${fatal}`);
        this.o.onFatal(fatal);
        return;
      }
      wait = Date.now() - startedAt > 60_000 ? back.first : Math.min(wait * 2, back.max);
      this.o.log(`room: disconnected; reconnecting in ${Math.round(wait / 1000)} s`);
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, wait);
        this.wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      this.wake = null;
    }
  }

  /** After a failed connection: is the key still good? A revoked key must not retry for ever. */
  private async checkKey(): Promise<string | null> {
    try {
      await new RoomApi(this.o.url, this.o.room, this.o.key, this.o.fetchFn ?? fetch).status();
      return null;
    } catch (err) {
      if (err instanceof RoomError && (err.status === 401 || err.status === 404)) {
        return "this relay's key no longer works: it was revoked, or the room was closed. Run: telegram-relay room leave";
      }
      return null;
    }
  }

  /** One connection. Returns a reason when the room will not take this relay back, else null when it closed. */
  private once(): Promise<string | null> {
    const WS = this.o.WebSocketImpl ?? WebSocket;
    const url = websocketUrl(this.o.url, this.o.room, this.o.since());
    return new Promise((resolve, reject) => {
      let ws: WebSocket;
      try {
        ws = new (WS as unknown as new (u: string, o: unknown) => WebSocket)(url, { headers: { authorization: `Bearer ${this.o.key}` } });
      } catch (err) {
        reject(err);
        return;
      }
      this.ws = ws;
      let lastSeen = Date.now();
      const pingMs = this.o.pingMs ?? 25_000;
      const deadMs = this.o.deadMs ?? 75_000;
      const timer = setInterval(() => {
        if (Date.now() - lastSeen > deadMs) {
          this.o.log("room: no sign of the room for a while; reconnecting");
          try {
            ws.close();
          } catch {
            // ignore
          }
          return;
        }
        try {
          ws.send("ping");
        } catch {
          // closing
        }
      }, pingMs);
      ws.onopen = () => {
        lastSeen = Date.now();
      };
      ws.onmessage = (ev) => {
        lastSeen = Date.now();
        if (typeof ev.data !== "string" || ev.data === "pong") return;
        let frame: ServerFrame;
        try {
          frame = JSON.parse(ev.data) as ServerFrame;
        } catch {
          return;
        }
        if (frame.t === "hello") {
          this.connected = true;
          this.o.log(`room: connected to ${this.o.room}`);
        }
        this.chain = this.chain.then(() => this.o.onFrame(frame)).catch((err) => this.o.log(`room: a ${frame.t} frame failed: ${(err as Error).message}`));
      };
      ws.onerror = () => {
        // The close event follows and carries the outcome.
      };
      ws.onclose = (ev) => {
        clearInterval(timer);
        if (ev.code === 4001) resolve("this relay was removed from the room by the owner. Run: telegram-relay room leave");
        else if (ev.code === 4002) resolve("the room was closed by the owner. Run: telegram-relay room leave");
        else resolve(null);
      };
    });
  }
}
