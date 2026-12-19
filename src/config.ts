// Runtime configuration. The bot token is read from the Telegram channel's
// .env file at runtime and is never printed, logged or written anywhere else.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
  /** Bot token. Never log it; use redact() on any text that may contain it. */
  token: string;
  /** Telegram channel access file; allowFrom lists the one admitted user id. */
  accessFile: string;
  /** Firstmate home whose bin/ and state/ this relay uses. Read-only. */
  fmHome: string;
  /** tmux target (or backend endpoint) of the primary firstmate session. */
  sessionTarget: string;
  /** Backend that hosts the primary session. Defaults to tmux. */
  sessionBackend: string;
  /** Directory holding offset, pending-reply and pid files. Outside the repo. */
  stateDir: string;
  /** Private folder for files sent from Telegram: one YYYY-MM-DD sub-folder per day. */
  filesDir: string;
  /** Claude Code Telegram plugin pid file; a live poller there blocks startup. */
  pluginPidFile: string;
  /** This project's bin/tg-session.sh helper. */
  sessionHelper: string;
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

/** Replace every occurrence of the token in text, so errors can be printed safely. */
export function redact(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join("<token>");
}

/** The relay refuses to run without an explicit primary-session target. */
export function requireSessionTarget(cfg: Config): void {
  if (!cfg.sessionTarget) {
    throw new Error(
      "FM_SUPERVISOR_TARGET is not set: name the primary session pane, e.g. firstmate:0 (see README)",
    );
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const home = env.HOME ?? homedir();
  const channelDir = join(home, ".claude", "channels", "telegram");
  const envFile = env.TG_ENV_FILE ?? join(channelDir, ".env");
  const token = readTokenFromEnvFile(envFile);
  if (!token) {
    throw new Error(`no TELEGRAM_BOT_TOKEN found in ${envFile}`);
  }
  const fmHome = env.FM_HOME ?? join(home, "repos", "firstmate");
  const stateDir = env.TG_STATE_DIR ?? join(home, ".local", "state", "telegram-relay");
  return {
    token,
    accessFile: env.TG_ACCESS_FILE ?? join(channelDir, "access.json"),
    fmHome,
    // Required by the relay only (see requireSessionTarget); tg-reply does not need it.
    sessionTarget: env.FM_SUPERVISOR_TARGET ?? "",
    sessionBackend: env.FM_SUPERVISOR_BACKEND ?? "tmux",
    stateDir,
    filesDir: join(stateDir, "files"),
    pluginPidFile: env.TG_PLUGIN_PID_FILE ?? join(channelDir, "bot.pid"),
    sessionHelper: join(import.meta.dir, "..", "bin", "tg-session.sh"),
  };
}
