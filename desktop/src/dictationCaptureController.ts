import { phaseLine, problemWords, type VoiceProblem } from "./shared/voicePhase.ts";

export const MIC_SETTINGS = "System Settings › Privacy & Security › Microphone";

export type DictationAudioFormat = "m4a" | "mp3" | "wav" | "webm";

export type DictationRecorderLike = {
  start(): Promise<void>;
  stop(): Promise<{ bytes: Uint8Array; format: DictationAudioFormat }>;
  cancel(): void;
};

export type DictationVoiceSettingsLike = {
  stt: { provider: string; language?: string };
  providers: {
    local: {
      available: boolean;
      models: Array<{ kind: string; installed: boolean }>;
    };
  };
};

export type DictationUiPatch = {
  starting?: boolean;
  recording?: boolean;
  busy?: boolean;
  note?: string;
  errorText?: string;
};

export type DictationCaptureDeps = {
  voiceSettings(): Promise<DictationVoiceSettingsLike>;
  snapshot(): Promise<{ remote?: { selection?: number } } | null>;
  beginDictation(options: { provider: string; selection?: number }): Promise<{ handle: string }>;
  endDictation(handle: string): Promise<void>;
  transcribe(
    bytes: Uint8Array,
    format: DictationAudioFormat,
    language: string | undefined,
    options?: { handle?: string },
  ): Promise<{ text?: string }>;
  holdDictatePhase(update: { phase: string; line: string; detail?: string }): Promise<void>;
  holdDictateComplete(result: { text?: string; error?: string; cancelled?: boolean }): Promise<{ ok: boolean; error?: string }>;
  createRecorder(): DictationRecorderLike;
  toSttWav(bytes: Uint8Array): Promise<Uint8Array>;
  formatError(error: unknown, fallback?: VoiceProblem): string;
  onState(patch: DictationUiPatch): void;
};

/**
 * State controller for macOS global hold-to-dictate capture.
 * Handles view-bound dictation handles, short holds released during startup,
 * mid-flight cancellation, and guaranteed handle cleanup on all error paths.
 */
export function createDictationCaptureController(deps: DictationCaptureDeps) {
  let recorder: DictationRecorderLike | null = null;
  let handle: string | null = null;
  let provider = "local";
  let language: string | undefined = undefined;
  let starting = false;
  let stopPending = false;
  let busy = false;
  let runSeq = 0;

  const releaseHandle = () => {
    const active = handle;
    if (!active) return;
    handle = null;
    void deps.endDictation(active).catch(() => {});
  };

  const start = async (eventSelection?: number) => {
    if (starting || recorder || busy) return;
    const runId = ++runSeq;
    starting = true;
    stopPending = false;
    deps.onState({ starting: true, errorText: "", note: "Release the key when you finish speaking." });
    void deps.holdDictatePhase({ phase: "starting", line: phaseLine("starting", "Botkins") });

    let shouldStopAfterStart = false;
    let localRecorder: DictationRecorderLike | null = null;
    try {
      const settings = await deps.voiceSettings();
      if (runSeq !== runId) return;

      const localReady = settings.providers.local.available && settings.providers.local.models.some((m) => m.kind === "stt" && m.installed);
      let nextProvider = settings.stt.provider;
      if (nextProvider === "device") {
        if (localReady) {
          nextProvider = "local";
        } else {
          const msg = "Pick a transcription engine or install a local speech model in Settings > Voice.";
          deps.onState({ errorText: msg, note: "" });
          void deps.holdDictatePhase({ phase: "offline", line: phaseLine("offline", "Botkins"), detail: msg });
          void deps.holdDictateComplete({ text: "", error: msg });
          return;
        }
      }

      const selection =
        typeof eventSelection === "number" && Number.isInteger(eventSelection)
          ? eventSelection
          : (await deps.snapshot().catch(() => null))?.remote?.selection;
      if (runSeq !== runId) return;

      language = settings.stt.language;
      provider = nextProvider;
      const begun = await deps.beginDictation({ provider: nextProvider, selection });
      if (runSeq !== runId) {
        void deps.endDictation(begun.handle).catch(() => {});
        return;
      }
      handle = begun.handle;

      localRecorder = deps.createRecorder();
      await localRecorder.start();
      if (runSeq !== runId) {
        localRecorder.cancel();
        localRecorder = null;
        releaseHandle();
        return;
      }
      recorder = localRecorder;
      localRecorder = null;
      deps.onState({ recording: true });
      void deps.holdDictatePhase({ phase: "listening", line: phaseLine("listening", "Botkins") });
      if (stopPending) {
        stopPending = false;
        shouldStopAfterStart = true;
      }
    } catch (e) {
      localRecorder?.cancel();
      localRecorder = null;
      releaseHandle();
      if (runSeq === runId) {
        const msg = deps.formatError(e);
        deps.onState({ errorText: msg, note: "" });
        void deps.holdDictatePhase({ phase: "offline", line: phaseLine("offline", "Botkins"), detail: msg });
        void deps.holdDictateComplete({ text: "", error: msg });
      }
    } finally {
      if (runSeq === runId) {
        starting = false;
        stopPending = false;
        deps.onState({ starting: false });
      }
      if (shouldStopAfterStart && recorder && runSeq === runId) {
        await stopAndTranscribe();
      }
    }
  };

  const stopAndTranscribe = async () => {
    if (starting) {
      stopPending = true;
      return;
    }
    const current = recorder;
    if (!current) {
      releaseHandle();
      return;
    }
    const runId = runSeq;
    recorder = null;
    busy = true;
    deps.onState({ recording: false, busy: true, errorText: "", note: "Transcribing into the active app…" });
    void deps.holdDictatePhase({ phase: "sending", line: phaseLine("sending", "Botkins") });
    try {
      const recorded = await current.stop();
      if (runSeq !== runId) {
        releaseHandle();
        return;
      }
      const isLocal = provider === "local";
      const bytes = isLocal ? await deps.toSttWav(recorded.bytes) : recorded.bytes;
      if (runSeq !== runId) {
        releaseHandle();
        return;
      }
      const activeHandle = handle;
      const { text } = await deps.transcribe(bytes, isLocal ? "wav" : recorded.format, language, {
        handle: activeHandle ?? undefined,
      });
      handle = null;
      if (runSeq !== runId) return;

      if (text && text.trim()) {
        const result = await deps.holdDictateComplete({ text: text.trim() });
        if (runSeq !== runId) return;
        if (!result.ok && result.error) {
          deps.onState({ errorText: result.error, note: "" });
          void deps.holdDictatePhase({ phase: "offline", line: phaseLine("offline", "Botkins"), detail: result.error });
        } else {
          deps.onState({ note: "" });
          void deps.holdDictatePhase({ phase: "offline", line: phaseLine("offline", "Botkins") });
        }
      } else {
        const msg = problemWords("transcribe-failed", { micSettings: MIC_SETTINGS });
        deps.onState({ errorText: msg, note: "" });
        void deps.holdDictatePhase({ phase: "offline", line: phaseLine("offline", "Botkins"), detail: msg });
        void deps.holdDictateComplete({ text: "", error: msg });
      }
    } catch (e) {
      releaseHandle();
      if (runSeq === runId) {
        const msg = deps.formatError(e, "transcribe-failed") || problemWords("transcribe-failed", { micSettings: MIC_SETTINGS });
        deps.onState({ errorText: msg, note: "" });
        void deps.holdDictatePhase({ phase: "offline", line: phaseLine("offline", "Botkins"), detail: msg });
        void deps.holdDictateComplete({ text: "", error: msg });
      }
    } finally {
      releaseHandle();
      if (runSeq === runId) {
        busy = false;
        deps.onState({ busy: false });
      }
    }
  };

  const cancel = (errorMessage?: string) => {
    runSeq += 1;
    starting = false;
    stopPending = false;
    busy = false;
    releaseHandle();
    recorder?.cancel();
    recorder = null;
    if (errorMessage) {
      deps.onState({ starting: false, recording: false, busy: false, errorText: errorMessage, note: "" });
      void deps.holdDictatePhase({ phase: "offline", line: phaseLine("offline", "Botkins"), detail: errorMessage });
    } else {
      deps.onState({ starting: false, recording: false, busy: false, errorText: "", note: "" });
      void deps.holdDictatePhase({ phase: "offline", line: phaseLine("offline", "Botkins") });
      void deps.holdDictateComplete({ cancelled: true });
    }
  };

  const dispose = () => {
    runSeq += 1;
    starting = false;
    stopPending = false;
    busy = false;
    recorder?.cancel();
    recorder = null;
    releaseHandle();
  };

  return {
    start,
    stop: stopAndTranscribe,
    cancel,
    dispose,
    getState: () => ({ starting, recording: recorder !== null, busy, hasHandle: handle !== null }),
  };
}
