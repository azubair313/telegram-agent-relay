// The relay's only contact with the primary firstmate session. Each call runs
// bin/tg-session.sh, which sources firstmate's own bin/fm-backend.sh (read only)
// and uses its composer, existence and send-text primitives.

export type ComposerState = "empty" | "pending" | "pending-unproven" | "unknown";

export interface PrimarySession {
  /** True when the primary session's pane still exists. */
  exists(): Promise<boolean>;
  /** What the composer holds. Only "empty" is safe to type into. */
  composer(): Promise<ComposerState>;
  /** Type and submit text. True only when the backend confirmed the submit. */
  send(text: string): Promise<boolean>;
}

export interface SessionEndpoint {
  helper: string;
  backend: string;
  target: string;
  fmHome: string;
  timeoutMs?: number;
}

async function run(
  ep: SessionEndpoint,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bash", ep.helper, ...args], {
    env: { ...process.env, FM_HOME: ep.fmHome },
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), ep.timeoutMs ?? 20_000);
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const code = await proc.exited;
    return { code, stdout: stdout.trim(), stderr: stderr.trim() };
  } finally {
    clearTimeout(timer);
  }
}

export class FirstmateSession implements PrimarySession {
  constructor(private readonly ep: SessionEndpoint) {}

  async exists(): Promise<boolean> {
    const r = await run(this.ep, ["exists", this.ep.backend, this.ep.target]);
    return r.code === 0;
  }

  async composer(): Promise<ComposerState> {
    const r = await run(this.ep, ["composer", this.ep.backend, this.ep.target]);
    const v = r.stdout;
    if (v === "empty" || v === "pending" || v === "pending-unproven") return v;
    return "unknown";
  }

  async send(text: string): Promise<boolean> {
    const r = await run(this.ep, ["send", this.ep.backend, this.ep.target, text]);
    return r.code === 0 && r.stdout === "empty";
  }
}
