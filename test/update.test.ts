// `telegram-relay update`, against a local copy of the GitHub release layout served over http, a
// temporary HOME and stand-ins for systemctl, launchctl and the downloaded executable. The compiled
// executable's own update is exercised in test/binary.test.ts.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checksumFor, detectTarget, runUpdate, type UpdateDeps } from "../src/update.ts";

let tmp: string;
let home: string;
let bin: string;
let out: string[];
let err: string[];
let calls: string[][];
let server: ReturnType<typeof Bun.serve> | null;
let files: Map<string, Uint8Array | string>;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tg-update-"));
  home = join(tmp, "home");
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  bin = join(home, ".local", "bin", "telegram-relay");
  writeFileSync(bin, "#!/bin/sh\necho old\n");
  chmodSync(bin, 0o755);
  out = [];
  err = [];
  calls = [];
  files = new Map();
  server = null;
});
afterEach(() => {
  server?.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

/** Publish a release for linux-x64: an archive holding a script that reports `version`, and SHA256SUMS. */
function publish(version: string, opts: { sumOf?: string; omitSum?: boolean } = {}): void {
  const stage = join(tmp, "stage");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage);
  writeFileSync(join(stage, "telegram-relay"), `#!/bin/sh\n[ "$1" = version ] && echo ${version}\nexit 0\n`);
  chmodSync(join(stage, "telegram-relay"), 0o755);
  const asset = "telegram-relay-linux-x64.tar.gz";
  const tar = join(tmp, asset);
  Bun.spawnSync(["tar", "-czf", tar, "-C", stage, "telegram-relay"]);
  const bytes = new Uint8Array(readFileSync(tar));
  files.set(`/releases/latest/download/${asset}`, bytes);
  const sum = opts.sumOf ?? createHash("sha256").update(bytes).digest("hex");
  files.set("/releases/latest/download/SHA256SUMS", opts.omitSum ? "" : `${sum}  ${asset}\n`);
  server = Bun.serve({
    port: 0,
    fetch: (req) => {
      const body = files.get(new URL(req.url).pathname);
      return body === undefined ? new Response("no", { status: 404 }) : new Response(body);
    },
  });
}

function deps(over: Partial<UpdateDeps> = {}): UpdateDeps {
  return {
    execPath: bin,
    compiled: true,
    currentVersion: "v0.1.0",
    env: { HOME: home, TG_RELAY_RELEASES_URL: `http://127.0.0.1:${server?.port}/releases` },
    platform: "linux",
    arch: "x64",
    fetchFn: fetch,
    run: (cmd) => {
      if (cmd[0] === "systemctl" || cmd[0] === "launchctl") {
        calls.push(cmd);
        if (cmd.includes("is-active")) return { code: 0, stdout: "active\n" };
        return { code: 0, stdout: "" };
      }
      const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
      return { code: r.exitCode ?? 1, stdout: r.stdout.toString() };
    },
    uid: 1000,
    sleep: async () => {},
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...over,
  };
}

function installUnit(): void {
  mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
  writeFileSync(join(home, ".config", "systemd", "user", "telegram-relay.service"), "[Service]\n");
}

describe("update", () => {
  test("downloads, verifies, replaces the executable, restarts the service, prints both versions", async () => {
    publish("v0.2.0");
    installUnit();
    const config = join(home, ".config", "telegram-relay", "relay.env");
    mkdirSync(join(home, ".config", "telegram-relay"), { recursive: true });
    writeFileSync(config, "TG_TARGET=launcher\n");
    const token = join(home, ".claude", "channels", "telegram");
    mkdirSync(token, { recursive: true });
    writeFileSync(join(token, ".env"), "TELEGRAM_BOT_TOKEN=1:a\n");
    writeFileSync(join(token, "access.json"), '{"allowFrom":["1"]}');

    expect(await runUpdate(deps())).toBe(0);
    expect(Bun.spawnSync([bin, "version"]).stdout.toString().trim()).toBe("v0.2.0");
    expect((Bun.spawnSync([bin, "version"]).exitCode)).toBe(0);
    expect(out.join("\n")).toContain("v0.1.0 -> v0.2.0");
    expect(calls).toContainEqual(["systemctl", "--user", "restart", "telegram-relay.service"]);
    // Config, token and pairing are untouched, and no temporary file is left next to the executable.
    expect(readFileSync(config, "utf8")).toBe("TG_TARGET=launcher\n");
    expect(readFileSync(join(token, ".env"), "utf8")).toBe("TELEGRAM_BOT_TOKEN=1:a\n");
    expect(readFileSync(join(token, "access.json"), "utf8")).toBe('{"allowFrom":["1"]}');
    expect(readdirSync(join(home, ".local", "bin"))).toEqual(["telegram-relay"]);
  });

  test("a checksum mismatch changes nothing and restarts nothing", async () => {
    publish("v0.2.0", { sumOf: "0".repeat(64) });
    installUnit();
    expect(await runUpdate(deps())).toBe(1);
    expect(err.join("\n")).toContain("checksum mismatch");
    expect(readFileSync(bin, "utf8")).toBe("#!/bin/sh\necho old\n");
    expect(calls).toEqual([]);
  });

  test("a release with no checksum for this build is refused", async () => {
    publish("v0.2.0", { omitSum: true });
    expect(await runUpdate(deps())).toBe(1);
    expect(err.join("\n")).toContain("no checksum");
    expect(readFileSync(bin, "utf8")).toBe("#!/bin/sh\necho old\n");
  });

  test("a failed download changes nothing", async () => {
    publish("v0.2.0");
    files.delete("/releases/latest/download/telegram-relay-linux-x64.tar.gz");
    expect(await runUpdate(deps())).toBe(1);
    expect(err.join("\n")).toContain("could not download");
    expect(readFileSync(bin, "utf8")).toBe("#!/bin/sh\necho old\n");
  });

  test("already on the latest release: nothing replaced, nothing restarted", async () => {
    publish("v0.1.0");
    installUnit();
    expect(await runUpdate(deps())).toBe(0);
    expect(out.join("\n")).toContain("already on the latest release (v0.1.0)");
    expect(readdirSync(join(home, ".local", "bin"))).toEqual(["telegram-relay"]);
    expect(readFileSync(bin, "utf8")).toBe("#!/bin/sh\necho old\n");
    expect(calls).toEqual([]);
  });

  test("a stopped service stays stopped", async () => {
    publish("v0.2.0");
    installUnit();
    const run = deps().run;
    expect(
      await runUpdate(
        deps({ run: (cmd) => (cmd.includes("is-active") ? { code: 3, stdout: "inactive\n" } : run(cmd)) }),
      ),
    ).toBe(0);
    expect(out.join("\n")).toContain("left stopped");
    expect(calls.some((c) => c.includes("restart"))).toBe(false);
  });

  test.each(["", "unknown\n"])("a service state of %j is an error naming the restart command, not a stopped service", async (stdout) => {
    publish("v0.2.0");
    installUnit();
    const run = deps().run;
    expect(await runUpdate(deps({ run: (cmd) => (cmd.includes("is-active") ? { code: 1, stdout } : run(cmd)) }))).toBe(1);
    expect(out.join("\n")).not.toContain("left stopped");
    expect(err.join("\n")).toContain("systemctl --user restart telegram-relay");

    // The file is already replaced, so the next run has nothing to do but still names the command.
    out = [];
    expect(await runUpdate(deps({ currentVersion: "v0.2.0" }))).toBe(0);
    expect(out.join("\n")).toContain("systemctl --user restart telegram-relay");
  });

  test("a download cut off partway is reported and changes nothing", async () => {
    publish("v0.2.0");
    const fetchFn = (async (url: string) => {
      if (url.endsWith("SHA256SUMS")) return fetch(url);
      return new Response(new ReadableStream({ start: (c) => c.error(new Error("connection reset")) }));
    }) as unknown as typeof fetch;
    expect(await runUpdate(deps({ fetchFn }))).toBe(1);
    expect(err.join("\n")).toContain("could not download telegram-relay-linux-x64.tar.gz: connection reset");
    expect(readFileSync(bin, "utf8")).toBe("#!/bin/sh\necho old\n");
  });

  test("updates when programs in the temporary folder cannot run (noexec)", async () => {
    publish("v0.2.0");
    const run = deps().run;
    const noexec = (cmd: string[]) => (cmd[0].includes("telegram-relay-update-") ? { code: 126, stdout: "" } : run(cmd));
    expect(await runUpdate(deps({ run: noexec }))).toBe(0);
    expect(Bun.spawnSync([bin, "version"]).stdout.toString().trim()).toBe("v0.2.0");
  });

  test("a downloaded executable that does not run changes nothing and leaves no file behind", async () => {
    publish("v0.2.0");
    const run = deps().run;
    const broken = (cmd: string[]) => (cmd[1] === "version" ? { code: 126, stdout: "" } : run(cmd));
    expect(await runUpdate(deps({ run: broken }))).toBe(1);
    expect(err.join("\n")).toContain("does not run on this machine");
    expect(readFileSync(bin, "utf8")).toBe("#!/bin/sh\necho old\n");
    expect(readdirSync(join(home, ".local", "bin"))).toEqual(["telegram-relay"]);
  });

  test("a temporary folder that cannot be created is reported, not thrown", async () => {
    publish("v0.2.0");
    const before = process.env.TMPDIR;
    process.env.TMPDIR = join(tmp, "absent");
    try {
      expect(await runUpdate(deps())).toBe(1);
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
    expect(err.join("\n")).toContain("telegram-relay: update: ");
    expect(readFileSync(bin, "utf8")).toBe("#!/bin/sh\necho old\n");
  });

  test("no service installed: says so and still updates", async () => {
    publish("v0.2.0");
    expect(await runUpdate(deps())).toBe(0);
    expect(out.join("\n")).toContain("no relay service is installed");
    expect(calls).toEqual([]);
    expect(Bun.spawnSync([bin, "version"]).stdout.toString().trim()).toBe("v0.2.0");
  });

  test("macOS: unloads and reloads the launchd agent", async () => {
    publish("v0.2.0");
    // The macOS asset name is used; serve the same archive under it.
    for (const [k, v] of [...files]) files.set(k.replace("linux-x64", "darwin-arm64"), v);
    files.set(
      "/releases/latest/download/SHA256SUMS",
      String(files.get("/releases/latest/download/SHA256SUMS")) +
        String(files.get("/releases/latest/download/SHA256SUMS")).replace("linux-x64", "darwin-arm64"),
    );
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(join(home, "Library", "LaunchAgents", "dev.telegram-relay.plist"), "<plist/>");
    const run = deps().run;
    let loaded = true;
    const mac = deps({
      platform: "darwin",
      arch: "arm64",
      run: (cmd) => {
        if (cmd[0] === "launchctl") {
          calls.push(cmd);
          if (cmd[1] === "bootout") loaded = false;
          if (cmd[1] === "bootstrap") loaded = true;
          if (cmd[1] === "print") return { code: loaded ? 0 : 1, stdout: "" };
          return { code: 0, stdout: "" };
        }
        return run(cmd);
      },
    });
    expect(await runUpdate(mac)).toBe(0);
    const verbs = calls.map((c) => c[1]);
    expect(verbs).toContain("bootout");
    expect(verbs.indexOf("bootout")).toBeLessThan(verbs.indexOf("bootstrap"));
    expect(calls.find((c) => c[1] === "bootstrap")).toEqual([
      "launchctl", "bootstrap", "gui/1000", join(home, "Library", "LaunchAgents", "dev.telegram-relay.plist"),
    ]);
  });

  test("a source install gets a clear message and nothing is downloaded", async () => {
    expect(await runUpdate(deps({ compiled: false, fetchFn: (() => { throw new Error("no network"); }) as never }))).toBe(1);
    expect(err.join("\n")).toContain("source install");
    expect(err.join("\n")).toContain("git pull");
  });

  test("an executable that cannot be replaced is reported, with no temporary file left", async () => {
    publish("v0.2.0");
    chmodSync(join(home, ".local", "bin"), 0o555);
    try {
      if (process.getuid?.() === 0) return; // root ignores directory modes
      expect(await runUpdate(deps())).toBe(1);
      expect(err.join("\n")).toContain("could not replace");
    } finally {
      chmodSync(join(home, ".local", "bin"), 0o755);
    }
    expect(readdirSync(join(home, ".local", "bin"))).toEqual(["telegram-relay"]);
  });
});

describe("update helpers", () => {
  test("maps OS and CPU to the release asset target", () => {
    const run = () => ({ code: 0, stdout: "0\n" });
    expect(detectTarget({ platform: "linux", arch: "arm64", run })).toBe("linux-arm64");
    expect(detectTarget({ platform: "darwin", arch: "x64", run })).toBe("darwin-x64");
    expect(detectTarget({ platform: "darwin", arch: "x64", run: () => ({ code: 0, stdout: "1\n" }) })).toBe("darwin-arm64");
    expect(() => detectTarget({ platform: "win32", arch: "x64", run })).toThrow(/no build/);
    expect(() => detectTarget({ platform: "linux", arch: "ia32", run })).toThrow(/no build/);
  });

  test("reads a checksum from SHA256SUMS, with or without the binary-mode star", () => {
    const sums = `ABC123  telegram-relay-linux-x64.tar.gz\ndef456 *telegram-relay-darwin-arm64.tar.gz\n`;
    expect(checksumFor(sums, "telegram-relay-linux-x64.tar.gz")).toBe("abc123");
    expect(checksumFor(sums, "telegram-relay-darwin-arm64.tar.gz")).toBe("def456");
    expect(checksumFor(sums, "telegram-relay-linux-arm64.tar.gz")).toBeNull();
  });
});
