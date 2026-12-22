import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAllowlist } from "../src/allowlist.ts";
import {
  allowedCount,
  codesMatch,
  newPairingCode,
  Pairing,
  PAIRING_MAX_ATTEMPTS,
  PAIRING_TTL_MS,
  writePairedUser,
} from "../src/pairing.ts";
import { runPairing } from "../src/setup.ts";
import { StateStore } from "../src/state.ts";
import type { TgMessage, TgUpdate } from "../src/telegram.ts";
import { FakeApi, textUpdate } from "./fakes.ts";

const CODE = "482913";
const T0 = 1_800_000_000_000;
const USER = 4242;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tg-pairing-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function privateText(from: number, text: string, dateMs = T0 + 1000): TgMessage {
  return { message_id: 1, from: { id: from }, chat: { id: from, type: "private" }, date: Math.floor(dateMs / 1000), text };
}

describe("pairing code", () => {
  test("is at least 6 random digits", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const c = newPairingCode();
      expect(c).toMatch(/^\d{6,}$/);
      seen.add(c);
    }
    expect(seen.size).toBeGreaterThan(40);
  });

  test("compares equal only for the same code, whatever the length", () => {
    expect(codesMatch("482913", "482913")).toBe(true);
    expect(codesMatch("482914", "482913")).toBe(false);
    expect(codesMatch("48291", "482913")).toBe(false);
    expect(codesMatch("", "482913")).toBe(false);
  });

  test("a code shorter than 6 digits is refused", () => {
    expect(() => new Pairing({ code: "12345", startedAt: T0 })).toThrow();
  });
});

describe("Pairing rules", () => {
  test("the right code from a private chat pairs that user", () => {
    const p = new Pairing({ code: CODE, startedAt: T0 });
    expect(p.consider(privateText(USER, ` ${CODE} `), T0 + 5000)).toEqual({ kind: "paired", userId: USER, chatId: USER });
  });

  test("single use: after a pairing, even the right code is refused", () => {
    const p = new Pairing({ code: CODE, startedAt: T0 });
    expect(p.consider(privateText(USER, CODE), T0 + 5000).kind).toBe("paired");
    expect(p.consider(privateText(999, CODE), T0 + 6000)).toEqual({ kind: "closed", reason: "paired" });
  });

  test("expiry: the right code after about 10 minutes is refused", () => {
    const p = new Pairing({ code: CODE, startedAt: T0 });
    expect(PAIRING_TTL_MS).toBe(10 * 60 * 1000);
    const late = T0 + PAIRING_TTL_MS;
    expect(p.consider(privateText(USER, CODE, late), late)).toEqual({ kind: "closed", reason: "expired" });
    expect(p.end(late)).toBe("expired");
  });

  test("wrong attempts are counted, and the limit ends pairing", () => {
    const p = new Pairing({ code: CODE, startedAt: T0 });
    for (let left = PAIRING_MAX_ATTEMPTS - 1; left >= 0; left--) {
      expect(p.consider(privateText(USER, "000000"), T0 + 2000)).toEqual({ kind: "wrong", chatId: USER, attemptsLeft: left });
    }
    expect(p.consider(privateText(USER, CODE), T0 + 3000)).toEqual({ kind: "closed", reason: "locked" });
  });

  test("a group chat is never accepted, even with the right code, and is not counted", () => {
    const p = new Pairing({ code: CODE, startedAt: T0 });
    const group: TgMessage = { message_id: 2, from: { id: USER }, chat: { id: -100123, type: "group" }, date: T0 / 1000 + 1, text: CODE };
    const supergroup: TgMessage = { ...group, chat: { id: -100124, type: "supergroup" } };
    expect(p.consider(group, T0 + 1000).kind).toBe("ignored");
    expect(p.consider(supergroup, T0 + 1000).kind).toBe("ignored");
    expect(p.consider(privateText(USER, "000000"), T0 + 1000)).toMatchObject({ attemptsLeft: PAIRING_MAX_ATTEMPTS - 1 });
    // Still open: the right code from the private chat pairs.
    expect(p.consider(privateText(USER, CODE), T0 + 2000).kind).toBe("paired");
  });

  test("a private-typed chat that is not the sender's own, a bot, or a non-positive id is ignored", () => {
    const p = new Pairing({ code: CODE, startedAt: T0 });
    const mismatched: TgMessage = { message_id: 3, from: { id: USER }, chat: { id: USER + 1, type: "private" }, text: CODE };
    const bot: TgMessage = { message_id: 4, from: { id: USER, is_bot: true }, chat: { id: USER, type: "private" }, text: CODE };
    const negative: TgMessage = { message_id: 5, from: { id: -5 }, chat: { id: -5, type: "private" }, text: CODE };
    for (const m of [mismatched, bot, negative]) expect(p.consider(m, T0 + 1000).kind).toBe("ignored");
    expect(p.end(T0 + 1000)).toBeNull();
  });

  test("a message sent before pairing began is ignored, not counted", () => {
    const p = new Pairing({ code: CODE, startedAt: T0 });
    expect(p.consider(privateText(USER, "hello", T0 - 60_000), T0 + 1000)).toEqual({
      kind: "ignored",
      reason: "sent before pairing began",
    });
    expect(p.consider(privateText(USER, "000000"), T0 + 1000)).toMatchObject({ attemptsLeft: PAIRING_MAX_ATTEMPTS - 1 });
    expect(p.consider(privateText(USER, CODE), T0 + 2000).kind).toBe("paired");
  });

  test("a fast local clock neither hides the right code nor gives uncounted guesses", () => {
    const p = new Pairing({ code: CODE, startedAt: T0 });
    const skewed = T0 - 120_000;
    expect(p.consider(privateText(USER, "000000", skewed), T0 + 1000)).toMatchObject({
      kind: "wrong",
      attemptsLeft: PAIRING_MAX_ATTEMPTS - 1,
    });
    expect(p.consider(privateText(USER, CODE, skewed), T0 + 2000).kind).toBe("paired");
  });

  test("/start, with or without a payload, is not a wrong code", () => {
    const p = new Pairing({ code: CODE, startedAt: T0 });
    for (const text of ["/start", "/start hello"]) {
      expect(p.consider(privateText(USER, text), T0 + 1000)).toEqual({ kind: "ignored", reason: "start command" });
    }
    expect(p.consider(privateText(USER, "/started"), T0 + 1000)).toMatchObject({ attemptsLeft: PAIRING_MAX_ATTEMPTS - 1 });
  });
});

describe("allowlist writes", () => {
  test("counts the admitted users, and refuses a malformed file instead of reading it as empty", () => {
    const access = join(dir, "access.json");
    expect(allowedCount(access)).toBe(0);
    writeFileSync(access, JSON.stringify({ allowFrom: [] }));
    expect(allowedCount(access)).toBe(0);
    writeFileSync(access, JSON.stringify({ allowFrom: ["123"] }));
    expect(allowedCount(access)).toBe(1);
    writeFileSync(access, '{"allowFrom": ["123"],}');
    expect(() => allowedCount(access)).toThrow(/not valid JSON/);
    writeFileSync(access, '["123"]');
    expect(() => allowedCount(access)).toThrow(/not a JSON object/);
  });

  test("writes the id with mode 600 and keeps other keys", () => {
    const access = join(dir, "sub", "access.json");
    writePairedUser(access, USER);
    expect(readAllowlist(access)).toEqual(new Set([String(USER)]));
    expect(statSync(access).mode & 0o777).toBe(0o600);

    const other = join(dir, "access2.json");
    writeFileSync(other, JSON.stringify({ dmPolicy: "allowlist", allowFrom: [] }), { mode: 0o644 });
    writePairedUser(other, USER);
    expect(JSON.parse(readFileSync(other, "utf8"))).toEqual({ dmPolicy: "allowlist", allowFrom: [String(USER)] });
    expect(statSync(other).mode & 0o777).toBe(0o600);
  });

  test("refuses when someone is already allowlisted, and leaves the file untouched", () => {
    const access = join(dir, "access.json");
    const before = JSON.stringify({ allowFrom: ["123"] });
    writeFileSync(access, before);
    expect(() => writePairedUser(access, USER)).toThrow(/pairing is off/);
    expect(readFileSync(access, "utf8")).toBe(before);
  });

  test("refuses to replace a file that is not a JSON object", () => {
    const access = join(dir, "access.json");
    writeFileSync(access, "not json");
    expect(() => writePairedUser(access, USER)).toThrow(/not valid JSON/);
    expect(readFileSync(access, "utf8")).toBe("not json");
  });
});

describe("runPairing", () => {
  function deps(api: FakeApi, pairing: Pairing, now: () => number) {
    const out: string[] = [];
    return {
      out,
      d: {
        api,
        pairing,
        state: new StateStore(join(dir, "state")),
        accessFile: join(dir, "access.json"),
        now,
        sleep: async () => {},
        out: (line: string) => out.push(line),
      },
    };
  }

  function update(id: number, msg: TgMessage): TgUpdate {
    return { update_id: id, message: msg };
  }

  test("pairs on the right code, writes access.json and the offset, and never prints the code", async () => {
    const api = new FakeApi();
    api.updates = [update(10, privateText(777, "111111")), update(11, privateText(USER, CODE))];
    const { d, out } = deps(api, new Pairing({ code: CODE, startedAt: T0 }), () => T0 + 1000);
    expect(await runPairing(d)).toEqual({ kind: "paired", userId: USER });
    expect(readAllowlist(d.accessFile)).toEqual(new Set([String(USER)]));
    expect(d.state.readOffset()).toBe(12);
    expect(api.sent.map((s) => s.chatId)).toEqual([777, USER]);
    for (const line of [...out, ...api.sent.map((s) => s.text)]) expect(line).not.toContain(CODE);
  });

  test("ends locked after too many wrong codes, with no allowlist written", async () => {
    const api = new FakeApi();
    api.updates = Array.from({ length: PAIRING_MAX_ATTEMPTS + 1 }, (_, i) => update(20 + i, privateText(USER, `99999${i}`)));
    api.updates.push(update(40, privateText(USER, CODE)));
    const { d } = deps(api, new Pairing({ code: CODE, startedAt: T0 }), () => T0 + 1000);
    expect(await runPairing(d)).toEqual({ kind: "ended", reason: "locked" });
    expect(existsSync(d.accessFile)).toBe(false);
    expect(api.sent.at(-1)?.text).toContain("Pairing has ended");
  });

  test("ends expired when no code arrives in time", async () => {
    const api = new FakeApi();
    let t = T0;
    const { d } = deps(api, new Pairing({ code: CODE, startedAt: T0 }), () => (t += 60_000));
    expect(await runPairing(d)).toEqual({ kind: "ended", reason: "expired" });
    expect(existsSync(d.accessFile)).toBe(false);
  });

  test("an allowlist filled during pairing wins: the write is refused", async () => {
    const api = new FakeApi();
    api.updates = [update(1, privateText(USER, CODE))];
    const { d } = deps(api, new Pairing({ code: CODE, startedAt: T0 }), () => T0 + 1000);
    writeFileSync(d.accessFile, JSON.stringify({ allowFrom: ["123"] }));
    await expect(runPairing(d)).rejects.toThrow(/pairing is off/);
    expect(readAllowlist(d.accessFile)).toEqual(new Set(["123"]));
  });
});

// textUpdate is shared with the relay tests; a pairing attempt from it has no date and is accepted.
test("an update without a date still counts", () => {
  const p = new Pairing({ code: CODE, startedAt: T0 });
  expect(p.consider(textUpdate(1, USER, CODE).message, T0 + 1).kind).toBe("paired");
});
