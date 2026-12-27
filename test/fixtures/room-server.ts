// A stand-in for the deployed room service: the same router, host and core the Worker runs, behind
// Bun.serve on a local port. The tests use it in place of Cloudflare, which they never reach.

import { MemoryStore } from "../../room/src/core.ts";
import { RoomHost, type SocketHub } from "../../room/src/host.ts";
import { routeRequest } from "../../room/src/router.ts";
import type { ServerFrame } from "../../room/src/protocol.ts";

/** The request Bun handed to fetch(), by the copy the router made of it: Bun upgrades only the original. */
const ORIGINALS = new WeakMap<Request, Request>();

type Sock = import("bun").ServerWebSocket<{ room: string; name: string }>;

export const ADMIN_TOKEN = "test-admin-token-0123456789";
export const ID_SECRET = "test-id-secret-0123456789";

export class FakeClock {
  t = 1_800_000_000_000;
  now = () => this.t;
  advance(ms: number) {
    this.t += ms;
  }
}

class Hub implements SocketHub {
  readonly socks = new Map<string, Sock>();
  /** Frames for a socket that is upgraded but not open yet. */
  readonly waiting = new Map<string, string[]>();
  alarmAt: number | null = null;
  constructor(readonly server: () => import("bun").Server<{ room: string; name: string }>, readonly room: string, readonly onClose: (name: string) => void) {}
  upgrade(req: Request, name: string): Response | undefined {
    const old = this.socks.get(name);
    if (old) {
      this.socks.delete(name);
      old.close(4000, "replaced by a newer connection");
    }
    this.waiting.set(name, []);
    // Bun upgrades only the request it handed to fetch(), not the copy the router made.
    if (!this.server().upgrade(ORIGINALS.get(req) ?? req, { data: { room: this.room, name } })) {
      this.waiting.delete(name);
      return new Response("upgrade failed", { status: 400 });
    }
    return undefined;
  }
  send(name: string, frame: ServerFrame): void {
    const text = JSON.stringify(frame);
    const s = this.socks.get(name);
    if (s) s.send(text);
    else this.waiting.get(name)?.push(text);
  }
  close(name: string, code: number, reason: string): void {
    const s = this.socks.get(name);
    this.socks.delete(name);
    s?.close(code, reason);
  }
  closeAll(code: number, reason: string): void {
    for (const name of [...this.socks.keys()]) this.close(name, code, reason);
  }
  online(name: string): boolean {
    return this.socks.has(name) || this.waiting.has(name);
  }
  setAlarm(at: number | null): void {
    this.alarmAt = at;
  }
}

export class RoomServer {
  readonly clock = new FakeClock();
  readonly hosts = new Map<string, { host: RoomHost; hub: Hub; store: MemoryStore }>();
  readonly server: import("bun").Server<{ room: string; name: string }>;
  /** Requests seen, for tests that check what a client sent. */
  readonly requests: { method: string; path: string; auth: string | null }[] = [];

  constructor() {
    this.server = Bun.serve<{ room: string; name: string }>({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req, server) => {
        const url = new URL(req.url);
        this.requests.push({ method: req.method, path: url.pathname, auth: req.headers.get("authorization") });
        const routed = await routeRequest(req, { ROOM_ADMIN_TOKEN: ADMIN_TOKEN, ROOM_ID_SECRET: ID_SECRET });
        if (routed.kind === "response") return routed.response;
        if (routed.kind === "create") {
          const entry = this.entry(routed.id);
          return entry.host.init({ id: routed.id, groupId: routed.groupId, config: routed.config });
        }
        const entry = this.entry(routed.route.id);
        const inner = new Request(new URL(routed.route.rest + url.search, url.origin), req);
        ORIGINALS.set(inner, req);
        return entry.host.fetch(inner);
      },
      websocket: {
        open: (ws) => {
          const { room, name } = ws.data;
          const e = this.hosts.get(room)!;
          e.hub.socks.set(name, ws);
          for (const text of e.hub.waiting.get(name) ?? []) ws.send(text);
          e.hub.waiting.delete(name);
        },
        message: (ws, msg) => {
          if (msg === "ping") ws.send("pong");
        },
        close: (ws) => {
          const { room, name } = ws.data;
          const e = this.hosts.get(room);
          if (!e) return;
          if (e.hub.socks.get(name) === ws) e.hub.socks.delete(name);
          void e.host.onSocketClose(name);
        },
      },
    });
  }

  private entry(id: string) {
    let e = this.hosts.get(id);
    if (!e) {
      const store = new MemoryStore();
      const hub = new Hub(() => this.server, id, () => {});
      e = { host: new RoomHost(store, hub, this.clock.now), hub, store };
      this.hosts.set(id, e);
    }
    return e;
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  /** Connected sockets of a room, by member name. */
  online(room: string): string[] {
    return [...(this.hosts.get(room)?.hub.socks.keys() ?? [])];
  }

  stop(): void {
    this.server.stop(true);
  }
}
