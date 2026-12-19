// The relay service: long-polls Telegram, hands allowlisted messages to the
// agent session in a tmux pane, and keeps the typing indicator up while the
// agent works. With the firstmate extra on (TG_FIRSTMATE=on), it also uses
// firstmate's inbox fallback, /status and pane helpers. Run with `bun run start`,
// or as the systemd --user unit that install.sh writes.

import { readAllowlist } from "./allowlist.ts";
import { cleanupOldFiles } from "./attachments.ts";
import { readFileSync } from "node:fs";
import { loadConfig, redact, type Config } from "./config.ts";
import { FirstmateInbox, NoInbox, type Inbox } from "./inbox.ts";
import { configProblem, requireSessionTarget } from "./config.ts";
import { handleUpdate, VOICE_TIMEOUT_MS, type RelayDeps } from "./relay.ts";
import { profileByName, detectProfile, type AgentProfile } from "./profiles.ts";
import { FirstmateSession, type PrimarySession } from "./session.ts";
import { StateStore, processAlive } from "./state.ts";
import { BotApi, TelegramError } from "./telegram.ts";
import { runTmux, TmuxSession } from "./tmux.ts";
import { selectVoice } from "./voice/select.ts";

const TYPING_TICK_MS = 4_000;
const CONFLICT_BACKOFF_MS = 30_000;
const ERROR_BACKOFF_MS = 5_000;
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

/** True when the Claude Code Telegram plugin's poller is alive. It would consume the same updates. */
function pluginPollerAlive(pidFile: string): number | null {
  let pid: number;
  try {
    pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
  } catch {
    return null;
  }
  return Number.isSafeInteger(pid) && pid > 0 && processAlive(pid) ? pid : null;
}

/**
 * The tmux session for the agent. TG_PROFILE auto detects the agent from the pane's
 * process name, then from the screen; when nothing matches the generic mode is used.
 */
async function tmuxSession(cfg: Config, log: (line: string) => void): Promise<PrimarySession> {
  const choice = profileByName(cfg.profile);
  let profile: AgentProfile | null = null;
  if (choice === "auto") {
    const cmd = await runTmux(["display-message", "-p", "-t", cfg.target, "#{pane_current_command}"]);
    const screen = await runTmux(["capture-pane", "-p", "-J", "-t", cfg.target, "-S", "-60"]);
    profile = detectProfile(cmd.stdout, screen.stdout);
    log(`profile: ${profile ? profile.name : "generic (agent not recognised)"}`);
  } else {
    profile = choice;
    log(`profile: ${profile ? profile.name : "generic"}`);
  }
  return new TmuxSession(cfg.target, {
    profile,
    stableMs: cfg.stableMs,
    tmux: runTmux,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
}

async function main(): Promise<number> {
  let cfg: Config;
  try {
    cfg = loadConfig();
    requireSessionTarget(cfg);
    const problem = configProblem(cfg);
    if (problem) throw new Error(problem);
  } catch (err) {
    console.error(`telegram-relay: ${(err as Error).message}`);
    return 1;
  }
  const scrub = (s: string) => redact(s, cfg.token);
  const log = (line: string) => console.log(`${new Date().toISOString()} ${scrub(line)}`);

  const state = new StateStore(cfg.stateDir);

  const other = state.readPid();
  if (other !== null && other !== process.pid && processAlive(other)) {
    console.error(`telegram-relay: another relay is running (pid ${other}); refusing to start`);
    return 1;
  }

  const poller = pluginPollerAlive(cfg.pluginPidFile);
  if (poller !== null) {
    console.error(
      `telegram-relay: the Claude Code Telegram plugin poller is running (pid ${poller}) and would ` +
        "consume the same updates. Stop or disable that plugin first (see README: Poller conflict).",
    );
    return 1;
  }

  const api = new BotApi(cfg.token);
  const session = cfg.firstmate
    ? new FirstmateSession({
        helper: cfg.sessionHelper,
        backend: cfg.backend,
        target: cfg.target,
        fmHome: cfg.fmHome,
      })
    : await tmuxSession(cfg, log);
  const inbox: Inbox = cfg.firstmate ? new FirstmateInbox(cfg.fmHome) : new NoInbox();

  // Voice is chosen once at start from relay.env (VOICE_BACKEND). Restart after changing it.
  const voice = selectVoice(cfg.firstmate ? cfg.fmHome : "");
  log(`voice: ${voice.label}${voice.ok ? "" : ` (unavailable: ${voice.reason})`}`);

  const deps: RelayDeps = {
    api,
    session,
    inbox,
    state,
    filesDir: cfg.filesDir,
    agentName: cfg.firstmate ? "firstmate" : "the agent",
    agentSession: cfg.firstmate ? "firstmate session" : "agent session",
    allowlist: () => readAllowlist(cfg.accessFile),
    voiceUnavailable: () => (voice.ok ? (voice.backend ? null : "voice notes are off") : voice.reason),
    transcribe: (audio, signal) => {
      if (!voice.ok || !voice.backend) throw new Error("voice notes are off");
      return voice.backend.transcribe(audio, signal);
    },
    voiceTimeoutMs: VOICE_TIMEOUT_MS,
    log,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    composerWaitMs: envInt(process.env, "TG_COMPOSER_WAIT_MS", 300_000),
    composerPollMs: envInt(process.env, "TG_COMPOSER_POLL_MS", 1_000),
    typingMs: envInt(process.env, "TG_TYPING_MS", 600_000),
  };

  state.writePid(process.pid);
  let stopping = false;
  const shutdown = () => {
    stopping = true;
    if (voice.ok) voice.backend?.close();
    state.removePid();
    log("stopped");
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  // Typing indicator: while a message is awaiting firstmate, keep "typing" shown.
  setInterval(async () => {
    const p = state.readPending();
    if (!p) return;
    if (deps.now() >= p.deadline) {
      state.clearPending();
      return;
    }
    try {
      await api.sendTyping(p.chatId);
    } catch (err) {
      log(`typing indicator failed: ${(err as Error).message}`);
    }
  }, TYPING_TICK_MS);

  // Attachment clean-up: on start and once a day, delete files older than 7 days.
  const cleanup = () => {
    try {
      const removed = cleanupOldFiles(cfg.filesDir, deps.now());
      if (removed > 0) log(`clean-up: removed ${removed} saved file(s) older than 7 days`);
    } catch (err) {
      log(`clean-up failed: ${(err as Error).message}`);
    }
  };
  cleanup();
  setInterval(cleanup, CLEANUP_INTERVAL_MS);

  let offset = state.readOffset();
  log(`relay started; polling Telegram from update ${offset}`);

  while (!stopping) {
    try {
      const updates = await api.getUpdates(offset, 25);
      for (const update of updates) {
        try {
          await handleUpdate(update, deps);
        } catch (err) {
          log(`update ${update.update_id} failed: ${(err as Error).message}`);
        }
        offset = update.update_id + 1;
        state.writeOffset(offset);
      }
    } catch (err) {
      if (err instanceof TelegramError && err.code === 409) {
        log("getUpdates conflict: another poller uses this bot token (the Claude Code Telegram plugin?). Stop it. Retrying in 30s.");
        await deps.sleep(CONFLICT_BACKOFF_MS);
      } else {
        log(`poll failed: ${(err as Error).message}. Retrying.`);
        await deps.sleep(ERROR_BACKOFF_MS);
      }
    }
  }
  return 0;
}

if (import.meta.main) {
  process.exit(await main());
}
