// `telegram-relay update` - move an installed executable to the latest release without a reinstall.
//
// It does what install.sh does: download SHA256SUMS and the archive for this OS and CPU from the
// latest GitHub release, refuse anything that does not match the published checksum, copy the new
// executable next to the old one and rename it into place, so the running relay keeps its file
// until it restarts. Then it restarts the service the setup installed (systemd --user or launchd).
// The config (relay.env), the bot token and the pairing are never touched.
//
// Everything outside the process is injected, so the tests run it against a local release server.

import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

const REPO = "azubair313/telegram-agent-relay";
const UNIT = "telegram-relay.service";
const LAUNCHD_LABEL = "dev.telegram-relay";
const RESTART_COMMAND = {
  systemd: "systemctl --user restart telegram-relay",
  launchd: "telegram-relay install --now",
};

export interface UpdateDeps {
  /** The running program: replaced in place. */
  execPath: string;
  /** False when running from a clone with Bun, which has no executable to replace. */
  compiled: boolean;
  /** The version this executable reports. */
  currentVersion: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  arch: string;
  fetchFn: typeof fetch;
  /** Run a program and wait. Never throws; a program that cannot start has a non-zero code. */
  run: (cmd: string[], env?: NodeJS.ProcessEnv) => { code: number; stdout: string };
  uid: number;
  sleep: (ms: number) => Promise<void>;
  out: (line: string) => void;
  err: (line: string) => void;
}

export function realUpdateDeps(currentVersion: string, compiled: boolean): UpdateDeps {
  return {
    execPath: process.execPath,
    compiled,
    currentVersion,
    env: process.env,
    platform: process.platform,
    arch: process.arch,
    fetchFn: fetch,
    run: (cmd, env) => {
      try {
        const r = Bun.spawnSync(cmd, { env: env ?? process.env, stdout: "pipe", stderr: "pipe" });
        return { code: r.exitCode ?? 1, stdout: r.stdout.toString() };
      } catch {
        return { code: 127, stdout: "" };
      }
    },
    uid: process.getuid?.() ?? 0,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  };
}

/** The release asset name for this machine, as install.sh picks it. Throws when there is no build. */
export function detectTarget(d: Pick<UpdateDeps, "platform" | "arch" | "run">): string {
  let os: string;
  if (d.platform === "linux") os = "linux";
  else if (d.platform === "darwin") os = "darwin";
  else throw new Error(`no build for ${d.platform}. Builds exist for macOS and Linux (on Windows, use WSL2).`);

  let arch: string;
  if (d.arch === "x64") arch = "x64";
  else if (d.arch === "arm64") arch = "arm64";
  else throw new Error(`no build for the ${d.arch} CPU on ${os}. Builds exist for x64 and arm64.`);

  // A process under Rosetta reports x64 on Apple silicon; the native build is the right one.
  if (os === "darwin" && arch === "x64" && d.run(["sysctl", "-n", "sysctl.proc_translated"]).stdout.trim() === "1") {
    arch = "arm64";
  }
  return `${os}-${arch}`;
}

function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** The checksum SHA256SUMS lists for an asset, lower case, or null. */
export function checksumFor(sums: string, asset: string): string | null {
  for (const line of sums.split("\n")) {
    const [hash, name] = line.trim().split(/\s+/);
    if (hash && (name === asset || name === `*${asset}`)) return hash.toLowerCase();
  }
  return null;
}

async function download(d: UpdateDeps, url: string, what: string): Promise<Uint8Array> {
  let res: Response;
  let body: ArrayBuffer;
  try {
    res = await d.fetchFn(url);
    body = await res.arrayBuffer();
  } catch (e) {
    throw new Error(`could not download ${what}: ${(e as Error).message}`);
  }
  if (!res.ok) throw new Error(`could not download ${what} (HTTP ${res.status})`);
  // Like install.sh's --proto-redir =https: a release download may not be bounced to plain http.
  if (!d.env.TG_RELAY_RELEASES_URL && res.url && !res.url.startsWith("https://")) {
    throw new Error(`${what} was redirected to a non-https address; refusing to use it`);
  }
  return new Uint8Array(body);
}

/** How the service runs, if the setup installed one: systemd --user, launchd, or none. */
function installedService(d: UpdateDeps, home: string): "systemd" | "launchd" | null {
  if (d.platform === "darwin") {
    return existsSync(join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`)) ? "launchd" : null;
  }
  return existsSync(join(home, ".config", "systemd", "user", UNIT)) ? "systemd" : null;
}

/** Restart the service if it is running. A stopped service stays stopped. Returns a line for the user. */
async function restartService(d: UpdateDeps, home: string): Promise<string> {
  const kind = installedService(d, home);
  if (kind === null) {
    return "no relay service is installed here, so nothing was restarted. If the relay runs another way, restart it yourself.";
  }
  if (kind === "systemd") {
    const state = d.run(["systemctl", "--user", "is-active", UNIT]).stdout.trim();
    if (["inactive", "failed", "deactivating"].includes(state)) {
      return `the service is not running, so it was left stopped. Start it with: systemctl --user start telegram-relay`;
    }
    if (!["active", "activating", "reloading"].includes(state)) {
      throw new Error(
        "the executable is updated, but systemd --user did not say whether the service is running, so it was not restarted.\n" +
          `  Run this from your own login session: ${RESTART_COMMAND.systemd}`,
      );
    }
    const r = d.run(["systemctl", "--user", "restart", UNIT]);
    if (r.code !== 0) {
      throw new Error(`the executable is updated, but the service did not restart. Run: ${RESTART_COMMAND.systemd}`);
    }
    return "restarted the service (systemd --user).";
  }
  const domain = `gui/${d.uid}`;
  const target = `${domain}/${LAUNCHD_LABEL}`;
  const plist = join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  if (d.run(["launchctl", "print", target]).code !== 0) {
    return "the service is not loaded, so it was left stopped. Start it with: telegram-relay install --now";
  }
  // Same steps as the setup: unload, wait until it is gone, then load it again.
  d.run(["launchctl", "bootout", target]);
  for (let i = 0; i < 40 && d.run(["launchctl", "print", target]).code === 0; i++) await d.sleep(500);
  d.run(["launchctl", "enable", target]);
  const r = d.run(["launchctl", "bootstrap", domain, plist]);
  if (r.code !== 0) {
    throw new Error(`the executable is updated, but the service did not restart. Run: ${RESTART_COMMAND.launchd}`);
  }
  return "restarted the service (launchd).";
}

/** Run the update. Returns the exit code. */
export async function runUpdate(d: UpdateDeps): Promise<number> {
  if (!d.compiled) {
    d.err(
      "telegram-relay: this is a source install (a clone run with Bun), so there is no executable to replace.\n" +
        "  Update it with: git pull, then ./install.sh --now   (or install the prebuilt executable: see the README)",
    );
    return 1;
  }
  const home = d.env.HOME || homedir();
  const releases = d.env.TG_RELAY_RELEASES_URL || `https://github.com/${REPO}/releases`;
  let tmp: string | null = null;
  let staged: string | null = null;
  try {
    const target = detectTarget(d);
    const asset = `telegram-relay-${target}.tar.gz`;
    d.out(`update: current version ${d.currentVersion}; checking the latest release for ${target}`);

    const sums = new TextDecoder().decode(await download(d, `${releases}/latest/download/SHA256SUMS`, "SHA256SUMS"));
    const archive = await download(d, `${releases}/latest/download/${asset}`, asset);

    // Refuse anything that does not match the published checksum.
    const want = checksumFor(sums, asset);
    if (!want) throw new Error(`SHA256SUMS has no checksum for ${asset}; refusing to update`);
    const got = sha256Hex(archive);
    if (got !== want) throw new Error(`checksum mismatch for ${asset} (expected ${want}, got ${got}); refusing to update`);
    d.out("update: checksum ok");

    tmp = mkdtempSync(join(tmpdir(), "telegram-relay-update-"));
    const archiveFile = join(tmp, asset);
    writeFileSync(archiveFile, archive);
    const unpacked = join(tmp, "x");
    mkdirSync(unpacked);
    if (d.run(["tar", "-xzf", archiveFile, "-C", unpacked]).code !== 0) throw new Error(`could not unpack ${asset}`);
    const fresh = join(unpacked, "telegram-relay");
    if (!existsSync(fresh)) throw new Error(`${asset} does not contain telegram-relay`);

    // Copy next to the old one, then rename over it, so a running relay keeps its file until restart.
    // The service and the symlinks the setup made all point at this path. The version is read from
    // the copy, because the temporary folder may be mounted noexec.
    const dest = realpathSync(d.execPath);
    staged = join(dirname(dest), `.telegram-relay.new.${process.pid}`);
    try {
      copyFileSync(fresh, staged);
      chmodSync(staged, 0o755);
    } catch (e) {
      throw new Error(`could not replace ${dest}: ${(e as Error).message}`);
    }

    const newVersion = d.run([staged, "version"]).stdout.trim();
    if (!newVersion) throw new Error("the downloaded executable does not run on this machine; nothing was changed");
    if (newVersion === d.currentVersion) {
      d.out(`update: already on the latest release (${newVersion}); nothing to do`);
      const kind = installedService(d, home);
      if (kind) d.out(`update: if an earlier update could not restart the service, run: ${RESTART_COMMAND[kind]}`);
      return 0;
    }

    try {
      renameSync(staged, dest);
    } catch (e) {
      throw new Error(`could not replace ${dest}: ${(e as Error).message}`);
    }
    d.out(`update: replaced ${dest}`);
    d.out(`update: ${d.currentVersion} -> ${newVersion}`);

    d.out(`update: ${await restartService(d, home)}`);
    d.out("update: your config, bot token and pairing are unchanged");
    return 0;
  } catch (e) {
    d.err(`telegram-relay: update: ${(e as Error).message}`);
    return 1;
  } finally {
    if (staged) rmSync(staged, { force: true });
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}

export async function main(args: string[], currentVersion: string, compiled: boolean): Promise<number> {
  if (args.length > 0) {
    console.error("usage: telegram-relay update");
    return 2;
  }
  return runUpdate(realUpdateDeps(currentVersion, compiled));
}
