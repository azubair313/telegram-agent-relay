// scripts/deploy-room.sh with a stand-in for wrangler: it must deploy, set the two secrets through
// stdin, save the admin token privately, keep secrets on a redeploy, and never print them.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "scripts", "deploy-room.sh");
let dir: string;
let wrangler: string;
let calls: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tg-deploy-test-"));
  calls = join(dir, "calls.log");
  wrangler = join(dir, "wrangler");
  writeFileSync(
    wrangler,
    `#!/bin/sh
echo "$@" >> "${calls}"
case "$1" in
  whoami) [ -f "${dir}/signed-out" ] && exit 1; echo "you are logged in"; exit 0 ;;
  deploy) echo "Uploaded telegram-relay-room"; echo "Deployed telegram-relay-room triggers"; echo "  https://telegram-relay-room.example-account.workers.dev"; exit 0 ;;
  secret) echo "secret $3 <$(cat)>" >> "${calls}.stdin"; echo "Success"; exit 0 ;;
esac
exit 1
`,
  );
  chmodSync(wrangler, 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(args: string[] = []) {
  const r = Bun.spawnSync(["bash", SCRIPT, ...args], {
    env: { PATH: process.env.PATH!, HOME: dir, WRANGLER: wrangler, TG_ROOM_CONFIG_DIR: join(dir, "cfg") },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

const service = () => JSON.parse(readFileSync(join(dir, "cfg", "room-service.json"), "utf8")) as { url: string; adminToken: string };
const secretsSet = () => (existsSync(`${calls}.stdin`) ? readFileSync(`${calls}.stdin`, "utf8").trim().split("\n") : []);

describe("scripts/deploy-room.sh", () => {
  test("deploys, sets both secrets on stdin, saves the admin token privately, prints no secret", () => {
    const r = run();
    expect(r.code).toBe(0);
    const s = service();
    expect(s.url).toBe("https://telegram-relay-room.example-account.workers.dev");
    expect(s.adminToken.length).toBeGreaterThanOrEqual(40);
    expect(statSync(join(dir, "cfg", "room-service.json")).mode & 0o777).toBe(0o600);
    const sec = secretsSet();
    expect(sec).toHaveLength(2);
    expect(sec[0]).toContain("ROOM_ADMIN_TOKEN");
    expect(sec[0]).toContain(`<${s.adminToken}>`);
    expect(sec[1]).toContain("ROOM_ID_SECRET");
    const idSecret = /<(.*)>/.exec(sec[1])![1];
    expect(idSecret).not.toBe(s.adminToken);
    // never on a command line, never in the output
    const log = readFileSync(calls, "utf8");
    expect(log).not.toContain(s.adminToken);
    expect(log).not.toContain(idSecret);
    expect(r.out).not.toContain(s.adminToken);
    expect(r.out).not.toContain(idSecret);
    expect(r.out).toContain("telegram-relay room create");
  });

  test("a second run redeploys and keeps the secrets", () => {
    run();
    const first = service();
    const r = run();
    expect(r.code).toBe(0);
    expect(r.out).toContain("keeping the secrets already set");
    expect(service()).toEqual(first);
    expect(secretsSet()).toHaveLength(2);
  });

  test("--reset-secrets makes new ones and warns that room ids stop working", () => {
    run();
    const first = service();
    const r = run(["--reset-secrets"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("every existing room's id stops working");
    expect(service().adminToken).not.toBe(first.adminToken);
    expect(secretsSet()).toHaveLength(4);
  });

  test("refuses when wrangler is not signed in, and sets nothing", () => {
    writeFileSync(join(dir, "signed-out"), "");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("wrangler login");
    expect(existsSync(join(dir, "cfg", "room-service.json"))).toBe(false);
    expect(secretsSet()).toHaveLength(0);
  });

  test("passes --name through, and rejects a bad name", () => {
    expect(run(["--name", "my-room"]).code).toBe(0);
    expect(readFileSync(calls, "utf8")).toContain("deploy --name my-room");
    expect(run(["--name", "Bad Name"]).code).toBe(1);
  });

  test("the Worker's secrets are not in the repo's wrangler config", () => {
    const cfg = readFileSync(join(import.meta.dir, "..", "room", "wrangler.toml"), "utf8");
    expect(cfg).not.toMatch(/TOKEN\s*=|SECRET\s*=/);
    mkdirSync(join(dir, "x"));
  });
});
