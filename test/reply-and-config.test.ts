import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redact, readTokenFromEnvFile } from "../src/config.ts";
import { BotApi, TelegramError } from "../src/telegram.ts";
import { resolveReplyTarget, sendReply } from "../src/reply.ts";
import { StateStore } from "../src/state.ts";
import { bedrockConfig as voiceConfig, awsArgs, readSetting } from "../src/voice/bedrock.ts";
import { FakeApi } from "./fakes.ts";

const TOKEN = "123456:SECRET-TOKEN-VALUE";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tg-reply-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("reply target", () => {
  test("pending chat wins", () => {
    expect(resolveReplyTarget({ chatId: 5, since: 0, deadline: 1 }, new Set(["9"]))).toBe(5);
  });

  test("with nothing pending, the single allowlisted user", () => {
    expect(resolveReplyTarget(null, new Set(["9"]))).toBe(9);
  });

  test("ambiguous or empty allowlist with nothing pending: no target", () => {
    expect(resolveReplyTarget(null, new Set(["9", "10"]))).toBeNull();
    expect(resolveReplyTarget(null, new Set())).toBeNull();
  });
});

describe("sendReply", () => {
  test("splits long text, sends every part to the target, then clears pending", async () => {
    const api = new FakeApi();
    const state = new StateStore(dir);
    state.writePending({ chatId: 42, since: 0, deadline: Date.now() + 10_000 });
    const text = "a".repeat(5000);
    const n = await sendReply(text, { api, state, allowlist: () => new Set(["42"]) });
    expect(n).toBe(2);
    expect(api.sent.every((s) => s.chatId === 42)).toBe(true);
    expect(api.sent.map((s) => s.text).join("")).toBe(text);
    expect(state.readPending()).toBeNull();
  });

  test("empty text is refused", async () => {
    await expect(
      sendReply("   ", { api: new FakeApi(), state: new StateStore(dir), allowlist: () => new Set(["1"]) }),
    ).rejects.toThrow("empty");
  });
});

describe("token handling", () => {
  test("reads TELEGRAM_BOT_TOKEN from a KEY=VALUE file", () => {
    const path = join(dir, ".env");
    writeFileSync(path, `# comment\nOTHER=1\nTELEGRAM_BOT_TOKEN="${TOKEN}"\n`);
    expect(readTokenFromEnvFile(path)).toBe(TOKEN);
    expect(readTokenFromEnvFile(join(dir, "missing"))).toBe("");
  });

  test("redact removes the token from text", () => {
    expect(redact(`fetch https://x/bot${TOKEN}/getUpdates failed`, TOKEN)).not.toContain(TOKEN);
  });

  test("API errors never carry the token", async () => {
    const fetchFn = (async () => {
      throw new Error(`connect to https://api.telegram.org/bot${TOKEN}/sendMessage refused`);
    }) as unknown as typeof fetch;
    const api = new BotApi(TOKEN, "https://api.telegram.org", fetchFn);
    let message = "";
    try {
      await api.sendMessage(1, "hi");
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("refused");
    expect(message).not.toContain(TOKEN);
  });

  test("a 409 from getUpdates is surfaced with its code for the poller-conflict backoff", async () => {
    const fetchFn = (async () =>
      new Response(JSON.stringify({ ok: false, error_code: 409, description: "Conflict" }), {
        status: 409,
      })) as unknown as typeof fetch;
    const api = new BotApi(TOKEN, "https://api.telegram.org", fetchFn);
    try {
      await api.getUpdates(0, 1);
      throw new Error("expected failure");
    } catch (err) {
      expect(err).toBeInstanceOf(TelegramError);
      expect((err as TelegramError).code).toBe(409);
    }
  });

  test("a refusal because the group became a supergroup carries the new id", async () => {
    const fetchFn = (async () =>
      new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: group chat was upgraded to a supergroup chat", parameters: { migrate_to_chat_id: -1002 } }), {
        status: 400,
      })) as unknown as typeof fetch;
    const api = new BotApi(TOKEN, "https://api.telegram.org", fetchFn);
    expect(await api.sendMessage(-5, "hi").catch((err) => err)).toMatchObject({ code: 400, migrateTo: -1002 });
  });
});

describe("voice configuration mirrors fm-inbox.sh", () => {
  test("no config means voice notes are unavailable", () => {
    const r = voiceConfig(dir, {});
    expect(r.ok).toBe(false);
  });

  test("region and model from config/ files, profile optional", () => {
    const cfg = join(dir, "config");
    mkdirSync(cfg);
    writeFileSync(join(cfg, "inbox-region"), "eu-west-1  # region\n");
    writeFileSync(join(cfg, "inbox-stt-model"), "some.model-id\n");
    const r = voiceConfig(dir, {});
    expect(r).toEqual({ ok: true, config: { region: "eu-west-1", sttModel: "some.model-id", profile: "" } });
    expect(readSetting(cfg, "inbox-profile")).toBe("");
  });

  test("profile is used unless ambient credentials are present, as in aws_call", () => {
    const c = { region: "r", sttModel: "m", profile: "p" };
    expect(awsArgs(c, {}, ["x"])).toEqual(["aws", "--profile", "p", "--region", "r", "x"]);
    expect(awsArgs(c, { AWS_ACCESS_KEY_ID: "k" }, ["x"])).toEqual(["aws", "--region", "r", "x"]);
    expect(awsArgs({ ...c, profile: "" }, {}, ["x"])).toEqual(["aws", "--region", "r", "x"]);
  });
});
