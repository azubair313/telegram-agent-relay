// The launcher, `tgrelay <command> [args...]`: starts a terminal agent in a named tmux session,
// or reuses that session when it is already running, and records the session's name in the
// relay's state directory. bin/tgrelay then attaches the terminal to the session.
//
// With TG_TARGET=launcher the relay follows that record (LauncherSession below). It reads the
// record on every delivery and finds the agent's pane in the named session, so an agent restarted
// through the launcher is found again without running the setup.
//
//   bun run src/launcher.ts <caller's folder> <command> [args...]   (stdin: the caller's `export -p`)
//
// Messages go to stderr. stdout carries only the session name, and only when bin/tgrelay should
// attach to it: not for --help.

import { accessSync, constants, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isCompiled } from "./app-files.ts";
import { LAUNCHER_TARGET, launcherRecordFile, readLauncherSettings } from "./config.ts";
import { PROFILE_NAMES, PROFILES, profileForCommand, type AgentProfile, type ProfileName } from "./profiles.ts";
import type { ComposerState, PrimarySession } from "./session.ts";
import { runTmux, TmuxSession, type TmuxRunner, type TmuxSessionOptions } from "./tmux.ts";

/** What the launcher writes and the relay follows. */
export interface LauncherRecord {
  /** tmux session name. */
  session: string;
  /** Profile chosen from the command's program name. */
  profile: ProfileName | "generic";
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
  return { session: v.session, profile };
}

export function writeLauncherRecord(stateDir: string, record: LauncherRecord): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = launcherRecordFile(stateDir);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/** Session option naming the agent's pane as "<pane id> <pid>". It ends with the tmux session. */
const AGENT_OPTION = "@tgrelay_agent";

/** The id of the session's agent pane while the agent runs in it, or null. */
async function agentPane(tmux: TmuxRunner, session: string): Promise<string | null> {
  const format = `#{?pane_dead,dead,live} #{pane_id} #{pane_pid} #{${AGENT_OPTION}}`;
  const r = await tmux(["list-panes", "-s", "-t", `=${session}:`, "-F", format]);
  if (r.code !== 0) return null;
  for (const line of r.stdout.split("\n")) {
    const [state, id, pid, agentId, agentPid] = line.split(" ");
    if (state === "live" && id && id === agentId && pid === agentPid) return id;
  }
  return null;
}

/**
 * Runs in the agent's pane: replaces the tmux server's environment with the caller's, keeping
 * what tmux sets for the pane, then becomes the agent. The environment comes from a private file,
 * so its values never appear in process arguments.
 */
const START_AGENT = `
set -- "$(declare -p TMUX TMUX_PANE TERM TERM_PROGRAM TERM_PROGRAM_VERSION 2>/dev/null)" "$@"
unset $(compgen -e) 2>/dev/null
. "$2" 2>/dev/null
eval "$1"
rm -f -- "$2"
shift 2
exec -- "$@"
`;

/** How long a new agent must keep running before it counts as started. */
const START_CHECK_MS = 1_000;

export interface LaunchDeps {
  tmux: TmuxRunner;
  /** Directory the agent starts in. */
  cwd: string;
  /** The caller's environment, as bash's `export -p` prints it. */
  environment: string;
  stateDir: string;
  /** True when the program can be run. */
  runnable: (program: string) => boolean;
  sleep: (ms: number) => Promise<void>;
}

export interface LaunchResult {
  session: string;
  profile: ProfileName | "generic";
  /** The agent was already running, so the command was not started again. */
  reused: boolean;
}

function usable(path: string, mode: number): boolean {
  try {
    accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
}

/** Start the agent in its tmux session. Throws when it does not keep running. */
async function startAgent(session: string, command: string[], d: LaunchDeps): Promise<void> {
  mkdirSync(d.stateDir, { recursive: true, mode: 0o700 });
  const envFile = resolve(d.stateDir, `launcher-env.${process.pid}`);
  try {
    writeFileSync(envFile, d.environment, { mode: 0o600 });
    const open = (await d.tmux(["has-session", "-t", `=${session}`])).code === 0;
    const where = open ? ["new-window", "-t", `=${session}:`] : ["new-session", "-d", "-s", session];
    const r = await d.tmux(
      [...where, "-P", "-F", "#{pane_id} #{pane_pid}", "--", "bash", "-c", START_AGENT, "tgrelay", envFile, ...command],
      d.cwd,
    );
    if (r.code !== 0) throw new Error(`tmux could not start session ${session}: ${r.stderr || `exit ${r.code}`}`);
    await d.tmux(["set-option", "-t", `=${session}:`, AGENT_OPTION, r.stdout.trim()]);
    await d.sleep(START_CHECK_MS);
    if ((await agentPane(d.tmux, session)) === null) {
      throw new Error(`${command[0]} exited immediately. Run the same command without tgrelay to see its output.`);
    }
  } catch (err) {
    rmSync(envFile, { force: true });
    throw err;
  }
}

/** Start the agent in its tmux session, or reuse the running agent, and record it for the relay. */
export async function launch(command: string[], d: LaunchDeps): Promise<LaunchResult> {
  const program = command[0];
  if (!program) throw new Error("give the agent command to start, e.g. tgrelay claude");
  const session = sessionNameFor(program);
  const profile = profileForCommand(program);
  const reused = (await agentPane(d.tmux, session)) !== null;
  if (!reused) {
    if (!usable(`${d.cwd}/.`, constants.R_OK | constants.X_OK)) {
      throw new Error(`cannot start in ${d.cwd}: the folder is missing or cannot be read. Change to another folder and try again.`);
    }
    if (!d.runnable(program)) throw new Error(`command not found: ${program}`);
    await startAgent(session, command, d);
  }
  writeLauncherRecord(d.stateDir, { session, profile });
  return { session, profile, reused };
}

export interface LauncherSessionOptions extends Omit<TmuxSessionOptions, "profile"> {
  /** The launcher's record file. */
  recordFile: string;
  /** TG_PROFILE: "auto" takes the profile from the record; anything else overrides it. */
  profile: AgentProfile | null | "auto";
}

/**
 * The agent session for TG_TARGET=launcher: the agent's pane in the tmux session named in the
 * launcher's record. Both are looked up again on every call, so an agent restarted through the
 * launcher is reached again, and a session whose agent has exited is not.
 */
export class LauncherSession implements PrimarySession {
  private following: string | null = null;

  constructor(private readonly opts: LauncherSessionOptions) {}

  /** The agent's pane now, or null when there is no record or the agent is not running. */
  private async follow(): Promise<TmuxSession | null> {
    const rec = readLauncherRecord(this.opts.recordFile);
    if (!rec) {
      if (this.following) this.opts.log?.("launcher: no session recorded; start the agent with tgrelay");
      this.following = null;
      return null;
    }
    const profile =
      this.opts.profile !== "auto" ? this.opts.profile : rec.profile === "generic" ? null : PROFILES[rec.profile];
    const following = `${rec.session}, profile ${profile ? profile.name : "generic"}`;
    if (this.following !== following) this.opts.log?.(`launcher: following tmux session ${following}`);
    this.following = following;
    const pane = await agentPane(this.opts.tmux, rec.session);
    return pane === null ? null : new TmuxSession(pane, { ...this.opts, profile });
  }

  async exists(): Promise<boolean> {
    return (await this.follow()) !== null;
  }

  async composer(): Promise<ComposerState> {
    return (await (await this.follow())?.composer()) ?? "unknown";
  }

  async send(text: string): Promise<boolean> {
    return (await (await this.follow())?.send(text)) ?? false;
  }
}

// --- Command line -------------------------------------------------------------

const USAGE = `usage: tgrelay <agent command> [arguments...]

Starts the agent in its own tmux session (tgrelay-<name>), or returns to that session when it is
already running, and points the relay at it. Examples: tgrelay claude, tgrelay codex, tgrelay aider.

The relay follows the session started or reused last, when relay.env has TG_TARGET=launcher.
Leave the session running with Ctrl-b then d; run the same command again to come back.`;

function runnable(program: string, cwd: string): boolean {
  if (!program.includes("/")) return Bun.which(program, { cwd }) !== null;
  return usable(resolve(cwd, program), constants.X_OK);
}

export async function main([cwd = "", ...command]: string[]): Promise<number> {
  const first = command[0];
  if (first === undefined) {
    console.error(USAGE);
    return 1;
  }
  if (first === "-h" || first === "--help") {
    console.error(USAGE);
    return 0;
  }
  if (first.startsWith("-")) {
    console.error(`tgrelay: unknown option ${first}\n\n${USAGE}`);
    return 1;
  }

  const { stateDir, target } = readLauncherSettings(process.env.HOME ?? homedir());
  const setup = isCompiled() ? "telegram-relay setup" : `${join(import.meta.dir, "..", "install.sh")} --setup`;

  let result: LaunchResult;
  try {
    result = await launch(command, {
      tmux: runTmux,
      cwd,
      environment: await Bun.stdin.text(),
      stateDir,
      runnable: (p) => runnable(p, cwd),
      sleep: (ms) => Bun.sleep(ms),
    });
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
  console.error("tgrelay: to leave the agent running and close this view, press Ctrl-b, then d.");
  console.log(session);
  return 0;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
