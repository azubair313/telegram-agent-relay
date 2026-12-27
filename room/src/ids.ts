// Room ids carry a signature, "<slug>.<16 hex>", made with a secret only the Worker knows. The
// Worker refuses an id whose signature is wrong before it wakes a room, so nobody can make the
// service start rooms (and bill for them) by asking for random ids.

import { ROOM_ID_RE, SLUG_RE } from "./protocol.ts";

async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function makeRoomId(secret: string, slug: string): Promise<string> {
  if (!SLUG_RE.test(slug)) throw new Error("a room name is 2 to 31 characters: a-z, 0-9 and -, starting with a letter or digit");
  return `${slug}.${(await hmacHex(secret, slug)).slice(0, 16)}`;
}

/** True when the id is well formed and signed with this secret. */
export async function roomIdValid(secret: string, id: string): Promise<boolean> {
  if (!secret || !ROOM_ID_RE.test(id)) return false;
  const [slug, sig] = id.split(".");
  const want = (await hmacHex(secret, slug)).slice(0, 16);
  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}
