// Small durable records kept outside the repo, in the relay's state directory:
//   offset.txt   next Telegram update id to ask for, so a restart never re-injects
//   pending.json the chat awaiting firstmate's answer, for the typing indicator
//   relay.pid    the one running relay, so two pollers never share the token

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Pending {
  chatId: number;
  since: number; // epoch ms
  deadline: number; // epoch ms after which the typing indicator stops
}

export class StateStore {
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  private path(name: string): string {
    return join(this.dir, name);
  }

  private writeAtomic(name: string, text: string): void {
    const tmp = this.path(`${name}.tmp`);
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, this.path(name));
  }

  readOffset(): number {
    try {
      const n = Number.parseInt(readFileSync(this.path("offset.txt"), "utf8").trim(), 10);
      return Number.isSafeInteger(n) && n >= 0 ? n : 0;
    } catch {
      return 0;
    }
  }

  writeOffset(offset: number): void {
    this.writeAtomic("offset.txt", `${offset}\n`);
  }

  readPending(): Pending | null {
    try {
      const v = JSON.parse(readFileSync(this.path("pending.json"), "utf8")) as Partial<Pending>;
      if (typeof v.chatId === "number" && typeof v.since === "number" && typeof v.deadline === "number") {
        return { chatId: v.chatId, since: v.since, deadline: v.deadline };
      }
      return null;
    } catch {
      return null;
    }
  }

  writePending(p: Pending): void {
    this.writeAtomic("pending.json", `${JSON.stringify(p)}\n`);
  }

  clearPending(): void {
    rmSync(this.path("pending.json"), { force: true });
  }

  /** The pid recorded for the running relay, or null. */
  readPid(): number | null {
    try {
      const n = Number.parseInt(readFileSync(this.path("relay.pid"), "utf8").trim(), 10);
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    } catch {
      return null;
    }
  }

  writePid(pid: number): void {
    this.writeAtomic("relay.pid", `${pid}\n`);
  }

  removePid(): void {
    rmSync(this.path("relay.pid"), { force: true });
  }

  hasPidFile(): boolean {
    return existsSync(this.path("relay.pid"));
  }
}

/** True when a process with this pid exists. Signal 0 checks without signalling. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The pid of the Claude Code Telegram plugin's poller when it is alive, else null. It would consume the same updates. */
export function pluginPollerAlive(pidFile: string): number | null {
  let pid: number;
  try {
    pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
  } catch {
    return null;
  }
  return Number.isSafeInteger(pid) && pid > 0 && processAlive(pid) ? pid : null;
}
