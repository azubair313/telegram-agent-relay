// Stands in for whisper_worker.py in tests. Run by bun as: bun <this file> <model> [<language>].
// The model name picks the behaviour: "fail-load" exits after a fatal line,
// "error" answers every note with an error, "hang" never answers a note.
// Otherwise each note answers with the process id (one id per helper, so a test
// can see the model was loaded once) and the audio size in bytes.

import { createInterface } from "node:readline";
import { statSync } from "node:fs";

const model = process.argv[2];
const emit = (obj: unknown) => process.stdout.write(`${JSON.stringify(obj)}\n`);

if (model === "fail-load") {
  emit({ fatal: "OSError: model not found" });
  process.exit(1);
}
emit({ ready: true });

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line) as { id: number; path: string };
  if (model === "hang") return;
  if (model === "error") {
    emit({ id: req.id, error: "RuntimeError: bad audio" });
    return;
  }
  emit({ id: req.id, text: ` pid ${process.pid} bytes ${statSync(req.path).size} ` });
});
