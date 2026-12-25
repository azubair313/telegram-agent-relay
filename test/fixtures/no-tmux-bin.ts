// A folder of links to the system's commands, without tmux, so a test can put it on PATH in place
// of /usr/bin and /bin and see tmux as missing.

import { mkdtempSync, readdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Make the folder. The caller removes it. */
export function noTmuxBin(): string {
  const out = mkdtempSync(join(tmpdir(), "tg-notmux-"));
  // A name seen once is never linked again: on merged-/usr systems /bin and /usr/bin list the
  // same names, and a dangling link there would pass an existsSync check.
  const seen = new Set<string>(["tmux"]);
  for (const dir of ["/usr/bin", "/bin"]) {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (seen.has(name)) continue;
      seen.add(name);
      symlinkSync(join(dir, name), join(out, name));
    }
  }
  return out;
}
