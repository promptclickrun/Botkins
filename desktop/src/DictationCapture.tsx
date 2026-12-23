import { useEffect, useRef, useState } from "react";
import { applyAppearance } from "./appearance";
import { createDictationCaptureController } from "./dictationCaptureController";
import { Recorder, toSttWav, voiceError } from "./voice";
import "./quick-chat.css";

const api = window.botkins;

/**
 * Hidden/floating audio capture window for macOS global hold-to-dictate.
 * Never steals focus from the target app, uses the active STT engine from Settings > Voice,
 * and shows one small pill: what it is doing, with bars that follow the voice.
 */
export default function DictationCapture() {
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState("");
  const recorder = useRef<Recorder | null>(null);
  const bars = useRef<HTMLSpanElement>(null);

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
      createRecorder: () => (recorder.current = new Recorder()),
      toSttWav: (bytes) => toSttWav(bytes),
      formatError: (error, fallback) => voiceError(error, fallback),
      onState: (patch) => {
        if (patch.recording !== undefined) setRecording(patch.recording);
        if (patch.busy !== undefined) setBusy(patch.busy);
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

  // The bars move only while it listens. Reduced motion keeps them still.
  useEffect(() => {
    if (!recording || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const timer = setInterval(() => bars.current?.style.setProperty("--level", String(Math.min(1, recorder.current?.level() ?? 0))), 60);
    return () => clearInterval(timer);
  }, [recording]);

  // The window shows as the key goes down, a moment before the recorder says so.
  const line = recording ? "Listening" : busy ? "Writing" : "Starting";
  return (
    <div className="dictation-hud-wrap" role="status" aria-live="polite">
      <div className={"dictation-hud" + (recording ? " is-listening" : "") + (busy ? " is-busy" : "") + (errorText ? " is-error" : "")}>
        <span ref={bars} className="dictation-hud-bars" aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
        </span>
        <span className="dictation-hud-line">{errorText || line}</span>
      </div>
    </div>
  );
}
