// Cloudflare Worker entry: the service's front door, and the Durable Object that is one room.
// Deploy with scripts/deploy-room.sh (see docs/bridge-room.md). The rules of the room are in
// core.ts and host.ts, which the tests run without Cloudflare.

import { RoomHost, type SocketHub } from "./host.ts";
import type { RoomStore } from "./core.ts";
import { routeRequest, type ServiceSecrets } from "./router.ts";
import type { ServerFrame } from "./protocol.ts";

// The few parts of Cloudflare's runtime this file uses. (Types only: wrangler bundles without
// checking them.)
interface DoStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(keys: string | string[]): Promise<unknown>;
  list<T>(opts: { prefix: string }): Promise<Map<string, T>>;
  deleteAll(): Promise<void>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}
interface DoSocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}
interface DoState {
  storage: DoStorage;
  acceptWebSocket(ws: DoSocket, tags: string[]): void;
  getWebSockets(tag?: string): DoSocket[];
  getTags(ws: DoSocket): string[];
  setWebSocketAutoResponse(pair: unknown): void;
}
declare const WebSocketPair: new () => { 0: DoSocket; 1: DoSocket };
declare const WebSocketRequestResponsePair: new (req: string, res: string) => unknown;
interface Env extends ServiceSecrets {
  ROOM: { idFromName(name: string): unknown; get(id: unknown): { fetch(req: Request): Promise<Response> } };
}

class DoStore implements RoomStore {
  constructor(private readonly s: DoStorage) {}
  get<T>(key: string) {
    return this.s.get<T>(key);
  }
  put(key: string, value: unknown) {
    return this.s.put(key, value);
  }
  async delete(keys: string | string[]) {
    const list = Array.isArray(keys) ? keys : [keys];
    for (let i = 0; i < list.length; i += 100) await this.s.delete(list.slice(i, i + 100));
  }
  list<T>(prefix: string) {
    return this.s.list<T>({ prefix });
  }
  deleteAll() {
    return this.s.deleteAll();
  }
}

/** One room. Sockets use the hibernation API, so an idle room costs nothing. */
export class Room {
  private readonly host: RoomHost;

  constructor(private readonly ctx: DoState) {
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    const open = (name: string) => ctx.getWebSockets(name).filter((ws) => ws.readyState === 1);
    const hub: SocketHub = {
      upgrade: (_req, name) => {
        for (const old of ctx.getWebSockets(name)) {
          try {
            old.close(4000, "replaced by a newer connection");
          } catch {
            // already closed
          }
        }
        const pair = new WebSocketPair();
        ctx.acceptWebSocket(pair[1], [name]);
        return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
      },
      send: (name, frame: ServerFrame) => {
        const text = JSON.stringify(frame);
        for (const ws of open(name)) ws.send(text);
      },
      close: (name, code, reason) => {
        for (const ws of ctx.getWebSockets(name)) ws.close(code, reason);
      },
      closeAll: (code, reason) => {
        for (const ws of ctx.getWebSockets()) ws.close(code, reason);
      },
      online: (name) => open(name).length > 0,
      setAlarm: (at) => {
        void (at === null ? ctx.storage.deleteAlarm() : ctx.storage.setAlarm(at));
      },
    };
    this.host = new RoomHost(new DoStore(ctx.storage), hub);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/__init" && req.method === "POST") {
      return this.host.init((await req.json()) as { id: string; groupId: number; config?: Record<string, number> });
    }
    return (await this.host.fetch(req)) ?? new Response("upgrade failed", { status: 500 });
  }

  async webSocketMessage(): Promise<void> {
    // Members send only "ping", which the runtime answers without waking the room. Anything else is ignored.
  }

  async webSocketClose(ws: DoSocket): Promise<void> {
    try {
      ws.close();
    } catch {
      // already closed
    }
    const name = this.ctx.getTags(ws)[0];
    if (name) await this.host.onSocketClose(name);
  }

  async webSocketError(ws: DoSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  async alarm(): Promise<void> {
    await this.host.onAlarm();
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const routed = await routeRequest(req, env);
    if (routed.kind === "response") return routed.response;
    if (routed.kind === "create") {
      const stub = env.ROOM.get(env.ROOM.idFromName(routed.id));
      return stub.fetch(
        new Request("https://room/__init", {
          method: "POST",
          body: JSON.stringify({ id: routed.id, groupId: routed.groupId, config: routed.config }),
        }),
      );
    }
    const stub = env.ROOM.get(env.ROOM.idFromName(routed.route.id));
    const url = new URL(req.url);
    return stub.fetch(new Request(new URL(routed.route.rest + url.search, url.origin), req));
  },
};
