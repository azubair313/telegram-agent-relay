// `telegram-relay` - the relay, tg-reply, tgrelay and the guided setup in one program. This is the
// entry point of the self-contained executable that `bun build --compile` makes for each release
// (scripts/build-release.sh); it also runs from a clone with `bun run src/cli.ts`.
//
//   telegram-relay setup            guided setup: tmux, bot token, agent, pairing, service, reply rule
//   telegram-relay install [--now]  config template and service; --now also starts the service
//   telegram-relay run              the relay itself, in the foreground (the service runs this)
//   telegram-relay reply <text>     send text to the Telegram chat
//   telegram-relay voice [...]      optional voice-note setup (scripts/install-voice.sh)
//   telegram-relay update           replace this executable with the latest release and restart the service
//   telegram-relay room <command>   the bridge room (optional): create, join, status, rules, say; see docs/bridge-room.md
//   telegram-relay version
//
// Run under the name tg-reply or tgrelay (the setup links both in ~/.local/bin to it), it is that
// command; tgrelay is the launcher, bin/tgrelay.
// setup, install and voice run the same bash scripts as a clone does, unpacked from the binary.

import { basename, join } from "node:path";
import { ensureAppFiles, isCompiled } from "./app-files.ts";
import { main as launcherMain } from "./launcher.ts";
import { main as relayMain } from "./main.ts";
import { main as replyMain } from "./reply.ts";
import { main as setupHelperMain } from "./setup.ts";
import { main as updateMain } from "./update.ts";
import { replyRoomMain, roomMain } from "./room/cli.ts";
import pkg from "../package.json" with { type: "json" };

// Set at build time by scripts/build-release.sh to the release tag.
declare const RELAY_VERSION: string;

export function version(): string {
  return typeof RELAY_VERSION === "string" ? RELAY_VERSION : `${pkg.version} (source)`;
}

const USAGE = `usage: telegram-relay <command>

  setup            guided setup: tmux, bot token, agent, pairing, service, test message, reply rule
  install          install the config template and the service, without starting it
  install --now    install the service and start it (also restarts it after a relay.env change)
  run              run the relay in the foreground (the service runs this)
  reply <text>     send text, or a photo, file or voice note, to your Telegram chat (also installed as
                   tg-reply); see: telegram-relay reply --help
  voice [...]      optional voice-note setup; see: telegram-relay voice --help
  update           update to the latest release and restart the service (keeps your config and pairing)
  room <command>   bridge room, optional: let several agents talk, mirrored to a group; see: telegram-relay room help
  version          print the version`;

/** Run one of the unpacked bash scripts with this terminal. Returns its exit code. */
async function runScript(script: string, args: string[]): Promise<number> {
  let dir: string;
  try {
    dir = ensureAppFiles();
  } catch (err) {
    console.error(`telegram-relay: could not unpack the setup files: ${(err as Error).message}`);
    return 1;
  }
  // From the binary, the script calls back into it for the helpers, tg-reply and the service.
  const env = isCompiled() ? { ...process.env, TG_RELAY_BIN: process.execPath } : process.env;
  const proc = Bun.spawn(["bash", join(dir, script), ...args], { env, stdio: ["inherit", "inherit", "inherit"] });
  // Ctrl-C reaches the script too; wait for it to stop rather than leaving it behind.
  const ignore = () => {};
  process.on("SIGINT", ignore);
  process.on("SIGTERM", ignore);
  try {
    const code = await proc.exited;
    return proc.signalCode ? 130 : code;
  } finally {
    process.off("SIGINT", ignore);
    process.off("SIGTERM", ignore);
  }
}

export async function cli(argv0: string, args: string[]): Promise<number> {
  if (basename(argv0) === "tg-reply") return replyMain(args);
  if (basename(argv0) === "tgrelay") return runScript("bin/tgrelay", args);
  const [cmd, ...rest] = args;
  switch (cmd) {
    case "setup":
      if (rest.length > 0) break;
      return runScript("scripts/setup.sh", ["--setup"]);
    case "install":
      if (rest.length > 1 || (rest.length === 1 && rest[0] !== "--now")) break;
      return runScript("scripts/setup.sh", rest);
    case "run":
      if (rest.length > 0) break;
      if (isCompiled()) {
        // The firstmate helper and the Whisper worker are read from disk.
        try {
          ensureAppFiles();
        } catch (err) {
          console.error(`telegram-relay: could not unpack the helper files: ${(err as Error).message}`);
        }
      }
      return relayMain();
    case "reply":
      return replyMain(rest);
    case "voice":
      return runScript("scripts/install-voice.sh", rest);
    case "room":
      return roomMain(rest);
    case "update":
      return updateMain(rest, version(), isCompiled());
    case "helper":
      // The guided setup's own steps (token check, pairing); see src/setup.ts.
      return setupHelperMain(rest);
    case "launcher":
      // The part of bin/tgrelay that starts the agent; see src/launcher.ts.
      return launcherMain(rest);
    case "version":
    case "--version":
    case "-v":
      console.log(version());
      return 0;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(USAGE);
      return cmd === undefined ? 2 : 0;
  }
  console.error(USAGE);
  return 2;
}

if (import.meta.main) {
  process.exit(await cli(process.argv0, process.argv.slice(2)));
}
