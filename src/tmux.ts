// The default contact with the agent: a tmux pane. Reads the pane with
// capture-pane, types with send-keys -l (literal text) and submits with the
// profile's key. Needs no firstmate code.
//
// With a known profile, the composer is "empty" only when the prompt is shown,
// the agent is not busy and the prompt holds no unsent text. With no profile
// (generic), the composer is "empty" only when the screen has stopped changing
// for stableMs.

import { classifyScreen, type AgentProfile } from "./profiles.ts";
import type { ComposerState, PrimarySession } from "./session.ts";

export interface TmuxResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs one tmux command. Injected so tests can answer from a fake pane. */
export type TmuxRunner = (args: string[]) => Promise<TmuxResult>;

export const runTmux: TmuxRunner = async (args) => {
  const proc = Bun.spawn(["tmux", ...args], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), 5_000);
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code: await proc.exited, stdout, stderr: stderr.trim() };
  } finally {
    clearTimeout(timer);
  }
};

export interface TmuxSessionOptions {
  /** Profile for the pane, or null for the generic screen-stability mode. */
  profile: AgentProfile | null;
  /** Generic mode: how long the screen must stay the same. */
  stableMs: number;
  tmux: TmuxRunner;
  sleep: (ms: number) => Promise<void>;
  /** Pause after typing or submitting, before the pane is read again. */
  settleMs?: number;
}

export class TmuxSession implements PrimarySession {
  constructor(
    private readonly target: string,
    private readonly opts: TmuxSessionOptions,
  ) {}

  private get settleMs(): number {
    return this.opts.settleMs ?? 300;
  }

  async exists(): Promise<boolean> {
    const r = await this.opts.tmux(["display-message", "-p", "-t", this.target, "#{pane_id}"]);
    return r.code === 0 && r.stdout.trim() !== "";
  }

  /** The pane's visible text, or null when it cannot be read. */
  private async capture(): Promise<string | null> {
    const r = await this.opts.tmux(["capture-pane", "-p", "-J", "-t", this.target, "-S", "-60"]);
    return r.code === 0 ? r.stdout : null;
  }

  async composer(): Promise<ComposerState> {
    const { profile } = this.opts;
    if (!profile) return this.genericComposer();
    const screen = await this.capture();
    if (screen === null) return "unknown";
    const st = classifyScreen(profile, screen);
    if (st.pending) return "pending";
    if (st.busy) return "busy";
    if (st.idle) return "empty";
    return "unknown";
  }

  /** Generic mode: empty only when two reads stableMs apart match and are not blank. */
  private async genericComposer(): Promise<ComposerState> {
    const first = await this.capture();
    if (first === null) return "unknown";
    await this.opts.sleep(this.opts.stableMs);
    const second = await this.capture();
    if (second === null) return "unknown";
    if (first !== second) return "busy";
    return second.trim() === "" ? "unknown" : "empty";
  }

  async send(text: string): Promise<boolean> {
    const { profile } = this.opts;
    // Typing over unsent text would corrupt it, so refuse unless the prompt is known to be clear.
    if (profile) {
      const screen = await this.capture();
      if (screen === null || classifyScreen(profile, screen).pending) return false;
    }

    const typed = await this.opts.tmux(["send-keys", "-t", this.target, "-l", "--", text]);
    if (typed.code !== 0) return false;
    await this.opts.sleep(this.settleMs);

    const submitKey = profile?.submitKey ?? "Enter";
    for (let attempt = 0; attempt < 3; attempt++) {
      const pressed = await this.opts.tmux(["send-keys", "-t", this.target, submitKey]);
      if (pressed.code !== 0) return false;
      await this.opts.sleep(this.settleMs);
      if (!profile) return true;
      // The text has left the prompt once it is no longer pending.
      const screen = await this.capture();
      if (screen !== null && !classifyScreen(profile, screen).pending) return true;
    }
    return false;
  }
}
