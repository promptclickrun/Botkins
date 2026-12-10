import { useEffect, useRef, useState } from "react";
import { applyAppearance } from "./appearance";
import { dictationPhase, phaseLine, problemWords, secondLine } from "./shared/voicePhase";
import { Recorder, toSttWav, voiceError } from "./voice";
import "./quick-chat.css";

const api = window.botkins;
const MIC_SETTINGS = "System Settings › Privacy & Security › Microphone";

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

  const recorderRef = useRef<Recorder | null>(null);
  const handleRef = useRef<string | null>(null);
  const providerRef = useRef<string>("local");
  const languageRef = useRef<string | undefined>(undefined);
  const startingRef = useRef(false);
  const stopPendingRef = useRef(false);
  const busyRef = useRef(false);

  useEffect(() => {
    document.documentElement.classList.add("dictation-hud-mode");
    void api.snapshot().then((snap) => {
      if (snap?.settings?.appearance) applyAppearance(snap.settings.appearance);
    }).catch(() => {});
    return () => {
      document.documentElement.classList.remove("dictation-hud-mode");
      recorderRef.current?.cancel();
      if (handleRef.current) void api.endDictation(handleRef.current).catch(() => {});
    };
  }, []);

  useEffect(() => {
    const startCapture = async () => {
      if (startingRef.current || recorderRef.current || busyRef.current) return;
      startingRef.current = true;
      setStarting(true);
      stopPendingRef.current = false;
      setErrorText("");
      setNote("Release the key when you finish speaking.");
      void api.holdDictatePhase({ phase: "starting", line: phaseLine("starting", "Botkins") });
      try {
        const settings = await api.voiceSettings();
        const localReady = settings.providers.local.available && settings.providers.local.models.some((m) => m.kind === "stt" && m.installed);
        let provider = settings.stt.provider;
        if (provider === "device") {
          if (localReady) {
            provider = "local";
          } else {
            const msg = "Pick a transcription engine or install a local speech model in Settings > Voice.";
            setErrorText(msg);
            setNote("");
            void api.holdDictatePhase({ phase: "offline", line: phaseLine("offline", "Botkins"), detail: msg });
            void api.holdDictateComplete({ text: "", error: msg });
            return;
          }
        }
        languageRef.current = settings.stt.language;
        providerRef.current = provider;
        const begun = await api.beginDictation({ provider });
        handleRef.current = begun.handle;
        const rec = new Recorder();
        await rec.start();
        recorderRef.current = rec;
        setStarting(false);
        setRecording(true);
        void api.holdDictatePhase({ phase: "listening", line: phaseLine("listening", "Botkins") });
        if (stopPendingRef.current) {
          stopPendingRef.current = false;
          void stopAndTranscribe();
        }
      } catch (e) {
        const msg = voiceError(e);
        setErrorText(msg);
        setNote("");
        void api.holdDictatePhase({ phase: "offline", line: phaseLine("offline", "Botkins"), detail: msg });
        void api.holdDictateComplete({ text: "", error: msg });
      } finally {
        startingRef.current = false;
        setStarting(false);
      }
    };

    const stopAndTranscribe = async () => {
      if (startingRef.current) {
        stopPendingRef.current = true;
        return;
      }
      const current = recorderRef.current;
      if (!current) return;
      recorderRef.current = null;
      setRecording(false);
      busyRef.current = true;
      setBusy(true);
      setErrorText("");
      setNote("Transcribing into the active app…");
      void api.holdDictatePhase({ phase: "sending", line: phaseLine("sending", "Botkins") });
      try {
        const recorded = await current.stop();
        const isLocal = providerRef.current === "local";
        const bytes = isLocal ? await toSttWav(recorded.bytes) : recorded.bytes;
        const { text } = await api.transcribe(bytes, isLocal ? "wav" : recorded.format, languageRef.current, {
          handle: handleRef.current ?? undefined,
        });
        handleRef.current = null;
        if (text && text.trim()) {
          const result = await api.holdDictateComplete({ text: text.trim() });
          if (!result.ok && result.error) {
            setErrorText(result.error);
            setNote("");
            void api.holdDictatePhase({ phase: "offline", line: phaseLine("offline", "Botkins"), detail: result.error });
          } else {
            setNote("");
            void api.holdDictatePhase({ phase: "offline", line: phaseLine("offline", "Botkins") });
          }
        } else {
          const msg = problemWords("transcribe-failed", { micSettings: MIC_SETTINGS });
          setErrorText(msg);
          setNote("");
          void api.holdDictatePhase({ phase: "offline", line: phaseLine("offline", "Botkins"), detail: msg });
          void api.holdDictateComplete({ text: "", error: msg });
        }
      } catch (e) {
        const msg = voiceError(e, "transcribe-failed") || problemWords("transcribe-failed", { micSettings: MIC_SETTINGS });
        setErrorText(msg);
        setNote("");
        void api.holdDictatePhase({ phase: "offline", line: phaseLine("offline", "Botkins"), detail: msg });
        void api.holdDictateComplete({ text: "", error: msg });
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    };

    const cancelCapture = (errorMessage?: string) => {
      stopPendingRef.current = false;
      if (handleRef.current) {
        void api.endDictation(handleRef.current).catch(() => {});
        handleRef.current = null;
      }
      recorderRef.current?.cancel();
      recorderRef.current = null;
      setStarting(false);
      setRecording(false);
      busyRef.current = false;
      setBusy(false);
      if (errorMessage) {
        setErrorText(errorMessage);
        setNote("");
        void api.holdDictatePhase({ phase: "offline", line: phaseLine("offline", "Botkins"), detail: errorMessage });
      } else {
        setErrorText("");
        setNote("");
        void api.holdDictatePhase({ phase: "offline", line: phaseLine("offline", "Botkins") });
        void api.holdDictateComplete({ cancelled: true });
      }
    };

    return api.onHoldDictateEvent((event) => {
      if (event.type === "start") void startCapture();
      else if (event.type === "stop") void stopAndTranscribe();
      else if (event.type === "cancel") cancelCapture(event.error);
    });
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
