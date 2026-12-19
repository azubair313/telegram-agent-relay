import { describe, expect, test } from "bun:test";
import { classifyScreen, detectProfile, PROFILES, profileByName, SCREEN_TAIL_LINES } from "../src/profiles.ts";

const CLAUDE_IDLE = [
  "⏺ Done.",
  "",
  "╭──────────────────────────────╮",
  "│ >                            │",
  "╰──────────────────────────────╯",
].join("\n");

const CLAUDE_TYPED = CLAUDE_IDLE.replace("│ >                            │", "│ > fix the build           │");

const CLAUDE_BUSY = [
  "⏺ Reading files",
  "✻ Thinking… (12s · esc to interrupt)",
  "╭──────────────────────────────╮",
  "│ >                            │",
  "╰──────────────────────────────╯",
].join("\n");

describe("profile detection", () => {
  test("the process name picks the profile", () => {
    expect(detectProfile("claude", "")?.name).toBe("claude-code");
    expect(detectProfile("codex", "")?.name).toBe("codex");
    expect(detectProfile("gemini", "")?.name).toBe("gemini");
    expect(detectProfile("opencode", "")?.name).toBe("opencode");
    expect(detectProfile("aider", "")?.name).toBe("aider");
    expect(detectProfile("cursor-agent", "")?.name).toBe("cursor");
  });

  test("a path in the process name is reduced to its last part", () => {
    expect(detectProfile("/home/me/.local/bin/claude", "")?.name).toBe("claude-code");
  });

  test("a runtime such as node falls back to the screen signature", () => {
    expect(detectProfile("node", "OpenAI Codex (v0.1)\n› ")?.name).toBe("codex");
    expect(detectProfile("node", "Claude Code\n│ >  │")?.name).toBe("claude-code");
  });

  test("an unrecognised agent gives null, which means generic", () => {
    expect(detectProfile("vim", "just some text")).toBeNull();
  });

  test("TG_PROFILE values: auto, generic, a name; anything else is refused", () => {
    expect(profileByName("auto")).toBe("auto");
    expect(profileByName("generic")).toBeNull();
    expect(profileByName("codex")).toBe(PROFILES.codex);
    expect(() => profileByName("emacs")).toThrow(/TG_PROFILE "emacs"/);
  });
});

describe("screen classification", () => {
  test("claude-code: empty prompt box is idle", () => {
    expect(classifyScreen(PROFILES["claude-code"], CLAUDE_IDLE)).toEqual({ busy: false, idle: true, pending: false });
  });

  test("claude-code: text in the prompt box is pending", () => {
    expect(classifyScreen(PROFILES["claude-code"], CLAUDE_TYPED)).toEqual({ busy: false, idle: true, pending: true });
  });

  test("claude-code: esc to interrupt marks busy", () => {
    const st = classifyScreen(PROFILES["claude-code"], CLAUDE_BUSY);
    expect(st.busy).toBe(true);
  });

  test("codex: placeholder text is not unsent input", () => {
    const screen = "  done\n› Ask Codex to do anything\n";
    expect(classifyScreen(PROFILES.codex, screen).pending).toBe(false);
    expect(classifyScreen(PROFILES.codex, "  done\n› rerun the tests\n").pending).toBe(true);
  });

  test("only the screen tail counts, so old scrollback is ignored", () => {
    const old = CLAUDE_TYPED + "\n";
    const filler = Array.from({ length: SCREEN_TAIL_LINES + 5 }, (_, i) => `line ${i}`).join("\n");
    const st = classifyScreen(PROFILES["claude-code"], old + filler);
    expect(st.pending).toBe(false);
    expect(st.idle).toBe(false);
  });

  test("aider has no busy marker", () => {
    expect(classifyScreen(PROFILES.aider, "Tokens: 1k\n> ").busy).toBe(false);
    expect(classifyScreen(PROFILES.aider, "Tokens: 1k\n> ").idle).toBe(true);
  });
});
