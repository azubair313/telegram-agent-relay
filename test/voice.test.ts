// Voice backends with real local processes and a real local HTTP server, plus the
// choice made from relay.env. Nothing here reaches the internet or a real model.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAiCompatibleBackend, openAiConfigProblem } from "../src/voice/openai-compatible.ts";
import { selectVoice } from "../src/voice/select.ts";
import { VoiceError } from "../src/voice/types.ts";
import { whisperConfigProblem, whisperLocalBackend } from "../src/voice/whisper-local.ts";

const FAKE_WORKER = join(import.meta.dir, "fixtures", "fake-whisper-worker.ts");
const AUDIO = new Uint8Array([79, 103, 103, 83, 1]); // five bytes, the size the fake reports

function fakeWhisper(model: string) {
  return whisperLocalBackend({ model, language: "", python: process.execPath, script: FAKE_WORKER });
}

describe("whisper-local backend", () => {
  test("transcribes through the worker and keeps one helper for many notes", async () => {
    const b = fakeWhisper("small");
    try {
      const signal = new AbortController().signal;
      const first = await b.transcribe(AUDIO, signal);
      const second = await b.transcribe(AUDIO, signal);
      expect(first).toMatch(/^pid \d+ bytes 5$/);
      expect(second).toBe(first); // same process id: the model was loaded once
    } finally {
      b.close();
    }
  });

  test("worker that fails to load: short reason, no transcript", async () => {
    const b = fakeWhisper("fail-load");
    await expect(b.transcribe(AUDIO, new AbortController().signal)).rejects.toThrow(
      "whisper-local failed to start: OSError: model not found",
    );
  });

  test("worker error answer becomes a VoiceError", async () => {
    const b = fakeWhisper("error");
    try {
      const err = await b.transcribe(AUDIO, new AbortController().signal).catch((e) => e);
      expect(err).toBeInstanceOf(VoiceError);
      expect((err as Error).message).toBe("transcription failed: RuntimeError: bad audio");
    } finally {
      b.close();
    }
  });

  test("abort while the worker is busy: rejects at once and the helper is stopped", async () => {
    const b = fakeWhisper("hang");
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const started = Date.now();
    await expect(b.transcribe(AUDIO, ac.signal)).rejects.toThrow("aborted");
    expect(Date.now() - started).toBeLessThan(5_000);
    b.close();
  });

  test("an already-aborted signal does not start a transcription", async () => {
    const b = fakeWhisper("small");
    const ac = new AbortController();
    ac.abort();
    await expect(b.transcribe(AUDIO, ac.signal)).rejects.toThrow("aborted");
    b.close();
  });

  test("config: model names and language codes are checked", () => {
    expect(whisperConfigProblem({ model: "small", language: "" })).toBeNull();
    expect(whisperConfigProblem({ model: "medium", language: "bn" })).toBeNull();
    expect(whisperConfigProblem({ model: "../evil", language: "" })).toContain("not a model name");
    expect(whisperConfigProblem({ model: "small", language: "english please" })).toContain("not a language code");
  });
});

describe("openai-compatible backend", () => {
  const KEY = "test-key-value-123";
  let server: ReturnType<typeof Bun.serve>;
  let answer: { status: number; body: unknown } = { status: 200, body: { text: "hello there" } };
  let seen: { auth: string | null; model: string | null; language: string | null; file: string | null; bytes: number } | null;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname !== "/v1/audio/transcriptions" || req.method !== "POST") {
          return new Response("not found", { status: 404 });
        }
        const form = await req.formData();
        const file = form.get("file");
        seen = {
          auth: req.headers.get("authorization"),
          model: form.get("model") as string | null,
          language: form.get("language") as string | null,
          file: file instanceof File ? file.name : null,
          bytes: file instanceof File ? file.size : 0,
        };
        return Response.json(answer.body, { status: answer.status });
      },
    });
  });
  afterAll(() => server.stop(true));

  const base = () => `http://localhost:${server.port}/v1`;
  const env = { MY_TEST_KEY: KEY };

  test("sends the OGG file, model and key; returns the text", async () => {
    answer = { status: 200, body: { text: "  hello there  " } };
    const b = openAiCompatibleBackend({ apiBase: base(), model: "whisper-x", apiKey: "MY_TEST_KEY", language: "en" }, env);
    expect(await b.transcribe(AUDIO, new AbortController().signal)).toBe("hello there");
    expect(seen).toEqual({
      auth: `Bearer ${KEY}`,
      model: "whisper-x",
      language: "en",
      file: "voice.ogg",
      bytes: AUDIO.length,
    });
  });

  test("language left out when empty, so the service detects it", async () => {
    answer = { status: 200, body: { text: "hi" } };
    const b = openAiCompatibleBackend({ apiBase: base(), model: "m", apiKey: "MY_TEST_KEY", language: "" }, env);
    await b.transcribe(AUDIO, new AbortController().signal);
    expect(seen?.language).toBeNull();
  });

  test("HTTP error: status only, the key never appears in the reason", async () => {
    answer = { status: 401, body: { error: `bad key ${KEY}` } };
    const b = openAiCompatibleBackend({ apiBase: base(), model: "m", apiKey: "MY_TEST_KEY", language: "" }, env);
    const err = (await b.transcribe(AUDIO, new AbortController().signal).catch((e) => e)) as Error;
    expect(err).toBeInstanceOf(VoiceError);
    expect(err.message).toBe("service answered HTTP 401");
    expect(err.message).not.toContain(KEY);
  });

  test("empty text is a failure", async () => {
    answer = { status: 200, body: { text: " " } };
    const b = openAiCompatibleBackend({ apiBase: base(), model: "m", apiKey: "MY_TEST_KEY", language: "" }, env);
    await expect(b.transcribe(AUDIO, new AbortController().signal)).rejects.toThrow("came back empty");
  });

  test("config: base, model, key variable name and its presence are checked", () => {
    const ok = { apiBase: "https://api.groq.com/openai/v1", model: "m", apiKey: "MY_TEST_KEY", language: "" };
    expect(openAiConfigProblem(ok, env)).toBeNull();
    expect(openAiConfigProblem({ ...ok, apiBase: "api.groq.com" }, env)).toContain("https://");
    expect(openAiConfigProblem({ ...ok, model: "" }, env)).toContain("VOICE_API_MODEL");
    expect(openAiConfigProblem({ ...ok, apiKey: "" }, env)).toContain("VOICE_API_KEY_ENV");
    expect(openAiConfigProblem({ ...ok, apiKey: "sk-looks-like-a-key" }, env)).toContain("not an environment variable name");
    expect(openAiConfigProblem({ ...ok, apiKey: "NOT_SET_ANYWHERE" }, env)).toBe(
      "NOT_SET_ANYWHERE is not set in the relay's environment",
    );
  });
});

describe("voice choice from relay.env", () => {
  let fmHome: string;
  beforeAll(() => {
    fmHome = mkdtempSync(join(tmpdir(), "tg-voice-select-"));
  });
  afterAll(() => rmSync(fmHome, { recursive: true, force: true }));

  test("unset and no firstmate speech config: none", () => {
    const v = selectVoice(fmHome, {});
    expect(v).toEqual({ ok: true, backend: null, label: "none" });
  });

  test("none is off, whatever else is set", () => {
    const v = selectVoice(fmHome, { VOICE_BACKEND: "none", WHISPER_MODEL: "medium" });
    expect(v.ok && v.backend).toBeNull();
  });

  test("unset but firstmate speech config present: bedrock, as before this change", () => {
    const cfg = join(fmHome, "config");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "inbox-region"), "eu-west-1\n");
    writeFileSync(join(cfg, "inbox-stt-model"), "model-id\n");
    const v = selectVoice(fmHome, {});
    expect(v.label).toBe("bedrock");
    rmSync(cfg, { recursive: true, force: true });
  });

  test("whisper-local with no venv says how to install it", () => {
    const v = selectVoice(fmHome, { VOICE_BACKEND: "whisper-local" }, { whisperPython: join(fmHome, "no-such-python") });
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.reason).toBe(
        "whisper-local is not installed: run telegram-relay voice --backend whisper-local" +
          " (from a source install: scripts/install-voice.sh --backend whisper-local)",
      );
    }
  });

  test("whisper-local defaults to small, auto language, and builds a backend when installed", () => {
    const v = selectVoice(fmHome, { VOICE_BACKEND: "whisper-local", WHISPER_LANGUAGE: "auto" }, { whisperPython: process.execPath });
    expect(v.ok).toBe(true);
    expect(v.label).toBe("whisper-local (small)");
    if (v.ok) expect(v.backend?.name).toBe("whisper-local");
  });

  test("whisper-local with a bad model name is refused", () => {
    const v = selectVoice(fmHome, { VOICE_BACKEND: "whisper-local", WHISPER_MODEL: "a b" }, { whisperPython: process.execPath });
    expect(v.ok).toBe(false);
  });

  test("openai-compatible without its key variable set is refused, naming the variable only", () => {
    const v = selectVoice(fmHome, {
      VOICE_BACKEND: "openai-compatible",
      VOICE_API_BASE: "https://api.groq.com/openai/v1",
      VOICE_API_MODEL: "whisper-large-v3-turbo",
      VOICE_API_KEY_ENV: "GROQ_API_KEY",
    });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toBe("GROQ_API_KEY is not set in the relay's environment");
  });

  test("openai-compatible with its key variable set builds a backend", () => {
    const v = selectVoice(fmHome, {
      VOICE_BACKEND: "openai-compatible",
      VOICE_API_BASE: "https://api.groq.com/openai/v1",
      VOICE_API_MODEL: "whisper-large-v3-turbo",
      VOICE_API_KEY_ENV: "GROQ_API_KEY",
      GROQ_API_KEY: "value-not-printed",
    });
    expect(v.ok).toBe(true);
    expect(v.label).toBe("openai-compatible (whisper-large-v3-turbo)");
  });

  test("unknown value is refused and listed", () => {
    const v = selectVoice(fmHome, { VOICE_BACKEND: "carrier-pigeon" });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toContain("is not one of none, whisper-local, openai-compatible, bedrock");
  });
});
