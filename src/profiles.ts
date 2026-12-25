// Agent profiles for the tmux target. A profile says how one terminal agent
// shows that it is busy, that it is at rest with an empty prompt, and that the
// prompt holds unsent text, plus the key that submits the prompt.
//
// Only the screen tail (the last SCREEN_TAIL_LINES lines) is examined, so old
// scrollback cannot change the answer. The "generic" profile has no patterns; it
// is handled by the screen-stability check in tmux.ts instead.
//
// The claude-code and codex patterns were checked against those agents' prompt
// boxes. The gemini, opencode, aider and cursor patterns are best effort and not
// verified against a live session: check them with `TG_PROFILE=<name>` before
// relying on them, and use `generic` if the prompt is not detected.

export const SCREEN_TAIL_LINES = 40;

export const PROFILE_NAMES = [
  "claude-code",
  "codex",
  "gemini",
  "opencode",
  "aider",
  "cursor",
] as const;

/** Every value TG_PROFILE accepts. "auto" detects; "generic" uses screen stability. */
export const PROFILE_CHOICES = ["auto", ...PROFILE_NAMES, "generic"] as const;

export type ProfileName = (typeof PROFILE_NAMES)[number];

export interface AgentProfile {
  readonly name: ProfileName;
  /** Process names (tmux pane_current_command) that identify the agent. */
  readonly commands: readonly string[];
  /** Text on screen while the agent works. */
  readonly busy: RegExp;
  /** Text on screen while the agent waits at an empty prompt. */
  readonly idle: RegExp;
  /** A prompt line that holds unsent text. Capture group 1 is the typed text. */
  readonly pending: RegExp;
  /** Text on screen that is the prompt's placeholder, not typed input. */
  readonly placeholder?: RegExp;
  /** Screen text that identifies the agent when the process name does not. */
  readonly signature: RegExp;
  /** tmux key name that submits the prompt. */
  readonly submitKey: string;
  /** The agent queues input typed while it works, so an empty prompt is enough to deliver. */
  readonly typesWhileBusy?: boolean;
  /**
   * The submitted line stays on screen looking like typed input, so a submit cannot be
   * confirmed from the screen. Once output follows that line, the agent is working.
   */
  readonly submittedStaysOnScreen?: boolean;
}

export const PROFILES: Record<ProfileName, AgentProfile> = {
  "claude-code": {
    name: "claude-code",
    commands: ["claude"],
    busy: /esc to interrupt/i,
    // Two prompt shapes: the older bordered box "│ > … │", and the newer "❯"
    // line between horizontal rules. The live "❯" prompt is followed by a
    // no-break space; submitted lines in the scrollback use a plain space.
    idle: /^\s*(?:[│|]\s?[>❯]|❯\u00a0)/m,
    pending: /^\s*(?:[│|]\s?[>❯] ?|❯\u00a0)(.*?)\s*[│|]?\s*$/,
    placeholder: /^(?:Try ".*"|Press up to edit queued messages)$/,
    signature: /Claude Code/,
    submitKey: "Enter",
    typesWhileBusy: true,
  },
  codex: {
    name: "codex",
    commands: ["codex"],
    busy: /esc to interrupt|Working \(/i,
    idle: /^\s*›/m,
    pending: /^\s*› ?(.+?)\s*$/,
    placeholder: /Ask Codex to do anything/,
    signature: /OpenAI Codex/,
    submitKey: "Enter",
  },
  gemini: {
    name: "gemini",
    commands: ["gemini"],
    busy: /esc to cancel|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/,
    idle: /Type your message|^\s*[│|]?\s*>\s/m,
    pending: /^\s*[│|]?\s*> (.+?)\s*[│|]?\s*$/,
    placeholder: /Type your message/,
    signature: /Gemini CLI/,
    submitKey: "Enter",
  },
  opencode: {
    name: "opencode",
    commands: ["opencode"],
    busy: /esc interrupt/i,
    idle: /^\s*┃/m,
    pending: /^\s*┃ ?(.+?)\s*$/,
    signature: /opencode/i,
    submitKey: "Enter",
  },
  aider: {
    name: "aider",
    commands: ["aider"],
    // Aider prints its output and returns to the prompt; there is no busy marker.
    busy: /(?!)/,
    idle: /^>[^\S\n]*$/m,
    pending: /^> (.+?)\s*$/,
    signature: /\baider v\d/i,
    submitKey: "Enter",
    submittedStaysOnScreen: true,
  },
  cursor: {
    name: "cursor",
    commands: ["cursor-agent"],
    busy: /ctrl\+c to stop|Generating/i,
    idle: /^\s*→/m,
    pending: /^\s*→ (.+?)\s*$/,
    placeholder: /Plan, search, build anything/,
    signature: /Cursor Agent/,
    submitKey: "Enter",
  },
};

export interface ScreenState {
  busy: boolean;
  /** The prompt is shown and the agent is at rest. */
  idle: boolean;
  /** The prompt holds unsent text. */
  pending: boolean;
}

function tail(screen: string): string[] {
  // capture-pane prints the blank rows below the cursor; drop them so a prompt
  // near the top of a tall pane stays in the tail.
  const lines = screen.split("\n");
  while (lines.length > 0 && /^[ \t\r]*$/.test(lines[lines.length - 1]!)) lines.pop();
  return lines.slice(-SCREEN_TAIL_LINES);
}

/** Read the busy, idle and pending state of one screen for one profile. */
export function classifyScreen(profile: AgentProfile, screen: string): ScreenState {
  const lines = tail(screen);
  const text = lines.join("\n");
  const busy = profile.busy.test(text);
  const idle = profile.idle.test(text);
  const at = lines.findLastIndex((line) => profile.idle.test(line) || profile.pending.test(line));
  const typed = at < 0 ? "" : (profile.pending.exec(lines[at]!)?.[1] ?? "").trim();
  const pending = typed !== "" && !(profile.placeholder?.test(typed) ?? false);
  if (pending && profile.submittedStaysOnScreen && lines.slice(at + 1).some((line) => line.trim() !== "")) {
    return { busy: true, idle: false, pending: false };
  }
  return { busy, idle, pending };
}

/** A pane running one of these has no agent in front, whatever its screen shows. */
const SHELLS = ["sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh"];

/**
 * Pick the profile for a pane. The process name wins; otherwise the screen must
 * show both the agent's signature and its prompt. Null means the agent is not recognised,
 * and the caller falls back to the generic mode.
 */
export function detectProfile(command: string, screen: string): AgentProfile | null {
  const base = (command.trim().split("/").pop() ?? "").replace(/^-/, "");
  if (base === "" || SHELLS.includes(base)) return null;
  for (const name of PROFILE_NAMES) {
    const p = PROFILES[name];
    if (p.commands.includes(base)) return p;
  }
  const lines = tail(screen).join("\n");
  for (const name of PROFILE_NAMES) {
    const p = PROFILES[name];
    if (p.signature.test(lines) && classifyScreen(p, screen).idle) return p;
  }
  return null;
}

/**
 * The profile for an agent started by this command, for the launcher. Only the program's
 * name counts, not its arguments; an unknown program gives "generic".
 */
export function profileForCommand(command: string): ProfileName | "generic" {
  const base = command.trim().split("/").pop() ?? "";
  for (const name of PROFILE_NAMES) {
    if (PROFILES[name].commands.includes(base)) return name;
  }
  return "generic";
}

/** Resolve the TG_PROFILE setting. "generic" and "auto" with no match give null. */
export function profileByName(choice: string): AgentProfile | null | "auto" {
  if (choice === "auto") return "auto";
  if (choice === "generic") return null;
  if ((PROFILE_NAMES as readonly string[]).includes(choice)) return PROFILES[choice as ProfileName];
  throw new Error(`TG_PROFILE "${choice}" is not one of ${PROFILE_CHOICES.join(", ")}`);
}
