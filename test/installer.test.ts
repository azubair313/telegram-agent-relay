// install.sh as the one-line installer: piped into sh, outside a clone, against a temporary HOME
// and a local copy of the GitHub release layout (file:// URLs). uname, ldd and sysctl are shims,
// and each release archive holds a small script in place of the real executable, which says which
// build it is. test/binary.test.ts runs the real compiled executable.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = readFileSync(join(ROOT, "install.sh"));
const TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"] as const;

let tmp: string;
let home: string;
let shims: string;
let releases: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tg-installer-"));
  home = join(tmp, "home");
  shims = join(tmp, "shims");
  releases = join(tmp, "releases");
  for (const d of [home, shims, releases]) mkdirSync(d);
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function shim(name: string, body: string): void {
  const p = join(shims, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
}

/** uname -s and -m answer as the given machine; sysctl says whether the shell runs under Rosetta. */
function machine(os: string, arch: string, opts: { rosetta?: boolean; musl?: boolean } = {}): void {
  shim("uname", `case "$1" in -s) echo '${os}' ;; -m) echo '${arch}' ;; *) echo '${os}' ;; esac`);
  shim("sysctl", `[ "$2" = sysctl.proc_translated ] && echo ${opts.rosetta ? 1 : 0}`);
  shim("ldd", opts.musl ? `echo "musl libc (${arch})" >&2; exit 1` : `echo "ldd (GNU libc) 2.39"`);
}

/** A release in releases/<dir>: one archive per target, each with a fake telegram-relay, and SHA256SUMS. */
function release(dir = "latest/download", opts: { corrupt?: string; omit?: string } = {}): void {
  const out = join(releases, dir);
  mkdirSync(out, { recursive: true });
  const sums: string[] = [];
  for (const t of TARGETS) {
    const stage = join(tmp, `stage-${t}`);
    mkdirSync(stage, { recursive: true });
    const bin = join(stage, "telegram-relay");
    writeFileSync(
      bin,
      `#!/bin/sh\necho "$*" >> "${join(tmp, "calls.log")}"\n[ "$1" = version ] && echo "fake ${t}"\nexit 0\n`,
    );
    chmodSync(bin, 0o755);
    const asset = `telegram-relay-${t}.tar.gz`;
    const tar = Bun.spawnSync(["tar", "-czf", join(out, asset), "-C", stage, "telegram-relay"]);
    expect(tar.exitCode).toBe(0);
    let sum = createHash("sha256").update(readFileSync(join(out, asset))).digest("hex");
    if (opts.corrupt === t) sum = sum.replace(/^./, (c) => (c === "0" ? "1" : "0"));
    if (opts.omit !== t) sums.push(`${sum}  ${asset}`);
  }
  writeFileSync(join(out, "SHA256SUMS"), `${sums.join("\n")}\n`);
}

/** Pipe install.sh into sh, as `curl ... | sh -s -- args` does. */
async function pipeInstall(
  args: string[],
  extra: Record<string, string> = {},
  wrap: string[] = [],
): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([...wrap, "sh", "-s", "--", ...args], {
    cwd: tmp,
    env: { HOME: home, PATH: `${shims}:/usr/bin:/bin`, TG_RELAY_RELEASES_URL: `file://${releases}`, ...extra },
    stdin: SCRIPT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}

const installed = () => join(home, ".local", "bin", "telegram-relay");

describe("install.sh: picks the build for this machine", () => {
  for (const [os, arch, opts, want] of [
    ["Linux", "x86_64", {}, "linux-x64"],
    ["Linux", "aarch64", {}, "linux-arm64"],
    ["Linux", "arm64", {}, "linux-arm64"],
    ["Darwin", "arm64", {}, "darwin-arm64"],
    ["Darwin", "x86_64", {}, "darwin-x64"],
    ["Darwin", "x86_64", { rosetta: true }, "darwin-arm64"],
  ] as const) {
    test(`${os} ${arch}${"rosetta" in opts ? " under Rosetta" : ""} gets ${want}`, async () => {
      machine(os, arch, opts);
      release();
      const r = await pipeInstall(["--no-setup"]);
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(r.out).toContain(`telegram-relay for ${want}, release latest`);
      expect(r.out).toContain("checksum ok");
      expect(r.out).toContain(`(fake ${want})`);
      expect(readFileSync(installed(), "utf8")).toContain(`fake ${want}`);
      expect(r.out).toContain("is not on your PATH");
      expect(r.out).toContain(`run the guided setup in your terminal: ${installed()} setup`);
      expect(readFileSync(join(tmp, "calls.log"), "utf8")).toBe("version\n");
    });
  }

  for (const [os, arch, why] of [
    ["Linux", "i686", "no build for the i686 CPU"],
    ["Linux", "armv7l", "no build for the armv7l CPU"],
    ["FreeBSD", "amd64", "no build for FreeBSD"],
    ["MINGW64_NT-10.0-19045", "x86_64", "native Windows is not supported"],
  ] as const) {
    test(`${os} ${arch} is refused`, async () => {
      machine(os, arch);
      release();
      const r = await pipeInstall(["--no-setup"]);
      expect(r.code).toBe(1);
      expect(r.err).toContain(why);
      expect(existsSync(installed())).toBe(false);
    });
  }

  test("Linux with musl libc is refused, because the builds need glibc", async () => {
    machine("Linux", "x86_64", { musl: true });
    release();
    const r = await pipeInstall(["--no-setup"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("musl");
    expect(existsSync(installed())).toBe(false);
  });
});

describe("install.sh: checks what it downloads", () => {
  test("a checksum mismatch is refused, and an installed copy is left alone", async () => {
    machine("Linux", "x86_64");
    release("latest/download", { corrupt: "linux-x64" });
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeFileSync(installed(), "#!/bin/sh\necho old\n", { mode: 0o755 });
    const r = await pipeInstall(["--no-setup"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("checksum mismatch for telegram-relay-linux-x64.tar.gz");
    expect(r.err).toContain("refusing to install");
    expect(r.out).not.toContain("checksum ok");
    expect(readFileSync(installed(), "utf8")).toBe("#!/bin/sh\necho old\n");
  });

  test("an archive with no line in SHA256SUMS is refused", async () => {
    machine("Linux", "aarch64");
    release("latest/download", { omit: "linux-arm64" });
    const r = await pipeInstall(["--no-setup"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("SHA256SUMS has no checksum for telegram-relay-linux-arm64.tar.gz");
    expect(existsSync(installed())).toBe(false);
  });

  test("a release that cannot be downloaded stops the install", async () => {
    machine("Linux", "x86_64");
    const r = await pipeInstall(["--no-setup"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("could not download SHA256SUMS for release latest");
    expect(existsSync(installed())).toBe(false);
  });
});

describe("install.sh: versions and the setup", () => {
  test("--version <tag> and --version=<tag> install that release", async () => {
    machine("Darwin", "arm64");
    release("download/v1.2.3");
    const flag = await pipeInstall(["--version", "v1.2.3", "--no-setup"]);
    expect(flag.code).toBe(0);
    expect(flag.out).toContain("release v1.2.3");
    rmSync(installed());
    const joined = await pipeInstall(["--version=v1.2.3", "--no-setup"]);
    expect(joined.code).toBe(0);
    expect(existsSync(installed())).toBe(true);
  });

  for (const bad of ["1.2.3", "v1/../../x", "v1.2.3?x=1", ""]) {
    test(`a version that is not a release tag is refused: "${bad}"`, async () => {
      machine("Linux", "x86_64");
      release();
      const r = await pipeInstall(["--version", bad, "--no-setup"]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("not a release tag");
    });
  }

  test("an unknown option is refused", async () => {
    machine("Linux", "x86_64");
    const r = await pipeInstall(["--setup"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("unknown argument: --setup");
  });

  test.skipIf(process.platform !== "linux")("without a terminal it says how to start the setup, and does not start it", async () => {
    machine("Linux", "x86_64");
    release();
    // setsid drops the controlling terminal, as when there is no terminal to ask questions in.
    const r = await pipeInstall([], { PATH: `${join(home, ".local", "bin")}:${shims}:/usr/bin:/bin` }, ["setsid", "-w"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`no terminal to ask questions in. Run the guided setup in your terminal: ${installed()} setup`);
    expect(r.out).not.toContain("is not on your PATH");
    expect(readFileSync(join(tmp, "calls.log"), "utf8")).toBe("version\n");
  });
});

test("run from a clone, install.sh hands over to the source install", async () => {
  const proc = Bun.spawn(["sh", join(ROOT, "install.sh"), "--help"], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(out).toContain("setup.sh - install the Telegram relay");
  expect(out).toContain("--setup       guided setup");
  expect(out).toEndWith("relay.env value without asking.\n");
});
