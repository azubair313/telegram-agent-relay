// scripts/deploy-room.sh with a stand-in for wrangler: it must deploy, set the two secrets through
// stdin, save the admin token privately, keep secrets on a redeploy, and never print them.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
name=default; prev=; for a in "$@"; do [ "$prev" = --name ] && name="$a"; prev="$a"; done
set_file="${dir}/secrets.$name"
case "$1" in
  whoami) [ -f "${dir}/signed-out" ] && exit 1; echo "you are logged in"; exit 0 ;;
  deploy) echo "Uploaded telegram-relay-room"; echo "Deployed telegram-relay-room triggers"; echo "  https://telegram-relay-room.example-account.workers.dev"; exit 0 ;;
  secret)
    if [ "$2" = list ]; then echo "["; [ ! -f "$set_file" ] || sed 's/.*/{ "name": "&", "type": "secret_text" }/' "$set_file"; echo "]"; exit 0; fi
    echo "$3" >> "$set_file"
    echo "secret $3 <$(cat)>" >> "${calls}.stdin"; echo "Success"; exit 0 ;;
esac
exit 1
`,
  );
  chmodSync(wrangler, 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(args: string[] = []) {
  const r = Bun.spawnSync(["bash", SCRIPT, ...args], {
    env: { PATH: process.env.PATH!, HOME: dir, WRANGLER: wrangler },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

const serviceFile = () => join(dir, ".config", "telegram-relay", "room-service.json");
const service = () => JSON.parse(readFileSync(serviceFile(), "utf8")) as { url: string; adminToken: string };
const secretsSet = () => (existsSync(`${calls}.stdin`) ? readFileSync(`${calls}.stdin`, "utf8").trim().split("\n") : []);

describe("scripts/deploy-room.sh", () => {
  test("deploys, sets both secrets on stdin, saves the admin token privately, prints no secret", () => {
    const r = run();
    expect(r.code).toBe(0);
    const s = service();
    expect(s.url).toBe("https://telegram-relay-room.example-account.workers.dev");
    expect(s.adminToken.length).toBeGreaterThanOrEqual(40);
    expect(statSync(serviceFile()).mode & 0o777).toBe(0o600);
    const sec = secretsSet();
    expect(sec).toHaveLength(2);
    expect(sec[0]).toContain("ROOM_ID_SECRET");
    expect(sec[1]).toContain("ROOM_ADMIN_TOKEN");
    expect(sec[1]).toContain(`<${s.adminToken}>`);
    const idSecret = /<(.*)>/.exec(sec[0])![1];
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
    expect(r.out).toContain("keeping the admin token already set");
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
    expect(existsSync(serviceFile())).toBe(false);
    expect(secretsSet()).toHaveLength(0);
  });

  test("passes --name through, and rejects a bad name", () => {
    expect(run(["--name", "my-room"]).code).toBe(0);
    expect(readFileSync(calls, "utf8")).toContain("deploy --name my-room");
    expect(run(["--name", "Bad Name"]).code).toBe(1);
  });

  test("without this machine's record it will not replace a deployed Worker's secrets, unless asked to", () => {
    run();
    rmSync(serviceFile());
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("--reset-secrets");
    expect(secretsSet()).toHaveLength(2);
    expect(existsSync(serviceFile())).toBe(false);
    expect(run(["--reset-secrets"]).code).toBe(0);
    expect(secretsSet()).toHaveLength(4);
  });

  test("a second Worker is not deployed over the record of the first, and gets its own secrets", () => {
    run();
    const first = service();
    const r = run(["--name", "other"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("holds the admin token of the Worker telegram-relay-room");
    expect(service()).toEqual(first);
    expect(readFileSync(calls, "utf8")).not.toContain("deploy --name other");
    rmSync(serviceFile());
    expect(run(["--name", "other"]).code).toBe(0);
    expect(secretsSet()).toHaveLength(4);
    expect(service().adminToken).not.toBe(first.adminToken);
  });
});
