// The one interface every voice-note transcriber implements. The relay knows
// nothing about a backend beyond this: audio in, text out, or a VoiceError
// whose message is safe to show the sender.

/** A failure with a short, credential-free reason the sender can be shown. */
export class VoiceError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "VoiceError";
  }
}

export interface VoiceBackend {
  /** Name shown in the startup log, e.g. "whisper-local". */
  readonly name: string;
  /**
   * Transcribe one Telegram voice note (OGG/Opus bytes). Honour `signal`: stop
   * work and throw when it aborts. Throws VoiceError on failure.
   */
  transcribe(audio: Uint8Array, signal: AbortSignal): Promise<string>;
  /** Release anything held between notes, such as a helper process. */
  close(): void;
}
