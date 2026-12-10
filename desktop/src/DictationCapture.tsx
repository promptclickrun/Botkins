import { useEffect, useState } from "react";
import { applyAppearance } from "./appearance";
import { createDictationCaptureController } from "./dictationCaptureController";
import { dictationPhase, phaseLine, secondLine } from "./shared/voicePhase";
import { Recorder, toSttWav, voiceError } from "./voice";
import "./quick-chat.css";

const api = window.botkins;

/**
 * Hidden/floating audio capture window for macOS global hold-to-dictate.
 * Never steals focus from the target app, uses the active STT engine from Settings > Voice,
 * and shows Continuity 3's shared VoicePhase status lines.
 */
export default function DictationCapture() {
  const [starting, setStarting] = useState(false);
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [errorText, setErrorText] = useState("");

  useEffect(() => {
    document.documentElement.classList.add("dictation-hud-mode");
    void api.snapshot().then((snap) => {
      if (snap?.settings?.appearance) applyAppearance(snap.settings.appearance);
    }).catch(() => {});
    return () => {
      document.documentElement.classList.remove("dictation-hud-mode");
    };
  }, []);

  useEffect(() => {
    const controller = createDictationCaptureController({
      voiceSettings: () => api.voiceSettings(),
      snapshot: () => api.snapshot(),
      beginDictation: (options) => api.beginDictation(options),
      endDictation: (handle) => api.endDictation(handle),
      transcribe: (bytes, format, language, options) => api.transcribe(bytes, format, language, options),
      holdDictatePhase: (update) => api.holdDictatePhase(update),
      holdDictateComplete: (result) => api.holdDictateComplete(result),
      createRecorder: () => new Recorder(),
      toSttWav: (bytes) => toSttWav(bytes),
      formatError: (error, fallback) => voiceError(error, fallback),
      onState: (patch) => {
        if (patch.starting !== undefined) setStarting(patch.starting);
        if (patch.recording !== undefined) setRecording(patch.recording);
        if (patch.busy !== undefined) setBusy(patch.busy);
        if (patch.note !== undefined) setNote(patch.note);
        if (patch.errorText !== undefined) setErrorText(patch.errorText);
      },
    });

    const off = api.onHoldDictateEvent((event) => {
      if (event.type === "start") void controller.start(event.selection);
      else if (event.type === "stop") void controller.stop();
      else if (event.type === "cancel") controller.cancel(event.error);
    });

    return () => {
      off();
      controller.dispose();
    };
  }, []);

  const phase = dictationPhase({ recording, busy, starting });
  const line1 = phaseLine(phase, "Botkins");
  const line2 = secondLine({ phase, bot: "Botkins", error: errorText || null }) || note;

  return (
    <div className="dictation-hud-wrap" role="status" aria-live="polite">
      <div className={"dictation-hud" + (recording ? " is-listening" : "") + (errorText ? " is-error" : "")}>
        <span className="dictation-hud-dot" aria-hidden="true" />
        <span className="dictation-hud-lines">
          <strong>{line1}</strong>
          {line2 && <small>{line2}</small>}
        </span>
      </div>
    </div>
  );
}
