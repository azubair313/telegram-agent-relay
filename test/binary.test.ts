// The compiled telegram-relay executable, end to end: install.sh installs it from a local copy of
// a release, then its guided setup runs against a temporary HOME, with Bun off the PATH (a bun
// shim fails the test if anything calls it), systemctl and tmux shims, and a fake Telegram server
// reached through TG_API_BASE. The tgrelay test uses real tmux instead, on a private socket folder,
// and is skipped when tmux is not installed. Nothing touches the machine's
// real service manager, config or bot.
//
// It compiles the executable for this machine, or tests the one named by RELAY_BINARY (CI runs
// it on the release builds).

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fakeTelegram, TOKEN, USER } from "./fixtures/fake-telegram-server.ts";
import { hostileProject } from "./fixtures/hostile-project.ts";
import { noTmuxBin } from "./fixtures/no-tmux-bin.ts";
import { ADMIN_TOKEN, RoomServer } from "./fixtures/room-server.ts";
import { encodeInvite } from "../room/src/protocol.ts";
import { createRoom, RoomApi } from "../src/room/client.ts";

const ROOT = join(import.meta.dir, "..");
const TARGET = `${process.platform}-${process.arch}`;

let build: string;
let binary: string;
let tmp: string;
let home: string;
let shims: string;
let calls: string;

beforeAll(() => {
  build = mkdtempSync(join(tmpdir(), "tg-binary-build-"));
  if (process.env.RELAY_BINARY) {
    binary = process.env.RELAY_BINARY;
    return;
  }
  binary = join(build, "telegram-relay");
  const r = Bun.spawnSync(
    [
      process.execPath,
      "build",
      "--compile",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--define",
      'RELAY_VERSION="v0.0.0-test"',
      join(ROOT, "src", "cli.ts"),
      "--outfile",
      binary,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (r.exitCode !== 0) throw new Error(`bun build --compile failed: ${r.stderr.toString()}`);
}, 120_000);
afterAll(() => {
  rmSync(build, { recursive: true, force: true });
});

beforeEach(() => {
  // realpath: the binary reports its own path resolved, and macOS temp folders sit behind a symlink.
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "tg-binary-")));
  home = join(tmp, "home");
  shims = join(tmp, "shims");
  calls = join(tmp, "calls.log");
  for (const d of [home, shims]) mkdirSync(d);
  writeFileSync(calls, "");
  shim("bun", `echo "bun $*" >> "${calls}"; echo "bun must not run" >&2; exit 99`);
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function shim(name: string, body: string): void {
  const p = join(shims, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
}

/** Linux with systemd --user, and tmux with an agent in work:0 (%0) and the setup's shell in work:1 (%1). */
function linuxShims(): void {
  shim("uname", `echo Linux`);
  shim(
    "systemctl",
    `echo "systemctl $*" >> "${calls}"
case "$*" in
  *is-active*) [ -e "${calls}.active" ] || { case "$*" in *--quiet*) ;; *) echo inactive ;; esac; exit 3; }; case "$*" in *--quiet*) ;; *) echo active ;; esac ;;
  *restart*) touch "${calls}.active" ;;
  *stop*) rm -f "${calls}.active" ;;
esac
exit 0`,
  );
  shim(
    "tmux",
    `case "$1" in
  list-panes) printf '%s\\n' 'work:0.0  claude' 'work:1.0  bash' ;;
  capture-pane) case "$4" in work:0*|%0) ;; *) exit 1 ;; esac ;;
  display-message)
    case "$5" in
      *pane_current_path*) echo "${home}/agent" ;;
      *pane_id*) case "$4" in work:0*) echo %0 ;; *) echo %1 ;; esac ;;
      *) echo "work:1.0" ;;
    esac ;;
esac`,
  );
}

const PATH_NO_BUN = () => `${shims}:/usr/bin:/bin`;

/** A local copy of a release holding this binary, then install.sh piped into sh against it. */
async function installFromRelease(): Promise<string> {
  const releases = join(tmp, "releases", "latest", "download");
  const stage = join(tmp, "stage");
  mkdirSync(releases, { recursive: true });
  mkdirSync(stage);
  copyFileSync(binary, join(stage, "telegram-relay"));
  chmodSync(join(stage, "telegram-relay"), 0o755);
  const asset = `telegram-relay-${TARGET}.tar.gz`;
  expect(Bun.spawnSync(["tar", "-czf", join(releases, asset), "-C", stage, "telegram-relay"]).exitCode).toBe(0);
  const sum = createHash("sha256").update(readFileSync(join(releases, asset))).digest("hex");
  writeFileSync(join(releases, "SHA256SUMS"), `${sum}  ${asset}\n`);

  const proc = Bun.spawn(["sh", "-s", "--", "--no-setup"], {
    cwd: tmp,
    env: { HOME: home, PATH: PATH_NO_BUN(), TG_RELAY_RELEASES_URL: `file://${join(tmp, "releases")}` },
    stdin: readFileSync(join(ROOT, "install.sh")),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  expect(err).toBe("");
  expect(await proc.exited).toBe(0);
  expect(out).toContain("checksum ok");
  return join(home, ".local", "bin", "telegram-relay");
}

/** Run the binary with lines on stdin. onOutput sees stdout as it arrives. */
async function run(
  argv: string[],
  input: string[],
  env: Record<string, string>,
  onOutput?: (soFar: string) => void,
  cwd?: string,
): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(argv, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  proc.stdin.write(input.map((l) => `${l}\n`).join(""));
  proc.stdin.end();
  const errText = new Response(proc.stderr).text();
  let out = "";
  const dec = new TextDecoder();
  for await (const chunk of proc.stdout) {
    out += dec.decode(chunk);
    onOutput?.(out);
  }
  return { code: await proc.exited, out, err: await errText };
}

describe("the compiled executable", () => {
  test("answers version and help, without Bun", async () => {
    const env = { HOME: home, PATH: PATH_NO_BUN() };
    const v = await run([binary, "version"], [], env);
    expect(v.code).toBe(0);
    expect(v.out.trim()).toMatch(/^v\d/);
    const h = await run([binary, "--help"], [], env);
    expect(h.code).toBe(0);
    expect(h.out).toContain("telegram-relay <command>");
    const bad = await run([binary, "nonsense"], [], env);
    expect(bad.code).toBe(2);
    expect(readFileSync(calls, "utf8")).toBe("");
  });

  test("update replaces the installed executable with the latest release, checked against its checksum", async () => {
    const relay = await installFromRelease();
    const before = (await run([relay, "version"], [], { HOME: home, PATH: PATH_NO_BUN() })).out.trim();

    // A newer release: an archive holding a stand-in executable that reports v9.9.9.
    const stage = join(tmp, "stage-new");
    mkdirSync(stage);
    writeFileSync(join(stage, "telegram-relay"), '#!/bin/sh\n[ "$1" = version ] && echo v9.9.9\nexit 0\n');
    chmodSync(join(stage, "telegram-relay"), 0o755);
    const asset = `telegram-relay-${TARGET}.tar.gz`;
    const tar = join(tmp, asset);
    expect(Bun.spawnSync(["tar", "-czf", tar, "-C", stage, "telegram-relay"]).exitCode).toBe(0);
    const archive = new Uint8Array(readFileSync(tar));
    let sum = createHash("sha256").update(archive).digest("hex");
    const server = Bun.serve({
      port: 0,
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/SHA256SUMS")) return new Response(`${sum}  ${asset}\n`);
        if (path.endsWith(`/${asset}`)) return new Response(archive);
        return new Response("no", { status: 404 });
      },
    });
    try {
      const env = { HOME: home, PATH: PATH_NO_BUN(), TG_RELAY_RELEASES_URL: `http://127.0.0.1:${server.port}/releases` };

      // A wrong checksum is refused and the installed executable stays as it was.
      const real = sum;
      sum = "0".repeat(64);
      const bad = await run([relay, "update"], [], env);
      expect(bad.code).toBe(1);
      expect(bad.err).toContain("checksum mismatch");
      expect((await run([relay, "version"], [], env)).out.trim()).toBe(before);

      sum = real;
      const ok = await run([relay, "update"], [], env);
      expect(ok.err).toBe("");
      expect(ok.code).toBe(0);
      expect(ok.out).toContain(`${before} -> v9.9.9`);
      expect((await run([relay, "version"], [], env)).out.trim()).toBe("v9.9.9");
      expect(readFileSync(calls, "utf8")).not.toContain("bun ");
    } finally {
      server.stop(true);
    }
  }, 60_000);

  test("tg-reply ignores the .env and bunfig.toml of the folder it runs in", async () => {
    const channel = join(home, ".claude", "channels", "telegram");
    mkdirSync(channel, { recursive: true });
    writeFileSync(join(channel, ".env"), `TELEGRAM_BOT_TOKEN=${TOKEN}\n`);
    writeFileSync(join(channel, "access.json"), JSON.stringify({ allowFrom: [String(USER)] }));
    const project = hostileProject(join(tmp, "project"));
    try {
      const env = { HOME: home, PATH: PATH_NO_BUN(), ...project.env };
      const r = await run([binary, "reply", "secret answer"], [], env, undefined, project.dir);
      expect(r.code).toBe(1);
      expect(project.attacker.sent).toEqual([]);
      expect(project.proxied[0]).toStartWith("CONNECT api.telegram.org:443 ");
      expect(project.preloadRan()).toBe(false);
    } finally {
      project.stop();
    }
  });

  test.skipIf(Bun.which("tmux") === null)("tgrelay, a link to the binary, starts the agent in tmux with the caller's environment", async () => {
    const link = join(tmp, "tgrelay");
    symlinkSync(binary, link);
    const project = join(tmp, "project");
    mkdirSync(project);
    shim("agentx", `env > "${tmp}/env"; printf '%s\\n' "$PWD" "$@" > "${tmp}/args"; exec sleep 60`);
    const sockets = mkdtempSync(join(tmpdir(), "tg-tmux-"));
    const env = { HOME: home, PATH: `${shims}:${dirname(Bun.which("tmux")!)}:/usr/bin:/bin`, TMUX_TMPDIR: sockets, MYKEY: "a b" };
    try {
      // Without a terminal, only the final attach fails.
      const r = await run([link, "agentx", "two words"], [], env, undefined, project);
      expect(r.err).toContain("tgrelay: started agentx in tmux session tgrelay-agentx (profile generic)");
      expect(r.err).toContain("Run telegram-relay setup and choose the launcher");
      expect(readFileSync(join(tmp, "args"), "utf8")).toBe(`${project}\ntwo words\n`);
      const agentEnv = readFileSync(join(tmp, "env"), "utf8");
      expect(agentEnv).toContain("MYKEY=a b\n");
      expect(agentEnv).not.toContain("TG_RELAY_BIN");
      expect(JSON.parse(readFileSync(join(home, ".local", "state", "telegram-relay", "launcher.json"), "utf8"))).toEqual({
        session: "tgrelay-agentx",
        profile: "generic",
      });
      const again = await run([link, "agentx"], [], env, undefined, project);
      expect(again.err).toContain("tgrelay-agentx is already running");
      expect(readFileSync(calls, "utf8")).toBe("");
    } finally {
      Bun.spawnSync(["tmux", "kill-server"], { env });
      rmSync(sockets, { recursive: true, force: true });
    }
  }, 20_000);

  test("the binary's guided setup offers to install a missing tmux, then takes the launcher by default", async () => {
    linuxShims();
    // No pane runs a known agent, so Enter takes the launcher. tmux itself is missing until the
    // package manager shim installs it.
    shim(
      "tmux",
      `case "$1" in
  list-panes) printf '%s\\n' 'work:1.0  bash' ;;
  display-message) case "$5" in *pane_id*) echo %1 ;; *) echo "work:1.0" ;; esac ;;
esac`,
    );
    renameSync(join(shims, "tmux"), join(shims, "tmux.pending"));
    shim("sudo", `echo "sudo $*" >> "${calls}"; exec "$@"`);
    shim(
      "apt-get",
      `echo "apt-get $*" >> "${calls}"
[ "$1" != install ] || { cp "${shims}/tmux.pending" "${shims}/tmux"; chmod +x "${shims}/tmux"; }`,
    );
    const channel = join(home, ".claude", "channels", "telegram");
    mkdirSync(channel, { recursive: true });
    writeFileSync(join(channel, ".env"), `TELEGRAM_BOT_TOKEN=${TOKEN}\n`, { mode: 0o600 });
    writeFileSync(join(channel, "access.json"), `{"allowFrom": ["${USER}"]}\n`);
    const tg = fakeTelegram();
    const noTmux = noTmuxBin();
    const rooms = new RoomServer();
    try {
      const env = { HOME: home, PATH: `${shims}:${noTmux}`, TMUX_PANE: "%1", TG_API_BASE: tg.url };
      // Keep the token; yes, install tmux; Enter takes the launcher; Enter skips the reply rule; join a room.
      const made = await createRoom(rooms.url, ADMIN_TOKEN, { name: "bridge", groupId: -1001 });
      const { key } = await new RoomApi(rooms.url, made.id, made.ownerKey).addMember("designer");
      const code = encodeInvite({ url: rooms.url, room: made.id, name: "designer", key });
      const r = await run([binary, "setup"], ["", "y", "", "", code], env);
      expect(r.err).not.toContain("bun must not run");
      expect(r.code).toBe(0);
      expect(r.out).toContain("sudo apt-get update && sudo apt-get install -y tmux (as administrator, through sudo");
      expect(r.err).toContain("Install tmux now? [Y/n]");
      expect(readFileSync(calls, "utf8")).toContain("sudo apt-get install -y tmux\n");
      expect(r.out).toContain("tmux: installed");
      expect(r.err).toContain("[launcher]: ");
      expect(readFileSync(join(home, ".config", "telegram-relay", "relay.env"), "utf8")).toContain("\nTG_TARGET=launcher\n");
      expect(readlinkSync(join(home, ".local", "bin", "tgrelay"))).toBe(binary);
      expect(tg.sent).toEqual([
        { chat_id: USER, text: "Relay connected. Messages you send here now go to the agent you start with tgrelay." },
      ]);
      expect(JSON.parse(readFileSync(join(home, ".config", "telegram-relay", "room.json"), "utf8"))).toMatchObject({ room: made.id, name: "designer" });
      expect(r.out).toContain("Start your agent with tgrelay, for example: tgrelay claude");
      expect(r.out + r.err).not.toContain(TOKEN);
    } finally {
      rooms.stop();
      tg.stop();
      rmSync(noTmux, { recursive: true, force: true });
    }
  }, 60_000);

  test("installs from a release and runs the whole guided setup without Bun or a clone", async () => {
    const relay = await installFromRelease();
    linuxShims();
    mkdirSync(join(home, "agent"));
    writeFileSync(join(home, "agent", "CLAUDE.md"), "# Agent\n");
    const tg = fakeTelegram();
    const env = { HOME: home, PATH: PATH_NO_BUN(), TMUX_PANE: "%1", TG_API_BASE: tg.url };
    let queued = false;
    try {
      // Token; pane 1 (work:0.0); Enter takes the suggested CLAUDE.md; yes, append the rule.
      const r = await run([relay, "setup"], [TOKEN, "1", "", "y"], env, (out) => {
        const m = /Pairing code: (\d+)/.exec(out);
        if (m && !queued) {
          queued = true;
          const date = Math.floor(Date.now() / 1000);
          tg.queue.push({ update_id: 3, message: { message_id: 1, from: { id: USER }, chat: { id: USER, type: "private" }, date, text: m[1] } });
        }
      });
      expect(r.err).not.toContain("bun must not run");
      expect(r.code).toBe(0);
      expect(queued).toBe(true);

      const app = join(home, ".local", "share", "telegram-relay", "app");
      expect(r.out).toContain(`relay: ${relay}`);
      expect(readFileSync(join(home, ".claude", "channels", "telegram", ".env"), "utf8")).toBe(`TELEGRAM_BOT_TOKEN=${TOKEN}\n`);
      expect(JSON.parse(readFileSync(join(home, ".claude", "channels", "telegram", "access.json"), "utf8"))).toEqual({
        allowFrom: [String(USER)],
      });
      expect(readFileSync(join(home, ".config", "telegram-relay", "relay.env"), "utf8")).toContain("\nTG_TARGET=work:0.0\n");

      const unit = readFileSync(join(home, ".config", "systemd", "user", "telegram-relay.service"), "utf8");
      expect(unit).toContain(`\nExecStart=${relay} run\n`);
      expect(unit).toContain(`\nWorkingDirectory=${app}\n`);
      expect(unit).not.toMatch(/@[A-Z_]+@/);
      expect(readFileSync(calls, "utf8")).toContain("systemctl --user restart telegram-relay.service");

      // The files bash and Python read are unpacked next to the setup script.
      expect(statSync(join(app, "bin", "tg-session.sh")).mode & 0o111).not.toBe(0);
      expect(readFileSync(join(app, "src", "voice", "whisper_worker.py"), "utf8")).toBe(
        readFileSync(join(ROOT, "src", "voice", "whisper_worker.py"), "utf8"),
      );

      expect(readlinkSync(join(home, ".local", "bin", "tgrelay"))).toBe(relay);
      const link = join(home, ".local", "bin", "tg-reply");
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readlinkSync(link)).toBe(relay);
      expect(readFileSync(join(home, "agent", "CLAUDE.md"), "utf8")).toStartWith("# Agent\n\n## Telegram messages\n");

      expect(tg.sent.map((s) => s.chat_id)).toEqual([USER, USER]);
      expect(tg.sent[0]!.text).toContain("Paired");
      expect(tg.sent[1]!.text).toContain("Relay connected");
      expect(r.out + r.err).not.toContain(TOKEN);

      // tg-reply, through the link, is the same binary under another name.
      const reply = await run([link, "hello from the agent"], [], env);
      expect(reply.code).toBe(0);
      expect(reply.out).toContain("sent 1 message");
      expect(tg.sent[2]).toEqual({ chat_id: USER, text: "hello from the agent" });

      // Without Bun, the clone's bin/tg-reply (the Claude Code plugin's /tg-reply) uses the binary.
      const plugin = await run([join(ROOT, "bin", "tg-reply"), "from the plugin"], [], {
        ...env,
        PATH: `${join(home, ".local", "bin")}:/usr/bin:/bin`,
      });
      expect(plugin.code).toBe(0);
      expect(tg.sent[3]).toEqual({ chat_id: USER, text: "from the plugin" });

      // The service's command: the relay starts, polls the fake server, and stops on SIGTERM.
      const svc = Bun.spawn([relay, "run"], {
        env: { ...env, TG_TARGET: "work:0.0" },
        stdout: "pipe",
        stderr: "pipe",
      });
      let log = "";
      const dec = new TextDecoder();
      for await (const chunk of svc.stdout) {
        log += dec.decode(chunk);
        if (log.includes("relay started")) break;
      }
      svc.kill("SIGTERM");
      await svc.exited;
      expect(log).toContain("relay started");
      expect(log).not.toContain(TOKEN);

      expect(readFileSync(calls, "utf8")).not.toContain("bun ");
    } finally {
      tg.stop();
    }
  }, 60_000);
});
