import { tinyListen } from "./tinyAsr";
import { usePhoneVoice } from "./prefs";
// Dictation into a text field. "This phone" uses the phone's own recognizer (on-device when it can),
// with words as they come. Any other provider records a 16 kHz mono WAV, sends it to the computer
// (`link.voice.transcribe`) when the person stops or after 100 seconds, and delivers the text once.
// A local model set to run on "This phone" for the bot (phone/runLocation.ts) reads the same
// recording here with Parakeet; when it can't, the computer reads it and the person is told.
import { useLayoutEffect, useRef, useState } from "react";
import { AppState, Platform } from "react-native";
import { callHost } from "@/state/link";
import { showToast } from "@/state/store";
import { hasSpeech } from "./clip";
import { audioModule, canRecognize, canRecord, fileSystemModule, recognitionModule } from "./native";
import { nextPhrase } from "./speakable";
import { stopSpeech } from "./tts";
import { isVoiceHostActive, resolveVoiceHost, sttProvider, voiceSettings } from "./state";
import { encodeWav, pcm16ToMono, STT_RATE } from "../../../link-host/wav.mjs";
import { hostInfo, planFor, transcribeOnPhone } from "./phone/engine";
import { phoneProblem, phoneProblemOf, type VoiceProblem } from "./phase";

/** The longest recording sent to the computer, in seconds. */
export const MAX_RECORDING = 100;

export type Session = { stop(): void; cancel(): void };
export type Handlers = {
  endpoint?(): void;
  /** The user may leave the thread while a native permission prompt is open. */
  cancelled?(): boolean;
  onText(text: string, final: boolean): void;
  setLevel(level: number): void;
  /** Listening stopped; the text may still come. */
  quiet(): void;
  ended(): void;
  /** A failure in plain words (`phoneProblem`). Without it the words are a toast. */
  failed?(problem: string): void;
};

/** Says what went wrong in the same words Talk and Live use: on the caller's line 2, else as a toast. */
function sayFailed(handlers: Handlers, words: string) {
  if (handlers.failed) handlers.failed(words);
  else showToast(words, "error");
}
function fail(handlers: Handlers, problem: VoiceProblem) {
  sayFailed(handlers, phoneProblem(problem));
}

/** Sends audio to the pinned computer for transcription without falling back across computers. */
async function transcribeOnHost(
  hostId: string | null,
  payload: { audio: string; format: "wav" | "m4a"; language?: string },
): Promise<{ text: string }> {
  if (!hostId || !isVoiceHostActive(hostId)) throw new Error("That computer is not connected.");
  return callHost<{ text: string }>(hostId, "link.voice.transcribe", payload);
}

/**
 * What a recognizer says, as phrases for `onText`: words as they come, and a phrase once more when it is
 * over. Some recognizers start a fresh phrase after a pause without saying the old one was final.
 */
export function phrases(onText: Handlers["onText"]) {
  let partial = "";
  return {
    take(text: string, final: boolean) {
      const { done, current } = nextPhrase(partial, text);
      if (done) onText(done, true);
      if (final) {
        if (current) onText(current, true);
        partial = "";
      } else {
        partial = current;
        onText(current, false);
      }
    },
    /** The phrase that was still open counts as said. */
    finish() {
      if (partial) onText(partial, true);
      partial = "";
    },
    drop() {
      partial = "";
    },
  };
}

/** The phone's recognizer. */
async function startOnPhone(handlers: Handlers, hostId?: string | null): Promise<Session | null> {
  const module = recognitionModule()?.ExpoSpeechRecognitionModule;
  if (!module) return null;
  const permission = await module.requestPermissionsAsync().catch(() => null);
  if (handlers.cancelled?.()) return null;
  if (!permission?.granted) {
    fail(handlers, "mic-blocked");
    return null;
  }
  const words = phrases((text, final) => handlers.onText(text, final));
  let closed = false;
  // On-device recognition can fail to start (its language model isn't on the phone yet). Then
  // dictation starts once more through Apple's servers, as the keyboard's own dictation does.
  let onDevice = false;
  let heard = false;
  let restarting = false;
  const language = voiceSettings(hostId !== undefined ? { hostId } : undefined)?.stt.language;
  const begin = (local: boolean) =>
    module.start({
      lang: language || undefined,
      interimResults: true,
      continuous: true,
      addsPunctuation: true,
      requiresOnDeviceRecognition: local,
      volumeChangeEventOptions: { enabled: true, intervalMillis: 100 },
      iosTaskHint: "dictation",
      iosCategory: { category: "playAndRecord", categoryOptions: ["allowBluetooth"], mode: "default" },
    });
  const subscriptions = [
    module.addListener("result", (event) => {
      heard = true;
      words.take(event.results[0]?.transcript ?? "", event.isFinal);
    }),
    module.addListener("volumechange", (event) => handlers.setLevel(Math.max(0, Math.min(1, event.value / 10)))),
    module.addListener("error", (event) => {
      // Silence and stopping aren't failures worth a word.
      if (event.error === "no-speech" || event.error === "aborted" || event.error === "speech-timeout") return;
      if (event.error === "not-allowed" || event.error === "service-not-allowed") fail(handlers, "mic-blocked");
      else if (event.error === "audio-capture") fail(handlers, "mic-unavailable");
      // Nothing was heard yet and the on-device recognizer gave up: the other way is tried, once, when this run has ended.
      else if (onDevice && !heard && !closed) restarting = true;
      else if (event.error === "language-not-supported") sayFailed(handlers, "This phone can't take dictation in that language.");
      else fail(handlers, "transcribe-failed");
    }),
    module.addListener("end", () => {
      if (restarting && !closed) {
        restarting = false;
        onDevice = false;
        try {
          begin(false);
          return;
        } catch {
          fail(handlers, "transcribe-failed");
        }
      }
      finish();
    }),
  ];
  const finish = () => {
    if (closed) return;
    closed = true;
    words.finish();
    for (const subscription of subscriptions) subscription.remove();
    handlers.ended();
  };
  try {
    onDevice = module.supportsOnDeviceRecognition();
  } catch {
    onDevice = false;
  }
  try {
    begin(onDevice);
  } catch {
    fail(handlers, "start-failed");
    finish();
    return null;
  }
  return {
    stop: () => {
      restarting = false;
      try {
        module.stop();
      } catch {
        finish();
      }
    },
    cancel: () => {
      restarting = false;
      words.drop();
      try {
        module.abort();
      } catch {
        // Already stopped.
      }
      finish();
    },
  };
}

/** Linear PCM on iPhone (16 kHz, mono, 16-bit little-endian, WAV); AAC on Android, which can't write WAV. */
function recordingOptions(audio: NonNullable<ReturnType<typeof audioModule>>) {
  const common = { extension: Platform.OS === "ios" ? ".wav" : ".m4a", sampleRate: 16000, numberOfChannels: 1, bitRate: 256000, isMeteringEnabled: true, directory: "cache" as const };
  if (Platform.OS === "ios")
    return { ...common, outputFormat: audio.IOSOutputFormat.LINEARPCM, audioQuality: audio.AudioQuality.HIGH, linearPCMBitDepth: 16, linearPCMIsBigEndian: false, linearPCMIsFloat: false };
  return { ...common, bitRate: 64000, outputFormat: "mpeg4" as const, audioEncoder: "aac" as const, audioSource: "voice_recognition" as const };
}

/** Whether this recording must be WAV: a model on the computer reads 16 kHz mono PCM only, and Android's recorder writes AAC. */
export const needsPcmRecording = (os: string, provider: string) => os === "android" && provider === "local";

/**
 * Android with a local model: raw 16 kHz mono 16-bit PCM from expo-audio's stream, wrapped as WAV
 * here (link-host/wav.mjs). The computer also converts any other WAV, so a phone that gets another
 * rate from its microphone still works.
 */
async function startPcmRecording(handlers: Handlers, hostId: string | null): Promise<Session | null> {
  const audio = audioModule();
  const StreamClass = (audio?.AudioModule as unknown as { AudioStream?: new (options: { sampleRate: number; channels: number; encoding: string }) => PcmStream } | undefined)?.AudioStream;
  if (!audio || !StreamClass) {
    showToast("This needs the newest Botkins app.", "error");
    return null;
  }
  const permission = await audio.requestRecordingPermissionsAsync().catch(() => null);
  if (handlers.cancelled?.()) return null;
  if (!permission?.granted) {
    fail(handlers, "mic-blocked");
    return null;
  }
  await audio.setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true }).catch(() => {});
  if (handlers.cancelled?.()) {
    await audio.setAudioModeAsync({ allowsRecording: false }).catch(() => {});
    return null;
  }
  const stream = new StreamClass({ sampleRate: STT_RATE, channels: 1, encoding: "int16" });
  const parts: Float32Array[] = [];
  let rate: number = STT_RATE;
  let channels = 1;
  let peak = 0;
  let total = 0;
  const started = Date.now();
  const subscription = stream.addListener("audioStreamBuffer", (buffer) => {
    rate = buffer.sampleRate || rate;
    channels = buffer.channels || channels;
    const samples = pcm16ToMono(new Uint8Array(buffer.data), channels);
    total += samples.length;
    if (total > rate * MAX_RECORDING) return void send();
    parts.push(samples);
    let level = 0;
    for (let i = 0; i < samples.length; i++) level = Math.max(level, Math.abs(samples[i]!));
    peak = Math.max(peak, level);
    handlers.setLevel(Math.min(1, level * 2));
  });
  try {
    await stream.start();
  } catch {
    subscription.remove();
    await audio.setAudioModeAsync({ allowsRecording: false }).catch(() => {});
    fail(handlers, "mic-unavailable");
    return null;
  }
  let closed = false;
  let sending = false;
  const close = async () => {
    subscription.remove();
    try {
      stream.stop();
    } catch {
      // Already stopped.
    }
    await audio.setAudioModeAsync({ allowsRecording: false }).catch(() => {});
  };
  const send = async () => {
    if (closed || sending) return;
    sending = true;
    handlers.quiet();
    await close();
    try {
      if (closed || !hasSpeech(Date.now() - started, peak)) return;
      const joined = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
      let at = 0;
      for (const part of parts) {
        joined.set(part, at);
        at += part.length;
      }
      const wav = encodeWav(joined, rate);
      const language = voiceSettings(hostId ? { hostId } : undefined)?.stt.language;
      const { text } = await transcribeOnHost(hostId, { audio: toBase64(wav), format: "wav", language: language || undefined });
      if (!closed && text.trim()) handlers.onText(text.trim(), true);
    } catch (error) {
      if (!closed) sayFailed(handlers, phoneProblemOf(error, "transcribe-failed"));
    } finally {
      if (!closed) {
        closed = true;
        handlers.ended();
      }
    }
  };
  return {
    stop: () => void send(),
    cancel: () => {
      if (closed) return;
      closed = true;
      if (!sending) void close();
      handlers.ended();
    },
  };
}

type PcmStream = {
  start(): Promise<void>;
  stop(): void;
  addListener(event: "audioStreamBuffer", listener: (buffer: { data: ArrayBuffer; sampleRate: number; channels: number }) => void): { remove(): void };
};

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return globalThis.btoa(binary);
}

/**
 * The text of a recording: Parakeet on this phone when a local model runs here for the bot, else
 * the computer. A phone that fails hands the same recording to the computer and says so.
 */
export async function readRecording(
  uri: string,
  data: () => Promise<string>,
  format: "wav" | "m4a",
  botId: string | undefined,
  hostId: string | null,
  cancelled?: () => boolean,
): Promise<string> {
  const voice = voiceSettings(hostId ? { hostId } : undefined);
  const language = voice?.stt.language || undefined;
  const plan = voice?.stt.provider === "local" && format === "wav" ? planFor(botId, "dictation", hostId) : ({ where: "host" } as const);
  if (plan.where === "phone") {
    try {
      return await transcribeOnPhone(plan.model, uri, language);
    } catch {
      if (cancelled?.()) return "";
      showToast("This phone couldn't read that. Using " + hostInfo(hostId).name + ".");
    }
  } else if ("fallback" in plan && plan.fallback) showToast(plan.fallback);
  const audio = await data();
  if (cancelled?.()) return "";
  const { text } = await transcribeOnHost(hostId, { audio, format, language });
  return text;
}

/** Records and sends the recording to the computer, or reads it on this phone. */
async function startRecording(handlers: Handlers, botId?: string, hostId?: string | null): Promise<Session | null> {
  const targetHost = hostId !== undefined ? hostId : resolveVoiceHost(botId ? { botId } : undefined);
  if (!targetHost || !isVoiceHostActive(targetHost)) {
    sayFailed(handlers, "That computer is not connected.");
    return null;
  }
  const provider = (voiceSettings({ hostId: targetHost })?.stt.provider ?? "device");
  if (needsPcmRecording(Platform.OS, provider)) return startPcmRecording(handlers, targetHost);
  const audio = audioModule();
  const fs = fileSystemModule();
  if (!audio || !fs) return null;
  const permission = await audio.requestRecordingPermissionsAsync().catch(() => null);
  if (handlers.cancelled?.()) return null;
  if (!permission?.granted) {
    fail(handlers, "mic-blocked");
    return null;
  }
  await audio.setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true, shouldRouteThroughEarpiece: true }).catch(() => {});
  const recorder = new audio.AudioModule.AudioRecorder(recordingOptions(audio));
  try {
    await recorder.prepareToRecordAsync();
    if (handlers.cancelled?.()) {
      recorder.release();
      await audio.setAudioModeAsync({ allowsRecording: false }).catch(() => {});
      return null;
    }
    recorder.record({ forDuration: MAX_RECORDING });
  } catch {
    recorder.release();
    await audio.setAudioModeAsync({ allowsRecording: false }).catch(() => {});
    fail(handlers, "mic-unavailable");
    return null;
  }
  let closed = false;
  let sending = false;
  const started = Date.now();
  // The loudest level of the recording, so a clip with no speech in it is never sent to be read.
  let peak = 0;
  let metered = false;
  const meter = setInterval(() => {
    let status;
    try {
      status = recorder.getStatus();
    } catch {
      return;
    }
    // Metering is in decibels, about -60 (quiet) to 0 (loud).
    if (typeof status.metering === "number") {
      const level = Math.max(0, Math.min(1, (status.metering + 60) / 60));
      metered = true;
      peak = Math.max(peak, level);
      handlers.setLevel(level);
    }
    // The limit stops the recorder by itself; then the recording is sent.
    if ((!status.isRecording && Date.now() - started > 1000) || Date.now() - started > (MAX_RECORDING + 1) * 1000) void send();
  }, 100);
  const close = async () => {
    clearInterval(meter);
    try {
      await recorder.stop();
    } catch {
      // Already stopped.
    }
    const uri = recorder.uri ?? recorder.getStatus().url;
    recorder.release();
    await audio.setAudioModeAsync({ allowsRecording: false }).catch(() => {});
    return uri;
  };
  const remove = (uri: string | null) => {
    if (!uri) return;
    try {
      const file = new fs.File(uri);
      if (file.exists) file.delete();
    } catch {
      // Already gone.
    }
  };
  const send = async () => {
    if (closed || sending) return;
    sending = true;
    handlers.quiet();
    const uri = await close();
    try {
      if (closed) return;
      if (!uri) {
        fail(handlers, "transcribe-failed");
        return;
      }
      // A tap, or a clip as quiet as the room: a speech model would make up a word for it. Without metering only the length is known.
      if (!hasSpeech(Date.now() - started, metered ? peak : 1)) return;
      const text = await readRecording(uri, () => new fs.File(uri).base64(), Platform.OS === "ios" ? "wav" : "m4a", botId, targetHost, () => closed);
      if (!closed && text.trim()) handlers.onText(text.trim(), true);
    } catch (error) {
      if (!closed) sayFailed(handlers, phoneProblemOf(error, "transcribe-failed"));
    } finally {
      remove(uri);
      if (!closed) {
        closed = true;
        handlers.ended();
      }
    }
  };
  return {
    stop: () => void send(),
    cancel: () => {
      if (closed) return;
      closed = true;
      if (!sending) void close().then(remove);
      handlers.ended();
    },
  };
}

/** Whether this build can listen with the chosen provider (the phone's recognizer, or a recording for the computer). */
export function canListen(botId?: string, hostId?: string | null): boolean {
  if (usePhoneVoice.getState().tiny) return true;
  if (botId !== undefined || hostId !== undefined) {
    const targetHost = resolveVoiceHost({ ...(hostId !== undefined && { hostId }), ...(botId && { botId }) });
    if (!targetHost || !isVoiceHostActive(targetHost)) return false;
    return (voiceSettings({ hostId: targetHost })?.stt.provider ?? "device") === "device" ? canRecognize() : canRecord();
  }
  return sttProvider() === "device" ? canRecognize() : canRecord();
}

/** Starts listening with the chosen provider, for `botId` when a bot is listening. Resolves to null when it could not start (`failed`, or a toast, said why). */
export function listen(handlers: Handlers, botId?: string, hostId?: string | null): Promise<Session | null> {
  stopSpeech();
  const hasTarget = botId !== undefined || hostId !== undefined;
  const targetHost = resolveVoiceHost(hasTarget ? { ...(hostId !== undefined && { hostId }), ...(botId && { botId }) } : undefined);
  if (hasTarget && (!targetHost || !isVoiceHostActive(targetHost))) {
    sayFailed(handlers, "That computer is not connected.");
    return Promise.resolve(null);
  }
  const tiny = usePhoneVoice.getState().tiny;
  if (tiny) return tinyListen(tiny, handlers);
  const provider = voiceSettings(targetHost ? { hostId: targetHost } : undefined)?.stt.provider ?? "device";
  return provider === "device" ? startOnPhone(handlers, targetHost) : startRecording(handlers, botId, targetHost);
}

type Capture = { session?: Session; finishing: boolean };
type Preview = { phase: "starting" | "listening" | "finishing"; words: string };

/** Keep partial speech out of the draft. Only a finished recording can add text,
 * and only in the thread and on the computer where the person tapped the mic. */
export function useDictation(chatId: string, botId: string | undefined, hostId: string | undefined, add: (words: string) => void) {
  const [preview, setPreview] = useState<Preview>();
  const current = useRef<Capture | null>(null);
  const deliver = useRef(add);
  useLayoutEffect(() => { deliver.current = add; });
  const cancel = () => {
    const capture = current.current;
    if (!capture) return;
    current.current = null;
    capture.session?.cancel();
    setPreview(undefined);
  };
  useLayoutEffect(() => cancel, [chatId, botId, hostId]);
  const active = !!preview;
  useLayoutEffect(() => {
    if (!active) return;
    // The permission prompt can temporarily make iOS inactive.
    const sub = AppState.addEventListener("change", state => { if (state === "background") cancel(); });
    return () => sub.remove();
  }, [active]);

  const start = () => {
    if (current.current || !hostId || !botId || !resolveVoiceHost({ chatId, botId, hostId })) return;
    const capture: Capture = { finishing: false };
    current.current = capture;
    setPreview({ phase: "starting", words: "" });
    const cancelled = () => current.current !== capture;
    let words = "";
    let problem = "";
    const finish = () => {
      if (cancelled()) return;
      current.current = null;
      setPreview(undefined);
      if (problem) showToast(problem, "error");
      else if (words && isVoiceHostActive(hostId)) deliver.current(words);
      else showToast(words ? "That computer is not connected." : "I didn’t hear anything. Try again.");
    };
    void listen({
      cancelled,
      setLevel() {}, // No metering renders in the message field.
      onText(text, final) {
        if (cancelled()) return;
        const next = [words, text.trim()].filter(Boolean).join(" ");
        if (final) words = next;
        setPreview(prev => prev && prev.words !== next ? { ...prev, words: next } : prev);
      },
      failed(message) { problem = message; },
      quiet() {
        if (!cancelled()) {
          capture.finishing = true;
          setPreview(prev => prev && { ...prev, phase: "finishing" });
        }
      },
      ended: finish,
    }, botId, hostId).then(session => {
      if (cancelled()) return session?.cancel();
      if (!session) {
        problem ||= phoneProblem("start-failed");
        return finish();
      }
      capture.session = session;
      if (!capture.finishing) setPreview(prev => prev && { ...prev, phase: "listening" });
    }).catch(() => {
      problem = phoneProblem("start-failed");
      finish();
    });
  };
  const stop = () => {
    const capture = current.current;
    if (!capture?.session || capture.finishing) return;
    capture.finishing = true;
    setPreview(prev => prev && { ...prev, phase: "finishing" });
    capture.session.stop();
  };
  return { preview, start, stop, cancel };
}
