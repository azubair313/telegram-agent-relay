// Chooses the voice backend from relay.env (VOICE_BACKEND and the settings for
// each backend). Every choice is configuration, not code. Nothing here downloads
// or starts anything; the backend starts its helper on the first note.

import { existsSync } from "node:fs";
import { bedrockBackend, bedrockConfig, toolsAvailable } from "./bedrock.ts";
import { openAiCompatibleBackend, openAiConfigProblem } from "./openai-compatible.ts";
import { WHISPER_PYTHON, whisperConfigProblem, whisperLocalBackend } from "./whisper-local.ts";
import type { VoiceBackend } from "./types.ts";

export const BACKENDS = ["none", "whisper-local", "openai-compatible", "bedrock"] as const;

export type VoiceChoice =
  | { ok: true; backend: VoiceBackend | null; label: string }
  | { ok: false; reason: string; label: string };

/**
 * The backend the environment asks for. VOICE_BACKEND empty means the setting
 * predates this variable: bedrock when the firstmate home already configures
 * speech-to-text (as before), otherwise none. A new install gets `none` from
 * relay.env.example. fmHome is "" when the firstmate extra is off; bedrock needs
 * the firstmate home's config, so it is never chosen then.
 */
export function selectVoice(
  fmHome: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: { whisperPython?: string } = {},
): VoiceChoice {
  let choice = (env.VOICE_BACKEND ?? "").trim();
  if (!choice) choice = fmHome !== "" && bedrockConfig(fmHome, env).ok ? "bedrock" : "none";

  switch (choice) {
    case "none":
      return { ok: true, backend: null, label: "none" };

    case "whisper-local": {
      const language = (env.WHISPER_LANGUAGE ?? "").trim();
      const cfg = {
        model: (env.WHISPER_MODEL ?? "").trim() || "small",
        language: language === "auto" ? "" : language,
      };
      const label = `whisper-local (${cfg.model})`;
      const problem = whisperConfigProblem(cfg);
      if (problem) return { ok: false, reason: problem, label };
      const python = opts.whisperPython ?? WHISPER_PYTHON;
      if (!existsSync(python)) {
        return {
          ok: false,
          reason:
            "whisper-local is not installed: run telegram-relay voice --backend whisper-local" +
            " (from a source install: scripts/install-voice.sh --backend whisper-local)",
          label,
        };
      }
      return { ok: true, backend: whisperLocalBackend({ ...cfg, python }), label };
    }

    case "openai-compatible": {
      const language = (env.WHISPER_LANGUAGE ?? "").trim();
      const cfg = {
        apiBase: (env.VOICE_API_BASE ?? "").trim(),
        model: (env.VOICE_API_MODEL ?? "").trim(),
        apiKey: (env.VOICE_API_KEY_ENV ?? "").trim(),
        language: language === "auto" ? "" : language,
      };
      const label = `openai-compatible (${cfg.model || "no model"})`;
      const problem = openAiConfigProblem(cfg, env);
      if (problem) return { ok: false, reason: problem, label };
      return { ok: true, backend: openAiCompatibleBackend(cfg, env), label };
    }

    case "bedrock": {
      if (fmHome === "") {
        return { ok: false, reason: "bedrock needs the firstmate extra (TG_FIRSTMATE=on)", label: "bedrock" };
      }
      const cfg = bedrockConfig(fmHome, env);
      if (!cfg.ok) return { ok: false, reason: cfg.reason, label: "bedrock" };
      const missing = toolsAvailable();
      if (missing) return { ok: false, reason: missing, label: "bedrock" };
      return { ok: true, backend: bedrockBackend(cfg.config, env), label: "bedrock" };
    }

    default:
      return {
        ok: false,
        reason: `VOICE_BACKEND "${choice}" is not one of ${BACKENDS.join(", ")}`,
        label: choice,
      };
  }
}
