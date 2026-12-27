// The service's front door, with no platform code: who may create a room, and which requests reach
// a room. The Worker and the test stand-in both use it.
//
//   GET  /                 health check
//   POST /rooms            create a room; Authorization: Bearer <ROOM_ADMIN_TOKEN>
//                          {name, groupId, loopLimit?, perAgentCap?, ratePerMinute?, maxChars?}
//   *    /r/<room id>/...  a room's own endpoints (see host.ts)

import { makeRoomId, roomIdValid } from "./ids.ts";
import { MAX_REQUEST_BYTES } from "./protocol.ts";

export interface ServiceSecrets {
  ROOM_ADMIN_TOKEN?: string;
  ROOM_ID_SECRET?: string;
}

export interface RoomRoute {
  /** The room's id, signature checked. */
  id: string;
  /** The path inside the room, such as /say. */
  rest: string;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type Routed =
  | { kind: "response"; response: Response }
  | { kind: "room"; route: RoomRoute }
  | { kind: "create"; id: string; groupId: number; config: Record<string, number> };

/** Decide what a request is. A room is woken only for a request whose room id is signed. */
export async function routeRequest(req: Request, env: ServiceSecrets): Promise<Routed> {
  const url = new URL(req.url);
  if (url.pathname === "/" && req.method === "GET") return { kind: "response", response: json(200, { service: "telegram-relay-room" }) };

  if (url.pathname === "/rooms" && req.method === "POST") {
    const token = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
    // Without the secrets the service refuses everything, so a half-finished deploy is closed.
    if (!env.ROOM_ADMIN_TOKEN || !env.ROOM_ID_SECRET || !safeEqual(token, env.ROOM_ADMIN_TOKEN)) {
      return { kind: "response", response: json(401, { ok: false, error: { code: "unauthorized", message: "the admin token is needed to create a room" } }) };
    }
    const raw = await req.text();
    if (raw.length > MAX_REQUEST_BYTES) return { kind: "response", response: json(413, { ok: false, error: { code: "too_large", message: "request too large" } }) };
    let body: { name?: unknown; groupId?: unknown; [k: string]: unknown };
    try {
      body = JSON.parse(raw);
    } catch {
      return { kind: "response", response: json(400, { ok: false, error: { code: "bad_request", message: "the body must be JSON" } }) };
    }
    let id: string;
    try {
      id = await makeRoomId(env.ROOM_ID_SECRET, typeof body.name === "string" ? body.name : "");
    } catch (e) {
      return { kind: "response", response: json(400, { ok: false, error: { code: "bad_request", message: (e as Error).message } }) };
    }
    if (typeof body.groupId !== "number") {
      return { kind: "response", response: json(400, { ok: false, error: { code: "bad_request", message: "groupId must be the Telegram group's id (a negative number)" } }) };
    }
    const config: Record<string, number> = {};
    for (const k of ["loopLimit", "perAgentCap", "ratePerMinute", "maxChars"]) {
      if (body[k] !== undefined) config[k] = body[k] as number;
    }
    return { kind: "create", id, groupId: body.groupId, config };
  }

  const m = /^\/r\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (m) {
    const id = decodeURIComponent(m[1]);
    if (!env.ROOM_ID_SECRET || !(await roomIdValid(env.ROOM_ID_SECRET, id))) {
      // The same answer for a room that does not exist and an id that was never valid.
      return { kind: "response", response: json(404, { ok: false, error: { code: "not_found", message: "no such room" } }) };
    }
    const rest = m[2] ?? "/";
    // Paths that start with /__ are the Worker's own way into a room, never a client's.
    if (rest.startsWith("/__")) return { kind: "response", response: json(404, { ok: false, error: { code: "not_found", message: "no such endpoint" } }) };
    return { kind: "room", route: { id, rest } };
  }
  return { kind: "response", response: json(404, { ok: false, error: { code: "not_found", message: "no such endpoint" } }) };
}
