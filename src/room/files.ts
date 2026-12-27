// The bridge room's files on this machine. All are private (mode 600 in a 700 folder), and none is
// in the repo. A relay is in a room only when room.json exists.
//
//   room.json          this relay's membership: service address, room id, agent name, member key
//   room-admin.json    the owner's access to rooms made from this machine: the owner key
//   room-service.json  the deployed service's address and admin token (written by the deploy script)
//
// The relay's state folder also keeps, per room, when the room was made, the last message handled
// (so a restart picks up where it stopped) and the message that holds the pinned rules.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { NAME_RE, ROOM_ID_RE } from "../../room/src/protocol.ts";

export interface Membership {
  /** Service address, such as https://telegram-relay-room.example.workers.dev */
  url: string;
  room: string;
  name: string;
  /** The member key. A secret: never log it. */
  key: string;
  /** The Telegram group the room is tied to. */
  groupId: number;
}

export interface AdminRooms {
  rooms: Record<string, { url: string; ownerKey: string }>;
}

export interface ServiceRecord {
  url: string;
  adminToken: string;
}

export interface RoomPaths {
  membership: string;
  admin: string;
  service: string;
}

export function roomPaths(env: NodeJS.ProcessEnv = process.env): RoomPaths {
  const dir = join(env.HOME || homedir(), ".config", "telegram-relay");
  return { membership: join(dir, "room.json"), admin: join(dir, "room-admin.json"), service: join(dir, "room-service.json") };
}

function writePrivate(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

function readJson(path: string): unknown | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${path} is not valid JSON; fix or delete it`);
  }
}

const isUrl = (u: unknown): u is string => typeof u === "string" && /^https?:\/\/[^\s/]+$/.test(u);

/** This relay's membership, or null when it is in no room. A damaged file is an error, never silently "no room". */
export function readMembership(path: string): Membership | null {
  const doc = readJson(path) as Partial<Membership> | null;
  if (doc === null) return null;
  const ok =
    isUrl(doc.url) &&
    typeof doc.room === "string" &&
    ROOM_ID_RE.test(doc.room) &&
    typeof doc.name === "string" &&
    NAME_RE.test(doc.name) &&
    typeof doc.key === "string" &&
    doc.key.length >= 20 &&
    typeof doc.groupId === "number" &&
    Number.isSafeInteger(doc.groupId);
  if (!ok) throw new Error(`${path} is not a valid room membership; run: telegram-relay room leave, then join again`);
  return { url: doc.url!, room: doc.room!, name: doc.name!, key: doc.key!, groupId: doc.groupId! };
}

export function writeMembership(path: string, m: Membership): void {
  writePrivate(path, `${JSON.stringify(m, null, 2)}\n`);
}

export function removeFile(path: string): void {
  rmSync(path, { force: true });
}

export function readAdmin(path: string): AdminRooms {
  const doc = readJson(path) as Partial<AdminRooms> | null;
  const rooms: AdminRooms["rooms"] = {};
  if (doc && typeof doc.rooms === "object" && doc.rooms) {
    for (const [id, r] of Object.entries(doc.rooms)) {
      if (ROOM_ID_RE.test(id) && r && isUrl(r.url) && typeof r.ownerKey === "string") rooms[id] = { url: r.url, ownerKey: r.ownerKey };
    }
  }
  return { rooms };
}

export function writeAdmin(path: string, doc: AdminRooms): void {
  writePrivate(path, `${JSON.stringify(doc, null, 2)}\n`);
}

export function readService(path: string): ServiceRecord | null {
  const doc = readJson(path) as Partial<ServiceRecord> | null;
  if (doc === null) return null;
  if (!isUrl(doc.url) || typeof doc.adminToken !== "string" || doc.adminToken === "") {
    throw new Error(`${path} is not a valid service record; run scripts/deploy-room.sh --reset-secrets`);
  }
  return { url: doc.url, adminToken: doc.adminToken };
}

// ---------------------------------------------------------------------------------------------
// Per-room progress, in the relay's state folder.

interface PinRecord {
  version: number;
  groupId: number;
  /** The message that holds these rules, pinned or not. */
  messageId: number;
  pinned: boolean;
  /** The owner was told in the group that this version could not be pinned. */
  told: boolean;
}

export class RoomLocalState {
  constructor(private readonly dir: string, private readonly room: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  private file(kind: string): string {
    return join(this.dir, `room-${this.room}.${kind}`);
  }

  /**
   * Start from the room's newest message, with no rules pinned, unless this state is already of the
   * room made at that time. A room made again under the same name has the same id but counts from 1.
   */
  adopt(createdAt: number, head: number): void {
    try {
      if (readFileSync(this.file("made"), "utf8").trim() === String(createdAt)) return;
    } catch {
      // the first connection
    }
    this.forgetPin();
    this.writeSeq(head);
    writePrivate(this.file("made"), `${createdAt}\n`);
  }

  /** The last message seq handled, or undefined before the first connection. */
  readSeq(): number | undefined {
    try {
      const n = Number.parseInt(readFileSync(this.file("seq"), "utf8").trim(), 10);
      return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
    } catch {
      return undefined;
    }
  }

  writeSeq(seq: number): void {
    writePrivate(this.file("seq"), `${seq}\n`);
  }

  readPin(): PinRecord | null {
    try {
      const v = JSON.parse(readFileSync(this.file("pin"), "utf8")) as Partial<PinRecord>;
      return typeof v.version === "number" && typeof v.groupId === "number" && typeof v.messageId === "number"
        ? { version: v.version, groupId: v.groupId, messageId: v.messageId, pinned: v.pinned === true, told: v.told === true }
        : null;
    } catch {
      return null;
    }
  }

  forgetPin(): void {
    removeFile(this.file("pin"));
  }

  writePin(p: PinRecord): void {
    writePrivate(this.file("pin"), `${JSON.stringify(p)}\n`);
  }
}
