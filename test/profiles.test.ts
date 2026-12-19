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

// Captured from Claude Code 2.1.353 with `tmux capture-pane -p -J`. The live
// prompt is "❯" plus a no-break space; submitted lines in the scrollback use a
// plain space.
const RULE = "─".repeat(100);
const NBSP = "\u00a0";
const claudeRuled = (prompt: string, footer = "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent") =>
  [
    "❯ reply with just the word ok",
    "● ok",
    "✻ Brewed for 1s · done 5:00 AM",
    RULE,
    `❯${NBSP}${prompt}`,
    RULE,
    footer,
    "",
  ].join("\n");

const CLAUDE_RULED_IDLE = claudeRuled("                                                ");
const CLAUDE_RULED_PLACEHOLDER = claudeRuled('Try "create a util logging.py that…"');
const CLAUDE_RULED_TYPED = claudeRuled("fix the build                                   ");
const CLAUDE_RULED_BUSY = claudeRuled(
  "",
  "  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← 1 agent",
).replace("● ok", "● ok\n❯ run the shell command: sleep 6\n✢ Leavening… (3s · ↓ 82 tokens)");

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

  test("a shell or an unreadable process name is never matched by screen text", () => {
    for (const shell of ["bash", "-zsh", "/usr/bin/fish", ""]) {
      expect(detectProfile(shell, "$ cat README.md\nClaude Code, OpenAI Codex, opencode\n$ ")).toBeNull();
    }
  });

  test("an agent's name on screen without its prompt is not a match", () => {
    for (const cmd of ["git", "less", "vim", "man"]) {
      expect(detectProfile(cmd, "commit 1a2b\n    Generated with Claude Code\n    OpenAI Codex, opencode\n:")).toBeNull();
    }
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

  test("claude-code: empty ruled prompt is idle, and submitted scrollback lines are not pending", () => {
    expect(classifyScreen(PROFILES["claude-code"], CLAUDE_RULED_IDLE)).toEqual({ busy: false, idle: true, pending: false });
  });

  test("claude-code: a placeholder suggestion in the ruled prompt is empty, not pending", () => {
    expect(classifyScreen(PROFILES["claude-code"], CLAUDE_RULED_PLACEHOLDER)).toEqual({
      busy: false,
      idle: true,
      pending: false,
    });
  });

  test("claude-code: text in the ruled prompt is pending", () => {
    expect(classifyScreen(PROFILES["claude-code"], CLAUDE_RULED_TYPED)).toEqual({ busy: false, idle: true, pending: true });
  });

  test("claude-code: esc to interrupt marks the ruled prompt busy", () => {
    expect(classifyScreen(PROFILES["claude-code"], CLAUDE_RULED_BUSY)).toEqual({ busy: true, idle: true, pending: false });
  });

  test("claude-code: the queued-messages hint in an empty prompt while busy is not pending", () => {
    // Captured from Claude Code 2.1.353 after a message was typed while it was busy.
    const screen = [
      "❯ [telegram] hello real claude",
      "❯ [telegram] second while busy",
      "  ⎿  Queued · ctrl+x ctrl+s to send now",
      RULE,
      `❯${NBSP}Press up to edit queued messages`,
      RULE,
      "  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt",
    ].join("\n");
    expect(classifyScreen(PROFILES["claude-code"], screen)).toEqual({ busy: true, idle: true, pending: false });
  });

  test("claude-code: scrollback alone, with no live prompt, is not idle", () => {
    const st = classifyScreen(PROFILES["claude-code"], "❯ reply with just the word ok\n● ok\n");
    expect(st).toEqual({ busy: false, idle: false, pending: false });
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

  test("a submitted line left in the scrollback is not pending; only the live prompt counts", () => {
    const after = "> [telegram] hi\nHello! How can I help?\nTokens: 1k\n> ";
    expect(classifyScreen(PROFILES.aider, after)).toEqual({ busy: false, idle: true, pending: false });
    expect(classifyScreen(PROFILES.aider, after + "half typed").pending).toBe(true);
    expect(classifyScreen(PROFILES.codex, "› rerun the tests\n  done\n› Ask Codex to do anything\n").pending).toBe(false);
  });

  test("aider prompt with trailing spaces after erased input is idle and empty", () => {
    const screen = "Tokens: 1k\n> [telegram] hi\nok\n>        \n";
    expect(classifyScreen(PROFILES.aider, screen)).toEqual({ busy: false, idle: true, pending: false });
  });

  test("aider: a submitted line with output below it is busy, not pending", () => {
    expect(classifyScreen(PROFILES.aider, "> [telegram] hi\n\nWorking on it")).toEqual({ busy: true, idle: false, pending: false });
    expect(classifyScreen(PROFILES.aider, "> [telegram] hi\n\n").pending).toBe(true);
  });

  test("aider: a prompt near the top of a tall pane is still seen past the blank rows below it", () => {
    const blank = Array.from({ length: SCREEN_TAIL_LINES + 10 }, () => "").join("\n");
    const screen = `Aider v0.86.1\nMain model: test\n> \n${blank}`;
    expect(classifyScreen(PROFILES.aider, screen)).toEqual({ busy: false, idle: true, pending: false });
    expect(detectProfile("python3", screen)?.name).toBe("aider");
  });

  test("aider has no busy marker", () => {
    expect(classifyScreen(PROFILES.aider, "Tokens: 1k\n> ").busy).toBe(false);
    expect(classifyScreen(PROFILES.aider, "Tokens: 1k\n> ").idle).toBe(true);
  });
});
