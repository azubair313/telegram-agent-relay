// Backend `whisper-local`: faster-whisper on this machine, CPU, int8. Audio never
// leaves the server. The model is loaded once by a long-lived helper process
// (whisper_worker.py, run with the user-space venv), so each note does not pay the
// load time. The helper is started on the first note and restarted after a timeout
// or crash. The protocol is one JSON object per line in each direction.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { appDir } from "../app-files.ts";
import { VoiceError, type VoiceBackend } from "./types.ts";

/** The user-space venv that scripts/install-voice.sh creates. */
export const WHISPER_VENV = join(homedir(), ".local", "share", "telegram-relay", "whisper-venv");
export const WHISPER_PYTHON = join(WHISPER_VENV, "bin", "python");
export const WORKER_SCRIPT = join(appDir(), "src", "voice", "whisper_worker.py");

const MODEL_NAME = /^[A-Za-z0-9._-]+$/;

export interface WhisperConfig {
  /** faster-whisper model name, e.g. small or medium. */
  model: string;
  /** ISO language code, or "" to auto-detect. */
  language: string;
  /** Python to run the worker with. Defaults to the venv's. */
  python?: string;
  /** Worker script to run. Defaults to whisper_worker.py. Tests use a fake. */
  script?: string;
}

/** Null when the config is usable, otherwise the reason it is not. */
export function whisperConfigProblem(cfg: WhisperConfig): string | null {
  if (!MODEL_NAME.test(cfg.model)) return `WHISPER_MODEL "${cfg.model}" is not a model name`;
  if (cfg.language && !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(cfg.language)) {
    return `WHISPER_LANGUAGE "${cfg.language}" is not a language code`;
  }
  return null;
}

/** Splits a byte stream into lines. Lines are queued until someone asks for one. */
class LineReader {
  private buf = "";
  private queue: string[] = [];
  private waiters: ((line: string | null) => void)[] = [];
  private finished = false;
  private readonly decoder = new TextDecoder();

  constructor(stream: ReadableStream<Uint8Array>) {
    void this.pump(stream);
  }

  private async pump(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        this.buf += this.decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = this.buf.indexOf("\n")) >= 0) {
          this.push(this.buf.slice(0, nl));
          this.buf = this.buf.slice(nl + 1);
        }
      }
    } catch {
      // A dead pipe ends the reader; the waiters get null below.
    }
    this.finished = true;
    for (const w of this.waiters.splice(0)) w(null);
  }

  private push(line: string): void {
    const w = this.waiters.shift();
    if (w) w(line);
    else this.queue.push(line);
  }

  /** The next line, or null when the stream has ended. */
  next(): Promise<string | null> {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift()!);
    if (this.finished) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

interface Helper {
  proc: Bun.Subprocess<"pipe", "pipe", "ignore">;
  lines: LineReader;
}

/** Resolves with the next line, or rejects with VoiceError when the signal aborts first. */
function nextLine(lines: LineReader, signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new VoiceError("aborted"));
    const onAbort = () => reject(new VoiceError("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    lines.next().then(
      (line) => {
        signal.removeEventListener("abort", onAbort);
        resolve(line);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export function whisperLocalBackend(cfg: WhisperConfig): VoiceBackend {
  const python = cfg.python ?? WHISPER_PYTHON;
  const script = cfg.script ?? WORKER_SCRIPT;
  let helper: Helper | null = null;
  let seq = 0;

  function kill(): void {
    if (helper) {
      try {
        helper.proc.kill();
      } catch {
        // Already gone.
      }
      helper = null;
    }
  }

  /** Start the worker if needed and wait for its "ready" line (the model is loaded). */
  async function ensureHelper(signal: AbortSignal): Promise<Helper> {
    if (helper) return helper;
    const proc = Bun.spawn([python, script, cfg.model, cfg.language], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    const lines = new LineReader(proc.stdout);
    const started: Helper = { proc, lines };
    helper = started;
    let first: string | null;
    try {
      first = await nextLine(lines, signal);
    } catch (err) {
      kill();
      throw err;
    }
    const msg = parseLine(first);
    if (!msg || msg.ready !== true) {
      kill();
      const why = msg && typeof msg.fatal === "string" ? msg.fatal : "the model did not load";
      throw new VoiceError(`whisper-local failed to start: ${shorten(why)}`);
    }
    return started;
  }

  return {
    name: "whisper-local",
    close: kill,
    async transcribe(audio, signal) {
      const dir = mkdtempSync(join(tmpdir(), "tg-voice-"));
      try {
        const path = join(dir, "voice.ogg");
        writeFileSync(path, audio, { mode: 0o600 });

        const h = await ensureHelper(signal);
        const id = ++seq;
        h.proc.stdin.write(`${JSON.stringify({ id, path })}\n`);
        h.proc.stdin.flush();

        let line: string | null;
        try {
          line = await nextLine(h.lines, signal);
        } catch (err) {
          // Timed out or aborted mid-note: the worker may still be busy, so drop it.
          kill();
          throw err;
        }
        const msg = parseLine(line);
        if (!msg || msg.id !== id) {
          kill();
          throw new VoiceError("whisper-local stopped unexpectedly");
        }
        if (typeof msg.error === "string") throw new VoiceError(`transcription failed: ${shorten(msg.error)}`);
        const text = typeof msg.text === "string" ? msg.text.trim() : "";
        if (!text) throw new VoiceError("transcription came back empty");
        return text;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

function parseLine(line: string | null): Record<string, unknown> | null {
  if (line === null) return null;
  try {
    const v = JSON.parse(line);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** One line, at most 120 characters, so an error from Python fits a Telegram reply. */
function shorten(text: string): string {
  const one = text.split("\n")[0].trim();
  return one.length > 120 ? `${one.slice(0, 117)}...` : one;
}
