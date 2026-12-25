// The launcher, `tgrelay <command> [args...]`: starts a terminal agent in a named tmux session,
// or reuses that session when it is already running, and records the session's name in the
// relay's state directory. bin/tgrelay then attaches the terminal to the session.
//
// With TG_TARGET=launcher the relay follows that record (LauncherSession below). It reads the
// record on every delivery and lets tmux resolve the session name to the session's current pane,
// so an agent restarted through the launcher is found again without running the setup.
//
//   bun run src/launcher.ts [-d] <command> [args...]
//
// Messages go to stderr. stdout carries only the session name, and only when bin/tgrelay should
// attach to it: not with -d (--detach), and not for --help.

import { accessSync, constants, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { LAUNCHER_TARGET, launcherRecordFile, readEnvFileValue } from "./config.ts";
import { PROFILE_NAMES, PROFILES, profileForCommand, type AgentProfile, type ProfileName } from "./profiles.ts";
import type { ComposerState, PrimarySession } from "./session.ts";
import { runTmux, TmuxSession, type TmuxRunner, type TmuxSessionOptions } from "./tmux.ts";

/** What the launcher writes and the relay follows. */
export interface LauncherRecord {
  /** tmux session name. */
  session: string;
  /** Profile chosen from the command's program name. */
  profile: ProfileName | "generic";
  /** The command the session was started for, for the logs. */
  command: string[];
}

const SESSION_NAME = /^[A-Za-z0-9_-]+$/;

/** The tmux session name for an agent command: "tgrelay-" and the program's name. */
export function sessionNameFor(program: string): string {
  const base = (program.split("/").pop() ?? "").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return `tgrelay-${base || "agent"}`;
}

/** The record, or null when there is none or it cannot be used. */
export function readLauncherRecord(file: string): LauncherRecord | null {
  let v: Partial<LauncherRecord>;
  try {
    v = JSON.parse(readFileSync(file, "utf8")) as Partial<LauncherRecord>;
  } catch {
    return null;
  }
  if (typeof v.session !== "string" || !SESSION_NAME.test(v.session)) return null;
  const profile =
    typeof v.profile === "string" && (PROFILE_NAMES as readonly string[]).includes(v.profile)
      ? (v.profile as ProfileName)
      : "generic";
  const command = Array.isArray(v.command) ? v.command.filter((a): a is string => typeof a === "string") : [];
  return { session: v.session, profile, command };
}

export function writeLauncherRecord(stateDir: string, record: LauncherRecord): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = launcherRecordFile(stateDir);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

export interface LaunchDeps {
  tmux: TmuxRunner;
  /** Directory the agent starts in. */
  cwd: string;
  stateDir: string;
  /** True when the program can be run. */
  runnable: (program: string) => boolean;
}

export interface LaunchResult {
  session: string;
  profile: ProfileName | "generic";
  /** The session was already running, so the command was not started again. */
  reused: boolean;
}

/** Start the agent in its tmux session, or reuse the running session, and record it for the relay. */
export async function launch(command: string[], d: LaunchDeps): Promise<LaunchResult> {
  const program = command[0];
  if (!program) throw new Error("give the agent command to start, e.g. tgrelay claude");
  const session = sessionNameFor(program);
  const profile = profileForCommand(program);
  const reused = (await d.tmux(["has-session", "-t", `=${session}`])).code === 0;
  if (!reused) {
    if (!d.runnable(program)) throw new Error(`command not found: ${program}`);
    const r = await d.tmux(["new-session", "-d", "-s", session, "-c", d.cwd, "--", ...command]);
    if (r.code !== 0) throw new Error(`tmux could not start session ${session}: ${r.stderr || `exit ${r.code}`}`);
  }
  writeLauncherRecord(d.stateDir, { session, profile, command });
  return { session, profile, reused };
}

export interface LauncherSessionOptions extends Omit<TmuxSessionOptions, "profile"> {
  /** The launcher's record file. */
  recordFile: string;
  /** TG_PROFILE: "auto" takes the profile from the record; anything else overrides it. */
  profile: AgentProfile | null | "auto";
}

/**
 * The agent session for TG_TARGET=launcher: the tmux session named in the launcher's record,
 * read again on every call. The target is the session name, so tmux finds the session's current
 * pane each time, and a session restarted under the same name is reached again.
 */
export class LauncherSession implements PrimarySession {
  private current: { key: string; session: TmuxSession } | null = null;

  constructor(private readonly opts: LauncherSessionOptions) {}

  /** The tmux session the record names now, or null when there is no record. */
  private follow(): TmuxSession | null {
    const rec = readLauncherRecord(this.opts.recordFile);
    if (!rec) {
      if (this.current) this.opts.log?.("launcher: no session recorded; start the agent with tgrelay");
      this.current = null;
      return null;
    }
    const key = `${rec.session}\n${rec.profile}`;
    if (this.current?.key !== key) {
      const profile =
        this.opts.profile !== "auto" ? this.opts.profile : rec.profile === "generic" ? null : PROFILES[rec.profile];
      this.opts.log?.(`launcher: following tmux session ${rec.session}, profile ${profile ? profile.name : "generic"}`);
      this.current = { key, session: new TmuxSession(`=${rec.session}:`, { ...this.opts, profile }) };
    }
    return this.current.session;
  }

  async exists(): Promise<boolean> {
    return (await this.follow()?.exists()) ?? false;
  }

  async composer(): Promise<ComposerState> {
    return (await this.follow()?.composer()) ?? "unknown";
  }

  async send(text: string): Promise<boolean> {
    return (await this.follow()?.send(text)) ?? false;
  }
}

// --- Command line -------------------------------------------------------------

const USAGE = `usage: tgrelay [-d] <agent command> [arguments...]

Starts the agent in its own tmux session (tgrelay-<name>), or returns to that session when it is
already running, and points the relay at it. Examples: tgrelay claude, tgrelay codex, tgrelay aider.

  -d, --detach   start or reuse the session without attaching this terminal to it

The relay follows the session started or reused last, when relay.env has TG_TARGET=launcher.
Leave the session running with Ctrl-b then d; run the same command again to come back.`;

function runnable(program: string, cwd: string): boolean {
  if (!program.includes("/")) return Bun.which(program) !== null;
  try {
    accessSync(resolve(cwd, program), constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function main(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  let detach = false;
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      i++;
      break;
    }
    if (a === "-h" || a === "--help") {
      console.error(USAGE);
      return 0;
    }
    if (a === "-d" || a === "--detach") {
      detach = true;
      continue;
    }
    if (a.startsWith("-")) {
      console.error(`tgrelay: unknown option ${a}\n\n${USAGE}`);
      return 1;
    }
    break;
  }
  const command = argv.slice(i);
  if (command.length === 0) {
    console.error(USAGE);
    return 1;
  }

  const home = env.HOME ?? homedir();
  const relayEnv = join(home, ".config", "telegram-relay", "relay.env");
  const setting = (key: string) => env[key] || readEnvFileValue(relayEnv, key) || "";
  const stateDir = setting("TG_STATE_DIR") || join(home, ".local", "state", "telegram-relay");
  const target = setting("TG_TARGET") || setting("FM_SUPERVISOR_TARGET");
  const setup = `${join(import.meta.dir, "..", "install.sh")} --setup`;

  let result: LaunchResult;
  try {
    result = await launch(command, { tmux: runTmux, cwd: process.cwd(), stateDir, runnable: (p) => runnable(p, process.cwd()) });
  } catch (err) {
    console.error(`tgrelay: ${(err as Error).message}`);
    return 1;
  }
  const { session, profile, reused } = result;
  console.error(
    reused
      ? `tgrelay: ${session} is already running; the command was not started again.`
      : `tgrelay: started ${command[0]} in tmux session ${session} (profile ${profile}).`,
  );
  if (target === LAUNCHER_TARGET) {
    console.error("tgrelay: the relay now sends your Telegram messages to this session.");
  } else if (target === "") {
    console.error(`tgrelay: the relay is not set up yet. Run ${setup} and choose the launcher.`);
  } else {
    console.error(
      `tgrelay: note: the relay sends messages to ${target}, not to this session. To use the launcher, run ` +
        `${setup} and choose it, or set TG_TARGET=${LAUNCHER_TARGET} in relay.env and restart the relay.`,
    );
  }
  if (detach) {
    console.error(`tgrelay: left it running in the background. Run tgrelay ${command[0]} to open it.`);
    return 0;
  }
  console.error("tgrelay: to leave the agent running and close this view, press Ctrl-b, then d.");
  console.log(session);
  return 0;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2), process.env));
}
