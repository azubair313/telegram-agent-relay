// The Worker entry (room/src/index.ts) with a stand-in for the Durable Object runtime: only the
// admin token makes a room, whatever path a client asks for. And the room's HTTP side: a client that
// never finishes its request holds up no one else.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { MemoryStore } from "../room/src/core.ts";
import { RoomHost, type SocketHub } from "../room/src/host.ts";
import { ADMIN_TOKEN, ID_SECRET } from "./fixtures/room-server.ts";

const g = globalThis as Record<string, unknown>;
beforeAll(() => {
  g.WebSocketRequestResponsePair = class {};
});
afterAll(() => {
  delete g.WebSocketRequestResponsePair;
});

test("a client that knows a room's id cannot create it", async () => {
  const { default: worker, Room } = await import("../room/src/index.ts");
  const rooms = new Map<string, InstanceType<typeof Room>>();
  const open = (id: string) => {
    if (!rooms.has(id)) {
      const store = new MemoryStore();
      const storage = {
        get: (k: string) => store.get(k),
        put: (k: string, v: unknown) => store.put(k, v),
        delete: (k: string | string[]) => store.delete(k),
        list: (o: { prefix: string }) => store.list(o.prefix),
        deleteAll: () => store.deleteAll(),
        setAlarm: async () => {},
        deleteAlarm: async () => {},
      };
      rooms.set(id, new Room({ storage, getWebSockets: () => [], setWebSocketAutoResponse: () => {} } as never));
    }
    return rooms.get(id)!;
  };
  const env = { ROOM_ADMIN_TOKEN: ADMIN_TOKEN, ROOM_ID_SECRET: ID_SECRET, ROOM: { idFromName: (n: string) => n, get: (id: unknown) => open(id as string) } };
  const call = (method: string, path: string, key: string, body?: unknown) =>
    worker.fetch(new Request(`https://room.example${path}`, { method, headers: { authorization: `Bearer ${key}` }, body: body && JSON.stringify(body) }), env as never);

  const create = () => call("POST", "/rooms", ADMIN_TOKEN, { name: "bridge", groupId: -5 });
  const made = (await (await create()).json()) as { id: string; ownerKey: string };
  expect((await call("GET", `/r/${made.id}/status`, made.ownerKey)).status).toBe(200);
  expect((await call("DELETE", `/r/${made.id}/room`, made.ownerKey)).status).toBe(200);

  for (const path of ["/__init", "//x/__init", "//__init", "/%5F%5Finit", "/./__init", "/../__init"]) {
    const r = await call("POST", `/r/${made.id}${path}`, "none", { id: made.id, groupId: -6 });
    expect([path, r.status]).toEqual([path, 404]);
  }
  expect((await create()).status).toBe(200);
});

test("a request whose body never ends does not hold up the room, and a bad key is refused without waiting for it", async () => {
  const hub: SocketHub = { upgrade: () => undefined, send: () => {}, close: () => {}, closeAll: () => {}, online: () => false, setAlarm: () => {} };
  const host = new RoomHost(new MemoryStore(), hub);
  const { ownerKey } = (await (await host.init({ id: "test.0123456789abcdef", groupId: -5 })).json()) as { ownerKey: string };
  const call = (method: string, path: string, key: string, body?: BodyInit) =>
    host.fetch(new Request(`https://room.example/r/test.0123456789abcdef${path}`, { method, headers: { authorization: `Bearer ${key}` }, body }));
  const status = (r: Promise<Response | undefined>) => Promise.race([r.then((x) => x?.status), Bun.sleep(500).then(() => "no answer")]);
  const { key } = (await (await call("POST", "/members", ownerKey, JSON.stringify({ name: "designer" })))!.json()) as { key: string };

  const stalled = () => new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"text":')) });
  expect(await status(call("POST", "/say", "a-revoked-key", stalled()))).toBe(401);
  expect(await status(call("GET", "/status", ownerKey))).toBe(200);

  let finish = () => {};
  const slow = call("POST", "/ack", key, new ReadableStream({
    start: (c) => {
      c.enqueue(new TextEncoder().encode('{"version":'));
      finish = () => {
        c.enqueue(new TextEncoder().encode("1}"));
        c.close();
      };
    },
  }));
  expect(await status(call("GET", "/status", ownerKey))).toBe(200);
  expect(await status(call("PATCH", "/config", ownerKey, JSON.stringify({ loopLimit: 5 })))).toBe(200);
  finish();
  expect(await status(slow)).toBe(200);
});
