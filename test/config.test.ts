import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiBaseFrom, configProblem, loadConfig, parseGroupIds, requireSessionTarget } from "../src/config.ts";

let dir: string;
let envFile: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tg-config-test-"));
  envFile = join(dir, ".env");
  writeFileSync(envFile, "TELEGRAM_BOT_TOKEN=123:abc\n");
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const base = () => ({ HOME: dir, TG_ENV_FILE: envFile, TG_STATE_DIR: join(dir, "state") });

describe("config keys", () => {
  test("new install: tmux, auto profile, firstmate off, no target", () => {
    const cfg = loadConfig(base());
    expect(cfg.firstmate).toBe(false);
    expect(cfg.backend).toBe("tmux");
    expect(cfg.profile).toBe("auto");
    expect(cfg.target).toBe("");
    expect(() => requireSessionTarget(cfg)).toThrow(/TG_TARGET is not set/);
  });

  test("a blank file or directory setting means its default path", () => {
    const cfg = loadConfig({ ...base(), TG_STATE_DIR: "", TG_ACCESS_FILE: "", TG_PLUGIN_PID_FILE: "" });
    const channel = join(dir, ".claude", "channels", "telegram");
    expect(cfg.stateDir).toBe(join(dir, ".local", "state", "telegram-relay"));
    expect(cfg.accessFile).toBe(join(channel, "access.json"));
    expect(cfg.pluginPidFile).toBe(join(channel, "bot.pid"));
  });

  test("TG_* keys set the session", () => {
    const cfg = loadConfig({ ...base(), TG_TARGET: "work:0", TG_PROFILE: "codex", TG_SCREEN_STABLE_MS: "2000" });
    expect(cfg.target).toBe("work:0");
    expect(cfg.profile).toBe("codex");
    expect(cfg.stableMs).toBe(2000);
    expect(configProblem(cfg)).toBeNull();
  });

  test("the live firstmate config keeps working with the old keys: extra on, same target and backend", () => {
    const cfg = loadConfig({
      ...base(),
      FM_HOME: "/home/x/firstmate",
      FM_SUPERVISOR_TARGET: "default:w61:pP",
      FM_SUPERVISOR_BACKEND: "herdr",
    });
    expect(cfg.firstmate).toBe(true);
    expect(cfg.target).toBe("default:w61:pP");
    expect(cfg.backend).toBe("herdr");
    expect(cfg.fmHome).toBe("/home/x/firstmate");
    expect(configProblem(cfg)).toBeNull();
  });

  test("TG_FIRSTMATE=off overrides a legacy target", () => {
    const cfg = loadConfig({ ...base(), FM_SUPERVISOR_TARGET: "firstmate:0", TG_FIRSTMATE: "off" });
    expect(cfg.firstmate).toBe(false);
  });

  test("TG_FIRSTMATE accepts on/off only", () => {
    expect(() => loadConfig({ ...base(), TG_FIRSTMATE: "maybe" })).toThrow(/TG_FIRSTMATE "maybe"/);
  });

  test("herdr without the firstmate extra is refused", () => {
    const cfg = loadConfig({ ...base(), TG_TARGET: "x:0", TG_BACKEND: "herdr" });
    expect(configProblem(cfg)).toMatch(/needs the firstmate extra/);
  });

  test("an unknown profile is refused", () => {
    const cfg = loadConfig({ ...base(), TG_TARGET: "x:0", TG_PROFILE: "emacs" });
    expect(configProblem(cfg)).toMatch(/TG_PROFILE "emacs"/);
  });

  test("the stable time must be at least 100 ms", () => {
    const cfg = loadConfig({ ...base(), TG_TARGET: "x:0", TG_SCREEN_STABLE_MS: "50" });
    expect(configProblem(cfg)).toMatch(/TG_SCREEN_STABLE_MS/);
  });

  test("a stable time that is not a whole number is refused, not replaced by the default", () => {
    for (const raw of ["2s", "0", "1.5"]) {
      const cfg = loadConfig({ ...base(), TG_TARGET: "x:0", TG_SCREEN_STABLE_MS: raw });
      expect(configProblem(cfg)).toMatch(/TG_SCREEN_STABLE_MS/);
    }
    expect(loadConfig({ ...base(), TG_TARGET: "x:0" }).stableMs).toBe(1500);
  });
});

describe("TG_API_BASE", () => {
  test("defaults to api.telegram.org, and a blank value means the default", () => {
    expect(loadConfig(base()).apiBase).toBe("https://api.telegram.org");
    expect(apiBaseFrom({ TG_API_BASE: " " })).toBe("https://api.telegram.org");
  });

  test("points the tests at a fake server, without a trailing slash", () => {
    expect(loadConfig({ ...base(), TG_API_BASE: "http://127.0.0.1:8081/" }).apiBase).toBe("http://127.0.0.1:8081");
  });

  test("anything but an http or https URL is refused", () => {
    for (const bad of ["file:///etc/passwd", "api.telegram.org", "https://", "https://a b"]) {
      expect(() => apiBaseFrom({ TG_API_BASE: bad })).toThrow(/is not an http or https URL/);
    }
  });
});

describe("group settings", () => {
  test("off by default: no groups, no acknowledgement", () => {
    const cfg = loadConfig(base());
    expect(cfg.groupIds).toEqual([]);
    expect(cfg.groupAck).toBe(false);
  });

  test("TG_GROUP_IDS takes group ids separated by commas or spaces", () => {
    expect(parseGroupIds("-1001234567890, -42  -1001234567890")).toEqual([-1001234567890, -42]);
    expect(parseGroupIds("")).toEqual([]);
    expect(parseGroupIds(undefined)).toEqual([]);
    expect(loadConfig({ ...base(), TG_GROUP_IDS: "-100123", TG_GROUP_ACK: "on" })).toMatchObject({
      groupIds: [-100123],
      groupAck: true,
    });
  });

  test("a value that is not a group id is refused, so a typo cannot turn on the wrong chat", () => {
    for (const bad of ["123456", "-abc", "-1.5", "@mygroup", "-100123,oops", "0"]) {
      expect(() => parseGroupIds(bad)).toThrow(/TG_GROUP_IDS/);
    }
  });

  test("TG_GROUP_ACK must be on or off", () => {
    expect(() => loadConfig({ ...base(), TG_GROUP_ACK: "maybe" })).toThrow(/TG_GROUP_ACK "maybe" is not on or off/);
    expect(loadConfig({ ...base(), TG_GROUP_ACK: "off" }).groupAck).toBe(false);
  });
});
