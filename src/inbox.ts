// Fallback when the primary session is down or cannot take input: the message is
// queued with firstmate's own `bin/fm-inbox.sh note`, which firstmate drains and
// answers when it is back. A request id per Telegram update makes a retry
// idempotent, so the same message is never queued twice.

export interface Inbox {
  /** False when no fallback queue exists (the firstmate extra is off). */
  readonly available: boolean;
  /** True when the note is durable: saved and announced (exit 0), or saved with the wake pending (exit 3). */
  note(body: string, requestId: string): Promise<boolean>;
  /** Firstmate's read-only status report. Never wakes firstmate. */
  status(): Promise<string>;
}

export class FirstmateInbox implements Inbox {
  readonly available = true;

  constructor(
    private readonly fmHome: string,
    private readonly timeoutMs: number = 30_000,
  ) {}

  private script(): string {
    return `${this.fmHome}/bin/fm-inbox.sh`;
  }

  private async run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const proc = Bun.spawn([this.script(), ...args], {
      env: { ...process.env, FM_HOME: this.fmHome },
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill(), this.timeoutMs);
    try {
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return { code: await proc.exited, stdout, stderr };
    } finally {
      clearTimeout(timer);
    }
  }

  async note(body: string, requestId: string): Promise<boolean> {
    const r = await this.run(["note", "--request-id", requestId, "--json", "--", body]);
    // 0: saved and announced. 3: saved, wake not yet confirmed; the note is durable.
    return r.code === 0 || r.code === 3;
  }

  async status(): Promise<string> {
    const r = await this.run(["status"]);
    if (r.code !== 0) throw new Error(`fm-inbox status exited ${r.code}`);
    return r.stdout;
  }
}

/** No fallback queue: used when the firstmate extra is off. */
export class NoInbox implements Inbox {
  readonly available = false;

  async note(): Promise<boolean> {
    return false;
  }

  async status(): Promise<string> {
    throw new Error("status needs the firstmate extra (TG_FIRSTMATE=on)");
  }
}
