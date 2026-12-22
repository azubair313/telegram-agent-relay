// install.sh, run for real against a temporary HOME. systemctl, launchctl, tmux and uname are
// shims on PATH that only record their arguments, and Telegram is a local fake server, so
// nothing here touches the machine's real service manager, config or bot.

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TgUpdate } from "../src/telegram.ts";

const ROOT = join(import.meta.dir, "..");
const TOKEN = "123456789:AAFakeTokenForTestsOnly_abcdefghijk";
const USER = 5150;

let home: string;
let shims: string;
let calls: string;

interface FakeTelegram {
  url: string;
  sent: { chat_id: number | string; text: string }[];
  queue: TgUpdate[];
  stop: () => void;
}

function fakeTelegram(): FakeTelegram {
  const fake: FakeTelegram = { url: "", sent: [], queue: [], stop: () => {} };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const [, botPart, method] = url.pathname.split("/");
      if (botPart !== `bot${TOKEN}`) return Response.json({ ok: false, error_code: 401, description: "Unauthorized" });
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      if (method === "getMe") return Response.json({ ok: true, result: { id: 1, username: "test_relay_bot" } });
      if (method === "sendMessage") {
        fake.sent.push({ chat_id: body.chat_id as number, text: String(body.text) });
        return Response.json({ ok: true, result: {} });
      }
      if (method === "getUpdates") {
        const offset = Number(body.offset ?? 0);
        for (let i = 0; i < 20 && fake.queue.length === 0; i++) await Bun.sleep(25);
        const out = fake.queue.filter((u) => u.update_id >= offset);
        fake.queue = [];
        return Response.json({ ok: true, result: out });
      }
      return Response.json({ ok: false, error_code: 404, description: "Not Found" });
    },
  });
  fake.url = `http://127.0.0.1:${server.port}`;
  fake.stop = () => server.stop(true);
  return fake;
}

function shim(name: string, body: string): void {
  const p = join(shims, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(p, 0o755);
}

function setupShims(opts: { uname?: string } = {}): void {
  shim("systemctl", `echo "systemctl $*" >> "${calls}"\ncase "$*" in *is-active*) [ -e "${calls}.active" ]; exit $? ;; *restart*|*--now*) touch "${calls}.active" ;; *stop*) rm -f "${calls}.active" ;; esac\nexit 0`);
  shim("launchctl", `echo "launchctl $*" >> "${calls}"\ncase "$1" in print) echo "state = running" ;; esac\nexit 0`);
  shim(
    "tmux",
    `case "$1" in\n  list-panes) printf 'work:0.0  claude\\nwork:1.0  bash\\n' ;;\n  display-message) case "$*" in *pane_current_path*) echo "${home}/agent" ;; *) echo "work:1.0" ;; esac ;;\nesac`,
  );
  if (opts.uname) shim("uname", `echo "${opts.uname}"`);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tg-install-home-"));
  shims = mkdtempSync(join(tmpdir(), "tg-install-shims-"));
  calls = join(shims, "calls.log");
  writeFileSync(calls, "");
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(shims, { recursive: true, force: true });
});

function env(api: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    HOME: home,
    PATH: `${shims}:${dirname(process.execPath)}:/usr/bin:/bin`,
    TG_API_BASE: api,
    TMUX_PANE: "%1",
    ...extra,
  };
}

/** Run install.sh, feeding lines on stdin. onOutput sees stdout as it arrives. */
async function runInstall(
  args: string[],
  input: string[],
  e: Record<string, string>,
  onOutput?: (soFar: string) => void,
): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(["bash", join(ROOT, "install.sh"), ...args], {
    env: e,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc.stdin.write(input.map((l) => `${l}\n`).join(""));
  proc.stdin.end();
  let out = "";
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    out += dec.decode(value);
    onOutput?.(out);
  }
  const err = await new Response(proc.stderr).text();
  return { code: await proc.exited, out, err };
}

function writeExisting(): { envFile: string; access: string; relayEnv: string } {
  const channel = join(home, ".claude", "channels", "telegram");
  mkdirSync(channel, { recursive: true });
  const envFile = join(channel, ".env");
  writeFileSync(envFile, `TELEGRAM_BOT_TOKEN=${TOKEN}\n`, { mode: 0o600 });
  const access = join(channel, "access.json");
  writeFileSync(access, `{"allowFrom": ["${USER}"]}\n`, { mode: 0o644 });
  const cfg = join(home, ".config", "telegram-relay");
  mkdirSync(cfg, { recursive: true });
  const relayEnv = join(cfg, "relay.env");
  writeFileSync(relayEnv, "FM_SUPERVISOR_TARGET=firstmate:0\nTG_PROFILE=claude-code\nVOICE_BACKEND=whisper-local\n", { mode: 0o640 });
  return { envFile, access, relayEnv };
}

function snapshot(paths: string[]): string[] {
  return paths.map((p) => `${statSync(p).mode & 0o777}:${readFileSync(p, "utf8")}`);
}

describe("install.sh: existing install", () => {
  test("plain ./install.sh leaves the token, allowlist and relay.env alone and starts nothing", async () => {
    setupShims({ uname: "Linux" });
    const files = writeExisting();
    const before = snapshot(Object.values(files));
    const r = await runInstall([], [], env("http://127.0.0.1:9"));
    expect(r.code).toBe(0);
    expect(snapshot(Object.values(files))).toEqual(before);
    expect(r.out).toContain("already exists; left as it is");
    const log = readFileSync(calls, "utf8");
    expect(log).toContain("systemctl --user daemon-reload");
    expect(log).not.toContain("enable");
    expect(log).not.toContain("restart");
    expect(existsSync(join(home, ".local", "bin", "tg-reply"))).toBe(false);
  });

  test("--setup keeps every existing value, skips pairing, restarts and sends the test message", async () => {
    setupShims({ uname: "Linux" });
    const files = writeExisting();
    const before = snapshot(Object.values(files));
    const tg = fakeTelegram();
    try {
      // Keep the token; Enter keeps the target; Enter skips the rule.
      const r = await runInstall(["--setup"], ["", "", ""], env(tg.url));
      expect(r.code).toBe(0);
      expect(snapshot(Object.values(files))).toEqual(before);
      expect(r.out).toContain("TG_TARGET stays firstmate:0");
      expect(r.out).toContain("pairing: off; the allowlist already admits 1 user(s)");
      expect(r.out).not.toContain("Pairing code");
      const log = readFileSync(calls, "utf8");
      expect(log).toContain("systemctl --user restart telegram-relay.service");
      expect(log).not.toContain("systemctl --user stop");
      expect(tg.sent).toEqual([{ chat_id: USER, text: expect.stringContaining("Relay connected") }]);
      expect(r.out + r.err).not.toContain(TOKEN);
    } finally {
      tg.stop();
    }
  });

  test("--setup asks before changing an existing target, and no means no", async () => {
    setupShims({ uname: "Linux" });
    const files = writeExisting();
    const before = readFileSync(files.relayEnv, "utf8");
    const tg = fakeTelegram();
    try {
      const r = await runInstall(["--setup"], ["y", "1", "n", ""], env(tg.url));
      expect(r.code).toBe(0);
      expect(r.err).toContain("relay.env already targets firstmate:0. Change it to work:0.0?");
      expect(readFileSync(files.relayEnv, "utf8")).toBe(before);
    } finally {
      tg.stop();
    }
  });
});

test("--setup changes an existing target only after a yes, keeping every other line", async () => {
  setupShims({ uname: "Linux" });
  const files = writeExisting();
  const before = readFileSync(files.relayEnv, "utf8");
  const tg = fakeTelegram();
  try {
    const r = await runInstall(["--setup"], ["y", "work:2", "y", ""], env(tg.url));
    expect(r.code).toBe(0);
    expect(readFileSync(files.relayEnv, "utf8")).toBe(`${before}TG_TARGET=work:2\n`);
    expect(statSync(files.relayEnv).mode & 0o777).toBe(0o640);
  } finally {
    tg.stop();
  }
});

describe("install.sh --setup: new install", () => {
  test("token, pane, pairing by code, service, test message, PATH link and the reply rule", async () => {
    setupShims({ uname: "Linux" });
    mkdirSync(join(home, "agent"));
    writeFileSync(join(home, "agent", "CLAUDE.md"), "# Agent\n");
    const tg = fakeTelegram();
    let queued = false;
    try {
      const r = await runInstall(["--setup"], [TOKEN, "1", "", "y"], env(tg.url), (out) => {
        const m = /Pairing code: (\d+)/.exec(out);
        if (m && !queued) {
          queued = true;
          const date = Math.floor(Date.now() / 1000);
          tg.queue.push(
            { update_id: 7, message: { message_id: 1, from: { id: USER }, chat: { id: -99, type: "group" }, date, text: m[1] } },
            { update_id: 8, message: { message_id: 2, from: { id: USER }, chat: { id: USER, type: "private" }, date, text: m[1] } },
          );
        }
      });
      expect(r.code).toBe(0);
      expect(queued).toBe(true);

      const envFile = join(home, ".claude", "channels", "telegram", ".env");
      expect(readFileSync(envFile, "utf8")).toBe(`TELEGRAM_BOT_TOKEN=${TOKEN}\n`);
      expect(statSync(envFile).mode & 0o777).toBe(0o600);

      const access = join(home, ".claude", "channels", "telegram", "access.json");
      expect(JSON.parse(readFileSync(access, "utf8"))).toEqual({ allowFrom: [String(USER)] });
      expect(statSync(access).mode & 0o777).toBe(0o600);

      expect(readFileSync(join(home, ".config", "telegram-relay", "relay.env"), "utf8")).toContain("\nTG_TARGET=work:0.0\n");

      const link = join(home, ".local", "bin", "tg-reply");
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readlinkSync(link)).toBe(join(ROOT, "bin", "tg-reply"));
      expect(r.out).toContain("is not on your PATH");

      const rule = readFileSync(join(home, "agent", "CLAUDE.md"), "utf8");
      expect(rule.startsWith("# Agent\n\n## Telegram messages\n")).toBe(true);

      expect(tg.sent.map((s) => s.chat_id)).toEqual([USER, USER]);
      expect(tg.sent[0]!.text).toContain("Paired");
      expect(tg.sent[1]!.text).toContain("Relay connected");
      expect(r.out + r.err).not.toContain(TOKEN);
      // The code is shown once, on the terminal, and nowhere else.
      const code = /Pairing code: (\d+)/.exec(r.out)![1]!;
      expect(r.out.split(code).length - 1).toBe(1);
    } finally {
      tg.stop();
    }
  }, 30_000);

  test("the rule is not appended twice, and a different tg-reply is not overwritten", async () => {
    setupShims({ uname: "Linux" });
    writeExisting();
    mkdirSync(join(home, "agent"));
    const snippet = readFileSync(join(ROOT, "docs", "agents-md-snippet.md"), "utf8");
    writeFileSync(join(home, "agent", "AGENTS.md"), `# Agent\n\n${snippet}`);
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeFileSync(join(home, ".local", "bin", "tg-reply"), "#!/bin/sh\necho mine\n");
    const tg = fakeTelegram();
    try {
      const r = await runInstall(["--setup"], ["", "", ""], env(tg.url));
      expect(r.code).toBe(0);
      expect(r.out).toContain("already has it");
      expect(readFileSync(join(home, "agent", "AGENTS.md"), "utf8")).toBe(`# Agent\n\n${snippet}`);
      expect(r.out).toContain("already exists and is not this checkout's tg-reply");
      expect(readFileSync(join(home, ".local", "bin", "tg-reply"), "utf8")).toBe("#!/bin/sh\necho mine\n");
    } finally {
      tg.stop();
    }
  });

  test("refuses while the Claude Code Telegram plugin poller runs", async () => {
    setupShims({ uname: "Linux" });
    const channel = join(home, ".claude", "channels", "telegram");
    mkdirSync(channel, { recursive: true });
    writeFileSync(join(channel, "bot.pid"), `${process.pid}\n`);
    const r = await runInstall(["--setup"], [], env("http://127.0.0.1:9"));
    expect(r.code).toBe(1);
    expect(r.err).toContain("Claude Code Telegram plugin poller is running");
    expect(existsSync(join(channel, ".env"))).toBe(false);
  });
});

describe("tg-reply on PATH", () => {
  test("runs through a symlink and finds the checkout", async () => {
    const files = writeExisting();
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const link = join(bin, "tg-reply");
    Bun.spawnSync(["ln", "-s", join(ROOT, "bin", "tg-reply"), link]);
    const tg = fakeTelegram();
    try {
      const proc = Bun.spawn([link, "hello from the agent"], {
        env: { ...env(tg.url), TG_ACCESS_FILE: files.access, TG_STATE_DIR: join(home, "state") },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await proc.exited).toBe(0);
      expect(tg.sent).toEqual([{ chat_id: USER, text: "hello from the agent" }]);
    } finally {
      tg.stop();
    }
  });
});

describe("install.sh on other platforms", () => {
  test("macOS: --now writes the launchd agent and loads it; --uninstall removes it", async () => {
    setupShims({ uname: "Darwin" });
    const r = await runInstall(["--now"], [], env("http://127.0.0.1:9"));
    expect(r.code).toBe(0);
    const plist = join(home, "Library", "LaunchAgents", "dev.telegram-relay.plist");
    const text = readFileSync(plist, "utf8");
    expect(text).toContain(`<string>${ROOT}</string>`);
    expect(text).toContain(`<string>${process.execPath}</string>`);
    expect(text).toContain(`<string>${home}/Library/Logs/telegram-relay.log</string>`);
    expect(text).not.toMatch(/@[A-Z_]+@/);
    const log = readFileSync(calls, "utf8");
    expect(log).toMatch(/launchctl bootstrap gui\/\d+ .*dev\.telegram-relay\.plist/);
    expect(log).not.toContain("systemctl");

    const u = await runInstall(["--uninstall"], [], env("http://127.0.0.1:9"));
    expect(u.code).toBe(0);
    expect(existsSync(plist)).toBe(false);
    expect(readFileSync(calls, "utf8")).toMatch(/launchctl bootout gui\/\d+\/dev\.telegram-relay/);
  });

  test("macOS: plain install writes the agent but does not load it", async () => {
    setupShims({ uname: "Darwin" });
    const r = await runInstall([], [], env("http://127.0.0.1:9"));
    expect(r.code).toBe(0);
    expect(existsSync(join(home, "Library", "LaunchAgents", "dev.telegram-relay.plist"))).toBe(true);
    expect(readFileSync(calls, "utf8")).toBe("");
  });

  test("Linux: --uninstall disables and removes the unit, and keeps the config", async () => {
    setupShims({ uname: "Linux" });
    const files = writeExisting();
    const before = snapshot(Object.values(files));
    expect((await runInstall([], [], env("http://127.0.0.1:9"))).code).toBe(0);
    const unit = join(home, ".config", "systemd", "user", "telegram-relay.service");
    expect(existsSync(unit)).toBe(true);
    const u = await runInstall(["--uninstall"], [], env("http://127.0.0.1:9"));
    expect(u.code).toBe(0);
    expect(existsSync(unit)).toBe(false);
    expect(readFileSync(calls, "utf8")).toContain("systemctl --user disable --now telegram-relay.service");
    expect(snapshot(Object.values(files))).toEqual(before);
  });

  for (const name of ["MINGW64_NT-10.0-19045", "MSYS_NT-10.0", "CYGWIN_NT-10.0"]) {
    test(`native Windows (${name}) is refused with WSL2 steps`, async () => {
      setupShims({ uname: name });
      const r = await runInstall(["--setup"], [], env("http://127.0.0.1:9"));
      expect(r.code).toBe(1);
      expect(r.err).toContain("native Windows is not supported");
      expect(r.err).toContain("wsl --install");
      expect(existsSync(join(home, ".config"))).toBe(false);
    });
  }
});
