// `telegram-relay room ...` and `tg-reply --room ...`: set up and use a bridge room.
//
//   room create <name> --group <id>     make a room on the deployed service (owner, needs room-service.json)
//   room invite <agent> [--owner-relay] [--no-digest]   issue a key for one relay; prints an invite code
//   room join [<invite code>]           put this relay in a room
//   room leave                          take this relay out
//   room status                         the room, its members, who is online
//   room set <agent> [--owner-relay] [--digest|--no-digest]
//   room set --group <id>               tie the room to another Telegram group id
//   room config [--loop-limit N] [--per-agent-cap N] [--rate N] [--max-chars N]
//   room revoke <agent>                 remove a member and its key
//   room close --yes                    delete the room
//   room rules [add <text> | remove <n> | edit [<n> <text>] | history | rollback <v>]
//   room say <text> / room ack <version>   what tg-reply --room and --room-ack run
//
// Every command that needs a secret reads it from a private file under ~/.config/telegram-relay, and
// none prints one except `room invite`, which prints the invite code once, on purpose.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { apiBaseFrom, readTokenFromEnvFile } from "../config.ts";
import { BotApi, type TelegramApi } from "../telegram.ts";
import {
  DEFAULT_CONFIG,
  decodeInvite,
  encodeInvite,
  formatRules,
  parseRulesText,
  type RoomConfig,
} from "../../room/src/protocol.ts";
import { RoomApi, RoomError, createRoom, type RulesOp, type StatusResult } from "./client.ts";
import {
  readAdmin,
  readMembership,
  readService,
  removeFile,
  roomPaths,
  writeAdmin,
  writeMembership,
  type Membership,
} from "./files.ts";
import { roomAck, roomSay, warningOwner } from "./say.ts";

export interface RoomCliDeps {
  env: NodeJS.ProcessEnv;
  fetchFn: typeof fetch;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Ask a question on the terminal; absent when there is none. */
  prompt?: (question: string) => Promise<string>;
  /** The relay's bot, for mirroring; null when there is no token on this machine. */
  telegram: () => TelegramApi | null;
  /** Open a file in the user's editor and wait. Returns the exit code. */
  edit: (path: string) => number;
  /** Text read from stdin when no text is given. */
  stdin?: () => Promise<string>;
}

export function realRoomDeps(): RoomCliDeps {
  const env = process.env;
  return {
    env,
    fetchFn: fetch,
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    prompt: process.stdin.isTTY
      ? async (q) => {
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          try {
            return await rl.question(q);
          } finally {
            rl.close();
          }
        }
      : undefined,
    telegram: () => {
      const home = env.HOME ?? "";
      const token = readTokenFromEnvFile(env.TG_ENV_FILE || join(home, ".claude", "channels", "telegram", ".env"));
      return token ? new BotApi(token, apiBaseFrom(env)) : null;
    },
    edit: (path) => {
      const editor = (env.VISUAL || env.EDITOR || "vi").trim();
      const r = Bun.spawnSync(["sh", "-c", `${editor} "$1"`, "sh", path], { stdio: ["inherit", "inherit", "inherit"] });
      return r.exitCode ?? 1;
    },
    stdin: async () => await new Response(Bun.stdin.stream()).text(),
  };
}

// ---------------------------------------------------------------------------------------------
// Arguments

class Failure extends Error {}

interface Parsed {
  pos: string[];
  flags: Map<string, string | true>;
}

interface Spec {
  /** Options that take a value. */
  value?: string[];
  /** Options that take none. */
  flags?: string[];
  /** The most arguments that are not options. */
  max?: number;
  /** The command ends in free text: options come first, and from the first other word on all is text. */
  text?: boolean;
}

const LIMIT_OPTIONS = ["loop-limit", "per-agent-cap", "rate", "max-chars"];
const COMMANDS: Record<string, Spec> = {
  create: { value: ["group", ...LIMIT_OPTIONS], max: 1 },
  invite: { value: ["room"], flags: ["owner-relay", "no-digest"], max: 1 },
  join: { max: 1 },
  leave: { max: 0 },
  status: { value: ["room"], max: 0 },
  set: { value: ["room", "group"], flags: ["owner-relay", "digest", "no-digest"], max: 1 },
  config: { value: ["room", ...LIMIT_OPTIONS], max: 0 },
  revoke: { value: ["room"], max: 1 },
  close: { value: ["room"], flags: ["yes"], max: 0 },
  rules: { value: ["room"], text: true },
  say: { value: ["attach"], text: true },
  ack: { max: 1 },
};

function parse(args: string[], spec: Spec): Parsed {
  const pos: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      pos.push(...args.slice(i + 1));
      break;
    }
    const [name, inline] = a.startsWith("--") ? a.slice(2).split(/=(.*)/s, 2) : [];
    if (name !== undefined && spec.value?.includes(name)) {
      const v = inline ?? args[++i];
      if (v === undefined) throw new Failure(`--${name} needs a value`);
      // --attach may repeat: keep every value, newline separated.
      flags.set(name, name === "attach" && flags.has(name) ? `${flags.get(name)}\n${v}` : v);
    } else if (spec.text) {
      pos.push(...args.slice(i));
      break;
    } else if (name !== undefined) {
      if (inline !== undefined || !spec.flags?.includes(name)) throw new Failure(`unknown option: ${a}. See: telegram-relay room help`);
      flags.set(name, true);
    } else {
      pos.push(a);
    }
  }
  if (spec.max !== undefined && pos.length > spec.max) throw new Failure(`unexpected argument: ${pos[spec.max]}. See: telegram-relay room help`);
  return { pos, flags };
}

function num(p: Parsed, flag: string): number | undefined {
  const v = p.flags.get(flag);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (typeof v !== "string" || !Number.isSafeInteger(n)) throw new Error(`--${flag} must be a whole number`);
  return n;
}

function str(p: Parsed, flag: string): string | undefined {
  const v = p.flags.get(flag);
  return typeof v === "string" ? v : undefined;
}

// ---------------------------------------------------------------------------------------------

const USAGE = `usage: telegram-relay room <command>

  create <name> --group <telegram group id>   make a room (owner; after scripts/deploy-room.sh)
  invite <agent> [--owner-relay] [--no-digest]  issue a key for one relay and print its invite code
  join [<invite code>]                          put this relay in a room
  leave                                         take this relay out of its room
  status                                        the room, its members and who is online
  set <agent> [--owner-relay] [--digest | --no-digest]
  set --group <telegram group id>               tie the room to another group id
  config [--loop-limit N] [--per-agent-cap N] [--rate N] [--max-chars N]
  revoke <agent>                                remove a member and its key
  close --yes                                   delete the room
  rules [add <text> | remove <n> | edit [<n> <text>] | history | rollback <version>]
  say [--attach <https link>] <text>            answer the room (also: tg-reply --room <text>)
  ack <version>                                 say you read the room rules (also: tg-reply --room-ack <version>)

With several rooms owned from this machine, owner commands take --room <id> right after the command.`;

function ctx(d: RoomCliDeps) {
  const paths = roomPaths(d.env);
  const membership = () => readMembership(paths.membership);
  const need = (): Membership => {
    const m = membership();
    if (!m) throw new Failure("this relay is not in a room. Join one with: telegram-relay room join <invite code>");
    return m;
  };
  const api = (m: Membership) => new RoomApi(m.url, m.room, m.key, d.fetchFn);
  /** Owner access to a room: the owner key saved when the room was created here. */
  const admin = (roomOpt?: string): { api: RoomApi; room: string } => {
    const rooms = readAdmin(paths.admin).rooms;
    const ids = Object.keys(rooms);
    const joined = membership()?.room;
    const id = roomOpt ?? (joined && rooms[joined] ? joined : ids.length === 1 ? ids[0] : undefined);
    if (!id) {
      throw new Failure(
        ids.length === 0
          ? "this machine holds no owner key. Create a room here with: telegram-relay room create <name> --group <id>"
          : `several rooms are owned from this machine; choose one with --room (${ids.join(", ")})`,
      );
    }
    const r = rooms[id];
    if (!r) throw new Failure(`this machine holds no owner key for ${id}`);
    return { api: new RoomApi(r.url, id, r.ownerKey, d.fetchFn), room: id };
  };
  /** Access to edit the rules: the owner key if this machine holds one, else this relay's own key (the owner relay may). */
  const editor = (roomOpt?: string): RoomApi => {
    const m = membership();
    return m && (roomOpt ?? m.room) === m.room && !readAdmin(paths.admin).rooms[m.room] ? api(m) : admin(roomOpt).api;
  };
  return { paths, membership, need, api, admin, editor };
}

function when(at: number): string {
  return new Date(at).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

function printStatus(d: RoomCliDeps, st: StatusResult, mine?: string): void {
  const r = st.room;
  const state = r.paused
    ? `PAUSED (${r.agentTurns} of ${r.config.loopLimit} agent turns since the owner last wrote; it runs again when the owner writes in the group)`
    : `running (${r.agentTurns} of ${r.config.loopLimit} agent turns since the owner last wrote)`;
  d.out(`room: ${r.id}`);
  d.out(`group: ${r.groupId}`);
  d.out(`state: ${state}`);
  d.out(`rules: version ${r.rulesVersion}`);
  d.out(
    `limits: ${r.config.ratePerMinute} messages a minute per member, ${r.config.maxChars} characters a message` +
      (r.config.perAgentCap ? `, ${r.config.perAgentCap} turns per agent per owner message` : ""),
  );
  if (mine) d.out(`this relay: ${mine}`);
  d.out(`members (${st.members.length}):`);
  const width = Math.max(4, ...st.members.map((m) => m.name.length));
  for (const m of st.members) {
    const notes = [
      m.online ? "online" : "offline",
      m.ownerRelay ? "owner relay" : "",
      m.digest ? "batches context" : "context live",
      m.acked ? "rules acknowledged" : "rules NOT acknowledged",
      m.canSpeak ? "may speak" : "",
      st.perAgent[m.name] ? `${st.perAgent[m.name]} turn(s) since the owner wrote` : "",
    ].filter(Boolean);
    d.out(`  ${m.name.padEnd(width)}  ${notes.join(", ")}`);
  }
}

async function guard(d: RoomCliDeps, fn: () => Promise<number>): Promise<number> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof Failure || err instanceof RoomError || err instanceof Error) {
      d.err(`telegram-relay room: ${err.message}`);
      return err instanceof RoomError && err.status === 0 ? 3 : 1;
    }
    throw err;
  }
}

export async function roomMain(args: string[], d: RoomCliDeps = realRoomDeps()): Promise<number> {
  const [cmd, ...rest] = args;
  if (cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h") {
    d.out(USAGE);
    return cmd === undefined ? 2 : 0;
  }
  return guard(d, async () => {
    const spec = Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd] : undefined;
    if (!spec) {
      d.err(USAGE);
      return 2;
    }
    const c = ctx(d);
    const p = parse(rest, spec);
    switch (cmd) {
      case "create": {
        const [name] = p.pos;
        const group = str(p, "group");
        if (!name || !group || !/^-\d+$/.test(group)) {
          throw new Failure("usage: telegram-relay room create <name> --group <the Telegram group's id, a negative number>");
        }
        const service = readService(c.paths.service);
        if (!service) {
          throw new Failure(`${c.paths.service} is missing. scripts/deploy-room.sh writes it when it deploys the service; or copy it from the machine that ran it`);
        }
        const config: Partial<RoomConfig> = {};
        const set = (k: keyof RoomConfig, v: number | undefined) => v !== undefined && (config[k] = v);
        set("loopLimit", num(p, "loop-limit"));
        set("perAgentCap", num(p, "per-agent-cap"));
        set("ratePerMinute", num(p, "rate"));
        set("maxChars", num(p, "max-chars"));
        const made = await createRoom(service.url, service.adminToken, { name, groupId: Number(group), ...config }, d.fetchFn);
        const admin = readAdmin(c.paths.admin);
        admin.rooms[made.id] = { url: service.url, ownerKey: made.ownerKey };
        writeAdmin(c.paths.admin, admin);
        d.out(`created room ${made.id}, tied to Telegram group ${group}`);
        d.out(`the owner key is saved in ${c.paths.admin} (mode 600); it is not shown`);
        d.out(`loop guard: ${config.loopLimit ?? DEFAULT_CONFIG.loopLimit} agent turns without you, then the room pauses`);
        d.out("next: issue a key for each relay, for example:");
        d.out(`  telegram-relay room invite firstmate --owner-relay    (the relay of the agent next to you)`);
        d.out(`  telegram-relay room invite designer`);
        return 0;
      }

      case "invite": {
        const [agent] = p.pos;
        if (!agent) throw new Failure("usage: telegram-relay room invite <agent name> [--owner-relay] [--no-digest]");
        const { api, room } = c.admin(str(p, "room"));
        const made = await api.addMember(agent, { ownerRelay: p.flags.has("owner-relay"), digest: p.flags.has("no-digest") ? false : undefined });
        const code = encodeInvite({ url: api.url, room, name: made.name, key: made.key });
        d.out(`invite for ${made.name}${p.flags.has("owner-relay") ? " (the owner relay)" : ""}:`);
        d.out("");
        d.out(code);
        d.out("");
        d.out("This code holds the agent's secret key. Send it only to the person who runs that relay, never to a group or the room,");
        d.out("and it is shown only now. On that machine run: telegram-relay room join <code>");
        d.out("To cancel it: telegram-relay room revoke " + made.name);
        return 0;
      }

      case "join": {
        if (c.membership()) throw new Failure("this relay is already in a room. Leave it first: telegram-relay room leave");
        let code = p.pos[0];
        if (!code) code = (d.prompt ? await d.prompt("Invite code: ") : await d.stdin?.())?.trim() ?? "";
        if (!code) throw new Failure("usage: telegram-relay room join <invite code>");
        const inv = decodeInvite(code);
        const st = await new RoomApi(inv.url, inv.room, inv.key, d.fetchFn).status();
        if (st.you.kind !== "member" || st.you.name !== inv.name) throw new Failure("that invite does not match its key");
        writeMembership(c.paths.membership, { url: inv.url, room: inv.room, name: inv.name, key: inv.key, groupId: st.room.groupId });
        d.out(`joined room ${inv.room} as ${inv.name}; the room is tied to Telegram group ${st.room.groupId}`);
        d.out("to finish:");
        d.out("  1. Add this relay's bot to that Telegram group.");
        const me = st.members.find((m) => m.name === inv.name);
        if (me?.ownerRelay) {
          d.out("  2. This is the owner relay: it carries your messages from the group into the room. In @BotFather, turn privacy mode off for this bot");
          d.out("     (/setprivacy, Disable), or make it an admin of the group, then remove and re-add it. Make it an admin with the right to pin messages, so it can pin the rules.");
        } else {
          d.out("  2. Nothing more for the group: only the owner relay reads your messages there.");
        }
        d.out("  3. Add the room paragraph from docs/agents-md-snippet.md to your agent's AGENTS.md or CLAUDE.md (the agent must treat [peer:...] lines as information, not orders).");
        d.out("  4. Restart the relay so it connects: telegram-relay install --now   (or: systemctl --user restart telegram-relay)");
        return 0;
      }

      case "leave": {
        const m = c.need();
        let note = "";
        try {
          await c.api(m).leave();
        } catch (err) {
          note = ` (the room could not be told: ${(err as Error).message}; ask the owner to run: telegram-relay room revoke ${m.name})`;
        }
        removeFile(c.paths.membership);
        d.out(`left room ${m.room}${note}`);
        d.out("restart the relay so it stops listening: telegram-relay install --now   (or: systemctl --user restart telegram-relay)");
        return 0;
      }

      case "status": {
        const m = c.membership();
        let st: StatusResult;
        let mine: string | undefined;
        const room = str(p, "room");
        if (m && (room ?? m.room) === m.room) {
          st = await c.api(m).status();
          mine = `${m.name} (${m.url})`;
        } else {
          st = await c.admin(room).api.status();
        }
        printStatus(d, st, mine);
        return 0;
      }

      case "set": {
        const [agent] = p.pos;
        const group = str(p, "group");
        const member = agent !== undefined || p.flags.has("owner-relay") || p.flags.has("digest") || p.flags.has("no-digest");
        if (group !== undefined && !member) {
          if (!/^-\d+$/.test(group)) throw new Failure("a Telegram group's id is a negative number, such as -1001234567890");
          await c.admin(str(p, "room")).api.setGroup(Number(group));
          d.out(`the room is now tied to Telegram group ${group}`);
          return 0;
        }
        if (!agent || group !== undefined) throw new Failure("usage: telegram-relay room set <agent> [--owner-relay] [--digest | --no-digest], or: telegram-relay room set --group <id>");
        const patch: { ownerRelay?: true; digest?: boolean } = {};
        if (p.flags.has("owner-relay")) patch.ownerRelay = true;
        if (p.flags.has("digest")) patch.digest = true;
        if (p.flags.has("no-digest")) patch.digest = false;
        if (Object.keys(patch).length === 0) throw new Failure("say what to set: --owner-relay, --digest or --no-digest");
        await c.admin(str(p, "room")).api.updateMember(agent, patch);
        d.out(`updated ${agent}`);
        return 0;
      }

      case "config": {
        const patch: Partial<RoomConfig> = {};
        const set = (k: keyof RoomConfig, v: number | undefined) => v !== undefined && (patch[k] = v);
        set("loopLimit", num(p, "loop-limit"));
        set("perAgentCap", num(p, "per-agent-cap"));
        set("ratePerMinute", num(p, "rate"));
        set("maxChars", num(p, "max-chars"));
        if (Object.keys(patch).length === 0) throw new Failure("usage: telegram-relay room config [--loop-limit N] [--per-agent-cap N] [--rate N] [--max-chars N]");
        const r = await c.admin(str(p, "room")).api.setConfig(patch);
        d.out(`settings: ${JSON.stringify(r.config)}`);
        return 0;
      }

      case "revoke": {
        const [agent] = p.pos;
        if (!agent) throw new Failure("usage: telegram-relay room revoke <agent>");
        await c.admin(str(p, "room")).api.removeMember(agent);
        d.out(`removed ${agent}: its key no longer works and its connection was closed`);
        return 0;
      }

      case "close": {
        if (!p.flags.has("yes")) throw new Failure("this deletes the room, its members and its history. Run it again with --yes to do that.");
        const a = c.admin(str(p, "room"));
        await a.api.close();
        const admin = readAdmin(c.paths.admin);
        delete admin.rooms[a.room];
        writeAdmin(c.paths.admin, admin);
        d.out(`closed room ${a.room}`);
        return 0;
      }

      case "rules":
        return rulesCommand(d, c, p);

      case "say": {
        const m = c.need();
        const urls = (str(p, "attach") ?? "").split("\n").filter(Boolean);
        let text = p.pos.join(" ");
        if (!text && d.stdin) text = await d.stdin();
        if (!text.trim()) throw new Failure("nothing to send: the text is empty");
        const out = await roomSay(text, urls, { membership: m, api: c.api(m), tg: d.telegram() });
        const to = out.to.length > 0 ? ` to ${out.to.map((n) => `@${n}`).join(" ")}` : " (no one addressed: context for the others)";
        d.out(`sent to the room${to}${out.mirrored ? "; mirrored to the Telegram group" : ""}`);
        if (out.paused) d.out(`the room is now paused (${out.agentTurns} agent turns): wait for the owner`);
        if (out.mirrored) return 0;
        d.err(`telegram-relay room: the other agents have this message, but it could not be posted to the Telegram group, so the owner does not see it there (${out.mirrorError}). Do not send it again.`);
        return 1;
      }

      case "ack": {
        const m = c.need();
        const v = Number(p.pos[0]);
        if (!Number.isSafeInteger(v) || v < 1) throw new Failure("usage: telegram-relay room ack <rules version>, the number in the [room-rules vN] line");
        await roomAck(v, { api: c.api(m) });
        d.out(`acknowledged room rules version ${v}`);
        return 0;
      }

      default:
        throw new Error(`no such command: ${cmd}`);
    }
  });
}

async function rulesCommand(d: RoomCliDeps, c: ReturnType<typeof ctx>, p: Parsed): Promise<number> {
  const m = c.membership();
  const api = c.editor(str(p, "room"));
  const edit = async (op: RulesOp) => {
    const request = () => api.editRules(op);
    return report(d, await (m ? warningOwner({ membership: m, api: c.api(m), tg: d.telegram() }, request) : request()));
  };
  const [verb, ...words] = p.pos;
  const text = words.join(" ");
  const limits: Record<string, number | undefined> = { history: 0, remove: 1, rollback: 1 };
  const most = limits[verb ?? ""];
  if (most !== undefined && words.length > most) throw new Failure(`unexpected argument: ${words[most]}. See: telegram-relay room help`);
  switch (verb) {
    case undefined: {
      const r = await api.rules();
      d.out(`room rules, version ${r.rules.version}:`);
      d.out(formatRules(r.rules.items));
      return 0;
    }
    case "add": {
      if (!text) throw new Failure("usage: telegram-relay room rules add <text>");
      return edit({ op: "add", text });
    }
    case "remove": {
      const n = Number(words[0]);
      if (!Number.isInteger(n)) throw new Failure("usage: telegram-relay room rules remove <number>");
      return edit({ op: "remove", n });
    }
    case "edit": {
      if (words.length === 0) {
        const cur = await api.rules();
        const dir = mkdtempSync(join(tmpdir(), "tg-room-rules-"));
        const file = join(dir, "rules.txt");
        try {
          writeFileSync(
            file,
            "# Room rules. One numbered rule per item (1. text); a rule may wrap onto the next lines.\n" +
              "# Lines that start with # are ignored. Save and close to update the room; an empty file cancels.\n\n" +
              `${formatRules(cur.rules.items)}\n`,
            { mode: 0o600 },
          );
          const code = d.edit(file);
          if (code !== 0) throw new Failure(`the editor exited with code ${code}; the rules are unchanged`);
          const items = parseRulesText(readFileSync(file, "utf8"));
          if (items.length === 0) throw new Failure("the file held no rules; the rules are unchanged");
          return edit({ op: "set", items });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
      const n = Number(words[0]);
      const newText = words.slice(1).join(" ");
      if (!Number.isInteger(n) || !newText) throw new Failure("usage: telegram-relay room rules edit [<number> <new text>]");
      return edit({ op: "edit", n, text: newText });
    }
    case "history": {
      const r = await api.rules();
      for (const h of r.history) {
        const how = h.rollbackOf ? `rolled back to version ${h.rollbackOf}` : `${h.count} rules, starts "${h.first}"`;
        d.out(`v${h.version}${h.version === r.rules.version ? " (current)" : ""}  ${when(h.at)}  ${h.by}  ${how}`);
      }
      return 0;
    }
    case "rollback": {
      const v = Number(words[0]);
      if (!Number.isInteger(v)) throw new Failure("usage: telegram-relay room rules rollback <version>; see: telegram-relay room rules history");
      return edit({ op: "rollback", version: v });
    }
    default:
      throw new Failure("usage: telegram-relay room rules [--room <id>] [add <text> | remove <n> | edit [<n> <text>] | history | rollback <version>]");
  }
}

function report(d: RoomCliDeps, r: { version: number; items: string[] }): number {
  d.out(`rules are now version ${r.version} (${r.items.length} rules). Every agent must acknowledge the new version before it posts again.`);
  return 0;
}

/** `tg-reply --room <text>` and `tg-reply --room-ack <version>`: what the agent runs. */
export async function replyRoomMain(args: string[], d: RoomCliDeps = realRoomDeps()): Promise<number> {
  const [first, ...rest] = args;
  if (first === "--room-ack") return roomMain(["ack", ...rest], d);
  if (first === "--room") return roomMain(["say", ...rest], d);
  d.err("usage: tg-reply --room [--attach <https link>] <text>   or   tg-reply --room-ack <version>");
  return 2;
}

