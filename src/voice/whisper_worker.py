# Long-lived helper for the whisper-local backend. Loads one faster-whisper model
# on CPU (int8) and transcribes audio files named on stdin. Run by
# src/voice/whisper-local.ts with the user-space venv's Python:
#
#   python whisper_worker.py <model> [<language>]
#
# Protocol, one JSON object per line:
#   out, once:  {"ready": true}            the model is loaded
#               {"fatal": "<reason>"}      it is not; the process then exits
#   in:         {"id": <int>, "path": "<audio file>"}
#   out:        {"id": <int>, "text": "<transcript>"}
#               {"id": <int>, "error": "<reason>"}
# Audio is decoded by PyAV inside faster-whisper, so no ffmpeg is needed.

import json
import sys


def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def main():
    model_name = sys.argv[1]
    language = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else None
    try:
        from faster_whisper import WhisperModel

        model = WhisperModel(model_name, device="cpu", compute_type="int8")
    except Exception as exc:  # any load failure is reported, not raised
        emit({"fatal": f"{type(exc).__name__}: {exc}"})
        return 1
    emit({"ready": True})

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError:
            continue
        req_id = req.get("id")
        try:
            segments, _info = model.transcribe(req["path"], language=language, beam_size=5)
            text = " ".join(seg.text.strip() for seg in segments).strip()
            emit({"id": req_id, "text": text})
        except Exception as exc:
            emit({"id": req_id, "error": f"{type(exc).__name__}: {exc}"})
    return 0


if __name__ == "__main__":
    sys.exit(main())
