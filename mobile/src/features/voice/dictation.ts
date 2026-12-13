// Dictation into a text field. "This phone" uses the phone's own recognizer (on-device when it can),
// with words as they come. Any other provider records a 16 kHz mono WAV, sends it to the computer
// (`link.voice.transcribe`) when the person stops or after 100 seconds, and delivers the text once.
// A local model set to run on "This phone" for the bot (phone/runLocation.ts) reads the same
// recording here with Parakeet; when it can't, the computer reads it and the person is told.
import { useEffect, useRef, useState } from "react";
import { Platform } from "react-native";
import { callHost } from "@/state/link";
import { showToast } from "@/state/store";
import { hasSpeech } from "./clip";
import { audioModule, canRecognize, canRecord, fileSystemModule, recognitionModule } from "./native";
import { nextPhrase } from "./speakable";
import { stopSpeech } from "./tts";
import { isVoiceHostActive, resolveVoiceHost, sttProvider, useSttProvider, voiceSettings } from "./state";
import { encodeWav, pcm16ToMono, STT_RATE } from "../../../link-host/wav.mjs";
import { hostInfo, planFor, transcribeOnPhone } from "./phone/engine";
import { phoneProblem, phoneProblemOf, type VoiceProblem } from "./phase";

/** The longest recording sent to the computer, in seconds. */
export const MAX_RECORDING = 100;

export type Session = { stop(): void; cancel(): void };
export type Handlers = {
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

/** The phone's recognizer. */
async function startOnPhone(handlers: Handlers, hostId?: string | null): Promise<Session | null> {
  const module = recognitionModule()?.ExpoSpeechRecognitionModule;
  if (!module) return null;
  const permission = await module.requestPermissionsAsync().catch(() => null);
  if (!permission?.granted) {
    fail(handlers, "mic-blocked");
    return null;
  }
  let partial = "";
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
      const text = event.results[0]?.transcript ?? "";
      const { done, current } = nextPhrase(partial, text);
      if (done) handlers.onText(done, true);
      if (event.isFinal) {
        if (current) handlers.onText(current, true);
        partial = "";
      } else {
        partial = current;
        handlers.onText(current, false);
      }
    }),
    module.addListener("volumechange", (event) => handlers.setLevel(Math.max(0, Math.min(1, event.value / 10)))),
    module.addListener("error", (event) => {
      // Silence and stopping aren't failures worth a word.
      if (event.error === "no-speech" || event.error === "aborted" || event.error === "speech-timeout") return;
      if (event.error === "not-allowed" || event.error === "service-not-allowed") fail(handlers, "mic-blocked");
      else if (event.error === "audio-capture") fail(handlers, "mic-unavailable");
      // Nothing was heard yet and the on-device recognizer gave up: the other way is tried, once, when this run has ended.
      else if (onDevice && !heard && !closed) restarting = true;
      else if (event.error === "language-not-supported") showToast("This phone can't take dictation in that language.", "error");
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
    if (partial) handlers.onText(partial, true);
    partial = "";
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
    finish();
    fail(handlers, "start-failed");
    return null;
  }
  return {
    stop: () => {
      try {
        module.stop();
      } catch {
        finish();
      }
    },
    cancel: () => {
      partial = "";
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
  if (!permission?.granted) {
    fail(handlers, "mic-blocked");
    return null;
  }
  await audio.setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true }).catch(() => {});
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
      if (!hasSpeech(Date.now() - started, peak)) return;
      const joined = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
      let at = 0;
      for (const part of parts) {
        joined.set(part, at);
        at += part.length;
      }
      const wav = encodeWav(joined, rate);
      const language = voiceSettings(hostId ? { hostId } : undefined)?.stt.language;
      const { text } = await transcribeOnHost(hostId, { audio: toBase64(wav), format: "wav", language: language || undefined });
      if (text.trim()) handlers.onText(text.trim(), true);
    } catch (error) {
      sayFailed(handlers, phoneProblemOf(error, "transcribe-failed"));
    } finally {
      closed = true;
      handlers.ended();
    }
  };
  return {
    stop: () => void send(),
    cancel: () => {
      if (closed) return;
      closed = true;
      void close();
      handlers.ended();
    },
  };
}

type PcmStream = {
  start(): Promise<void>;
  stop(): void;
  addListener(event: "audioStreamBuffer", listener: (buffer: { data: ArrayBuffer; sampleRate: number; channels: number }) => void): { remove(): void };
};

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return globalThis.btoa(binary);
}

/**
 * The text of a recording: Parakeet on this phone when a local model runs here for the bot, else
 * the computer. A phone that fails hands the same recording to the computer and says so.
 */
async function readRecording(
  uri: string,
  data: () => Promise<string>,
  format: "wav" | "m4a",
  botId: string | undefined,
  hostId: string | null,
): Promise<string> {
  const voice = voiceSettings(hostId ? { hostId } : undefined);
  const language = voice?.stt.language || undefined;
  const plan = sttProvider(voice) === "local" && format === "wav" ? planFor(botId, "dictation", hostId) : ({ where: "host" } as const);
  if (plan.where === "phone") {
    try {
      return await transcribeOnPhone(plan.model, uri, language);
    } catch {
      showToast("This phone couldn't read that. Using " + hostInfo(hostId).name + ".");
    }
  } else if ("fallback" in plan && plan.fallback) showToast(plan.fallback);
  const { text } = await transcribeOnHost(hostId, { audio: await data(), format, language });
  return text;
}

/** Records and sends the recording to the computer, or reads it on this phone. */
async function startRecording(handlers: Handlers, botId?: string, hostId?: string | null): Promise<Session | null> {
  const targetHost = hostId !== undefined ? hostId : resolveVoiceHost(botId ? { botId } : undefined);
  if (!targetHost || !isVoiceHostActive(targetHost)) {
    sayFailed(handlers, "That computer is not connected.");
    return null;
  }
  const provider = sttProvider(voiceSettings({ hostId: targetHost }));
  if (needsPcmRecording(Platform.OS, provider)) return startPcmRecording(handlers, targetHost);
  const audio = audioModule();
  const fs = fileSystemModule();
  if (!audio || !fs) return null;
  const permission = await audio.requestRecordingPermissionsAsync().catch(() => null);
  if (!permission?.granted) {
    fail(handlers, "mic-blocked");
    return null;
  }
  await audio.setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true, shouldRouteThroughEarpiece: true }).catch(() => {});
  const recorder = new audio.AudioModule.AudioRecorder(recordingOptions(audio));
  try {
    await recorder.prepareToRecordAsync();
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
      if (!uri) {
        fail(handlers, "transcribe-failed");
        return;
      }
      // A tap, or a clip as quiet as the room: a speech model would make up a word for it. Without metering only the length is known.
      if (!hasSpeech(Date.now() - started, metered ? peak : 1)) return;
      const text = await readRecording(uri, () => new fs.File(uri).base64(), Platform.OS === "ios" ? "wav" : "m4a", botId, targetHost);
      if (text.trim()) handlers.onText(text.trim(), true);
    } catch (error) {
      sayFailed(handlers, phoneProblemOf(error, "transcribe-failed"));
    } finally {
      remove(uri);
      closed = true;
      handlers.ended();
    }
  };
  return {
    stop: () => void send(),
    cancel: () => {
      if (closed) return;
      closed = true;
      void close().then(remove);
      handlers.ended();
    },
  };
}

/** Whether this build can listen with the chosen provider (the phone's recognizer, or a recording for the computer). */
export function canListen(botId?: string, hostId?: string | null): boolean {
  if (botId !== undefined || hostId !== undefined) {
    const targetHost = resolveVoiceHost({ ...(hostId !== undefined && { hostId }), ...(botId && { botId }) });
    if (!targetHost || !isVoiceHostActive(targetHost)) return false;
    return sttProvider(voiceSettings({ hostId: targetHost })) === "device" ? canRecognize() : canRecord();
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
  const provider = sttProvider(voiceSettings(targetHost ? { hostId: targetHost } : undefined));
  return provider === "device" ? startOnPhone(handlers, targetHost) : startRecording(handlers, botId, targetHost);
}

export type DictationState = { available: boolean; listening: boolean; level: number; start(): void; stop(): void };

export function useDictationImpl(options: { onText(text: string, final: boolean): void }): DictationState {
  const provider = useSttProvider();
  const [listening, setListening] = useState(false);
  const [level, setLevel] = useState(0);
  const session = useRef<Session | null>(null);
  const starting = useRef(false);
  const onText = useRef(options.onText);
  useEffect(() => {
    onText.current = options.onText;
  });

  // A screen that closes mid-sentence stops listening and throws the rest away.
  useEffect(
    () => () => {
      session.current?.cancel();
      session.current = null;
    },
    [],
  );

  const onPhone = provider === "device";
  const available = onPhone ? canRecognize() : canRecord();

  const start = () => {
    if (session.current || starting.current) return;
    if (!available) {
      showToast(onPhone ? "This phone can't take dictation." : "This needs the newest Botkins app.", "error");
      return;
    }
    starting.current = true;
    stopSpeech();
    const handlers: Handlers = {
      onText: (text, final) => onText.current(text, final),
      setLevel,
      quiet: () => {
        setListening(false);
        setLevel(0);
      },
      ended: () => {
        session.current = null;
        setListening(false);
        setLevel(0);
      },
    };
    void (onPhone ? startOnPhone(handlers) : startRecording(handlers))
      .then((started) => {
        session.current = started;
        setListening(!!started);
      })
      .catch(() => showToast(phoneProblem("start-failed"), "error"))
      .finally(() => {
        starting.current = false;
      });
  };
  const stop = () => {
    session.current?.stop();
  };
  return { available, listening, level, start, stop };
}
