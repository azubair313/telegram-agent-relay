// Helpers for the guided setup, `./install.sh --setup` or `telegram-relay setup`. The relay
// service never runs these. The binary runs them as `telegram-relay helper <command>`.
//
//   bun run src/setup.ts check-token   check the token with Telegram and print the bot's @username. The
//                                      token comes from TG_SETUP_TOKEN, else from the token file.
//   bun run src/setup.ts allowed       print how many users the allowlist admits
//   bun run src/setup.ts agent-commands
//                                      print the process names of the known agents, one per line
//   bun run src/setup.ts pair          pair the first user by a code (only while the allowlist is empty)
//
// Exit codes for pair: 0 paired, 1 error, 2 expired or too many wrong codes, 3 skipped because
// the allowlist already admits someone. Neither the token nor the pairing code is ever logged;
// the code is shown once on the terminal for the user to send.

import { homedir } from "node:os";
import { join } from "node:path";
import { apiBaseFrom, loadConfig, readTokenFromEnvFile, redact } from "./config.ts";
import {
  allowedCount,
  newPairingCode,
  Pairing,
  PAIRING_MAX_ATTEMPTS,
  PAIRING_TTL_MS,
  writePairedUser,
  type PairingEnd,
} from "./pairing.ts";
import { PROFILES } from "./profiles.ts";
import { pluginPollerAlive, processAlive, StateStore } from "./state.ts";
import { BotApi, TelegramError, type TelegramApi } from "./telegram.ts";

const ERROR_BACKOFF_MS = 5_000;

export interface PairingRunDeps {
  api: TelegramApi;
  pairing: Pairing;
  state: StateStore;
  accessFile: string;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Progress lines for the terminal. Never given the code or the token. */
  out: (line: string) => void;
}

/** The result of a pairing run: who was paired, or why it ended without a pairing. */
export type PairingResult = { kind: "paired"; userId: number } | { kind: "ended"; reason: Exclude<PairingEnd, "paired"> };

async function tell(d: PairingRunDeps, chatId: number, text: string): Promise<void> {
  try {
    await d.api.sendMessage(chatId, text);
  } catch (err) {
    d.out(`could not answer in Telegram: ${(err as Error).message}`);
  }
}

/**
 * Poll Telegram until the code arrives, the code expires, or too many wrong codes are sent.
 * Every update read is marked as seen in the relay's offset file, so the relay never types
 * the code or a wrong attempt into the agent later.
 */
export async function runPairing(d: PairingRunDeps): Promise<PairingResult> {
  let offset = d.state.readOffset();
  for (;;) {
    const ended = d.pairing.end(d.now());
    if (ended === "expired" || ended === "locked") return { kind: "ended", reason: ended };
    const waitSec = Math.max(1, Math.min(25, Math.ceil((d.pairing.expiresAt - d.now()) / 1000)));
    let updates;
    try {
      updates = await d.api.getUpdates(offset, waitSec);
    } catch (err) {
      if (err instanceof TelegramError && err.code === 409) {
        throw new Error("another poller uses this bot token (the relay, or the Claude Code Telegram plugin); stop it, then run the setup again");
      }
      d.out(`poll failed: ${(err as Error).message}. Retrying.`);
      await d.sleep(ERROR_BACKOFF_MS);
      continue;
    }
    for (const update of updates) {
      const outcome = d.pairing.consider(update.message, d.now());
      offset = update.update_id + 1;
      d.state.writeOffset(offset);
      if (outcome.kind === "paired") {
        writePairedUser(d.accessFile, outcome.userId);
        await tell(d, outcome.chatId, "Paired. Messages from this chat now go to your agent.");
        return { kind: "paired", userId: outcome.userId };
      }
      if (outcome.kind === "wrong") {
        d.out(`a wrong code was sent; ${outcome.attemptsLeft} attempt(s) left`);
        await tell(
          d,
          outcome.chatId,
          outcome.attemptsLeft > 0 ? "That is not the pairing code." : "Too many wrong codes. Pairing has ended.",
        );
      } else if (outcome.kind === "ignored" && outcome.reason === "not a private chat") {
        d.out("ignored a message that was not from a private chat");
      }
      if (outcome.kind === "closed" || (outcome.kind === "wrong" && outcome.attemptsLeft === 0)) break;
    }
  }
}

async function checkToken(): Promise<number> {
  const env = process.env;
  const token =
    env.TG_SETUP_TOKEN ??
    readTokenFromEnvFile(env.TG_ENV_FILE || join(env.HOME ?? homedir(), ".claude", "channels", "telegram", ".env"));
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) {
    console.error("setup: that does not look like a bot token (digits, a colon, then letters, digits, _ and -)");
    return 1;
  }
  try {
    const me = await new BotApi(token, apiBaseFrom(env)).getMe();
    console.log(me.username ? `@${me.username}` : `bot ${me.id}`);
    return 0;
  } catch (err) {
    console.error(`setup: Telegram did not accept the token: ${redact((err as Error).message, token)}`);
    return 1;
  }
}

async function pair(): Promise<number> {
  const cfg = loadConfig();
  const scrub = (s: string) => redact(s, cfg.token);
  try {
    if (allowedCount(cfg.accessFile) > 0) {
      console.log("pairing: off, because the allowlist already admits someone");
      return 3;
    }
  } catch (err) {
    console.error(`pairing: ${(err as Error).message}`);
    return 1;
  }
  const state = new StateStore(cfg.stateDir);
  const relayPid = state.readPid();
  if (relayPid !== null && processAlive(relayPid)) {
    console.error(`pairing: the relay is running (pid ${relayPid}); stop it first, then run the setup again`);
    return 1;
  }
  const poller = pluginPollerAlive(cfg.pluginPidFile);
  if (poller !== null) {
    console.error(`pairing: the Claude Code Telegram plugin poller is running (pid ${poller}); stop it first`);
    return 1;
  }

  const api = new BotApi(cfg.token, cfg.apiBase);
  let botName = "your bot";
  try {
    const me = await api.getMe();
    if (me.username) botName = `@${me.username}`;
  } catch (err) {
    console.error(`pairing: Telegram did not accept the token: ${scrub((err as Error).message)}`);
    return 1;
  }

  // The code is shown here once, for the user to read. It is written nowhere else.
  const code = newPairingCode();
  const pairing = new Pairing({ code, startedAt: Date.now() });
  const minutes = Math.round(PAIRING_TTL_MS / 60_000);
  console.log("");
  console.log(`  Pairing code: ${code}`);
  console.log("");
  console.log(`Open a private chat with ${botName} in Telegram, from your own account, and send that code.`);
  console.log(`It works once, expires in ${minutes} minutes, and ${PAIRING_MAX_ATTEMPTS} wrong codes end pairing.`);
  console.log("Waiting for the code...");

  try {
    const result = await runPairing({
      api,
      pairing,
      state,
      accessFile: cfg.accessFile,
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      out: (line) => console.log(`pairing: ${scrub(line)}`),
    });
    if (result.kind === "paired") {
      console.log(`pairing: paired with Telegram user ${result.userId}; wrote ${cfg.accessFile}`);
      return 0;
    }
    console.error(
      result.reason === "expired"
        ? "pairing: the code expired. Run the setup again for a new code."
        : "pairing: too many wrong codes. Run the setup again for a new code.",
    );
    return 2;
  } catch (err) {
    console.error(`pairing: ${scrub((err as Error).message)}`);
    return 1;
  }
}

export async function main(argv: string[]): Promise<number> {
  switch (argv[0]) {
    case "check-token":
      return checkToken();
    case "allowed":
      try {
        console.log(String(allowedCount(loadConfig().accessFile)));
        return 0;
      } catch (err) {
        console.error(`setup: ${(err as Error).message}`);
        return 1;
      }
    case "agent-commands":
      console.log(Object.values(PROFILES).flatMap((p) => p.commands).join("\n"));
      return 0;
    case "pair":
      return pair();
    default:
      console.error("usage: bun run src/setup.ts check-token|allowed|agent-commands|pair  (run by ./install.sh --setup)");
      return 1;
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
