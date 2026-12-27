// The room's rules, run without a network: a 6-member room covering addressing, context-only
// delivery and digests, one speaker per agent, the room-wide loop guard, the ground rules and their
// acknowledgement, secrets, limits, history and revocation.

import { beforeEach, describe, expect, test } from "bun:test";
import { MemoryStore, RoomCore, type Effect, type Out } from "../room/src/core.ts";
import { DEFAULT_RULES, HISTORY_MAX, HISTORY_MS, looksLikeSecret, parseMentions, type ServerFrame } from "../room/src/protocol.ts";

const NAMES = ["firstmate", "designer", "backend", "qa", "docs", "ops"] as const;

class Harness {
  store = new MemoryStore();
  t = 1_800_000_000_000;
  onlineSet = new Set<string>();
  inbox = new Map<string, ServerFrame[]>();
  closed: { name: string; code: number }[] = [];
  alarm: number | null | undefined;
  core = new RoomCore(this.store, { now: () => this.t, online: (n) => this.onlineSet.has(n) });
  ownerKey = "";
  keys: Record<string, string> = {};

  async create(config = {}) {
    const r = await this.core.init({ id: "test.0123456789abcdef", groupId: -1001, config });
    if (!r.ok) throw new Error(r.message);
    this.ownerKey = r.ownerKey;
  }

  apply(effects: Effect[]) {
    for (const e of effects) {
      if (e.kind === "send") {
        if (!this.inbox.has(e.to)) this.inbox.set(e.to, []);
        this.inbox.get(e.to)!.push(e.frame);
      } else if (e.kind === "close") {
        this.closed.push({ name: e.name, code: e.code });
        this.onlineSet.delete(e.name);
      } else if (e.kind === "alarm") this.alarm = e.at;
    }
  }

  async ok<T extends object>(p: Promise<Out<T>>): Promise<Extract<Out<T>, { ok: true }>> {
    const r = await p;
    this.apply(r.effects);
    if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
    return r;
  }

  async fail<T extends object>(p: Promise<Out<T>>) {
    const r = await p;
    this.apply(r.effects);
    if (r.ok) throw new Error("expected a failure");
    return r;
  }

  async addAll(names: readonly string[] = NAMES, opts: { ownerRelay?: string; digest?: boolean } = {}) {
    for (const n of names) {
      const r = await this.ok(this.core.addMember(this.ownerKey, { name: n, ownerRelay: n === (opts.ownerRelay ?? "firstmate"), digest: opts.digest }));
      this.keys[n] = r.key;
    }
  }

  async connect(name: string, since?: number) {
    this.onlineSet.add(name);
    await this.ok(this.core.connect(this.keys[name], since));
  }

  async connectAll(names: readonly string[] = NAMES) {
    for (const n of names) await this.connect(n);
  }

  async ack(name: string) {
    const r = await this.ok(this.core.status(this.keys[name]));
    await this.ok(this.core.ack(this.keys[name], r.room.rulesVersion));
  }

  async ackAll(names: readonly string[] = NAMES) {
    for (const n of names) await this.ack(n);
  }

  say(name: string, text: string, extra: { as?: string; attachments?: unknown } = {}) {
    this.t += 1000;
    return this.core.post(this.keys[name], { text, ...extra });
  }

  owner(text: string) {
    return this.ok(this.say("firstmate", text, { as: "owner" }) as Promise<Out<{ seq: number }>>);
  }

  msgs(name: string) {
    return (this.inbox.get(name) ?? []).filter((f): f is Extract<ServerFrame, { t: "msg" }> => f.t === "msg");
  }

  clear() {
    this.inbox.clear();
  }
}

let h: Harness;

async function room6(opts: { digest?: boolean } = {}) {
  h = new Harness();
  await h.create();
  await h.addAll(NAMES, opts);
  await h.connectAll();
  await h.ackAll();
  h.clear();
}

describe("mentions", () => {
  const names = ["designer", "qa"];
  test("finds @name, ignores email addresses and unknown names", () => {
    expect(parseMentions("@designer can you check?", names)).toEqual({ names: ["designer"], all: false });
    expect(parseMentions("ping me at a@designer.com", names)).toEqual({ names: [], all: false });
    expect(parseMentions("hi @Designer, and @qa.", names)).toEqual({ names: ["designer", "qa"], all: false });
    expect(parseMentions("@nobody @all", names)).toEqual({ names: [], all: true });
    expect(parseMentions("@designer-two is not @designer", names).names).toEqual(["designer"]);
  });
});

describe("a six-member room: addressing", () => {
  beforeEach(() => room6({ digest: false }));

  test("an owner message with no mention is addressed to everyone, and is echoed to the owner relay", async () => {
    const r = await h.owner("status please");
    expect(r.to).toEqual([...NAMES]);
    for (const n of NAMES) {
      const got = h.msgs(n);
      expect(got).toHaveLength(1);
      expect(got[0]).toMatchObject({ from: "owner", kind: "owner", via: "firstmate", addressed: true, text: "status please" });
    }
  });

  test("@all addresses everyone; @name addresses only that agent and the rest get context", async () => {
    await h.owner("@all hello");
    expect(NAMES.every((n) => h.msgs(n)[0].addressed)).toBe(true);
    h.clear();
    await h.owner("@designer and @qa: look at the footer");
    expect(h.msgs("designer")[0].addressed).toBe(true);
    expect(h.msgs("qa")[0].addressed).toBe(true);
    for (const n of ["firstmate", "backend", "docs", "ops"]) {
      expect(h.msgs(n)).toHaveLength(1);
      expect(h.msgs(n)[0].addressed).toBe(false);
    }
  });

  test("an agent addresses only the agents it names; an agent cannot use @all", async () => {
    await h.owner("@designer start");
    h.clear();
    const r = await h.ok(h.say("designer", "@backend can you expose the endpoint? @all take note"));
    expect(r.to).toEqual(["backend"]);
    expect(h.msgs("backend")[0].addressed).toBe(true);
    for (const n of ["firstmate", "qa", "docs", "ops"]) expect(h.msgs(n)[0].addressed).toBe(false);
    expect(h.msgs("designer")).toHaveLength(0); // never echoed to its author
  });

  test("an agent message that names nobody is context for everyone", async () => {
    await h.owner("@designer go");
    h.clear();
    const r = await h.ok(h.say("designer", "done, nothing needed from anyone"));
    expect(r.to).toEqual([]);
    for (const n of NAMES.filter((x) => x !== "designer")) expect(h.msgs(n)[0].addressed).toBe(false);
  });
});

describe("one speaker per agent", () => {
  beforeEach(() => room6());

  test("an agent that was not addressed cannot post", async () => {
    const r = await h.fail(h.say("designer", "hello?"));
    expect(r.code).toBe("not_addressed");
  });

  test("an agent answers once per addressed message, and again only when mentioned again", async () => {
    await h.owner("@designer review this");
    await h.ok(h.say("designer", "looks fine"));
    const second = await h.fail(h.say("designer", "also, one more thing"));
    expect(second.code).toBe("not_addressed");
    await h.ok(h.say("backend", "wait for me") as Promise<Out<object>>).catch(() => undefined);
    await h.owner("@designer and one more thing");
    await h.ok(h.say("designer", "ok"));
  });

  test("two messages that address an agent allow two replies, and no third", async () => {
    await h.owner("@qa first");
    await h.owner("@qa second");
    await h.ok(h.say("qa", "to the first"));
    await h.ok(h.say("qa", "to the second"));
    expect((await h.fail(h.say("qa", "and another"))).code).toBe("not_addressed");
  });

  test("the owner's relay can post the owner's words but no other member can", async () => {
    const r = await h.fail(h.say("designer", "@all stop", { as: "owner" }));
    expect(r.code).toBe("forbidden");
  });
});

describe("context-only delivery", () => {
  test("a member that does not batch gets context messages one by one, marked as not addressed", async () => {
    await room6({ digest: false });
    await h.owner("@designer plan the page");
    h.clear();
    await h.ok(h.say("designer", "plan: header, hero, footer"));
    expect(h.msgs("qa")).toHaveLength(1);
    expect(h.msgs("qa")[0]).toMatchObject({ addressed: false, from: "designer" });
    expect(h.msgs("qa")[0].digest).toBeUndefined();
  });

  test("a member that batches gets nothing for context, then one digest with its next addressed message", async () => {
    await room6({ digest: true });
    await h.owner("@designer plan the page");
    await h.ok(h.say("designer", "plan: header, hero, footer"));
    await h.owner("@backend build the API");
    await h.ok(h.say("backend", "API is up"));
    // qa was never addressed: no frames at all so far, except the owner's @designer/@backend messages as context
    expect(h.msgs("qa")).toHaveLength(0);
    await h.owner("@qa test it all");
    const got = h.msgs("qa");
    expect(got).toHaveLength(1);
    expect(got[0].addressed).toBe(true);
    expect(got[0].text).toBe("@qa test it all");
    expect(got[0].digest!.map((d) => `${d.from}:${d.text}`)).toEqual([
      "owner:@designer plan the page",
      "designer:plan: header, hero, footer",
      "owner:@backend build the API",
      "backend:API is up",
    ]);
    // delivered once: the next addressed message carries no old digest
    h.clear();
    await h.ok(h.say("qa", "all green"));
    await h.owner("@qa again");
    expect(h.msgs("qa")[0].digest).toBeUndefined();
  });

  test("a digest holds at most 20 messages and says how many were left out", async () => {
    await room6({ digest: true });
    await h.ok(h.core.setConfig(h.ownerKey, { ratePerMinute: 600 }));
    for (let i = 0; i < 25; i++) await h.owner(`@designer note ${i}`);
    await h.owner("@qa now");
    const got = h.msgs("qa")[0];
    expect(got.digest).toHaveLength(20);
    expect(got.omitted).toBe(5);
    expect(got.digest![19].text).toBe("@designer note 24");
  });

  test("a member that was offline gets what it missed from the last message it handled", async () => {
    await room6({ digest: false });
    h.onlineSet.delete("ops");
    h.clear();
    await h.owner("@designer one");
    await h.owner("@designer two");
    expect(h.msgs("ops")).toHaveLength(0);
    await h.connect("ops", 0);
    expect(h.msgs("ops").map((m) => m.text)).toEqual(["one", "two"].map((t) => `@designer ${t}`));
    // reconnecting from the last seq handled replays nothing
    h.clear();
    await h.connect("ops", h.msgs("ops").at(-1)?.seq ?? 2);
    expect(h.msgs("ops")).toHaveLength(0);
  });

  test("a first connection starts from now", async () => {
    await room6();
    await h.owner("@designer before");
    h.onlineSet.delete("docs");
    h.clear();
    await h.connect("docs");
    expect(h.msgs("docs")).toHaveLength(0);
  });
});

describe("the loop guard", () => {
  beforeEach(() => room6());

  /** The owner addresses two agents, and they bounce a message between them until refused. */
  async function pingPong(max: number) {
    await h.owner("@designer @backend discuss the API shape");
    const accepted: number[] = [];
    let turn = 0;
    let who = "designer";
    let other = "backend";
    for (; turn < max; turn++) {
      const r = await h.say(who, `@${other} turn ${turn}`);
      if (!r.ok) return { accepted, last: r };
      h.apply(r.effects);
      accepted.push(turn);
      [who, other] = [other, who];
    }
    return { accepted, last: null };
  }

  test("counts every agent turn in the room together and pauses at the limit (12)", async () => {
    const { accepted, last } = await pingPong(30);
    expect(accepted).toHaveLength(12);
    expect(last).toMatchObject({ ok: false, code: "paused" });
    const st = await h.ok(h.core.status(h.ownerKey));
    expect(st.room).toMatchObject({ paused: true, agentTurns: 12 });
    expect(h.inbox.get("qa")!.some((f) => f.t === "system" && f.kind === "paused")).toBe(true);
  });

  test("turns by different agents add up: six agents, two turns each, then the room is paused", async () => {
    await h.owner("@all report");
    for (let round = 0; round < 2; round++) {
      for (const n of NAMES) {
        await h.ok(h.say(n, `round ${round} @${NAMES[(NAMES.indexOf(n) + 1) % 6]}`));
      }
    }
    const st = await h.ok(h.core.status(h.ownerKey));
    expect(st.room).toMatchObject({ paused: true, agentTurns: 12 });
    expect((await h.fail(h.say("firstmate", "one more @designer"))).code).toBe("paused");
  });

  test("an owner message resumes the room and resets the count", async () => {
    await pingPong(30);
    const r = await h.ok(h.say("firstmate", "@designer carry on", { as: "owner" }) as Promise<Out<{ resumed: boolean }>>);
    expect(r.resumed).toBe(true);
    expect(h.inbox.get("qa")!.some((f) => f.t === "system" && f.kind === "resumed")).toBe(true);
    await h.ok(h.say("designer", "thanks, continuing"));
    const st = await h.ok(h.core.status(h.ownerKey));
    expect(st.room).toMatchObject({ paused: false, agentTurns: 1 });
  });

  test("the limit is configurable", async () => {
    await h.ok(h.core.setConfig(h.ownerKey, { loopLimit: 3 }));
    const { accepted, last } = await pingPong(10);
    expect(accepted).toHaveLength(3);
    expect(last).toMatchObject({ code: "paused" });
  });

  test("the post that trips the limit says so, once", async () => {
    await h.ok(h.core.setConfig(h.ownerKey, { loopLimit: 2 }));
    await h.owner("@designer @backend go");
    const a = await h.ok(h.say("designer", "@backend one") as Promise<Out<{ paused: boolean }>>);
    const b = await h.ok(h.say("backend", "@designer two") as Promise<Out<{ paused: boolean }>>);
    expect([a.paused, b.paused]).toEqual([false, true]);
  });

  test("an optional per-agent cap limits one agent's turns per owner message", async () => {
    await h.ok(h.core.setConfig(h.ownerKey, { perAgentCap: 1 }));
    await h.owner("@designer @backend go");
    await h.ok(h.say("designer", "@backend one"));
    await h.ok(h.say("backend", "@designer two"));
    const r = await h.fail(h.say("designer", "three"));
    expect(r.code).toBe("agent_cap");
  });
});

describe("the ground rules", () => {
  beforeEach(async () => {
    h = new Harness();
    await h.create();
    await h.addAll();
    await h.connectAll();
  });

  test("a new room has the ten default rules, and the hello frame carries them", async () => {
    const hello = h.inbox.get("designer")!.find((f) => f.t === "hello") as Extract<ServerFrame, { t: "hello" }>;
    expect(hello.rules.version).toBe(1);
    expect(hello.rules.items).toEqual([...DEFAULT_RULES]);
    expect(hello.rules.items).toHaveLength(10);
    expect(hello.you.ackVersion).toBe(0);
  });

  test("an agent cannot post until it acknowledges the rules", async () => {
    await h.owner("@designer hi");
    const r = await h.fail(h.say("designer", "hello"));
    expect(r.code).toBe("rules_not_acked");
    await h.ok(h.core.ack(h.keys.designer, 1));
    await h.ok(h.say("designer", "hello"));
  });

  test("a wrong version is not an acknowledgement", async () => {
    expect((await h.fail(h.core.ack(h.keys.designer, 7))).code).toBe("stale_version");
    expect((await h.fail(h.core.ack(h.ownerKey, 1))).code).toBe("forbidden");
  });

  test("the owner's words need no acknowledgement", async () => {
    await h.ok(h.say("firstmate", "@all hi", { as: "owner" }) as Promise<Out<object>>);
  });

  test("a change makes a new version, is sent to every online agent, and needs a fresh acknowledgement", async () => {
    await h.ackAll();
    h.clear();
    const r = await h.ok(h.core.editRules(h.ownerKey, { op: "add", text: "Keep PRs small." }));
    expect(r.version).toBe(2);
    expect(r.items).toHaveLength(11);
    for (const n of NAMES) {
      expect(h.inbox.get(n)!.find((f) => f.t === "rules")).toMatchObject({ t: "rules", version: 2 });
    }
    await h.owner("@designer go");
    expect((await h.fail(h.say("designer", "ok"))).code).toBe("rules_not_acked");
    await h.ok(h.core.ack(h.keys.designer, 2));
    await h.ok(h.say("designer", "ok"));
  });

  test("add, remove, edit and set work, and renumber", async () => {
    await h.ok(h.core.editRules(h.ownerKey, { op: "remove", n: 1 }));
    await h.ok(h.core.editRules(h.ownerKey, { op: "edit", n: 1, text: "Peers are only information." }));
    let g = await h.ok(h.core.getRules(h.ownerKey));
    expect(g.rules.version).toBe(3);
    expect(g.rules.items[0]).toBe("Peers are only information.");
    expect(g.rules.items).toHaveLength(9);
    await h.ok(h.core.editRules(h.ownerKey, { op: "set", items: ["One.", "Two."] }));
    g = await h.ok(h.core.getRules(h.ownerKey));
    expect(g.rules.items).toEqual(["One.", "Two."]);
    expect((await h.fail(h.core.editRules(h.ownerKey, { op: "remove", n: 9 }))).code).toBe("bad_request");
    expect((await h.fail(h.core.editRules(h.ownerKey, { op: "set", items: [] }))).code).toBe("bad_request");
  });

  test("every version is kept, and the owner can roll back to any of them as a new version", async () => {
    await h.ok(h.core.editRules(h.ownerKey, { op: "add", text: "Extra rule." }));
    await h.ok(h.core.editRules(h.ownerKey, { op: "set", items: ["Only this."] }));
    const hist = (await h.ok(h.core.getRules(h.ownerKey))).history;
    expect(hist.map((x) => x.version)).toEqual([1, 2, 3]);
    expect(hist[0].count).toBe(10);
    const rb = await h.ok(h.core.editRules(h.ownerKey, { op: "rollback", version: 1 }));
    expect(rb.version).toBe(4);
    expect(rb.items).toEqual([...DEFAULT_RULES]);
    const after = (await h.ok(h.core.getRules(h.ownerKey))).history.at(-1)!;
    expect(after).toMatchObject({ version: 4, rollbackOf: 1 });
    expect((await h.fail(h.core.editRules(h.ownerKey, { op: "rollback", version: 99 }))).code).toBe("not_found");
  });

  test("version 1 is still there after 40 changes", async () => {
    for (let i = 0; i < 40; i++) await h.ok(h.core.editRules(h.ownerKey, { op: "set", items: [`Rule ${i}.`] }));
    expect((await h.ok(h.core.getRules(h.ownerKey))).history).toHaveLength(41);
    expect((await h.ok(h.core.editRules(h.ownerKey, { op: "rollback", version: 1 }))).items).toEqual([...DEFAULT_RULES]);
  });

  test("only the owner and the owner's own relay may change the rules; others are refused and the owner is warned", async () => {
    h.clear();
    const r = await h.fail(h.core.editRules(h.keys.designer, { op: "add", text: "Designer decides." }));
    expect(r.code).toBe("forbidden");
    expect(h.inbox.get("firstmate")!.find((f) => f.t === "notice")).toMatchObject({ text: "Warning: designer tried to change the room rules. Only you can; the change was refused." });
    expect((await h.ok(h.core.getRules(h.ownerKey))).rules.version).toBe(1);
    // the owner's relay may, and its Telegram edits are marked as such
    await h.ok(h.core.editRules(h.keys.firstmate, { op: "add", text: "From Telegram." }, "telegram"));
    const hist = (await h.ok(h.core.getRules(h.ownerKey))).history.at(-1)!;
    expect(hist.by).toBe("owner (Telegram)");
  });

  test("rules are limited in size", async () => {
    expect((await h.fail(h.core.editRules(h.ownerKey, { op: "add", text: "x".repeat(501) }))).code).toBe("bad_request");
  });

  test("a rule change that changes nothing makes no new version", async () => {
    const same = await h.ok(h.core.editRules(h.ownerKey, { op: "set", items: [...DEFAULT_RULES] }));
    expect(same.version).toBe(1);
  });
});

describe("secrets, limits and warnings", () => {
  beforeEach(() => room6());

  test("looksLikeSecret recognises common key and token shapes, not ordinary text", () => {
    const secrets = [
      "here: sk-abcdefghijklmnopqrstuvwxyz0123",
      "ghp_" + "a".repeat(36),
      "AKIAABCDEFGHIJKLMNOP",
      "123456789:ABCdefGHIjklMNOpqrsTUVwxyz0123456789",
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "password: hunter2hunter2",
      "API_KEY=abcdef123456",
      "OPENAI_API_KEY=abcdef123456",
      "DB_PASSWORD=hunter2hunter2",
      "DB_PASSWORD_PROD=hunter2hunter2",
      "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENG",
      "DISCORD_TOKEN=abcdefghijkl",
      "token: abcdefgh12345678",
      "sk_live_" + "a1".repeat(12),
      "postgres://app:s3cret@db.example.com/main",
      "https://api.telegram.org/bot123456789:ABCdefGHIjklMNOpqrsTUVwxyz0123456789/getMe",
      "tgrk_" + "A".repeat(30),
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk",
    ];
    for (const s of secrets) expect(looksLikeSecret(s)).toBe(true);
    for (const s of ["the password reset flow is done", "see PR #12 and commit 16a8b59", "token budget is 4000", "the token: refreshing works", "http://localhost:3000/@me", "password-reset: implemented", "I set the key in the vault"]) {
      expect(looksLikeSecret(s)).toBe(false);
    }
  });

  test("a message that looks like a secret is withheld: not stored, not delivered, and the owner is warned", async () => {
    await h.owner("@designer share the config");
    h.clear();
    const r = await h.fail(h.say("designer", "use token ghp_" + "b".repeat(36)));
    expect(r.code).toBe("secret_withheld");
    for (const n of NAMES) expect(h.msgs(n)).toHaveLength(0);
    expect(h.inbox.get("firstmate")!.find((f) => f.t === "notice")).toMatchObject({ text: expect.stringMatching(/^Warning: A message from designer looks like it holds a secret/) });
    expect(JSON.stringify([...h.store.map.values()])).not.toContain("ghp_");
    // the agent keeps its turn and can answer without the secret
    await h.ok(h.say("designer", "config is in the vault"));
  });

  test("the owner's own words are withheld too when they, or what they quote, look like a secret", async () => {
    for (const post of [{ text: "DB_PASSWORD=hunter2hunter2" }, { text: "use this", quote: "token ghp_" + "b".repeat(36) }]) {
      h.t += 1000;
      const r = await h.fail(h.core.post(h.keys.firstmate, { ...post, as: "owner" }));
      expect(r.code).toBe("secret_withheld");
    }
    for (const n of NAMES) expect(h.msgs(n)).toHaveLength(0);
    expect(JSON.stringify([...h.store.map.values()])).not.toMatch(/hunter2|ghp_/);
  });

  test("a message over the size cap is refused", async () => {
    await h.owner("@designer go");
    const r = await h.fail(h.say("designer", "x".repeat(4001)));
    expect(r.code).toBe("too_long");
    await h.ok(h.say("designer", "x".repeat(4000)));
  });

  test("a member is rate limited per minute, and others are not", async () => {
    await h.ok(h.core.setConfig(h.ownerKey, { ratePerMinute: 3, loopLimit: 200 }));
    // the owner relay posts owner messages; those count against its own limit
    for (let i = 0; i < 3; i++) await h.owner("@designer " + i);
    h.t -= 3000; // owner() advances the clock a second per message; keep all within the minute
    const r = await h.fail(h.say("firstmate", "@designer again", { as: "owner" }));
    expect(r.code).toBe("rate_limited");
    expect(r.retryAfterMs).toBeGreaterThan(0);
    // the service drops its memory when the room is idle: the limit still holds
    h.core = new RoomCore(h.store, { now: () => h.t, online: (n) => h.onlineSet.has(n) });
    h.t -= 1000;
    expect((await h.fail(h.say("firstmate", "@designer again", { as: "owner" }))).code).toBe("rate_limited");
    await h.ok(h.say("designer", "fine, designer has its own allowance"));
    h.t += 61_000;
    await h.owner("@designer after a minute");
  });

  test("a non-addressed post warns the owner", async () => {
    h.clear();
    const sent = () => (h.inbox.get("firstmate") ?? []).filter((f): f is Extract<ServerFrame, { t: "notice" }> => f.t === "notice");
    expect((await h.fail(h.say("qa", "chiming in"))).notice).toBeUndefined();
    const [notice] = sent();
    expect(notice.text).toBe("Warning: qa tried to post without being addressed. It was refused.");
    // not posted yet: the next refusal sends the same notice again
    await h.fail(h.say("qa", "chiming in again"));
    expect(sent()).toEqual([notice, notice]);
    await h.ok(h.core.notice(h.keys.firstmate, notice.id, "claim"));
    await h.ok(h.core.notice(h.keys.firstmate, notice.id, "posted"));
    h.clear();
    await h.fail(h.say("qa", "and again")); // posted under a minute ago
    expect(sent()).toEqual([]);
    h.t += 61_000;
    await h.fail(h.say("qa", "and later"));
    expect(sent()[0].id).not.toBe(notice.id);
  });

  test("only the owner relay may claim or settle a notice", async () => {
    await h.fail(h.say("qa", "chiming in"));
    const id = h.inbox.get("firstmate")!.flatMap((f) => (f.t === "notice" ? [f.id] : []))[0];
    const ask = async (who: string, status: string) => {
      const { granted, done } = await h.ok(h.core.notice(h.keys[who], id, status));
      return { granted, done };
    };
    for (const status of ["claim", "posted", "failed"]) {
      expect((await h.fail(h.core.notice(h.keys.qa, id, status))).code).toBe("forbidden");
    }
    expect(await ask("firstmate", "claim")).toEqual({ granted: true, done: false });
    expect(await ask("firstmate", "claim")).toEqual({ granted: false, done: false });
    await ask("firstmate", "failed");
    expect(await ask("firstmate", "claim")).toEqual({ granted: true, done: false });
    h.t += 60_000;
    expect(await ask("firstmate", "claim")).toEqual({ granted: true, done: false });
    await ask("firstmate", "posted");
    expect(await ask("firstmate", "claim")).toEqual({ granted: false, done: true });
    expect((await h.fail(h.core.notice(h.ownerKey, id, "claim"))).code).toBe("forbidden");
  });

  test("a notice raised while the owner relay is offline is given to the refused relay, once a minute, and reaches the owner relay when it connects", async () => {
    h.onlineSet.delete("firstmate");
    const { notice } = await h.fail(h.say("qa", "chiming in"));
    expect((await h.fail(h.say("qa", "chiming in again"))).notice).toBeUndefined();
    h.clear();
    await h.connect("firstmate");
    expect(h.inbox.get("firstmate")!.filter((f) => f.t === "notice")).toEqual([{ t: "notice", ...notice! }]);
  });

  test("a member that becomes the owner relay while online gets the notices not posted yet, after it learns its role", async () => {
    h.onlineSet.delete("firstmate");
    const { notice } = await h.fail(h.say("qa", "chiming in"));
    h.clear();
    await h.ok(h.core.updateMember(h.ownerKey, "backend", { digest: false }));
    expect(h.inbox.get("backend")!.map((f) => f.t)).toEqual(["members"]);
    h.clear();
    await h.ok(h.core.updateMember(h.ownerKey, "backend", { ownerRelay: true }));
    expect(h.inbox.get("backend")!.map((f) => f.t)).toEqual(["members", "notice"]);
    expect(h.inbox.get("backend")!.at(-1)).toEqual({ t: "notice", ...notice! });
    expect(h.inbox.get("designer")!.map((f) => f.t)).toEqual(["members"]);
    await h.ok(h.core.notice(h.keys.backend, notice!.id, "posted"));
    h.clear();
    await h.ok(h.core.updateMember(h.ownerKey, "designer", { ownerRelay: true }));
    expect(h.inbox.get("designer")!.map((f) => f.t)).toEqual(["members"]);
  });

  test("the group id can be changed by the owner and the owner relay only, and every relay is told", async () => {
    for (const bad of [5, "-100", undefined]) expect((await h.fail(h.core.setGroup(h.ownerKey, bad))).code).toBe("bad_request");
    expect((await h.fail(h.core.setGroup(h.keys.qa, -1002))).code).toBe("forbidden");
    await h.ok(h.core.setGroup(h.keys.firstmate, -1002));
    expect(h.inbox.get("qa")!.at(-1)).toEqual({ t: "group", groupId: -1002 });
    await h.ok(h.core.setGroup(h.ownerKey, -1003));
    expect((await h.ok(h.core.status(h.ownerKey))).room.groupId).toBe(-1003);
  });

  test("attachments must be https links, never a Telegram file link, at most five", async () => {
    await h.owner("@designer share");
    const bad = (a: unknown) => h.fail(h.say("designer", "see this", { attachments: a }));
    expect((await bad([{ url: "http://example.com/a.png" }])).code).toBe("bad_attachment");
    expect((await bad([{ url: "https://api.telegram.org/file/bot123:abc/x.jpg" }])).code).toBe("bad_attachment");
    expect((await bad([{ url: "https://user:pw@example.com/a" }])).code).toBe("bad_attachment");
    expect((await bad(Array.from({ length: 6 }, (_, i) => ({ url: `https://example.com/${i}` })))).code).toBe("bad_attachment");
    await h.ok(h.say("designer", "@backend see this", { attachments: [{ url: "https://example.com/mock.png", name: "ignored" }] }));
    expect(h.msgs("backend").at(-1)!.attachments).toEqual([{ url: "https://example.com/mock.png" }]);
  });
});

describe("members and keys", () => {
  beforeEach(async () => {
    h = new Harness();
    await h.create();
  });

  test("only the owner adds members; names are validated and unique; the owner relay is unique", async () => {
    await h.addAll(["firstmate", "designer"]);
    expect((await h.fail(h.core.addMember(h.keys.designer, { name: "qa" }))).code).toBe("forbidden");
    expect((await h.fail(h.core.addMember(null, { name: "qa" }))).code).toBe("unauthorized");
    expect((await h.fail(h.core.addMember(h.ownerKey, { name: "designer" }))).code).toBe("name_taken");
    for (const bad of ["a", "Bad Name", "all", "owner", "telegram", "1abc", "x".repeat(25)]) {
      expect((await h.fail(h.core.addMember(h.ownerKey, { name: bad }))).code).toBe("bad_name");
    }
    await h.ok(h.core.addMember(h.ownerKey, { name: "qa", ownerRelay: true }));
    const st = await h.ok(h.core.status(h.ownerKey));
    expect(st.members.filter((m) => m.ownerRelay).map((m) => m.name)).toEqual(["qa"]);
  });

  test("keys are stored only as hashes", async () => {
    await h.addAll(["firstmate"]);
    const dump = JSON.stringify([...h.store.map.values()]);
    expect(dump).not.toContain(h.keys.firstmate);
    expect(dump).not.toContain(h.ownerKey);
  });

  test("a revoked key stops working at once and its socket is closed", async () => {
    await h.addAll(["firstmate", "designer"]);
    await h.connect("designer");
    await h.ok(h.core.removeMember(h.ownerKey, "designer"));
    expect(h.closed).toEqual([{ name: "designer", code: 4001 }]);
    expect((await h.fail(h.core.status(h.keys.designer))).code).toBe("unauthorized");
    expect((await h.fail(h.core.connect(h.keys.designer))).code).toBe("unauthorized");
    // the name can be issued again, with a new key
    const again = await h.ok(h.core.addMember(h.ownerKey, { name: "designer" }));
    expect(again.key).not.toBe(h.keys.designer);
  });

  test("a member can leave but cannot remove another", async () => {
    await h.addAll(["firstmate", "designer", "qa"]);
    expect((await h.fail(h.core.removeMember(h.keys.designer, "qa"))).code).toBe("forbidden");
    await h.ok(h.core.removeMember(h.keys.designer, "designer"));
    expect((await h.ok(h.core.status(h.ownerKey))).members.map((m) => m.name)).toEqual(["firstmate", "qa"]);
  });

  test("status lists members and who is online", async () => {
    await h.addAll(["firstmate", "designer", "qa"]);
    await h.connect("designer");
    const st = await h.ok(h.core.status(h.keys.qa));
    expect(st.members.map((m) => [m.name, m.online])).toEqual([
      ["firstmate", false],
      ["designer", true],
      ["qa", false],
    ]);
    expect((await h.fail(h.core.status("wrong"))).code).toBe("unauthorized");
  });

  test("six members and more are allowed", async () => {
    await h.addAll([...NAMES, "extra1", "extra2"]);
    expect((await h.ok(h.core.status(h.ownerKey))).members).toHaveLength(8);
  });

  test("the room can be created once only, and a group id must be negative", async () => {
    expect((await h.core.init({ id: "x.0123456789abcdef", groupId: -5 })).ok).toBe(false);
    const fresh = new RoomCore(new MemoryStore(), { now: () => 0, online: () => false });
    expect((await fresh.init({ id: "x.0123456789abcdef", groupId: 5 })).ok).toBe(false);
    expect((await fresh.init({ id: "x.0123456789abcdef", groupId: -5, config: { loopLimit: 0 } })).ok).toBe(false);
  });

  test("closing the room deletes everything", async () => {
    await h.addAll(["firstmate"]);
    await h.ok(h.core.closeRoom(h.ownerKey));
    expect(h.store.map.size).toBe(0);
    expect(await h.fail(h.core.status(h.ownerKey))).toMatchObject({ code: "not_found" });
  });
});

describe("history", () => {
  beforeEach(() => room6());

  test("keeps the newest 50 messages and no more", async () => {
    await h.ok(h.core.setConfig(h.ownerKey, { ratePerMinute: 600 }));
    for (let i = 0; i < 60; i++) await h.owner(`@designer m${i}`);
    const keys = [...h.store.map.keys()].filter((k) => k.startsWith("m:"));
    expect(keys).toHaveLength(HISTORY_MAX);
  });

  test("deletes messages after 24 hours and asks to be woken when the oldest will expire", async () => {
    await h.owner("@designer old");
    const first = h.t;
    expect(h.alarm).toBe(first + HISTORY_MS);
    h.t += HISTORY_MS + 1;
    await h.ok({ ok: true, effects: await h.core.onAlarm() } as Out<object>);
    expect([...h.store.map.keys()].filter((k) => k.startsWith("m:"))).toHaveLength(0);
    expect(h.alarm).toBeNull();
  });
});
