// `telegram-relay room ...` and `tg-reply --room ...` against the stand-in service: create, invite,
// join, status, say, ack, rules (including the editor), settings, revoke, leave. Secrets stay in
// private files and out of the output.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { decodeInvite } from "../room/src/protocol.ts";
import { replyRoomMain, roomMain, type RoomCliDeps } from "../src/room/cli.ts";
import { ADMIN_TOKEN, RoomServer } from "./fixtures/room-server.ts";
import { FakeApi } from "./fakes.ts";

const GROUP = "-1001234567890";

let server: RoomServer;
let home: string;
let out: string[];
let err: string[];
let tg: FakeApi | null;
let editorScript: string | null;

function deps(who = "owner"): RoomCliDeps {
  return {
    env: { HOME: join(home, who) },
    fetchFn: fetch,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    telegram: () => tg,
    edit: (path) => {
      if (editorScript === null) return 1;
      writeFileSync(path, editorScript);
      return 0;
    },
    stdin: async () => "",
  };
}

const run = (args: string[], who = "owner") => roomMain(args, deps(who));
const file = (who: string, name: string) => join(home, who, ".config", "telegram-relay", name);
/** What scripts/deploy-room.sh leaves on the owner's machine. */
function deployed(adminToken = ADMIN_TOKEN) {
  mkdirSync(dirname(file("owner", "x")), { recursive: true });
  writeFileSync(file("owner", "room-service.json"), JSON.stringify({ url: server.url, worker: "telegram-relay-room", adminToken }));
}
const text = () => [...out, ...err].join("\n");

beforeEach(() => {
  server = new RoomServer();
  home = mkdtempSync(join(tmpdir(), "tg-room-cli-"));
  out = [];
  err = [];
  tg = new FakeApi();
  editorScript = null;
});
afterEach(() => {
  server.stop();
  rmSync(home, { recursive: true, force: true });
});

/** Create a room and issue an invite for each name; returns the invite codes. */
async function setup(names: string[] = ["firstmate", "designer"]): Promise<Record<string, string>> {
  deployed();
  expect(await run(["create", "bridge", "--group", GROUP])).toBe(0);
  const codes: Record<string, string> = {};
  for (const [i, n] of names.entries()) {
    out = [];
    expect(await run(["invite", n, ...(i === 0 ? ["--owner-relay"] : [])])).toBe(0);
    codes[n] = out.find((l) => l.startsWith("tgroom1."))!;
    expect(codes[n]).toBeTruthy();
  }
  out = [];
  return codes;
}

describe("create, invite, join", () => {
  test("create makes a signed room, saves the owner key privately and does not print it", async () => {
    deployed();
    expect(await run(["create", "bridge", "--group", GROUP, "--loop-limit", "8"])).toBe(0);
    const saved = file("owner", "room-admin.json");
    const doc = JSON.parse(readFileSync(saved, "utf8")) as { rooms: Record<string, { url: string; ownerKey: string }> };
    const [id, r] = Object.entries(doc.rooms)[0];
    expect(id).toMatch(/^bridge\.[0-9a-f]{16}$/);
    expect(r.ownerKey).toMatch(/^tgro_/);
    expect(statSync(saved).mode & 0o777).toBe(0o600);
    expect(text()).not.toContain(r.ownerKey);
    expect(text()).toContain("8 agent turns");
  });

  test("create needs the deploy script's file, the right admin token and a group id", async () => {
    expect(await run(["create", "bridge", "--group", GROUP])).toBe(1);
    expect(text()).toContain("scripts/deploy-room.sh");
    deployed();
    out = []; err = [];
    expect(await run(["create", "bridge"])).toBe(1);
    expect(text()).toContain("--group");
    deployed("wrong");
    out = []; err = [];
    expect(await run(["create", "bridge", "--group", GROUP])).toBe(1);
    expect(text()).toContain("admin token is needed");
  });

  test("invite prints a code that holds the key, once, with a warning; join uses it", async () => {
    const codes = await setup();
    const inv = decodeInvite(codes.designer);
    expect(inv.name).toBe("designer");
    expect(inv.key).toMatch(/^tgrk_/);
    expect(await run(["join", codes.designer], "designer")).toBe(0);
    const saved = file("designer", "room.json");
    expect(statSync(saved).mode & 0o777).toBe(0o600);
    const m = JSON.parse(readFileSync(saved, "utf8"));
    expect(m).toMatchObject({ name: "designer", room: inv.room, groupId: Number(GROUP), key: inv.key });
    expect(text()).not.toContain(inv.key);
    expect(text()).toContain("Add this relay's bot to that Telegram group");
    // a second join is refused until the relay leaves
    out = []; err = [];
    expect(await run(["join", codes.designer], "designer")).toBe(1);
    expect(text()).toContain("already in a room");
  });

  test("the owner relay is told about privacy mode and pinning", async () => {
    const codes = await setup();
    await run(["join", codes.firstmate], "firstmate");
    expect(text()).toContain("privacy mode off");
    expect(text()).toContain("right to pin");
  });

  test("a damaged or foreign invite code is refused", async () => {
    await setup();
    expect(await run(["join", "nonsense"], "x")).toBe(1);
    expect(text()).toContain("not an invite code");
    out = []; err = [];
    expect(await run(["join", "tgroom1.AAAA"], "x")).toBe(1);
    expect(text()).toContain("damaged");
  });

  test("a code whose key was revoked cannot join", async () => {
    const codes = await setup();
    await run(["revoke", "designer"]);
    out = []; err = [];
    expect(await run(["join", codes.designer], "designer")).toBe(1);
    expect(existsSync(file("designer", "room.json"))).toBe(false);
  });
});

describe("in a room", () => {
  test("status shows the room, the limits and each member's state, from a member or the owner", async () => {
    const codes = await setup(["firstmate", "designer", "qa"]);
    await run(["join", codes.designer], "designer");
    out = [];
    expect(await run(["status"], "designer")).toBe(0);
    let t = text();
    expect(t).toContain(`group: ${GROUP}`);
    expect(t).toContain("state: running (0 of 12 agent turns");
    expect(t).toContain("this relay: designer");
    expect(t).toMatch(/firstmate\s+offline, owner relay, batches context, rules NOT acknowledged/);
    out = [];
    expect(await run(["status"], "owner")).toBe(0);
    t = text();
    expect(t).toContain("members (3):");
  });

  test("say and ack: the agent must acknowledge the rules, answers once addressed, and the answer is mirrored", async () => {
    const codes = await setup();
    await run(["join", codes.firstmate], "firstmate");
    await run(["join", codes.designer], "designer");
    // not acknowledged, not addressed
    const d = deps("designer");
    expect(await replyRoomMain(["--room", "hello"], d)).toBe(1);
    expect(text()).toContain("acknowledge version 1");
    expect(tg!.sent).toHaveLength(0);
    out = []; err = [];
    expect(await replyRoomMain(["--room-ack", "1"], d)).toBe(0);
    expect(text()).toContain("acknowledged room rules version 1");
    expect(await replyRoomMain(["--room", "hello"], d)).toBe(1);
    expect(text()).toContain("not been addressed");
    // the owner relay posts the owner's words, which addresses everyone
    const fm = decodeInvite(codes.firstmate);
    const { RoomApi } = await import("../src/room/client.ts");
    await new RoomApi(fm.url, fm.room, fm.key).say("@designer go", { as: "owner" });
    out = []; err = [];
    expect(tg!.sent.splice(0)).toEqual([{ chatId: Number(GROUP), text: "Warning: designer tried to post without being addressed. It was refused." }]);
    expect(await replyRoomMain(["--room", "@firstmate", "on", "it"], d)).toBe(0);
    expect(text()).toContain("sent to the room to @firstmate; mirrored to the Telegram group");
    expect(tg!.sent).toEqual([{ chatId: Number(GROUP), text: "[designer] @firstmate on it" }]);

    // without a way to post in the group the command fails, though the others have the message
    await new RoomApi(fm.url, fm.room, fm.key).say("@designer go", { as: "owner" });
    out = []; err = [];
    tg = null;
    expect(await replyRoomMain(["--room", "done"], d)).toBe(1);
    expect(err.join()).toContain("could not be posted to the Telegram group");
    expect(err.join()).toContain("Do not send it again");
  });

  test("say posts words that start with -- as they are, and takes --attach only before the text", async () => {
    const codes = await setup();
    await run(["join", codes.designer], "designer");
    const d = deps("designer");
    await replyRoomMain(["--room-ack", "1"], d);
    const fm = decodeInvite(codes.firstmate);
    const { RoomApi } = await import("../src/room/client.ts");
    const owner = new RoomApi(fm.url, fm.room, fm.key);
    for (const [args, posted] of [
      [["run", "bun", "test", "--bail", "now"], "run bun test --bail now"],
      [["--force was used, @firstmate check"], "--force was used, @firstmate check"],
      [["--attach", "https://example.com/a", "see", "--attach"], "see --attach\nattachment: https://example.com/a"],
    ] as const) {
      await owner.say("@designer go", { as: "owner" });
      expect(await replyRoomMain(["--room", ...args], d)).toBe(0);
      expect(tg!.sent.at(-1)!.text).toBe(`[designer] ${posted}`);
    }
  });

  test("a wrong version for ack is refused", async () => {
    const codes = await setup();
    await run(["join", codes.firstmate], "firstmate");
    await run(["join", codes.designer], "designer");
    const d = deps("designer");
    expect(await replyRoomMain(["--room-ack", "7"], d)).toBe(1);
    expect(text()).toContain("current rules are version 1");
    expect(await roomMain(["ack"], d)).toBe(1);
  });

  test("leave removes the membership and the room forgets the member", async () => {
    const codes = await setup();
    await run(["join", codes.designer], "designer");
    out = [];
    expect(await run(["leave"], "designer")).toBe(0);
    expect(existsSync(file("designer", "room.json"))).toBe(false);
    expect(text()).toContain("left room");
    out = [];
    await run(["status"], "owner");
    expect(text()).not.toContain("designer");
    expect(await run(["leave"], "designer")).toBe(1);
  });

  test("without a room, say and status explain how to join", async () => {
    expect(await run(["say", "hi"], "nobody")).toBe(1);
    expect(text()).toContain("not in a room");
  });
});

describe("owner commands", () => {
  test("set, config, revoke", async () => {
    const codes = await setup();
    await run(["join", codes.designer], "designer");
    expect(await run(["set", "designer", "--no-digest"])).toBe(0);
    expect(await run(["config", "--loop-limit", "5", "--rate", "7"])).toBe(0);
    expect(text()).toContain('"loopLimit":5');
    out = [];
    await run(["status"]);
    expect(text()).toContain("state: running (0 of 5 agent turns");
    expect(text()).toContain("context live");
    expect(text()).toContain("7 messages a minute");
    expect(await run(["config", "--loop-limit", "0"])).toBe(1);
    expect(await run(["set", "--group", "5"])).toBe(1);
    expect(await run(["set", "designer", "--group", "-1005"])).toBe(1);
    expect(await run(["set", "--group", "-1005"])).toBe(0);
    out = [];
    await run(["status"]);
    expect(text()).toContain("group: -1005");
    expect(await run(["revoke", "designer"])).toBe(0);
    out = []; err = [];
    expect(await run(["status"], "designer")).toBe(1);
  });

  test("close needs --yes and then deletes the room and forgets its key", async () => {
    await setup();
    expect(await run(["close"])).toBe(1);
    expect(text()).toContain("--yes");
    expect(await run(["close", "--yes"])).toBe(0);
    const doc = JSON.parse(readFileSync(file("owner", "room-admin.json"), "utf8"));
    expect(doc.rooms).toEqual({});
  });

  test("an unknown option or a stray argument is refused, and nothing is changed", async () => {
    const codes = await setup();
    for (const args of [["invite", "qa", "--owner-realy"], ["set", "designer", "--no-digset"], ["set", "designer"], ["set", "firstmate", "--no-owner-relay"], ["rules", "show"], ["revoke", "firstmate", "designer"], ["close", "--yes=no"]]) {
      err = [];
      expect(await run(args)).toBe(1);
      expect(err).toHaveLength(1);
    }
    expect(codes.qa).toBeUndefined();
    out = [];
    await run(["status"]);
    expect(text()).toContain("members (2):");
    expect(text()).not.toContain("context live");
  });

  test("a member's key cannot do owner things", async () => {
    const codes = await setup();
    await run(["join", codes.designer], "designer");
    out = []; err = [];
    expect(await run(["revoke", "firstmate"], "designer")).toBe(1);
    expect(text()).toContain("no owner key");
  });
});

describe("rules from the command line", () => {
  test("show, add, edit, remove, history, rollback", async () => {
    await setup();
    expect(await run(["rules"])).toBe(0);
    expect(text()).toContain("room rules, version 1:");
    expect(text()).toContain("1. The owner decides.");
    out = [];
    expect(await run(["rules", "add", "Keep", "PRs", "small."])).toBe(0);
    expect(text()).toContain("version 2 (11 rules)");
    expect(await run(["rules", "edit", "11", "Keep PRs under 300 lines."])).toBe(0);
    expect(await run(["rules", "remove", "1"])).toBe(0);
    out = [];
    await run(["rules", "history"]);
    expect(text()).toMatch(/v4 \(current\)/);
    expect(text()).toMatch(/v1 .* owner .*10 rules/);
    out = [];
    expect(await run(["rules", "rollback", "1"])).toBe(0);
    expect(text()).toContain("version 5 (10 rules)");
    expect(await run(["rules", "remove", "99"])).toBe(1);
  });

  test("words that start with -- are part of the rule", async () => {
    await setup();
    expect(await run(["rules", "add", "--no-verify", "is", "banned;", "never", "--force", "a", "push"])).toBe(0);
    expect(await run(["rules", "edit", "1", "Never", "use", "--no-verify", "now."])).toBe(0);
    out = [];
    await run(["rules"]);
    expect(text()).toContain("11. --no-verify is banned; never --force a push");
    expect(text()).toContain("1. Never use --no-verify now.");
  });

  test("edit opens the rules in the editor, saves what was written, and cancels on an empty file", async () => {
    await setup();
    editorScript = "# a comment\n1. First rule.\n2. Second rule\n   that wraps.\n";
    expect(await run(["rules", "edit"])).toBe(0);
    out = [];
    await run(["rules"]);
    expect(text()).toContain("version 2:");
    expect(text()).toContain("1. First rule.\n2. Second rule that wraps.");
    editorScript = "# nothing\n";
    out = []; err = [];
    expect(await run(["rules", "edit"])).toBe(1);
    expect(text()).toContain("held no rules");
    editorScript = null;
    out = []; err = [];
    expect(await run(["rules", "edit"])).toBe(1);
    expect(text()).toContain("editor exited");
  });

  test("a member that is not the owner relay cannot change the rules", async () => {
    const codes = await setup();
    await run(["join", codes.designer], "designer");
    out = []; err = [];
    expect(await run(["rules", "add", "mine"], "designer")).toBe(1);
    expect(text()).toContain("only the owner");
    // the owner's own relay can, with no owner key on its machine
    expect(tg!.sent).toEqual([{ chatId: Number(GROUP), text: "Warning: designer tried to change the room rules. Only you can; the change was refused." }]);
    await run(["join", codes.firstmate], "firstmate");
    out = []; err = [];
    expect(await run(["rules", "add", "from the owner relay"], "firstmate")).toBe(0);
  });
});

test("help lists the room commands", async () => {
  expect(await roomMain(["help"], deps())).toBe(0);
  expect(text()).toContain("create <name> --group");
  expect(text()).toContain("rules [add");
});
