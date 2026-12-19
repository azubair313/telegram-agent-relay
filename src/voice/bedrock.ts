// Backend `bedrock`: the same AWS path bin/fm-inbox.sh `say` uses, configured by
// the same files, the same `aws bedrock-runtime converse` call with the same
// prompt and inference settings, and the same profile rule. `say` itself is not
// called, because it queues a firstmate note as a side effect, and a Telegram
// voice note is injected or queued by the relay instead.
//
// Telegram sends OGG/Opus. `say` refuses OGG, so the audio is first re-encoded to
// 16 kHz mono WAV with ffmpeg (this backend, unlike whisper-local, needs ffmpeg).

import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VoiceError, type VoiceBackend } from "./types.ts";

export interface BedrockConfig {
  region: string;
  sttModel: string;
  profile: string; // "" means use ambient credentials
}

/** Same rule as fm-inbox.sh read_setting: first non-empty, non-comment line of the file. */
export function readSetting(configDir: string, name: string): string {
  let text: string;
  try {
    text = readFileSync(join(configDir, name), "utf8");
  } catch {
    return "";
  }
  for (const raw of text.split("\n")) {
    const line = raw.split("#")[0].trim();
    if (line) return line;
  }
  return "";
}

/**
 * The configured Bedrock model, or the reason it is not configured.
 * Reads the firstmate home's config/ directory, and FM_INBOX_* env overrides,
 * exactly as fm-inbox.sh does.
 */
export function bedrockConfig(
  fmHome: string,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; config: BedrockConfig } | { ok: false; reason: string } {
  const configDir = join(fmHome, "config");
  const region = env.FM_INBOX_REGION || readSetting(configDir, "inbox-region");
  const sttModel = env.FM_INBOX_STT_MODEL || readSetting(configDir, "inbox-stt-model");
  if (!region || !sttModel) {
    return { ok: false, reason: "no speech-to-text model is configured" };
  }
  const profile =
    env.FM_INBOX_PROFILE !== undefined
      ? env.FM_INBOX_PROFILE
      : readSetting(configDir, "inbox-profile");
  return { ok: true, config: { region, sttModel, profile } };
}

/** Argument list for `aws`, following fm-inbox.sh aws_call. */
export function awsArgs(cfg: BedrockConfig, env: NodeJS.ProcessEnv, extra: string[]): string[] {
  if (!cfg.profile || env.AWS_ACCESS_KEY_ID) {
    return ["aws", "--region", cfg.region, ...extra];
  }
  return ["aws", "--profile", cfg.profile, "--region", cfg.region, ...extra];
}

/** Null when ffmpeg and aws are installed, otherwise the reason they are not. */
export function toolsAvailable(): string | null {
  for (const tool of ["ffmpeg", "aws"]) {
    if (!Bun.which(tool)) return `${tool} is not installed`;
  }
  return null;
}

/** Transcribe OGG/Opus audio with Bedrock. Throws VoiceError on any failure. */
export function bedrockBackend(cfg: BedrockConfig, env: NodeJS.ProcessEnv = process.env): VoiceBackend {
  return {
    name: "bedrock",
    close() {},
    async transcribe(audio, signal) {
      const dir = mkdtempSync(join(tmpdir(), "tg-voice-"));
      try {
        const src = join(dir, "in.ogg");
        const wav = join(dir, "in.wav");
        const req = join(dir, "req.json");
        writeFileSync(src, audio);

        const conv = await Bun.spawn(
          ["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-i", src, "-ar", "16000", "-ac", "1", "-f", "wav", wav],
          { stdout: "ignore", stderr: "ignore", signal },
        ).exited;
        if (conv !== 0) throw new VoiceError("audio conversion failed");

        const wavBytes = new Uint8Array(readFileSync(wav));
        // Same request shape as fm-inbox.sh cmd_say.
        writeFileSync(
          req,
          JSON.stringify([
            {
              role: "user",
              content: [
                { audio: { format: "wav", source: { bytes: Buffer.from(wavBytes).toString("base64") } } },
                { text: "Transcribe the speech exactly. Output only the transcript, nothing else." },
              ],
            },
          ]),
        );

        const proc = Bun.spawn(
          awsArgs(cfg, env, [
            "bedrock-runtime",
            "converse",
            "--model-id",
            cfg.sttModel,
            "--messages",
            `file://${req}`,
            "--inference-config",
            '{"maxTokens":600,"temperature":0}',
            "--query",
            "output.message.content[0].text",
            "--output",
            "text",
          ]),
          { stdout: "pipe", stderr: "ignore", env, signal },
        );
        const stdout = await new Response(proc.stdout).text();
        if ((await proc.exited) !== 0) throw new VoiceError("transcription failed");
        const transcript = stdout.trim();
        if (!transcript) throw new VoiceError("transcription came back empty");
        return transcript;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
