// Runtime configuration. The bot token is read from the Telegram channel's
// .env file at runtime and is never printed, logged or written anywhere else.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { appDir } from "./app-files.ts";
import { PROFILE_CHOICES, PROFILE_NAMES } from "./profiles.ts";

const TELEGRAM_API = "https://api.telegram.org";

export interface Config {
  /** Bot token. Never log it; use redact() on any text that may contain it. */
  token: string;
  /** Telegram channel access file; allowFrom lists the one admitted user id. */
  accessFile: string;
  /** True when the firstmate extra is on: inbox fallback, /status, firstmate's pane helpers. */
  firstmate: boolean;
  /** Firstmate home whose bin/ this relay uses when the firstmate extra is on. Read-only. */
  fmHome: string;
  /**
   * Pane or endpoint of the agent session: a tmux target such as firstmate:0, a herdr endpoint,
   * or "launcher" to follow the session that `tgrelay <command>` started last.
   */
  target: string;
  /** Session backend: tmux (default) or, with the firstmate extra, any backend firstmate supports. */
  backend: string;
  /** TG_PROFILE: auto, a profile name, or generic. */
  profile: string;
  /** Generic profile: how long the screen must stay unchanged before it counts as idle. */
  stableMs: number;
  /** Directory holding offset, pending-reply and pid files. Outside the repo. */
  stateDir: string;
  /** Private folder for files sent from Telegram: one YYYY-MM-DD sub-folder per day. */
  filesDir: string;
  /** Claude Code Telegram plugin pid file; a live poller there blocks startup. */
  pluginPidFile: string;
  /** This project's bin/tg-session.sh helper, used only with the firstmate extra. */
  sessionHelper: string;
  /** Bot API server: always api.telegram.org outside the tests. */
  apiBase: string;
  /** TG_GROUP_IDS: groups where the owner's mentions of the bot reach the agent. Empty: groups are off. */
  groupIds: number[];
  /** TG_GROUP_ACK: post a short acknowledgement in the group after a mention is relayed. */
  groupAck: boolean;
}

/**
 * Parse TG_GROUP_IDS: group chat ids separated by commas or spaces. A group's id is a negative whole
 * number (a supergroup's looks like -1001234567890). Anything else is refused, so a typo cannot
 * silently leave a group off, or turn on the wrong one.
 */
export function parseGroupIds(raw: string | undefined): number[] {
  const ids: number[] = [];
  for (const part of (raw ?? "").split(/[\s,]+/)) {
    if (part === "") continue;
    const id = Number(part);
    if (!/^-\d+$/.test(part) || !Number.isSafeInteger(id)) {
      throw new Error(`TG_GROUP_IDS "${part}" is not a group id (a negative whole number such as -1001234567890)`);
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** api.telegram.org. TG_API_BASE exists for the tests only, to reach a fake server; it is not a user setting. */
export function apiBaseFrom(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.TG_API_BASE?.trim();
  if (!raw) return TELEGRAM_API;
  if (!/^https?:\/\/[^\s/]+(\/[^\s]*)?$/.test(raw)) throw new Error(`TG_API_BASE "${raw}" is not an http or https URL`);
  return raw.replace(/\/+$/, "");
}

/** Read TELEGRAM_BOT_TOKEN from a KEY=VALUE env file. Returns "" when absent. */
export function readTokenFromEnvFile(path: string): string {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return "";
  }
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("#") || !line.includes("=")) continue;
    const eq = line.indexOf("=");
    const key = line.slice(0, eq).trim();
    if (key !== "TELEGRAM_BOT_TOKEN") continue;
    return line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
  }
  return "";
}

/** TG_TARGET value that follows the launcher's session instead of a fixed pane. */
export const LAUNCHER_TARGET = "launcher";

/** The launcher's record in the state directory: which tmux session the relay follows. */
export function launcherRecordFile(stateDir: string): string {
  return join(stateDir, "launcher.json");
}

/**
 * The settings relay.env gives the launcher, read with sh in a clean environment, as the launchd
 * agent reads them.
 */
export function readLauncherSettings(home: string): { stateDir: string; target: string } {
  const script =
    '[ -f "$1" ] || exit 0; set -a; . "$1" >/dev/null 2>&1; ' +
    'printf "%s\\n%s" "${TG_STATE_DIR:-}" "${TG_TARGET-${FM_SUPERVISOR_TARGET:-}}"';
  const r = Bun.spawnSync(["/bin/sh", "-c", script, "sh", join(home, ".config", "telegram-relay", "relay.env")], {
    env: { HOME: home, PATH: "/usr/bin:/bin" },
  });
  const [stateDir = "", target = ""] = r.stdout.toString().split("\n");
  return { stateDir: stateDir || defaultStateDir(home), target };
}

function defaultStateDir(home: string): string {
  return join(home, ".local", "state", "telegram-relay");
}

/** Replace every occurrence of the token in text, so errors can be printed safely. */
export function redact(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join("<token>");
}

/** The relay refuses to run without an explicit session target. */
export function requireSessionTarget(cfg: Config): void {
  if (!cfg.target) {
    throw new Error(
      `TG_TARGET is not set: name the agent's tmux pane, e.g. work:0, or set it to ${LAUNCHER_TARGET} and start the agent with tgrelay (see README)`,
    );
  }
}

/** Refuse settings that cannot work together. Returns the reason, or null when the config is usable. */
export function configProblem(cfg: Config): string | null {
  if (cfg.backend !== "tmux" && !cfg.firstmate) {
    return `TG_BACKEND "${cfg.backend}" needs the firstmate extra (TG_FIRSTMATE=on); without it only tmux is supported`;
  }
  if (cfg.target === LAUNCHER_TARGET && (cfg.firstmate || cfg.backend !== "tmux")) {
    return `TG_TARGET=${LAUNCHER_TARGET} works only with TG_BACKEND=tmux and the firstmate extra off`;
  }
  if (cfg.profile !== "auto" && cfg.profile !== "generic" && !(PROFILE_NAMES as readonly string[]).includes(cfg.profile)) {
    return `TG_PROFILE "${cfg.profile}" is not one of ${PROFILE_CHOICES.join(", ")}`;
  }
  if (!Number.isSafeInteger(cfg.stableMs) || cfg.stableMs < 100) {
    return "TG_SCREEN_STABLE_MS must be a whole number of milliseconds, at least 100";
  }
  return null;
}

function onOff(raw: string | undefined, name = "TG_FIRSTMATE"): boolean | null {
  if (raw === undefined || raw.trim() === "") return null;
  const v = raw.trim().toLowerCase();
  if (v === "on" || v === "1" || v === "true") return true;
  if (v === "off" || v === "0" || v === "false") return false;
  throw new Error(`${name} "${raw}" is not on or off`);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const home = env.HOME ?? homedir();
  const channelDir = join(home, ".claude", "channels", "telegram");
  const envFile = env.TG_ENV_FILE || join(channelDir, ".env");
  const token = readTokenFromEnvFile(envFile);
  if (!token) {
    throw new Error(`no TELEGRAM_BOT_TOKEN found in ${envFile}`);
  }
  // Settings from before the rename are still read, so an existing relay.env keeps working.
  // Without TG_FIRSTMATE, a legacy FM_SUPERVISOR_TARGET means the firstmate extra stays on.
  const legacyTarget = env.FM_SUPERVISOR_TARGET ?? "";
  const firstmate = onOff(env.TG_FIRSTMATE) ?? legacyTarget !== "";
  const fmHome = env.FM_HOME ?? join(home, "repos", "firstmate");
  const stateDir = env.TG_STATE_DIR || defaultStateDir(home);
  return {
    token,
    accessFile: env.TG_ACCESS_FILE || join(channelDir, "access.json"),
    firstmate,
    fmHome,
    target: env.TG_TARGET ?? legacyTarget,
    backend: env.TG_BACKEND ?? env.FM_SUPERVISOR_BACKEND ?? "tmux",
    profile: env.TG_PROFILE?.trim() || "auto",
    stableMs: env.TG_SCREEN_STABLE_MS?.trim() ? Number(env.TG_SCREEN_STABLE_MS) : 1500,
    stateDir,
    filesDir: join(stateDir, "files"),
    pluginPidFile: env.TG_PLUGIN_PID_FILE || join(channelDir, "bot.pid"),
    sessionHelper: join(appDir(env), "bin", "tg-session.sh"),
    apiBase: apiBaseFrom(env),
    groupIds: parseGroupIds(env.TG_GROUP_IDS),
    groupAck: onOff(env.TG_GROUP_ACK, "TG_GROUP_ACK") ?? false,
  };
}
