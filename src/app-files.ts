// The files the relay needs on disk besides its own code: the setup script, the service
// templates, the reply-rule snippet, and the helpers it runs with bash or Python.
//
// From a clone they are simply the clone's files. The compiled telegram-relay binary carries
// copies of them and unpacks them to ~/.local/share/telegram-relay/app, in the same layout as
// the clone, because bash and Python cannot read files inside the binary.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import setupScript from "../scripts/setup.sh" with { type: "text" };
import voiceScript from "../scripts/install-voice.sh" with { type: "text" };
import serviceTemplate from "../systemd/telegram-relay.service.in" with { type: "text" };
import plistTemplate from "../launchd/telegram-relay.plist.in" with { type: "text" };
import relayEnvExample from "../relay.env.example" with { type: "text" };
import snippet from "../docs/agents-md-snippet.md" with { type: "text" };
import sessionHelper from "../bin/tg-session.sh" with { type: "text" };
import launcherScript from "../bin/tgrelay" with { type: "text" };
import whisperWorker from "./voice/whisper_worker.py" with { type: "text" };

/** Each file's path in the clone's layout, its text and its mode. */
export const APP_FILES: readonly { path: string; text: string; mode: number }[] = [
  { path: "scripts/setup.sh", text: setupScript, mode: 0o755 },
  { path: "scripts/install-voice.sh", text: voiceScript, mode: 0o755 },
  { path: "systemd/telegram-relay.service.in", text: serviceTemplate, mode: 0o644 },
  { path: "launchd/telegram-relay.plist.in", text: plistTemplate, mode: 0o644 },
  { path: "relay.env.example", text: relayEnvExample, mode: 0o644 },
  { path: "docs/agents-md-snippet.md", text: snippet, mode: 0o644 },
  { path: "bin/tg-session.sh", text: sessionHelper, mode: 0o755 },
  { path: "bin/tgrelay", text: launcherScript, mode: 0o755 },
  { path: "src/voice/whisper_worker.py", text: whisperWorker, mode: 0o644 },
];

const STAMP = ".stamp";

/** True inside the compiled binary, whose own modules live in Bun's virtual file system. */
export function isCompiled(dir: string = import.meta.dir): boolean {
  return dir.startsWith("/$bunfs/") || dir.startsWith("B:\\~BUN\\") || dir.startsWith("B:/~BUN/");
}

/** Where the files are: the clone's root, or the folder the binary unpacks them to. */
export function appDir(env: NodeJS.ProcessEnv = process.env): string {
  if (!isCompiled()) return join(import.meta.dir, "..");
  return join(env.HOME || homedir(), ".local", "share", "telegram-relay", "app");
}

function stampOf(files: readonly { path: string; text: string; mode: number }[]): string {
  const h = new Bun.CryptoHasher("sha256");
  for (const f of files) h.update(`${f.path}\0${f.mode}\0${f.text}\0`);
  return h.digest("hex");
}

/**
 * Write the files to dir unless the full copy there is already this binary's. Each file is written
 * to a temporary name and renamed into place, so a running relay never reads half a file.
 * Returns dir.
 */
export function unpackAppFiles(dir: string, files: readonly { path: string; text: string; mode: number }[] = APP_FILES): string {
  const stamp = stampOf(files);
  try {
    if (readFileSync(join(dir, STAMP), "utf8") === stamp && files.every((f) => existsSync(join(dir, f.path)))) {
      return dir;
    }
  } catch {
    // No stamp yet: unpack.
  }
  for (const f of files) {
    const dest = join(dir, f.path);
    mkdirSync(dirname(dest), { recursive: true });
    const tmp = `${dest}.tmp-${process.pid}`;
    writeFileSync(tmp, f.text, { mode: f.mode });
    chmodSync(tmp, f.mode);
    renameSync(tmp, dest);
  }
  writeFileSync(join(dir, STAMP), stamp);
  return dir;
}

/** The folder holding the files, unpacked first when this is the binary. */
export function ensureAppFiles(env: NodeJS.ProcessEnv = process.env): string {
  const dir = appDir(env);
  return isCompiled() ? unpackAppFiles(dir) : dir;
}
