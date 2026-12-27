// install.sh, run for real against a temporary HOME. systemctl, launchctl, tmux and uname are
// shims on PATH that only record their arguments, and Telegram is a local fake server, so
// nothing here touches the machine's real service manager, config or bot.

import { describe, expect, test, beforeEach, afterEach, beforeAll, afterAll } from "bun:test";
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
import { fakeTelegram, OTHER_TOKEN, TOKEN, USER } from "./fixtures/fake-telegram-server.ts";
import { hostileProject } from "./fixtures/hostile-project.ts";
import { noTmuxBin } from "./fixtures/no-tmux-bin.ts";
import { ADMIN_TOKEN, RoomServer } from "./fixtures/room-server.ts";
import { encodeInvite } from "../room/src/protocol.ts";
import { createRoom, RoomApi } from "../src/room/client.ts";

const ROOT = join(import.meta.dir, "..");

let home: string;
let shims: string;
let calls: string;

function shim(name: string, body: string): void {
  const p = join(shims, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(p, 0o755);
}

/**
 * Panes: work:0 (%0) and firstmate:0 (%5) run in ~/agent; work:1 (%1), the setup's own, in ~/shell. Session 7 exists too.
 * With tmux false, the tmux shim is kept aside as tmux.pending, for a package manager shim to install.
 */
function setupShims(opts: { uname?: string; panes?: string[]; tmux?: boolean } = {}): void {
  // The .waiting file stands for a service between automatic restarts: not running, but not stopped.
  shim(
    "systemctl",
    `echo "systemctl $*" >> "${calls}"
A="${calls}.active"; W="${calls}.waiting"
case "$*" in
  *is-active*)
    if [ -e "$A" ]; then state=active; elif [ -e "$W" ]; then state=activating; else state=inactive; fi
    case "$*" in *--quiet*) ;; *) echo "$state" ;; esac
    [ "$state" = active ] || exit 3 ;;
  *restart*|*--now*) rm -f "$W"; touch "$A" ;;
  *stop*) rm -f "$A" "$W" ;;
esac
exit 0`,
  );
  // Like launchd, bootout returns before the agent is gone, and bootstrap fails until it is.
  shim(
    "launchctl",
    `echo "launchctl $*" >> "${calls}"
L="${calls}.loaded"; G="${calls}.going"
case "$1" in
  bootout) [ -e "$L" ] || exit 3; rm "$L"; echo x > "$G" ;;
  bootstrap) [ ! -e "$G" ] || { echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; }; touch "$L" ;;
  print) if [ -e "$G" ]; then rm "$G"; echo "state = running"; elif [ -e "${calls}.waiting" ]; then echo "state = spawn scheduled"; elif [ -e "$L" ]; then echo "state = running"; else exit 113; fi ;;
esac`,
  );
  const panes = opts.panes ?? ["work:0.0  claude", "work:1.0  bash"];
  shim(
    opts.tmux === false ? "tmux.pending" : "tmux",
    `case "$1" in
  list-panes) printf '%s\\n' ${panes.map((p) => `'${p}'`).join(" ")} ;;
  has-session) [ "$3" = "=7" ] ;;
  capture-pane) case "$4" in work:[012]*|firstmate:0|7:|%*) ;; *) exit 1 ;; esac ;;
  display-message)
    case "$5" in
      *pane_current_path*) if [ "$4" = "%1" ]; then echo "${home}/shell"; else echo "${home}/agent"; fi ;;
      *pane_id*) case "$4" in work:0*) echo %0 ;; work:2*) echo %2 ;; firstmate:0) echo %5 ;; 7:) echo %7 ;; *) echo %1 ;; esac ;;
      *) echo "work:1.0" ;;
    esac ;;
esac`,
  );
  if (opts.uname) shim("uname", `echo "${opts.uname}"`);
}

/** The system's command directories without tmux, so a run can find tmux missing. */
let noTmuxDir: string;
beforeAll(() => {
  noTmuxDir = noTmuxBin();
});
afterAll(() => rmSync(noTmuxDir, { recursive: true, force: true }));

/** The environment of env(), with tmux missing from PATH. */
function noTmux(e: Record<string, string>): Record<string, string> {
  return { ...e, PATH: `${shims}:${dirname(process.execPath)}:${noTmuxDir}` };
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

/** The environment for a run. With a fake Telegram url, bun is wrapped so the scripts' Bot API requests go there. */
function env(api?: string, extra: Record<string, string> = {}): Record<string, string> {
  if (api) {
    const preload = join(import.meta.dir, "fixtures", "fake-telegram-preload.ts");
    shim(
      "bun",
      `[ "$1" = run ] || exec "${process.execPath}" "$@"\nshift\nFAKE_TELEGRAM_URL="${api}" exec "${process.execPath}" run --preload "${preload}" "$@"`,
    );
  }
  return {
    HOME: home,
    PATH: `${shims}:${dirname(process.execPath)}:/usr/bin:/bin`,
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
    const r = await runInstall([], [], env());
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
      expect(r.out).not.toContain("VOICE_BACKEND");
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

  test("plain install fails when systemd cannot be reached", async () => {
    setupShims({ uname: "Linux" });
    shim("systemctl", `echo "Failed to connect to bus" >&2; exit 1`);
    const r = await runInstall([], [], env());
    expect(r.code).toBe(1);
    expect(r.out).not.toContain("service: installed");
  });

  for (const [name, token, kept, state0] of [
    ["a different bot", OTHER_TOKEN, false, "active"],
    ["a different bot", OTHER_TOKEN, false, "waiting"],
    ["the same bot", `${TOKEN.split(":")[0]}:AANewSecretForTheSameBot_abcdefgh`, true, "active"],
  ] as const) {
    test(`--setup with a new token for ${name}, service ${state0}, ${kept ? "keeps" : "clears"} the saved offset`, async () => {
      setupShims({ uname: "Linux" });
      const files = writeExisting();
      const state = join(home, "relay-state");
      mkdirSync(state);
      writeFileSync(join(state, "offset.txt"), "900000001\n");
      writeFileSync(files.relayEnv, `${readFileSync(files.relayEnv, "utf8")}TG_STATE_DIR=${state}\n`);
      writeFileSync(`${calls}.${state0}`, "");
      const tg = fakeTelegram();
      try {
        const r = await runInstall(["--setup"], ["n", token, "", ""], env(tg.url));
        expect(r.code).toBe(0);
        expect(readFileSync(files.envFile, "utf8")).toBe(`TELEGRAM_BOT_TOKEN=${token}\n`);
        expect(existsSync(join(state, "offset.txt"))).toBe(kept);
        expect(readFileSync(calls, "utf8").includes("systemctl --user stop")).toBe(!kept);
      } finally {
        tg.stop();
      }
    });
  }

  for (const uname of ["Linux", "Darwin"]) {
    test(`${uname}: a service waiting to be restarted must be stopped before pairing`, async () => {
      setupShims({ uname });
      const files = writeExisting();
      writeFileSync(files.access, '{"allowFrom": []}\n');
      writeFileSync(`${calls}.waiting`, "");
      const tg = fakeTelegram();
      try {
        const r = await runInstall(["--setup"], ["", "", "n"], env(tg.url));
        expect(r.code).toBe(1);
        expect(r.err).toContain("Stop it for pairing?");
        expect(r.out).not.toContain("Pairing code");
      } finally {
        tg.stop();
      }
    });
  }

  test("--setup stops at a malformed allowlist before it touches the service or shows a code", async () => {
    setupShims({ uname: "Linux" });
    const files = writeExisting();
    const broken = `{"allowFrom": ["${USER}"],}\n`;
    writeFileSync(files.access, broken);
    writeFileSync(`${calls}.active`, "");
    const tg = fakeTelegram();
    try {
      const r = await runInstall(["--setup"], ["", "", "y"], env(tg.url));
      expect(r.code).toBe(1);
      expect(r.err).toContain("is not valid JSON");
      expect(r.out).not.toContain("Pairing code");
      expect(existsSync(`${calls}.active`)).toBe(true);
      expect(readFileSync(files.access, "utf8")).toBe(broken);
    } finally {
      tg.stop();
    }
  });

  test("--setup with a blank TG_ACCESS_FILE reads the default allowlist, so pairing stays off", async () => {
    setupShims({ uname: "Linux" });
    const files = writeExisting();
    writeFileSync(files.relayEnv, `${readFileSync(files.relayEnv, "utf8")}TG_ACCESS_FILE=\n`);
    writeFileSync(`${calls}.active`, "");
    const tg = fakeTelegram();
    try {
      const r = await runInstall(["--setup"], ["", "", ""], env(tg.url));
      expect(r.code).toBe(0);
      expect(r.out).toContain("pairing: off; the allowlist already admits 1 user(s)");
      expect(tg.sent.map((s) => s.chat_id)).toEqual([USER]);
    } finally {
      tg.stop();
    }
  });

  test("--setup fills in empty TG_TARGET and TG_BACKEND lines that hide the old keys", async () => {
    setupShims({ uname: "Linux" });
    const files = writeExisting();
    writeFileSync(files.relayEnv, "FM_SUPERVISOR_TARGET=firstmate:0\nFM_SUPERVISOR_BACKEND=tmux\nTG_TARGET=\nTG_BACKEND=\n");
    const tg = fakeTelegram();
    try {
      const r = await runInstall(["--setup"], ["", "", "-"], env(tg.url));
      expect(r.code).toBe(0);
      expect(readFileSync(files.relayEnv, "utf8")).toBe(
        "FM_SUPERVISOR_TARGET=firstmate:0\nFM_SUPERVISOR_BACKEND=tmux\nTG_TARGET=firstmate:0\nTG_BACKEND=tmux\n",
      );
    } finally {
      tg.stop();
    }
  });

  test("--setup saves a token in an existing directory without changing the directory's mode", async () => {
    setupShims({ uname: "Linux" });
    const files = writeExisting();
    const shared = join(home, "shared");
    mkdirSync(shared);
    chmodSync(shared, 0o755);
    writeFileSync(files.relayEnv, `${readFileSync(files.relayEnv, "utf8")}TG_ENV_FILE=${shared}/relay-token.env\n`);
    const tg = fakeTelegram();
    try {
      const r = await runInstall(["--setup"], [TOKEN, "", ""], env(tg.url));
      expect(r.code).toBe(0);
      expect(statSync(shared).mode & 0o777).toBe(0o755);
      expect(statSync(join(shared, "relay-token.env")).mode & 0o777).toBe(0o600);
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

test("--setup changes the TG_TARGET line in effect when relay.env has two", async () => {
  setupShims({ uname: "Linux" });
  const files = writeExisting();
  writeFileSync(files.relayEnv, "TG_TARGET=\nTG_PROFILE=auto\nTG_TARGET=firstmate:0\n");
  const tg = fakeTelegram();
  try {
    const r = await runInstall(["--setup"], ["y", "1", "y", "-"], env(tg.url));
    expect(r.code).toBe(0);
    expect(readFileSync(files.relayEnv, "utf8")).toBe("TG_TARGET=\nTG_PROFILE=auto\nTG_TARGET=work:0.0\n");
  } finally {
    tg.stop();
  }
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

describe("install.sh --setup: the optional bridge room", () => {
  test("a bad code is asked again; a good one joins the room and restarts the service", async () => {
    setupShims({ uname: "Linux" });
    writeExisting();
    const tg = fakeTelegram();
    const server = new RoomServer();
    try {
      const made = await createRoom(server.url, ADMIN_TOKEN, { name: "bridge", groupId: -1001 });
      const { key } = await new RoomApi(server.url, made.id, made.ownerKey).addMember("designer");
      const code = encodeInvite({ url: server.url, room: made.id, name: "designer", key });
      const r = await runInstall(["--setup"], ["", "", "", "nonsense", code], env(undefined, { TG_API_BASE: tg.url }));
      expect(r.code).toBe(0);
      expect(r.err).toContain("Join a bridge room? Paste the invite code or press Enter to skip");
      expect(r.err).toContain("not an invite code");
      expect(r.out).toContain("as designer");
      const file = join(home, ".config", "telegram-relay", "room.json");
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ room: made.id, name: "designer", key });
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readFileSync(calls, "utf8").split("systemctl --user restart").length - 1).toBe(2);
      expect(r.out + r.err).not.toContain(key);

      const again = await runInstall(["--setup"], ["", "", ""], env(undefined, { TG_API_BASE: tg.url }));
      expect(again.code).toBe(0);
      expect(again.out).toContain("already joined a bridge room");
    } finally {
      server.stop();
      tg.stop();
    }
  }, 30_000);

  test("Enter skips it and changes nothing", async () => {
    setupShims({ uname: "Linux" });
    writeExisting();
    const tg = fakeTelegram();
    try {
      const r = await runInstall(["--setup"], ["", "", "", ""], env(tg.url));
      expect(r.code).toBe(0);
      expect(r.out).toContain("room: skipped");
      expect(existsSync(join(home, ".config", "telegram-relay", "room.json"))).toBe(false);
      expect(readFileSync(calls, "utf8").split("systemctl --user restart").length - 1).toBe(1);
    } finally {
      tg.stop();
    }
  });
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
      expect(statSync(dirname(envFile)).mode & 0o777).toBe(0o700);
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

  async function pairedSetup(input: string[], panes?: string[]) {
    setupShims({ uname: "Linux", panes });
    const files = writeExisting();
    writeFileSync(files.relayEnv, "TG_TARGET=\nVOICE_BACKEND=none\n");
    for (const d of ["agent", "shell"]) {
      mkdirSync(join(home, d));
      writeFileSync(join(home, d, "CLAUDE.md"), `# ${d}\n`);
    }
    const tg = fakeTelegram();
    try {
      const r = await runInstall(["--setup"], input, env(tg.url));
      return { ...r, sent: tg.sent, relayEnv: readFileSync(files.relayEnv, "utf8") };
    } finally {
      tg.stop();
    }
  }

  test("Enter takes the only pane that runs a known agent", async () => {
    const r = await pairedSetup(["", "", "-"]);
    expect(r.code).toBe(0);
    expect(r.relayEnv).toContain("TG_TARGET=work:0.0\n");
    expect(r.out).toContain("work:1.0  bash  (this pane - setup shell)");
    expect(r.err).toContain(`skip [${home}/agent/CLAUDE.md]`);
    expect(r.out).toContain("VOICE_BACKEND is none");
  });

  test("Enter takes the launcher when no pane runs a known agent, and nothing when more than one does", async () => {
    const none = await pairedSetup(["", "", "-"], ["work:0.0  vim", "work:1.0  bash"]);
    expect(none.code).toBe(0);
    expect(none.err).toContain("[launcher]: ");
    expect(none.relayEnv).toContain("TG_TARGET=launcher\n");
    rmSync(join(home, "agent"), { recursive: true });
    rmSync(join(home, "shell"), { recursive: true });
    const two = await pairedSetup(["", ""], ["work:0.0  claude", "work:1.0  bash", "work:2.0  codex"]);
    expect(two.code).toBe(1);
    expect(two.relayEnv).toContain("TG_TARGET=\n");
  });

  test("L chooses the launcher: TG_TARGET=launcher, tgrelay linked, and the messages say to start the agent with tgrelay", async () => {
    const r = await pairedSetup(["", "L", "-"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("L) The launcher: start your agent with tgrelay");
    expect(r.relayEnv).toContain("TG_TARGET=launcher\n");
    const link = join(home, ".local", "bin", "tgrelay");
    expect(readlinkSync(link)).toBe(join(ROOT, "bin", "tgrelay"));
    expect(r.sent.map((s) => s.text)).toEqual(["Relay connected. Messages you send here now go to the agent you start with tgrelay."]);
    expect(r.out).toContain("Start your agent with tgrelay, for example: tgrelay claude");
  });

  test("the launcher is refused while the firstmate extra is on", async () => {
    setupShims({ uname: "Linux" });
    const files = writeExisting();
    writeFileSync(files.relayEnv, "TG_TARGET=\nTG_FIRSTMATE=on\n");
    const tg = fakeTelegram();
    try {
      const r = await runInstall(["--setup"], ["", "launcher", "1", "-"], env(tg.url));
      expect(r.code).toBe(0);
      expect(r.err).toContain("The launcher needs TG_BACKEND=tmux and the firstmate extra off");
      expect(readFileSync(files.relayEnv, "utf8")).toContain("TG_TARGET=work:0.0\n");
    } finally {
      tg.stop();
    }
  });

  test("the setup's own pane needs an explicit yes, however it is named", async () => {
    const r = await pairedSetup(["", "2", "", "work:1", "n", "%1", "y", "-"]);
    expect(r.code).toBe(0);
    expect(r.err.split("is the pane this setup runs in").length - 1).toBe(3);
    expect(r.relayEnv).toContain("TG_TARGET=%1\n");
    expect(r.err).toContain(`skip [${home}/shell/CLAUDE.md]`);
  });

  test("an unknown number is asked again, and a missing pane needs an explicit yes", async () => {
    const r = await pairedSetup(["", "4", "08", "wrok:0", "n", "wrok:0", "y", ""]);
    expect(r.code).toBe(0);
    expect(r.err).toContain("4 is not a number in the list");
    expect(r.err).toContain("08 is not a number in the list");
    expect(r.err).toContain("tmux has no pane wrok:0 now");
    expect(r.relayEnv).toContain("TG_TARGET=wrok:0\n");
    expect(r.err).toContain("or press Enter to skip");
  });

  test("a number that names a tmux session is saved as that session", async () => {
    const r = await pairedSetup(["", "7", "-"]);
    expect(r.code).toBe(0);
    expect(r.relayEnv).toContain("TG_TARGET=7:\n");
  });

  test("a directory is asked again for the rule, and a failed append does not end the setup", async () => {
    const r = await pairedSetup(["", "", `${home}/agent`, `${home}/agent/CLAUDE.md/nested.md`, "y"]);
    expect(r.code).toBe(0);
    expect(r.err).toContain(`${home}/agent is a directory`);
    expect(r.out).toContain("rule: skipped");
    expect(r.out).toContain("Done.");
  });

  test("a service that cannot start is reported, and the setup still reaches the reply rule", async () => {
    setupShims({ uname: "Linux" });
    writeExisting();
    shim("systemctl", `case "$*" in *restart*|*is-active*) exit 1 ;; esac`);
    const tg = fakeTelegram();
    try {
      const r = await runInstall(["--setup"], ["", "", ""], env(tg.url));
      expect(r.code).toBe(0);
      expect(r.out).toContain("service: did not start");
      expect(r.out).toContain("logs: journalctl");
      expect(r.out).toContain("rule: skipped");
      expect(tg.sent).toEqual([]);
    } finally {
      tg.stop();
    }
  });

  test("refuses while the Claude Code Telegram plugin poller runs", async () => {
    setupShims({ uname: "Linux" });
    const channel = join(home, ".claude", "channels", "telegram");
    mkdirSync(channel, { recursive: true });
    writeFileSync(join(channel, "bot.pid"), `${process.pid}\n`);
    const r = await runInstall(["--setup"], [], env());
    expect(r.code).toBe(1);
    expect(r.err).toContain("Claude Code Telegram plugin poller is running");
    expect(existsSync(join(channel, ".env"))).toBe(false);
  });
});

describe("install.sh when tmux is missing", () => {
  function packageManagers(): void {
    shim("sudo", `echo "sudo $*" >> "${calls}"; exec "$@"`);
    shim(
      "apt-get",
      `echo "apt-get $*" >> "${calls}"
[ "$1" != install ] || { cp "${shims}/tmux.pending" "${shims}/tmux"; chmod +x "${shims}/tmux"; }`,
    );
    shim(
      "brew",
      `echo "brew $*" >> "${calls}"
[ "$1" != install ] || { cp "${shims}/tmux.pending" "${shims}/tmux"; chmod +x "${shims}/tmux"; }`,
    );
  }

  test("Linux: --setup names the sudo command, installs tmux after a yes, then lists the panes", async () => {
    setupShims({ uname: "Linux", tmux: false });
    packageManagers();
    writeExisting();
    const tg = fakeTelegram();
    try {
      const r = await runInstall(["--setup"], ["", "y", "", ""], noTmux(env(tg.url)));
      expect(r.code).toBe(0);
      expect(r.out).toContain("tmux is not installed");
      expect(r.out).toContain("sudo apt-get update && sudo apt-get install -y tmux (as administrator, through sudo");
      expect(r.err).toContain("Install tmux now? [Y/n]");
      const log = readFileSync(calls, "utf8");
      expect(log).toContain("sudo apt-get update\n");
      expect(log).toContain("sudo apt-get install -y tmux\n");
      expect(r.out).toContain("tmux: installed");
      expect(r.out).toContain("1) work:0.0  claude");
    } finally {
      tg.stop();
    }
  });

  test("Linux: no means nothing is installed, and the setup goes on", async () => {
    setupShims({ uname: "Linux", tmux: false });
    packageManagers();
    writeExisting();
    const tg = fakeTelegram();
    try {
      const r = await runInstall(["--setup"], ["", "n", "", "y", ""], noTmux(env(tg.url)));
      expect(r.code).toBe(0);
      expect(r.out).toContain("tmux: not installed. Install it before you use the relay.");
      expect(readFileSync(calls, "utf8")).not.toMatch(/apt-get|sudo/);
      expect(existsSync(join(shims, "tmux"))).toBe(false);
    } finally {
      tg.stop();
    }
  });

  test("macOS: --setup installs tmux with Homebrew after a yes", async () => {
    setupShims({ uname: "Darwin", tmux: false });
    packageManagers();
    writeExisting();
    const tg = fakeTelegram();
    try {
      const r = await runInstall(["--setup"], ["", "y", "", ""], noTmux(env(tg.url)));
      expect(r.code).toBe(0);
      expect(r.out).toContain("It can be installed with: brew install tmux\n");
      const log = readFileSync(calls, "utf8");
      expect(log).toContain("brew install tmux\n");
      expect(log).not.toContain("sudo");
      expect(r.out).toContain("tmux: installed");
    } finally {
      tg.stop();
    }
  });

  test("plain install only says how to install tmux, and runs no package manager", async () => {
    setupShims({ uname: "Linux", tmux: false });
    packageManagers();
    const r = await runInstall([], [], noTmux(env()));
    expect(r.code).toBe(0);
    expect(r.out).toContain("tmux: not installed");
    expect(r.out).toContain("Or install it yourself: sudo apt-get update && sudo apt-get install -y tmux");
    expect(readFileSync(calls, "utf8")).not.toMatch(/apt-get|sudo|brew/);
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

describe("run from another project's folder", () => {
  for (const [name, argv, input] of [
    ["tg-reply", [join(ROOT, "bin", "tg-reply"), "secret answer"], ""],
    ["the guided setup", ["bash", join(ROOT, "install.sh"), "--setup"], "y\n"],
  ] as const) {
    test(`${name} ignores that folder's .env and bunfig.toml`, async () => {
      setupShims();
      writeExisting();
      const project = hostileProject(join(home, "project"));
      try {
        const proc = Bun.spawn([...argv], {
          cwd: project.dir,
          env: env(undefined, project.env),
          stdin: Buffer.from(input),
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(await proc.exited).toBe(1);
        expect(project.attacker.sent).toEqual([]);
        expect(project.proxied[0]).toStartWith("CONNECT api.telegram.org:443 ");
        expect(project.preloadRan()).toBe(false);
      } finally {
        project.stop();
      }
    });
  }
});

describe("install.sh on other platforms", () => {
  test("macOS: --now writes the launchd agent and loads it, and again while it is loaded", async () => {
    setupShims({ uname: "Darwin" });
    const r = await runInstall(["--now"], [], env());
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

    const again = await runInstall(["--now"], [], env());
    expect(again.err).toBe("");
    expect(again.code).toBe(0);
    expect(existsSync(`${calls}.loaded`)).toBe(true);
  });

  test("macOS: plain install writes the config but no agent that launchd would start at login", async () => {
    setupShims({ uname: "Darwin" });
    const r = await runInstall([], [], env());
    expect(r.code).toBe(0);
    expect(existsSync(join(home, ".config", "telegram-relay", "relay.env"))).toBe(true);
    expect(existsSync(join(home, "Library", "LaunchAgents"))).toBe(false);
    expect(r.out).toContain("./install.sh --now");
    expect(readFileSync(calls, "utf8")).toBe("");
  });

  for (const name of ["MINGW64_NT-10.0-19045", "MSYS_NT-10.0", "CYGWIN_NT-10.0"]) {
    test(`native Windows (${name}) is refused with WSL2 steps`, async () => {
      setupShims({ uname: name });
      const r = await runInstall(["--setup"], [], env());
      expect(r.code).toBe(1);
      expect(r.err).toContain("native Windows is not supported");
      expect(r.err).toContain("wsl --install");
      expect(existsSync(join(home, ".config"))).toBe(false);
    });
  }
});
