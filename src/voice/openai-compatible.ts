// Backend `openai-compatible`: a cloud speech service with the OpenAI
// /audio/transcriptions API, such as Groq (https://api.groq.com/openai/v1) or
// OpenAI (https://api.openai.com/v1). The audio is sent as the OGG/Opus file
// Telegram gave us, so no ffmpeg is needed. The API key is read from the
// environment variable whose NAME is in config (VOICE_API_KEY_ENV); the key
// itself is never stored in the repo or logged.

import { VoiceError, type VoiceBackend } from "./types.ts";

export interface OpenAiCompatibleConfig {
  /** Base URL that holds /audio/transcriptions, e.g. https://api.groq.com/openai/v1. */
  apiBase: string;
  /** Model name the service expects, e.g. whisper-large-v3-turbo. */
  model: string;
  /** Name of the environment variable that holds the API key. */
  apiKey: string;
  /** ISO language code, or "" to auto-detect. */
  language: string;
}

/** Null when the config is usable, otherwise the reason it is not. Reads the key's presence, never its value. */
export function openAiConfigProblem(cfg: OpenAiCompatibleConfig, env: NodeJS.ProcessEnv): string | null {
  if (!/^https?:\/\//.test(cfg.apiBase)) return "VOICE_API_BASE must start with https://";
  if (!cfg.model) return "VOICE_API_MODEL is not set";
  if (!cfg.apiKey) return "VOICE_API_KEY_ENV is not set";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cfg.apiKey)) return "VOICE_API_KEY_ENV is not an environment variable name";
  if (!env[cfg.apiKey]) return `${cfg.apiKey} is not set in the relay's environment`;
  return null;
}

export function openAiCompatibleBackend(cfg: OpenAiCompatibleConfig, env: NodeJS.ProcessEnv = process.env): VoiceBackend {
  const base = cfg.apiBase.replace(/\/+$/, "");
  return {
    name: "openai-compatible",
    close() {},
    async transcribe(audio, signal) {
      const key = env[cfg.apiKey];
      if (!key) throw new VoiceError(`${cfg.apiKey} is not set`);

      const form = new FormData();
      form.append("model", cfg.model);
      form.append("response_format", "json");
      if (cfg.language) form.append("language", cfg.language);
      form.append("file", new Blob([audio.slice()], { type: "audio/ogg" }), "voice.ogg");

      let res: Response;
      try {
        res = await fetch(`${base}/audio/transcriptions`, {
          method: "POST",
          headers: { authorization: `Bearer ${key}` },
          body: form,
          signal,
        });
      } catch (err) {
        if (signal.aborted) throw new VoiceError("aborted");
        throw new VoiceError(`request failed: ${shortenMessage((err as Error).message, key)}`);
      }
      if (!res.ok) throw new VoiceError(`service answered HTTP ${res.status}`);

      let body: { text?: unknown };
      try {
        body = (await res.json()) as { text?: unknown };
      } catch {
        throw new VoiceError("service sent a non-JSON answer");
      }
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) throw new VoiceError("transcription came back empty");
      return text;
    },
  };
}

function shortenMessage(text: string, secret: string): string {
  const scrubbed = secret ? text.split(secret).join("<key>") : text;
  return scrubbed.length > 120 ? `${scrubbed.slice(0, 117)}...` : scrubbed;
}
