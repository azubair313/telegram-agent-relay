import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { redact, readTokenFromEnvFile } from "../src/config.ts";
import { BotApi, TelegramError } from "../src/telegram.ts";
import { checkMedia, main as replyMain, parseMediaArgs, resolveReplyTarget, sendMediaReply, sendReply } from "../src/reply.ts";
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

describe("tg-reply files", () => {
  const deps = (api: FakeApi, ids = ["42"]) => ({ api, state: new StateStore(dir), allowlist: () => new Set(ids) });
  const file = (name: string, bytes: number | string = "data") => {
    const path = join(dir, name);
    writeFileSync(path, typeof bytes === "number" ? Buffer.alloc(bytes, 1) : bytes);
    return path;
  };

  test("each file option maps to its kind; --caption comes before or after", () => {
    expect(parseMediaArgs(["--photo", "a.png"])).toEqual({ kind: "photo", path: "a.png", caption: undefined });
    expect(parseMediaArgs(["--document", "a.zip", "--caption", "the build"])).toEqual({ kind: "document", path: "a.zip", caption: "the build" });
    expect(parseMediaArgs(["--caption", "hi", "--voice", "a.ogg"])).toEqual({ kind: "voice", path: "a.ogg", caption: "hi" });
    expect(parseMediaArgs(["--audio", "a.mp3", "--caption", "two words"])).toEqual({ kind: "audio", path: "a.mp3", caption: "two words" });
  });

  test("plain text is never read as a file request", () => {
    expect(parseMediaArgs([])).toBeNull();
    expect(parseMediaArgs(["the", "build", "passed"])).toBeNull();
    expect(parseMediaArgs(["use --photo x to send it"])).toBeNull();
    expect(parseMediaArgs(["--image is not an option"])).toBeNull();
    expect(parseMediaArgs(["--photo=x is not supported"])).toBeNull();
  });

  test("an unknown first option, or a file option after text, is refused", () => {
    expect(() => parseMediaArgs(["--unknown"])).toThrow("unknown option --unknown");
    expect(() => parseMediaArgs(["--image", "a.png"])).toThrow("unknown option --image");
    for (const flag of ["--photo", "--document", "--voice", "--audio", "--caption"]) {
      expect(() => parseMediaArgs(["here", "it is", flag, "x"])).toThrow(`${flag} cannot follow text`);
    }
  });

  test("the --option=VALUE form is refused, first or after text", () => {
    for (const flag of ["--photo", "--document", "--voice", "--audio", "--caption"]) {
      expect(() => parseMediaArgs([`${flag}=a.png`])).toThrow(`unknown option ${flag}=a.png`);
      expect(() => parseMediaArgs([`${flag}=`])).toThrow(`unknown option ${flag}=`);
      expect(() => parseMediaArgs(["here it is", `${flag}=my file.png`])).toThrow(`${flag}=my file.png cannot follow text`);
    }
    expect(() => parseMediaArgs(["--image=a.png"])).toThrow("unknown option --image=a.png");
  });

  test("malformed file requests are refused with the reason", () => {
    expect(() => parseMediaArgs(["--photo"])).toThrow("--photo needs a value");
    expect(() => parseMediaArgs(["--photo", ""])).toThrow("needs a file path");
    expect(() => parseMediaArgs(["--photo", "a.png", "--document", "b"])).toThrow("one file option only");
    expect(() => parseMediaArgs(["--caption", "x"])).toThrow("--caption needs a file");
    expect(() => parseMediaArgs(["--photo", "a.png", "some text"])).toThrow("--caption");
    expect(() => parseMediaArgs(["--photo", "a.png", "--bogus"])).toThrow("unknown option --bogus");
    expect(() => parseMediaArgs(["--photo", "a.png", "--caption=x"])).toThrow("unknown option --caption=x");
    expect(() => parseMediaArgs(["--photo", "a.png", "--caption", "a", "--caption", "b"])).toThrow("twice");
  });

  test.each(["photo", "document", "voice", "audio"] as const)("%s goes to the pending chat with its caption, then pending clears", async (kind) => {
    const api = new FakeApi();
    const d = deps(api, ["1", "2"]);
    d.state.writePending({ chatId: 77, since: 0, deadline: Date.now() + 10_000 });
    const path = file(kind === "voice" ? "note.OGG" : "thing.bin");
    await sendMediaReply({ kind, path, caption: "see this" }, d);
    expect(api.media).toEqual([{ chatId: 77, kind, file: { path, name: kind === "voice" ? "note.OGG" : "thing.bin" }, caption: "see this" }]);
    expect(api.sent).toEqual([]);
    expect(d.state.readPending()).toBeNull();
  });

  test("with nothing pending, the single allowlisted user gets it; several users: no target, nothing sent", async () => {
    const api = new FakeApi();
    const path = file("a.png");
    await sendMediaReply({ kind: "photo", path }, deps(api));
    expect(api.media[0]).toMatchObject({ chatId: 42, caption: undefined });
    await expect(sendMediaReply({ kind: "photo", path }, deps(api, ["1", "2"]))).rejects.toThrow("no reply target");
    expect(api.media).toHaveLength(1);
  });

  test("a missing, unreadable, empty or non-file path is refused before anything is sent", async () => {
    const api = new FakeApi();
    await expect(sendMediaReply({ kind: "photo", path: join(dir, "nope.png") }, deps(api))).rejects.toThrow("file not found");
    await expect(sendMediaReply({ kind: "document", path: dir }, deps(api))).rejects.toThrow("not a regular file");
    await expect(sendMediaReply({ kind: "document", path: file("empty.txt", "") }, deps(api))).rejects.toThrow("file is empty");
    if (process.getuid?.() !== 0) {
      const locked = file("locked.txt");
      chmodSync(locked, 0o000);
      await expect(sendMediaReply({ kind: "document", path: locked }, deps(api))).rejects.toThrow("permission denied");
    }
    expect(api.media).toEqual([]);
  });

  test("Telegram's size limits: 10 MB for a photo (with a hint), 50 MB for the rest", async () => {
    const api = new FakeApi();
    const big = join(dir, "big.png");
    writeFileSync(big, Buffer.alloc(10 * 1024 * 1024 + 1));
    const err = await sendMediaReply({ kind: "photo", path: big }, deps(api)).catch((e) => e as Error);
    expect(err.message).toContain("at most 10 MB for a photo");
    expect(err.message).toContain("--document");
    expect(() => checkMedia({ kind: "document", path: big })).not.toThrow();
    const huge = join(dir, "huge.bin");
    writeFileSync(huge, Buffer.alloc(50 * 1024 * 1024 + 1));
    for (const kind of ["document", "voice", "audio"] as const) {
      const p = kind === "voice" ? join(dir, "huge.ogg") : huge;
      if (kind === "voice") writeFileSync(p, Buffer.alloc(50 * 1024 * 1024 + 1));
      expect(() => checkMedia({ kind, path: p })).toThrow("at most 50 MB");
    }
    expect(api.media).toEqual([]);
  });

  test("a voice note must be OGG/Opus by name; a caption is capped at 1024 characters", () => {
    expect(() => checkMedia({ kind: "voice", path: file("a.mp3") })).toThrow("OGG with Opus");
    for (const n of ["a.ogg", "a.oga", "a.opus"]) expect(() => checkMedia({ kind: "voice", path: file(n) })).not.toThrow();
    const path = file("a.png");
    expect(() => checkMedia({ kind: "photo", path, caption: "é".repeat(1024) })).not.toThrow();
    expect(() => checkMedia({ kind: "photo", path, caption: "x".repeat(1025) })).toThrow("caption is 1025 characters");
  });
});

describe("bin/tg-reply", () => {
  let server: ReturnType<typeof Bun.serve>;
  let uploads: { name: string; text: string }[];
  let requests: number;
  let state: StateStore;

  beforeEach(() => {
    uploads = [];
    requests = 0;
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        requests++;
        if (new URL(req.url).pathname.endsWith("/sendDocument")) {
          const sent = (await req.formData()).get("document") as File;
          uploads.push({ name: sent.name, text: await sent.text() });
        }
        return Response.json({ ok: true, result: {} });
      },
    });
    writeFileSync(join(dir, "bot.env"), `TELEGRAM_BOT_TOKEN=${TOKEN}\n`);
    writeFileSync(join(dir, "access.json"), '{"allowFrom": ["42"]}');
    state = new StateStore(join(dir, "state"));
    state.writePending({ chatId: 42, since: 0, deadline: Date.now() + 60_000 });
    mkdirSync(join(dir, "project"));
  });
  afterEach(() => server.stop(true));

  const run = async (...args: string[]) => {
    const proc = Bun.spawn([join(import.meta.dir, "..", "bin", "tg-reply"), ...args], {
      cwd: join(dir, "project"),
      env: {
        HOME: dir,
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        TG_ENV_FILE: join(dir, "bot.env"),
        TG_ACCESS_FILE: join(dir, "access.json"),
        TG_STATE_DIR: join(dir, "state"),
        TG_API_BASE: `http://127.0.0.1:${server.port}`,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const err = await new Response(proc.stderr).text();
    return { code: await proc.exited, err };
  };

  test("a relative path names the caller's file, even when the checkout has one of that name", async () => {
    writeFileSync(join(dir, "project", "README.md"), "the caller's readme");
    writeFileSync(join(dir, "project", "design.txt"), "the design");
    expect(await run("--document", "README.md")).toEqual({ code: 0, err: "" });
    expect(await run("--document", "./design.txt")).toEqual({ code: 0, err: "" });
    expect(uploads).toEqual([
      { name: "README.md", text: "the caller's readme" },
      { name: "design.txt", text: "the design" },
    ]);
    const missing = await run("--document", "package.json");
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("file not found");
    expect(uploads).toHaveLength(2);
  });

  test("a refused option sends nothing and keeps the chat pending", async () => {
    for (const args of [
      ["--image", "a.png"],
      ["here is the sketch", "--photo", "a.png"],
      ["--photo=a.png"],
      ["--image=a.png"],
      ["here is the sketch", "--photo=a.png"],
    ]) {
      expect((await run(...args)).code).toBe(1);
    }
    expect(requests).toBe(0);
    expect(state.readPending()?.chatId).toBe(42);
  });
});

describe("BotApi.sendMedia", () => {
  test("uploads multipart to the matching method; the token stays out of errors", async () => {
    const calls: { url: string; body: FormData }[] = [];
    const fetchFn = (async (url: string, init: { body: FormData }) => {
      calls.push({ url, body: init.body });
      return new Response(JSON.stringify({ ok: true, result: {} }));
    }) as unknown as typeof fetch;
    const api = new BotApi(TOKEN, "https://api.telegram.org", fetchFn);
    const path = join(dir, "pic.png");
    writeFileSync(path, "png-bytes");
    const methods = { photo: "sendPhoto", document: "sendDocument", voice: "sendVoice", audio: "sendAudio" } as const;
    for (const kind of ["photo", "document", "voice", "audio"] as const) {
      await api.sendMedia(42, kind, { path, name: "pic.png" }, "cap");
      const call = calls.at(-1)!;
      expect(call.url).toBe(`https://api.telegram.org/bot${TOKEN}/${methods[kind]}`);
      expect(call.body.get("chat_id")).toBe("42");
      expect(call.body.get("caption")).toBe("cap");
      const sent = call.body.get(kind) as File;
      expect(sent.name).toBe("pic.png");
      expect(await sent.text()).toBe("png-bytes");
    }
    await api.sendMedia(42, "photo", { path, name: "pic.png" });
    expect(calls.at(-1)!.body.has("caption")).toBe(false);
  });

  test("Telegram's refusal and an oversize 413 become clear errors without the token", async () => {
    const path = join(dir, "pic.png");
    writeFileSync(path, "x");
    const refuse = (async () =>
      new Response(JSON.stringify({ ok: false, error_code: 400, description: `Bad Request: PHOTO_INVALID_DIMENSIONS ${TOKEN}` }), { status: 400 })) as unknown as typeof fetch;
    const err1 = await new BotApi(TOKEN, "https://x", refuse).sendMedia(1, "photo", { path, name: "p.png" }).catch((e) => e as Error);
    expect(err1.message).toContain("PHOTO_INVALID_DIMENSIONS");
    expect(err1.message).not.toContain(TOKEN);
    const tooBig = (async () => new Response("<html>413</html>", { status: 413 })) as unknown as typeof fetch;
    const err2 = await new BotApi(TOKEN, "https://x", tooBig).sendMedia(1, "document", { path, name: "p" }).catch((e) => e as Error);
    expect(err2.message).toContain("too large");
  });
});

describe("tg-reply --help", () => {
  test("prints usage with every file option and sends nothing, with no config at all", async () => {
    const out: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    try {
      for (const flag of ["--help", "-h"]) {
        expect(await replyMain([flag])).toBe(0);
        expect(await replyMain(["--", flag])).toBe(0);
      }
    } finally {
      console.log = log;
    }
    expect(out).toHaveLength(4);
    for (const flag of ["--photo", "--document", "--voice", "--audio", "--caption", "--room"]) expect(out[0]).toContain(flag);
  });

  test("a malformed file request exits 1 before reading any config", async () => {
    const err = console.error;
    const seen: string[] = [];
    console.error = (...a: unknown[]) => seen.push(a.join(" "));
    try {
      expect(await replyMain(["--photo"])).toBe(1);
    } finally {
      console.error = err;
    }
    expect(seen[0]).toContain("--photo needs a value");
  });
});
