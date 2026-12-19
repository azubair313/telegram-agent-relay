import { describe, expect, test } from "bun:test";
import { PROFILES } from "../src/profiles.ts";
import { TmuxSession, type TmuxResult } from "../src/tmux.ts";

const CLAUDE_IDLE = "⏺ Done.\n╭──────────╮\n│ >        │\n╰──────────╯";
const CLAUDE_TYPED = "⏺ Done.\n╭──────────╮\n│ > half a th│\n╰──────────╯";
const CLAUDE_BUSY = "✻ Thinking… (esc to interrupt)\n╭──────────╮\n│ >        │\n╰──────────╯";

/**
 * A fake tmux pane. It records keys and typed text, and runs onKey after each
 * key press, so a test can make the prompt clear (or not) when Enter is sent.
 */
class FakePane {
  screen: string;
  alive = true;
  typed: string[] = [];
  keys: string[] = [];
  onKey: (key: string, pane: FakePane) => void = () => {};
  calls: string[][] = [];
  constructor(screen: string) {
    this.screen = screen;
  }
  run = async (args: string[]): Promise<TmuxResult> => {
    this.calls.push(args);
    const ok = (stdout = ""): TmuxResult => ({ code: 0, stdout, stderr: "" });
    const fail: TmuxResult = { code: 1, stdout: "", stderr: "can't find pane" };
    if (!this.alive) return fail;
    switch (args[0]) {
      case "display-message":
        return ok("%3\n");
      case "capture-pane":
        return ok(this.screen);
      case "send-keys": {
        const key = args[args.length - 1];
        if (args.includes("-l")) {
          this.typed.push(key);
        } else {
          this.keys.push(key);
          this.onKey(key, this);
        }
        return ok();
      }
      default:
        return fail;
    }
  };
}

function session(pane: FakePane, opts: { profile?: keyof typeof PROFILES | null; sleep?: (ms: number) => Promise<void> } = {}) {
  return new TmuxSession("work:0", {
    profile: opts.profile === null || opts.profile === undefined ? null : PROFILES[opts.profile],
    stableMs: 1500,
    tmux: pane.run,
    sleep: opts.sleep ?? (async () => {}),
    settleMs: 0,
  });
}

describe("tmux session with a profile", () => {
  test("exists: true while the pane answers, false once it is gone", async () => {
    const pane = new FakePane(CLAUDE_IDLE);
    expect(await session(pane, { profile: "claude-code" }).exists()).toBe(true);
    pane.alive = false;
    expect(await session(pane, { profile: "claude-code" }).exists()).toBe(false);
  });

  test("composer: empty at an idle prompt, pending with typed text, unknown with no prompt", async () => {
    const pane = new FakePane(CLAUDE_IDLE);
    const s = session(pane, { profile: "claude-code" });
    expect(await s.composer()).toBe("empty");
    pane.screen = CLAUDE_TYPED;
    expect(await s.composer()).toBe("pending");
    pane.screen = "a shell prompt $ ";
    expect(await s.composer()).toBe("unknown");
  });

  test("send: types the text literally, then presses the profile's submit key", async () => {
    const pane = new FakePane(CLAUDE_IDLE);
    pane.onKey = (_k, p) => {
      p.screen = CLAUDE_IDLE; // the prompt clears once submitted
    };
    const ok = await session(pane, { profile: "claude-code" }).send("[telegram] hello");
    expect(ok).toBe(true);
    expect(pane.typed).toEqual(["[telegram] hello"]);
    expect(pane.keys).toEqual(["Enter"]);
    // -l and -- guard the text, so a leading dash is never read as a tmux option.
    expect(pane.calls.find((c) => c.includes("-l"))).toEqual(["send-keys", "-t", "work:0", "-l", "--", "[telegram] hello"]);
  });

  test("send: the ruled Claude Code prompt is confirmed once the text moves to the scrollback", async () => {
    const rule = "─".repeat(40);
    const ruled = (history: string, prompt: string) => `${history}${rule}\n❯\u00a0${prompt}\n${rule}\n  ⏵⏵ auto mode on\n`;
    const pane = new FakePane(ruled("", 'Try "create a util logging.py that…"'));
    const s = session(pane, { profile: "claude-code" });
    expect(await s.composer()).toBe("empty");
    const originalRun = pane.run;
    pane.run = async (args) => {
      if (args[0] === "send-keys" && args.includes("-l")) pane.screen = ruled("", args[args.length - 1]);
      return originalRun(args);
    };
    pane.onKey = (_k, p) => {
      p.screen = ruled("❯ [telegram] hello\n", "");
    };
    expect(await session(pane, { profile: "claude-code" }).send("[telegram] hello")).toBe(true);
    expect(pane.keys).toEqual(["Enter"]);
    expect(await session(pane, { profile: "claude-code" }).composer()).toBe("empty");
  });

  test("send: a REPL agent that keeps the submitted line in the scrollback is confirmed and stays usable", async () => {
    const pane = new FakePane("Tokens: 1k\n> ");
    pane.onKey = (_k, p) => {
      p.screen = "Tokens: 1k\n> [telegram] hi\nHello!\n> ";
    };
    const s = session(pane, { profile: "aider" });
    expect(await s.send("[telegram] hi")).toBe(true);
    expect(pane.keys).toEqual(["Enter"]);
    expect(await s.composer()).toBe("empty");
  });

  test("composer: Claude Code takes input while it works, so an empty prompt is enough; other agents wait", async () => {
    const pane = new FakePane(CLAUDE_BUSY);
    expect(await session(pane, { profile: "claude-code" }).composer()).toBe("empty");
    pane.screen = CLAUDE_BUSY.replace("│ >        │", "│ > half a th│");
    expect(await session(pane, { profile: "claude-code" }).composer()).toBe("pending");
    pane.screen = "• Working (3s • esc to interrupt)\n› \n";
    expect(await session(pane, { profile: "codex" }).composer()).toBe("busy");
    pane.screen = "• Working (3s • esc to interrupt)\n› \n";
    expect(await session(pane, { profile: null, sleep: async () => void (pane.screen += ".") }).composer()).toBe("busy");
  });

  test("send: Aider is confirmed while it works with the submitted line still showing, and reads busy once output follows", async () => {
    const pane = new FakePane("Tokens: 1k\n> ");
    pane.onKey = (_k, p) => {
      p.screen = "Tokens: 1k\n> [telegram] hi\n";
    };
    const s = session(pane, { profile: "aider" });
    expect(await s.send("[telegram] hi")).toBe(true);
    expect(pane.keys).toEqual(["Enter"]);
    pane.screen = "Tokens: 1k\n> [telegram] hi\n\nHello, I am look";
    expect(await s.composer()).toBe("busy");
    pane.screen += "ing.\n> ";
    expect(await s.composer()).toBe("empty");
  });

  test("auto profile: generic until the agent shows up, then its profile is used", async () => {
    const pane = new FakePane("user@host:~$ git log\nGenerated with Claude Code\nuser@host:~$ ");
    const cmd = { name: "bash" };
    const originalRun = pane.run;
    pane.run = async (args) =>
      args[0] === "display-message" && args.includes("#{pane_current_command}")
        ? { code: 0, stdout: `${cmd.name}\n`, stderr: "" }
        : originalRun(args);
    const logged: string[] = [];
    const waits: number[] = [];
    const s = new TmuxSession("work:0", {
      profile: "auto",
      stableMs: 1500,
      tmux: pane.run,
      sleep: async (ms) => void waits.push(ms),
      settleMs: 0,
      log: (l) => void logged.push(l),
    });
    expect(await s.composer()).toBe("empty");
    expect(waits).toEqual([1500]);
    cmd.name = "claude";
    pane.screen = CLAUDE_TYPED;
    expect(await s.composer()).toBe("pending");
    expect(logged).toEqual(["profile: claude-code (detected)"]);
    cmd.name = "bash";
    expect(await s.composer()).toBe("pending");
  });

  test("send: refuses to type over unsent text", async () => {
    const pane = new FakePane(CLAUDE_TYPED);
    expect(await session(pane, { profile: "claude-code" }).send("[telegram] hi")).toBe(false);
    expect(pane.typed).toEqual([]);
    expect(pane.keys).toEqual([]);
  });

  test("send: the submit is retried, then reported unconfirmed, while the text stays in the prompt", async () => {
    const pane = new FakePane(CLAUDE_IDLE);
    // Typing puts the text in the prompt; Enter does not clear it.
    const originalRun = pane.run;
    pane.run = async (args) => {
      if (args[0] === "send-keys" && args.includes("-l")) {
        pane.screen = CLAUDE_TYPED;
      }
      return originalRun(args);
    };
    // The session reads pane.run when it is built, so build it after the override.
    const s = session(pane, { profile: "claude-code" });
    expect(await s.send("[telegram] hi")).toBe(false);
    expect(pane.keys).toEqual(["Enter", "Enter", "Enter"]);
  });
});

describe("tmux session in generic mode", () => {
  test("empty only once the screen has stopped changing", async () => {
    const pane = new FakePane("Welcome\n$ ready\n");
    const s = session(pane, { profile: null });
    expect(await s.composer()).toBe("empty");
  });

  test("busy while the screen keeps changing between reads", async () => {
    const pane = new FakePane("frame 1\n");
    let reads = 0;
    const sleep = async () => {
      reads++;
      pane.screen = `frame ${reads + 1}\n`;
    };
    const s = session(pane, { profile: null, sleep });
    expect(await s.composer()).toBe("busy");
  });

  test("a blank screen is unknown, not empty", async () => {
    const pane = new FakePane("   \n");
    expect(await session(pane, { profile: null }).composer()).toBe("unknown");
  });

  test("the generic idle check waits stableMs between two reads", async () => {
    const pane = new FakePane("steady\n");
    const waits: number[] = [];
    await session(pane, { profile: null, sleep: async (ms) => void waits.push(ms) }).composer();
    expect(waits).toEqual([1500]);
  });

  test("send: types, presses Enter, and reports success without a prompt to check", async () => {
    const pane = new FakePane("steady\n");
    expect(await session(pane, { profile: null }).send("[telegram] ping")).toBe(true);
    expect(pane.typed).toEqual(["[telegram] ping"]);
    expect(pane.keys).toEqual(["Enter"]);
  });
});
