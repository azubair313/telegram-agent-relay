// The launcher (tgrelay) and the relay's TG_TARGET=launcher session. The unit tests use a fake
// tmux server. The last tests run real tmux on a private socket directory (TMUX_TMPDIR), so they
// never touch the tmux server of the user running them.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configProblem, launcherRecordFile, loadConfig, readLauncherSettings } from "../src/config.ts";
import { launch, LauncherSession, readLauncherRecord, sessionNameFor, writeLauncherRecord } from "../src/launcher.ts";
import { PROFILES, profileForCommand } from "../src/profiles.ts";
import type { TmuxResult, TmuxRunner } from "../src/tmux.ts";

const ROOT = join(import.meta.dir, "..");
const CLAUDE_IDLE = "⏺ Done.\n╭──────────╮\n│ >        │\n╰──────────╯";
const CODEX_IDLE = "OpenAI Codex\n› Ask Codex to do anything";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tg-launcher-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface FakePane {
  id: string;
  pid: number;
  command: string[];
  screen: string;
  typed: string[];
  keys: string[];
}

/**
 * A fake tmux server: sessions by name, each with one pane. Targets are "=name", "=name:" or a
 * pane id. A session that is killed and started again under the same name gets a new pane id.
 */
class FakeTmux {
  sessions = new Map<string, FakePane>();
  /** The folder the last session was started in. */
  startedIn: string | undefined;
  /** The session option that marks the agent's pane. */
  agents = new Map<string, string>();
  /** Commands that exit as soon as they start. */
  failing = false;
  calls: string[][] = [];
  private next = 0;

  start(name: string, command: string[], screen = CLAUDE_IDLE): FakePane {
    const n = this.next++;
    const pane: FakePane = { id: `%${n}`, pid: 1000 + n, command, screen, typed: [], keys: [] };
    this.sessions.set(name, pane);
    this.agents.set(name, `${pane.id} ${pane.pid}`);
    return pane;
  }

  private pane(target: string): FakePane | undefined {
    if (target.startsWith("%")) return [...this.sessions.values()].find((p) => p.id === target);
    const m = /^=([^:]+):?$/.exec(target);
    return m ? this.sessions.get(m[1]!) : undefined;
  }

  run: TmuxRunner = async (args, cwd) => {
    this.calls.push(args);
    const ok = (stdout = ""): TmuxResult => ({ code: 0, stdout, stderr: "" });
    const t = args[args.indexOf("-t") + 1] ?? "";
    switch (args[0]) {
      case "has-session":
        return this.pane(t) ? ok() : { code: 1, stdout: "", stderr: `can't find session: ${t}` };
      case "new-session": {
        const name = args[args.indexOf("-s") + 1]!;
        if (this.sessions.has(name)) return { code: 1, stdout: "", stderr: `duplicate session: ${name}` };
        const run = args.slice(args.indexOf("--") + 1);
        const pane = this.start(name, run.slice(run.indexOf("tgrelay") + 2));
        this.agents.delete(name);
        this.startedIn = cwd;
        if (this.failing) this.sessions.delete(name);
        return ok(`${pane.id} ${pane.pid}\n`);
      }
      case "set-option": {
        if (!this.pane(t)) return { code: 1, stdout: "", stderr: "no such session" };
        this.agents.set(t.slice(1, -1), args.at(-1)!);
        return ok();
      }
      case "list-panes": {
        const p = this.pane(t);
        if (!p) return { code: 1, stdout: "", stderr: "can't find session" };
        return ok(`live ${p.id} ${p.pid} ${this.agents.get(t.slice(1, -1)) ?? ""}\n`);
      }
      case "display-message": {
        // Like tmux, an unknown target prints an empty line and still exits 0.
        const p = this.pane(t);
        if (!p) return ok("\n");
        return ok(args.at(-1) === "#{pane_current_command}" ? `${p.command[0]}\n` : `${p.id}\n`);
      }
      case "capture-pane": {
        const p = this.pane(t);
        return p ? ok(p.screen) : { code: 1, stdout: "", stderr: "can't find session" };
      }
      case "send-keys": {
        const p = this.pane(t);
        if (!p) return { code: 1, stdout: "", stderr: "can't find session" };
        if (args.includes("-l")) p.typed.push(args.at(-1)!);
        else p.keys.push(args.at(-1)!);
        return ok();
      }
      default:
        return { code: 1, stdout: "", stderr: "unknown command" };
    }
  };
}

function deps(tmux: FakeTmux, runnable: (p: string) => boolean = () => true) {
  return { tmux: tmux.run, cwd: dir, environment: "", stateDir: join(dir, "state"), runnable, sleep: async () => {} };
}

function relaySession(tmux: FakeTmux | TmuxRunner, profile: ConstructorParameters<typeof LauncherSession>[0]["profile"] = "auto", log?: (l: string) => void) {
  return new LauncherSession({
    recordFile: launcherRecordFile(join(dir, "state")),
    profile,
    stableMs: 1500,
    tmux: typeof tmux === "function" ? tmux : tmux.run,
    sleep: async () => {},
    settleMs: 0,
    log,
  });
}

describe("launcher: names and profiles", () => {
  test("the session is named after the program, never its arguments or path", () => {
    expect(sessionNameFor("claude")).toBe("tgrelay-claude");
    expect(sessionNameFor("/usr/local/bin/codex")).toBe("tgrelay-codex");
    expect(sessionNameFor("my.agent:v2")).toBe("tgrelay-my-agent-v2");
    expect(sessionNameFor("...")).toBe("tgrelay-agent");
  });

  test("the profile comes from the program, and an unknown program falls back to generic", () => {
    expect(profileForCommand("claude")).toBe("claude-code");
    expect(profileForCommand("/opt/bin/codex")).toBe("codex");
    expect(profileForCommand("gemini")).toBe("gemini");
    expect(profileForCommand("opencode")).toBe("opencode");
    expect(profileForCommand("aider")).toBe("aider");
    expect(profileForCommand("cursor-agent")).toBe("cursor");
    expect(profileForCommand("npx")).toBe("generic");
    expect(profileForCommand("bash")).toBe("generic");
  });
});

describe("launcher: starting and reusing a session", () => {
  test("starts the command in a new detached session in the current directory, and records it", async () => {
    const tmux = new FakeTmux();
    const r = await launch(["claude", "--resume"], deps(tmux));
    expect(r).toEqual({ session: "tgrelay-claude", profile: "claude-code", reused: false });
    const start = tmux.calls.find((c) => c[0] === "new-session")!;
    expect(start.slice(0, 4)).toEqual(["new-session", "-d", "-s", "tgrelay-claude"]);
    expect(tmux.startedIn).toBe(dir);
    expect(tmux.sessions.get("tgrelay-claude")!.command).toEqual(["claude", "--resume"]);
    const file = launcherRecordFile(join(dir, "state"));
    expect(readLauncherRecord(file)).toEqual({ session: "tgrelay-claude", profile: "claude-code" });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "state")).mode & 0o777).toBe(0o700);
  });

  test("reuses a running session: the command is not started a second time", async () => {
    const tmux = new FakeTmux();
    const pane = tmux.start("tgrelay-codex", ["codex"], CODEX_IDLE);
    const r = await launch(["codex"], deps(tmux));
    expect(r).toEqual({ session: "tgrelay-codex", profile: "codex", reused: true });
    expect(tmux.calls.some((c) => c[0] === "new-session")).toBe(false);
    expect(tmux.sessions.get("tgrelay-codex")).toBe(pane);
    expect(readLauncherRecord(launcherRecordFile(join(dir, "state")))?.session).toBe("tgrelay-codex");
  });

  test("an unknown program gets the generic profile", async () => {
    const r = await launch(["my-agent"], deps(new FakeTmux()));
    expect(r.profile).toBe("generic");
    expect(readLauncherRecord(launcherRecordFile(join(dir, "state")))?.profile).toBe("generic");
  });

  test("a command that cannot be found starts nothing and leaves the record alone", async () => {
    const tmux = new FakeTmux();
    writeLauncherRecord(join(dir, "state"), { session: "tgrelay-claude", profile: "claude-code" });
    await expect(launch(["claud"], deps(tmux, () => false))).rejects.toThrow("command not found: claud");
    expect(tmux.sessions.size).toBe(0);
    expect(readLauncherRecord(launcherRecordFile(join(dir, "state")))?.session).toBe("tgrelay-claude");
  });

  test("a command that exits immediately is an error, and leaves the record alone and no environment file", async () => {
    const tmux = new FakeTmux();
    tmux.failing = true;
    writeLauncherRecord(join(dir, "state"), { session: "tgrelay-claude", profile: "claude-code" });
    await expect(launch(["codex", "--bad"], deps(tmux))).rejects.toThrow("codex exited immediately");
    expect(readdirSync(join(dir, "state"))).toEqual(["launcher.json"]);
    expect(readLauncherRecord(launcherRecordFile(join(dir, "state")))?.session).toBe("tgrelay-claude");
  });

  test.each(["has-session", "new-session", "set-option", "list-panes"])("an error thrown by tmux %s leaves no environment file", async (failing) => {
    const tmux = new FakeTmux();
    let written = false;
    const d = deps(tmux);
    d.tmux = async (args, cwd) => {
      written ||= existsSync(d.stateDir) && readdirSync(d.stateDir).length > 0;
      if (written && args[0] === failing) throw new Error("spawn failed");
      return tmux.run(args, cwd);
    };
    await expect(launch(["claude"], d)).rejects.toThrow("spawn failed");
    expect(written).toBe(true);
    expect(readdirSync(d.stateDir)).toEqual([]);
  });

  test("no command is an error", async () => {
    await expect(launch([], deps(new FakeTmux()))).rejects.toThrow("give the agent command");
  });
});

describe("relay: TG_TARGET=launcher", () => {
  test("follows the session by name: after the agent restarts in a new pane, messages reach the new pane", async () => {
    const tmux = new FakeTmux();
    await launch(["claude"], deps(tmux));
    const first = tmux.sessions.get("tgrelay-claude")!;
    const s = relaySession(tmux);
    expect(await s.exists()).toBe(true);
    expect(await s.send("before")).toBe(true);
    expect(first.typed).toEqual(["before"]);

    // The agent exits, so its session ends, and the relay reports it as not running.
    tmux.sessions.delete("tgrelay-claude");
    expect(await s.exists()).toBe(false);
    expect(await s.send("while down")).toBe(false);

    // Restarted through the launcher: same name, new pane id. No setup, no relay restart.
    await launch(["claude"], deps(tmux));
    const second = tmux.sessions.get("tgrelay-claude")!;
    expect(second.id).not.toBe(first.id);
    expect(await s.exists()).toBe(true);
    expect(await s.composer()).toBe("empty");
    expect(await s.send("after")).toBe(true);
    expect(second.typed).toEqual(["after"]);
    expect(second.keys).toEqual(["Enter"]);
  });

  test("follows a later launch of another agent, with that agent's profile", async () => {
    const tmux = new FakeTmux();
    const lines: string[] = [];
    await launch(["claude"], deps(tmux));
    const s = relaySession(tmux, "auto", (l) => lines.push(l));
    expect(await s.composer()).toBe("empty");
    tmux.start("tgrelay-codex", ["codex"], CODEX_IDLE);
    await launch(["codex"], deps(tmux));
    expect(await s.composer()).toBe("empty");
    expect(await s.send("hi")).toBe(true);
    expect(tmux.sessions.get("tgrelay-codex")!.typed).toEqual(["hi"]);
    expect(tmux.sessions.get("tgrelay-claude")!.typed).toEqual([]);
    expect(lines).toEqual([
      "launcher: following tmux session tgrelay-claude, profile claude-code",
      "launcher: following tmux session tgrelay-codex, profile codex",
    ]);
  });

  test("a generic session waits for a stable screen, and TG_PROFILE overrides the launcher's profile", async () => {
    const tmux = new FakeTmux();
    await launch(["my-agent"], deps(tmux));
    const pane = tmux.sessions.get("tgrelay-my-agent")!;
    pane.screen = "$ my-agent ready";
    const lines: string[] = [];
    expect(await relaySession(tmux, "auto", (l) => lines.push(l)).composer()).toBe("empty");
    expect(lines).toEqual(["launcher: following tmux session tgrelay-my-agent, profile generic"]);
    // The generic mode reads the screen twice; a profile reads it once.
    expect(tmux.calls.filter((c) => c[0] === "capture-pane").length).toBe(2);

    const forced: string[] = [];
    pane.screen = CLAUDE_IDLE;
    expect(await relaySession(tmux, PROFILES["claude-code"], (l) => forced.push(l)).composer()).toBe("empty");
    expect(forced).toEqual(["launcher: following tmux session tgrelay-my-agent, profile claude-code"]);
  });

  test("with no record, or an unusable one, nothing is reachable and nothing is typed", async () => {
    const tmux = new FakeTmux();
    tmux.start("tgrelay-claude", ["claude"]);
    const s = relaySession(tmux);
    expect(await s.exists()).toBe(false);
    expect(await s.composer()).toBe("unknown");
    expect(await s.send("x")).toBe(false);
    writeLauncherRecord(join(dir, "state"), { session: "bad name;rm", profile: "generic" });
    expect(await s.exists()).toBe(false);
    expect(tmux.calls).toEqual([]);
  });

  test("config: launcher needs plain tmux, and relay.env values are read the way the shell reads them", () => {
    const envFile = join(dir, ".env");
    writeFileSync(envFile, "TELEGRAM_BOT_TOKEN=123:abcdefghijklmnopqrstuvwxyz\n");
    const base = { HOME: dir, TG_ENV_FILE: envFile, TG_TARGET: "launcher" };
    expect(configProblem(loadConfig(base))).toBeNull();
    expect(configProblem(loadConfig({ ...base, TG_FIRSTMATE: "on" }))).toContain("TG_TARGET=launcher works only with");
    expect(configProblem(loadConfig({ ...base, TG_BACKEND: "herdr", TG_FIRSTMATE: "off" }))).toContain("needs the firstmate extra");

    const cfg = join(dir, ".config", "telegram-relay");
    const defaults = { stateDir: join(dir, ".local", "state", "telegram-relay"), target: "" };
    expect(readLauncherSettings(dir)).toEqual(defaults);
    mkdirSync(cfg, { recursive: true });
    const read = (text: string) => {
      writeFileSync(join(cfg, "relay.env"), text);
      return readLauncherSettings(dir);
    };
    expect(read("# TG_STATE_DIR=/no\nTG_STATE_DIR=/first\nexport TG_STATE_DIR=\"/x y\"\nTG_TARGET='launcher'\n")).toEqual({
      stateDir: "/x y",
      target: "launcher",
    });
    expect(read("TG_STATE_DIR=$HOME/st\nTG_TARGET=launcher # note\n")).toEqual({ stateDir: join(dir, "st"), target: "launcher" });
    expect(read("TG_STATE_DIR=~/st\nFM_SUPERVISOR_TARGET=firstmate:0\n")).toEqual({ stateDir: join(dir, "st"), target: "firstmate:0" });
    expect(read("TG_TARGET=\nFM_SUPERVISOR_TARGET=firstmate:0\n")).toEqual(defaults);
  });
});

// --- Real tmux, on a private socket directory ----------------------------------

const hasTmux = Bun.which("tmux") !== null;
const socketDir = mkdtempSync(join(tmpdir(), "tg-launcher-tmux-"));

/** The environment for real tmux: a private socket directory, and never the caller's tmux. */
function tmuxEnv(home: string): Record<string, string> {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== "TMUX" && k !== "TMUX_PANE") e[k] = v;
  return { ...e, TMUX_TMPDIR: socketDir, HOME: home };
}

function realTmux(home: string): TmuxRunner {
  return async (args) => {
    const proc = Bun.spawn(["tmux", ...args], { env: tmuxEnv(home), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, stdout, stderr: stderr.trim() };
  };
}

/** Runs bin/tgrelay without a terminal: it starts or reuses the agent, and only the final attach fails. */
async function tgrelay(home: string, args: string[], extra: Record<string, string> = {}, cwd = home): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(["bash", join(ROOT, "bin", "tgrelay"), ...args], {
    env: { ...tmuxEnv(home), ...extra },
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}

afterAll(async () => {
  if (hasTmux) await realTmux(socketDir)(["kill-server"]);
  rmSync(socketDir, { recursive: true, force: true });
});

describe.skipIf(!hasTmux)("tgrelay with real tmux", () => {
  test("starts once, reuses the running session, and the relay reaches it again after a restart", async () => {
    const home = dir;
    const tmux = realTmux(home);
    const recordFile = join(home, ".local", "state", "telegram-relay", "launcher.json");
    // Another session keeps the tmux server up, so a restarted session gets a new pane id.
    await tmux(["new-session", "-d", "-s", "other", "--", "sleep", "60"]);

    const first = await tgrelay(home, ["cat"]);
    expect(first.err).toContain("started cat in tmux session tgrelay-cat (profile generic)");
    expect(first.err).toContain("the relay is not set up yet");
    expect(existsSync(recordFile)).toBe(true);

    const again = await tgrelay(home, ["cat"]);
    expect(again.err).toContain("tgrelay-cat is already running; the command was not started again.");
    const sessions = (await tmux(["list-sessions", "-F", "#{session_name}"])).stdout.trim().split("\n");
    expect(sessions.sort()).toEqual(["other", "tgrelay-cat"]);

    const s = new LauncherSession({
      recordFile,
      profile: "auto",
      stableMs: 100,
      tmux,
      sleep: (ms) => Bun.sleep(ms),
      settleMs: 100,
    });
    expect(await s.exists()).toBe(true);
    expect(await s.send("first message")).toBe(true);
    await Bun.sleep(200);
    expect((await tmux(["capture-pane", "-p", "-t", "=tgrelay-cat:"])).stdout).toContain("first message");
    const paneBefore = (await tmux(["display-message", "-p", "-t", "=tgrelay-cat:", "#{pane_id}"])).stdout.trim();

    // The agent stops: the session ends. Starting it again through the launcher is enough.
    await tmux(["kill-session", "-t", "=tgrelay-cat"]);
    expect(await s.exists()).toBe(false);
    const restarted = await tgrelay(home, ["cat"]);
    expect(restarted.err).toContain("started cat in tmux session tgrelay-cat");
    const paneAfter = (await tmux(["display-message", "-p", "-t", "=tgrelay-cat:", "#{pane_id}"])).stdout.trim();
    expect(paneAfter).not.toBe(paneBefore);
    expect(await s.exists()).toBe(true);
    expect(await s.send("after restart")).toBe(true);
    await Bun.sleep(200);
    expect((await tmux(["capture-pane", "-p", "-t", "=tgrelay-cat:"])).stdout).toContain("after restart");
  }, 20_000);

  test("reads TG_TARGET and TG_STATE_DIR from relay.env, and a missing command starts nothing", async () => {
    const home = dir;
    const cfg = join(home, ".config", "telegram-relay");
    Bun.spawnSync(["mkdir", "-p", cfg]);
    writeFileSync(join(cfg, "relay.env"), `TG_TARGET=launcher\nTG_STATE_DIR=${home}/st\n`);
    const r = await tgrelay(home, ["sleep", "30"]);
    expect(r.err).toContain("the relay now sends your Telegram messages to this session");
    expect(JSON.parse(readFileSync(join(home, "st", "launcher.json"), "utf8"))).toEqual({
      session: "tgrelay-sleep",
      profile: "generic",
    });

    writeFileSync(join(cfg, "relay.env"), `TG_TARGET=work:0\nTG_STATE_DIR=${home}/st\n`);
    const pane = await tgrelay(home, ["sleep", "30"]);
    expect(pane.err).toContain("note: the relay sends messages to work:0, not to this session");

    const missing = await tgrelay(home, ["no-such-agent-xyz"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("tgrelay: command not found: no-such-agent-xyz");
    expect(missing.out).toBe("");
    await realTmux(home)(["kill-session", "-t", "=tgrelay-sleep"]);
  }, 20_000);

  /** A program that writes its environment and arguments to files in its folder, then keeps running. */
  function probe(folder: string, name: string): string {
    mkdirSync(folder, { recursive: true });
    const file = join(folder, name);
    writeFileSync(file, `#!/bin/sh\nenv > "${folder}/env"\nprintf '%s\\n' "$PWD" "$@" > "${folder}/args"\nexec sleep 60\n`);
    chmodSync(file, 0o755);
    return file;
  }

  test("the agent gets the caller's environment, folder and exact arguments, and nothing from the folder's .env", async () => {
    const tmux = realTmux(dir);
    await tmux(["new-session", "-d", "-s", "other", "--", "sleep", "60"]);
    await tmux(["set-environment", "-g", "STALE_KEY", "old"]);
    const project = join(dir, "C#Projects a#{x}b #[y] ##z;");
    mkdirSync(project);
    writeFileSync(join(project, ".env"), `PROJ_SECRET=leak\nTG_STATE_DIR=${dir}/wrong\n`);
    const program = probe(join(dir, "a b"), "agentx");
    const value = "line 1\nit's \"$HOME\" `x`;";
    const r = await tgrelay(dir, [program, "two words", "fix this;", "end\\;"], { MYKEY: value, HERE: "mine" }, project);
    expect(r.err).toContain("in tmux session tgrelay-agentx");
    const env = readFileSync(join(dir, "a b", "env"), "utf8");
    expect(env).toContain(`MYKEY=${value}\n`);
    expect(env).toContain("HERE=mine\n");
    expect(env).toMatch(/^TMUX_PANE=%\d+$/m);
    expect(env).not.toContain("PROJ_SECRET");
    expect(env).not.toContain("STALE_KEY");
    expect(readFileSync(join(dir, "a b", "args"), "utf8")).toBe(`${project}\ntwo words\nfix this;\nend\\;\n`);
    expect(readdirSync(join(dir, ".local", "state", "telegram-relay"))).toEqual(["launcher.json"]);
    expect(existsSync(join(dir, "wrong"))).toBe(false);

    // Without arguments, the program's path still does not go through a shell.
    await tmux(["kill-session", "-t", "=tgrelay-agentx"]);
    expect((await tgrelay(dir, [program], {}, project)).err).toContain("in tmux session tgrelay-agentx");

    // Restarted in a new window of a session that is still open, the agent starts in the caller's folder too.
    const agent = (await tmux(["display-message", "-p", "-t", "=tgrelay-agentx:", "#{pane_id}"])).stdout.trim();
    await tmux(["new-window", "-t", "=tgrelay-agentx:", "--", "sleep", "60"]);
    await tmux(["kill-pane", "-t", agent]);
    rmSync(join(dir, "a b", "args"));
    expect((await tgrelay(dir, [program], {}, project)).err).toContain("started");
    expect(readFileSync(join(dir, "a b", "args"), "utf8")).toBe(`${project}\n`);
    await tmux(["kill-session", "-t", "=tgrelay-agentx"]);
  }, 20_000);

  test("a command that exits immediately is reported, and the relay keeps its session", async () => {
    const r = await tgrelay(dir, ["ls", "--badflag"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("tgrelay: ls exited immediately");
    expect(r.err).not.toContain("started ls");
    expect(existsSync(join(dir, ".local", "state", "telegram-relay", "launcher.json"))).toBe(false);
  }, 20_000);

  test("a start folder that was deleted is reported by name, and starts nothing", async () => {
    const gone = join(dir, "gone");
    mkdirSync(gone);
    const proc = Bun.spawn(["bash", "-c", 'cd "$1" && rmdir "$1" && exec "$2" sleep 60', "sh", gone, join(ROOT, "bin", "tgrelay")], {
      env: tmuxEnv(dir),
      stdout: "pipe",
      stderr: "pipe",
    });
    const err = await new Response(proc.stderr).text();
    expect(await proc.exited).toBe(1);
    expect(err).toContain(`tgrelay: cannot start in ${gone}: the folder is missing or cannot be read.`);
    expect(existsSync(join(dir, ".local", "state", "telegram-relay"))).toBe(false);
  }, 20_000);

  test.each(["off", "on"])("the relay follows the agent's pane, not another window, and a restart works (remain-on-exit %s)", async (remain) => {
    const tmux = realTmux(dir);
    await tmux(["new-session", "-d", "-s", "other", "--", "sleep", "60"]);
    await tmux(["set-option", "-g", "remain-on-exit", remain]);
    await tgrelay(dir, ["cat"]);
    const agent = (await tmux(["display-message", "-p", "-t", "=tgrelay-cat:", "#{pane_id}"])).stdout.trim();
    const shell = (await tmux(["new-window", "-P", "-F", "#{pane_id}", "-t", "=tgrelay-cat:", "--", "sh"])).stdout.trim();
    const screen = async (pane: string) => (await tmux(["capture-pane", "-p", "-t", pane])).stdout;
    const s = new LauncherSession({
      recordFile: join(dir, ".local", "state", "telegram-relay", "launcher.json"),
      profile: "auto",
      stableMs: 100,
      tmux,
      sleep: (ms) => Bun.sleep(ms),
      settleMs: 100,
    });
    expect(await s.send("for the agent")).toBe(true);
    expect(await screen(agent)).toContain("for the agent");
    expect(await screen(shell)).not.toContain("for the agent");

    await tmux(["send-keys", "-t", agent, "C-d"]);
    await Bun.sleep(300);
    expect(await s.exists()).toBe(false);
    expect(await s.composer()).toBe("unknown");
    expect(await s.send("while down")).toBe(false);
    expect(await screen(shell)).not.toContain("while down");

    const again = await tgrelay(dir, ["cat"]);
    expect(again.err).toContain("started cat in tmux session tgrelay-cat");
    expect(await s.send("after restart")).toBe(true);
    expect(await screen("=tgrelay-cat:")).toContain("after restart");
    await tmux(["set-option", "-g", "remain-on-exit", "off"]);
    await tmux(["kill-session", "-t", "=tgrelay-cat"]);
  }, 20_000);
});

test.skipIf(!hasTmux)("a message ending in a semicolon is typed whole", async () => {
  const code = `
    const { runTmux } = await import(${JSON.stringify(join(ROOT, "src", "tmux.ts"))});
    await runTmux(["new-session", "-d", "-s", "semi", "--", "cat"]);
    await runTmux(["send-keys", "-t", "=semi:", "-l", "--", "x = 1;"]);
    await Bun.sleep(300);
    console.log((await runTmux(["capture-pane", "-p", "-t", "=semi:"])).stdout);
    await runTmux(["kill-session", "-t", "=semi"]);`;
  const proc = Bun.spawn([process.execPath, "-e", code], { env: tmuxEnv(dir), stdout: "pipe" });
  expect(await new Response(proc.stdout).text()).toContain("x = 1;");
});
