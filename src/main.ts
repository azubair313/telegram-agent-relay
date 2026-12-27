// The relay service: long-polls Telegram, hands allowlisted messages to the
// agent session in a tmux pane, and keeps the typing indicator up while the
// agent works. With the firstmate extra on (TG_FIRSTMATE=on), it also uses
// firstmate's inbox fallback, /status and pane helpers. Run with `bun run start` or
// `telegram-relay run`, or as the service that the setup writes (a systemd --user unit, or a
// launchd agent on macOS).

import { readAllowlist } from "./allowlist.ts";
import { cleanupOldFiles } from "./attachments.ts";
import { LAUNCHER_TARGET, launcherRecordFile, loadConfig, redact, type Config } from "./config.ts";
import { FirstmateInbox, NoInbox, type Inbox } from "./inbox.ts";
import { configProblem, requireSessionTarget } from "./config.ts";
import { LauncherSession } from "./launcher.ts";
import { handleUpdate, VOICE_TIMEOUT_MS, type RelayDeps } from "./relay.ts";
import { profileByName } from "./profiles.ts";
import { FirstmateSession, type PrimarySession } from "./session.ts";
import { StateStore, pluginPollerAlive, processAlive } from "./state.ts";
import { RoomApi } from "./room/client.ts";
import { RoomBridge } from "./room/bridge.ts";
import { readMembership, roomPaths, RoomLocalState, writeMembership } from "./room/files.ts";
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

/**
 * The tmux session for the agent. TG_PROFILE auto detects the agent from the pane's
 * process name, then from the screen, and keeps trying until the agent is recognised;
 * until then the generic mode is used. TG_TARGET=launcher follows the session that tgrelay
 * started last, with the profile tgrelay chose from the command unless TG_PROFILE names one.
 */
function tmuxSession(cfg: Config, log: (line: string) => void): PrimarySession {
  const profile = profileByName(cfg.profile);
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  if (cfg.target === LAUNCHER_TARGET) {
    log(`target: the launcher's session (tgrelay); profile: ${profile === "auto" ? "from the launcher" : profile ? profile.name : "generic"}`);
    return new LauncherSession({
      recordFile: launcherRecordFile(cfg.stateDir),
      profile,
      stableMs: cfg.stableMs,
      tmux: runTmux,
      log,
      sleep,
    });
  }
  log(`profile: ${profile === "auto" ? "auto (detected from the pane when the agent is seen)" : profile ? profile.name : "generic"}`);
  return new TmuxSession(cfg.target, { profile, stableMs: cfg.stableMs, tmux: runTmux, log, sleep });
}

export async function main(): Promise<number> {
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
        "consume the same updates. Stop or disable that plugin first (see https://github.com/azubair313/telegram-agent-relay/blob/main/docs/troubleshooting.md).",
    );
    return 1;
  }

  const api = new BotApi(cfg.token, cfg.apiBase);
  const session = cfg.firstmate
    ? new FirstmateSession({
        helper: cfg.sessionHelper,
        backend: cfg.backend,
        target: cfg.target,
        fmHome: cfg.fmHome,
      })
    : tmuxSession(cfg, log);
  const inbox: Inbox = cfg.firstmate ? new FirstmateInbox(cfg.fmHome) : new NoInbox();

  // Voice is chosen once at start from relay.env (VOICE_BACKEND). Restart after changing it.
  const voice = selectVoice(cfg.firstmate ? cfg.fmHome : "");
  log(`voice: ${voice.label}${voice.ok ? "" : ` (unavailable: ${voice.reason})`}`);

  // Group mentions are off unless TG_GROUP_IDS lists a group. The bot's own name is needed to
  // recognise a mention of it, so it is asked for once at start.
  let groups: RelayDeps["groups"];
  if (cfg.groupIds.length > 0) {
    try {
      const me = await api.getMe();
      if (!me.username) throw new Error("the bot has no username");
      groups = { ids: new Set(cfg.groupIds), ack: cfg.groupAck, botUsername: me.username };
      log(`groups: mentions by the owner in ${cfg.groupIds.length} group(s) reach the agent${cfg.groupAck ? "; acknowledged in the group" : ""}`);
    } catch (err) {
      console.error(`telegram-relay: TG_GROUP_IDS is set but the bot's name could not be read: ${scrub((err as Error).message)}`);
      return 1;
    }
  }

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
    groups,
  };

  // The bridge room is off unless this relay has joined one (telegram-relay room join).
  let bridge: RoomBridge | undefined;
  try {
    const membershipFile = roomPaths().membership;
    const membership = readMembership(membershipFile);
    if (membership) {
      const me = await api.getMe();
      if (!me.username) throw new Error("the bot has no username");
      bridge = new RoomBridge({
        membership,
        roomApi: new RoomApi(membership.url, membership.room, membership.key),
        local: new RoomLocalState(cfg.stateDir, membership.room),
        deps,
        botUsername: me.username,
        saveGroupId: (groupId) => {
          const now = readMembership(membershipFile);
          if (now?.key === membership.key) writeMembership(membershipFile, { ...now, groupId });
        },
      });
      deps.room = bridge;
      log(`room: joined ${membership.room} as ${membership.name}; mirrored to group ${membership.groupId}`);
    }
  } catch (err) {
    console.error(`telegram-relay: the bridge room could not start: ${scrub((err as Error).message)}`);
    return 1;
  }

  state.writePid(process.pid);
  bridge?.start();
  let stopping = false;
  const shutdown = () => {
    stopping = true;
    bridge?.stop();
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
