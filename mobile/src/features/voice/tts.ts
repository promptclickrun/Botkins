// Reading aloud, app-wide: one thing at a time. "This phone" speaks with expo-speech; every other
// provider is asked through the computer (`link.voice.speak`) part by part, each part written to a
// cache file and played in order with expo-audio, at most two parts asked ahead of the one playing.
// If the computer fails part-way, the phone's own voice reads the rest. A local model set to run on
// "This phone" for the bot (phone/runLocation.ts) reads here with Phonon, part by part, and the
// computer reads what it can't, saying so; a cloud provider is never used in its place.
import { neuModule, neuRequest } from "./neu";
import { create } from "zustand";
import type { Calls, LiveProvider, TtsProvider } from "@/link/types";
import { callHost } from "@/state/link";
import { showToast } from "@/state/store";
import { unscopeId } from "@/state/unified";
import { audioModule, fileSystemModule, speechModule, webrtcModule } from "./native";
import { BOT_VOICE_CAPABILITY, effectiveTts } from "./botVoice";
import { usePhoneVoice } from "./prefs";
import { speakable, splitForSpeech } from "./speakable";
import { botVoiceOf, isVoiceHostActive, resolveVoiceHost, ttsProvider, voiceCapability, voiceSettings } from "./state";
import { hostInfo, phoneInstalled, planFor, speakOnPhoneModel } from "./phone/engine";
import { phoneModel } from "./phone/catalog";

export const NEEDS_APP_UPDATE = "This needs the newest Botkins app.";
export const LIVE_PREVIEW_SAMPLE = "Hi! This is how I sound in live voice.";
export const LIVE_PREVIEW_PROVIDERS: readonly LiveProvider[] = ["codex", "openai", "gemini", "elevenlabs"];

export function canPreviewLiveProvider(provider: LiveProvider | null | undefined): provider is LiveProvider {
  if (!provider || !LIVE_PREVIEW_PROVIDERS.includes(provider)) return false;
  if (provider === "codex") return !!webrtcModule();
  return true;
}

/** What is being read aloud now, by the id its caller gave, or null. */
export const useSpeakingNow = create<{ id: string | null }>(() => ({ id: null }));

/** `bot` is the bot reading, for where its local model runs; `botId` is the raw id sent to `hostId` only when it keeps a bot's own voice. */
type Job = { synthetic?: string; id: string; text: string; provider?: TtsProvider; voice?: string; speed?: number; quiet?: boolean; botId?: string; bot?: string; hostId?: string; through?: CallPlayer };
type Clip = { uri: string; remove(): void };

/** The sound of a talk that stays open the whole time (callSound.ts). A reply plays in it, so nothing here may change the audio session. */
export type CallPlayer = {
  /** Plays a file to its end. False: it was cut off. */
  play(uri: string, rate: number): Promise<boolean>;
  hush(): void;
  /** Resolves when the sound is there: true at once, or once a phone call or Siri gave it back. False when the talk is over. */
  back(): Promise<boolean>;
  /** Tells when a phone call or Siri takes the sound. Answers with how to stop listening for it. */
  onTaken(listener: () => void): () => void;
};
/** How often one part of a reply is started again after something cut it off. */
const REPLAYS = 3;

class Reading {
  stopped = false;
  private clips = new Set<Clip>();
  private stopPlayer: (() => void) | null = null;
  constructor(readonly job: Job) {}

  keep(clip: Clip) {
    this.clips.add(clip);
  }
  drop(clip: Clip) {
    this.clips.delete(clip);
    clip.remove();
  }
  playing(stop: (() => void) | null) {
    this.stopPlayer = stop;
  }
  /** What plays now ends here; the reading goes on. */
  cut() {
    this.stopPlayer?.();
    this.stopPlayer = null;
  }
  stop() {
    this.stopped = true;
    this.cut();
    for (const clip of this.clips) clip.remove();
    this.clips.clear();
  }
}

let current: Reading | null = null;
const waiting: Job[] = [];

/** Sound plays with the ring switch off, and other apps' sound dips while a reply is read. */
async function playbackSession() {
  try {
    await audioModule()?.setAudioModeAsync({ playsInSilentMode: true, allowsRecording: false, interruptionMode: "duckOthers", shouldPlayInBackground: true });
  } catch {
    // The phone keeps its current session.
  }
}

/** The phone's own voice. Resolves when it finished or was stopped. In a call it goes piece by piece: one that a phone call cut off is said again after it. */
async function speakOnPhone(reading: Reading, text: string): Promise<void> {
  const { through } = reading.job;
  if (!through) return utter(reading, text);
  for (const piece of splitForSpeech(text)) {
    for (let tries = 0; tries <= REPLAYS; tries++) {
      if (!(await through.back()) || reading.stopped) return;
      let taken = false;
      const off = through.onTaken(() => {
        taken = true;
        reading.cut();
      });
      await utter(reading, piece).finally(off);
      if (reading.stopped) return;
      if (!taken) break;
    }
  }
}

function utter(reading: Reading, text: string): Promise<void> {
  const Speech = speechModule();
  if (!Speech || !text) return Promise.resolve();
  const { voice, speed } = usePhoneVoice.getState();
  // A bot may read in a system voice of its own on this phone (the choice is saved here: a system voice isn't portable).
  const botKey = reading.job.bot ?? reading.job.botId;
  const bots = usePhoneVoice.getState().bots;
  const own = botKey ? (bots?.[botKey] ?? bots?.[unscopeId(botKey)]) : undefined;
  const rate = reading.job.provider === "device" && reading.job.speed ? reading.job.speed : (own?.speed ?? speed);
  const chosen = reading.job.provider === "device" && reading.job.voice ? reading.job.voice : (own?.voice ?? voice);
  // Android has a length limit per utterance; the parts are queued by the phone itself.
  const limit = Math.max(200, (Speech.maxSpeechInputLength || 4000) - 100);
  const pieces = text.length > limit ? splitForSpeech(text).flatMap((part) => (part.length > limit ? part.match(new RegExp(".{1," + limit + "}(\\s|$)", "g")) ?? [part] : [part])) : [text];
  return new Promise((resolve) => {
    let left = pieces.length;
    const finished = () => {
      reading.playing(null);
      resolve();
    };
    const done = () => {
      left -= 1;
      if (left <= 0 || reading.stopped) finished();
    };
    reading.playing(() => {
      void Speech.stop().catch(() => {});
      finished();
    });
    for (const piece of pieces) Speech.speak(piece, { voice: chosen, rate, onDone: done, onStopped: finished, onError: done });
  });
}

/** Writes one part's audio to a cache file. */
async function writeClip(index: number, audio: string, format: string): Promise<Clip> {
  const fs = fileSystemModule();
  if (!fs) throw new Error(NEEDS_APP_UPDATE);
  const file = new fs.File(fs.Paths.cache, "botkins-speech-" + Date.now().toString(36) + "-" + index + "." + (format === "wav" ? "wav" : "mp3"));
  file.create({ overwrite: true });
  await file.write(audio, { encoding: "base64" });
  return {
    uri: file.uri,
    remove() {
      try {
        if (file.exists) file.delete();
      } catch {
        // Already gone.
      }
    },
  };
}

/** A cache file for a part the phone makes itself. */
function newClip(index: number): Clip {
  const fs = fileSystemModule();
  if (!fs) throw new Error(NEEDS_APP_UPDATE);
  const file = new fs.File(fs.Paths.cache, "botkins-speech-" + Date.now().toString(36) + "-" + index + ".wav");
  return {
    uri: file.uri,
    remove() {
      try {
        if (file.exists) file.delete();
      } catch {
        // Already gone.
      }
    },
  };
}

/** The same in a call's own sound. */
async function playInCall(reading: Reading, through: CallPlayer, clip: Clip, rate: number) {
  reading.playing(() => through.hush());
  try {
    for (let tries = 0; tries <= REPLAYS; tries++) {
      if (!(await through.back()) || reading.stopped) return;
      if ((await through.play(clip.uri, rate)) || reading.stopped) return;
    }
    throw new Error("This phone couldn't play that sound.");
  } finally {
    reading.playing(null);
  }
}

/** Plays one file to its end, at `rate` (pitch kept). Rejects when it can't be played. */
function playClip(reading: Reading, clip: Clip, rate = 1): Promise<void> {
  if (reading.job.through) return playInCall(reading, reading.job.through, clip, rate);
  const audio = audioModule();
  if (!audio) return Promise.reject(new Error(NEEDS_APP_UPDATE));
  return new Promise((resolve, reject) => {
    const player = audio.createAudioPlayer(clip.uri, { updateInterval: 250 });
    if (rate !== 1) {
      try {
        player.shouldCorrectPitch = true;
        player.setPlaybackRate(rate, "high");
      } catch {
        // It plays at its own speed.
      }
    }
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      subscription.remove();
      reading.playing(null);
      try {
        player.pause();
        player.remove();
      } catch {
        // Already released.
      }
      if (error) reject(error);
      else resolve();
    };
    const subscription = player.addListener("playbackStatusUpdate", (status) => {
      if (status.error) finish(new Error("This phone couldn't play that sound."));
      else if (status.didJustFinish) finish();
    });
    reading.playing(() => finish());
    player.play();
  });
}

const sentence = (error: unknown) => (error instanceof Error && error.message ? error.message : "Your computer couldn't read that aloud.");

/** A provider through the computer: parts asked ahead, played in order, the phone's voice if it fails. */
async function speakThroughComputer(reading: Reading, parts: string[]) {
  const { voice, speed, botId, hostId } = reading.job;
  const asked: (Promise<Clip> | undefined)[] = [];
  const ask = (index: number) => {
    if (index >= parts.length || asked[index]) return;
    const request =
      !hostId || !isVoiceHostActive(hostId)
        ? Promise.reject(new Error("That computer is not connected."))
        : callHost<{ audio: string; format: "mp3" | "wav" }>(hostId, "link.voice.speak", {
            text: parts[index]!,
            voice,
            speed,
            ...(botId && { botId }),
          });
    const clip = request.then(async ({ audio, format }) => {
      const written = await writeClip(index, audio, format);
      if (reading.stopped) written.remove();
      else reading.keep(written);
      return written;
    });
    clip.catch(() => {});
    asked[index] = clip;
  };
  for (let index = 0; index < parts.length; index++) {
    if (reading.stopped) return;
    // The one to play and at most two after it.
    ask(index);
    ask(index + 1);
    ask(index + 2);
    try {
      const clip = await asked[index]!;
      if (reading.stopped) return;
      await playClip(reading, clip);
      reading.drop(clip);
    } catch (error) {
      if (reading.stopped) return;
      showToast(sentence(error) + " Reading with this phone's voice.", "error");
      await speakOnPhone(reading, parts.slice(index).join(" "));
      return;
    }
  }
}

/**
 * A local model on this phone: each part made by Phonon while the one before plays, at most one
 * ahead. When the phone fails, the computer reads the rest, and the person is told.
 */
async function speakWithPhoneModel(reading: Reading, parts: string[], model: string, voice: string | undefined, rate: number) {
  const made: (Promise<Clip> | undefined)[] = [];
  const make = (index: number) => {
    if (index >= parts.length || made[index]) return;
    const clip = newClip(index);
    const job = speakOnPhoneModel(model, parts[index]!, voice, clip.uri).then(() => {
      if (reading.stopped) clip.remove();
      else reading.keep(clip);
      return clip;
    });
    job.catch(() => clip.remove());
    made[index] = job;
  };
  for (let index = 0; index < parts.length; index++) {
    if (reading.stopped) return;
    make(index);
    make(index + 1);
    let clip: Clip;
    try {
      clip = await made[index]!;
    } catch {
      if (reading.stopped) return;
      showToast("This phone couldn't read that aloud. Using " + hostInfo(reading.job.hostId).name + ".", "error");
      await speakThroughComputer(reading, parts.slice(index));
      return;
    }
    if (reading.stopped) return;
    await playClip(reading, clip, rate).catch(() => {});
    reading.drop(clip);
  }
}

/** Local models: on this phone when it is chosen for the bot and can, else on the computer (saying why). */
async function speakLocal(reading: Reading, parts: string[]) {
  const plan = planFor(reading.job.bot, "reading", reading.job.hostId);
  if (plan.where === "phone") {
    const rate = reading.job.speed ?? voiceSettings(reading.job.hostId ? { hostId: reading.job.hostId } : undefined)?.tts.speed ?? 1;
    return speakWithPhoneModel(reading, parts, plan.model, plan.voice, rate);
  }
  if (plan.fallback && !reading.job.quiet) showToast(plan.fallback);
  return speakThroughComputer(reading, parts);
}

async function run(job: Job) {
  const reading = new Reading(job);
  current = reading;
  useSpeakingNow.setState({ id: job.id });
  try {
    const words = speakable(job.text);
    if (words) {
      if (!job.through) await playbackSession();
      if (reading.stopped) return;
      if (job.synthetic) {
        const local = neuModule();
        const off = job.through?.onTaken(() => reading.stop());
        reading.playing(() => local?.stop());
        try {
          for (const text of splitForSpeech(words)) {
            if (job.through && !(await job.through.back())) break;
            if (reading.stopped) break;
            await neuRequest({ op: "speak", id: job.synthetic, text });
          }
        } catch {
          if (!reading.stopped && !job.quiet) showToast("Local voice unavailable. Check this bot’s voice settings.", "error");
        } finally { off?.(); }
        return;
      }
      const provider = job.provider ?? ttsProvider(voiceSettings(job.hostId ? { hostId: job.hostId } : undefined));
      if (provider === "device" || !audioModule() || !fileSystemModule()) await speakOnPhone(reading, words);
      else if (provider === "local") await speakLocal(reading, splitForSpeech(words));
      else await speakThroughComputer(reading, splitForSpeech(words));
    }
  } finally {
    reading.stop();
    if (current === reading) {
      current = null;
      const next = waiting.shift();
      if (next) void run(next);
      else useSpeakingNow.setState({ id: null });
    }
  }
}

export type SpeakOptions = {
  /** After what is being read now, instead of stopping it. */
  queue?: boolean;
  /** A provider, voice and speed other than the chosen ones (Settings' "Play sample"). */
  provider?: TtsProvider;
  voice?: string;
  speed?: number;
  /** No toast when this build can't speak at all (reading on its own stays quiet). */
  quiet?: boolean;
  /** The bot speaking: it may have a voice of its own ("bot-voice-v1"), which the computer applies over the shared one. */
  botId?: string;
  /** Target computer id when already resolved (pinned to avoid cross-host fallback). */
  hostId?: string;
  /** Plays in this call's sound. */
  through?: CallPlayer;
};

/** Reads `text` (Markdown is cleaned first). Stops what was being read, unless `queue`. */
export function speakText(id: string, text: string, options: SpeakOptions = {}) {
  if (!speechModule() && !audioModule()) {
    if (!options.quiet) showToast(NEEDS_APP_UPDATE, "error");
    return;
  }
  const hasTarget = options.hostId !== undefined || !!options.botId;
  const targetHost = resolveVoiceHost(hasTarget ? { ...(options.hostId !== undefined && { hostId: options.hostId }), ...(options.botId && { botId: options.botId }) } : undefined);
  const hostTarget = targetHost ? { hostId: targetHost } : hasTarget ? { hostId: null } : undefined;
  const settings = voiceSettings(hostTarget)?.tts;
  // A bot with a voice of its own: the computer picks the voice and speed (sent with `botId`), so the shared ones aren't sent over them.
  const own = !options.provider && options.botId ? botVoiceOf(options.botId)?.tts : undefined;
  const mine = own && settings ? effectiveTts(settings, own) : undefined;
  const hasBotVoice = voiceCapability(BOT_VOICE_CAPABILITY, hostTarget);
  const job: Job = {
    id,
    text,
    synthetic: !options.provider && options.botId ? usePhoneVoice.getState().synthetic?.[options.botId] : undefined,
    provider: options.provider ?? (own?.provider ? mine?.provider : settings?.provider),
    // A system voice and speed are this phone's own (above), never the computer's.
    voice: options.voice ?? (options.provider || own?.provider === "device" ? undefined : (mine ?? settings)?.voice),
    speed: options.speed ?? (options.provider || own?.provider === "device" ? undefined : (mine ?? settings)?.speed),
    quiet: options.quiet,
    ...(options.through && { through: options.through }),
    ...(options.botId && hasBotVoice && { botId: unscopeId(options.botId) }),
    ...(options.botId && { bot: options.botId }),
    ...(targetHost && { hostId: targetHost }),
  };
  if (options.queue && current) {
    if (current.job.id !== id && !waiting.some((item) => item.id === id)) waiting.push(job);
    return;
  }
  stopSpeech();
  void run(job);
}

/** Stops everything being read and waiting, at once, and removes the sound files. */
export function stopSpeech() {
  waiting.length = 0;
  const reading = current;
  current = null;
  reading?.stop();
  useSpeakingNow.setState({ id: null });
}

export type LivePreviewOptions = {
  provider: LiveProvider;
  voice?: string;
  botId?: string;
  text?: string;
};

/**
 * Plays a short sample of a live voice (or stops when `id` is already playing).
 * - Gemini, OpenAI, and ElevenLabs play a cached sample clip from the computer.
 * - Codex (ChatGPT sign-in) opens a short receive-only WebRTC preview (no microphone needed).
 */
export function previewLiveVoice(id: string, options: LivePreviewOptions) {
  if (useSpeakingNow.getState().id === id) {
    stopSpeech();
    return;
  }
  stopSpeech();
  const sample = options.text?.trim() || LIVE_PREVIEW_SAMPLE;
  const targetHost = resolveVoiceHost(options.botId ? { botId: options.botId } : undefined);
  const hasBotVoice = voiceCapability(BOT_VOICE_CAPABILITY, targetHost ? { hostId: targetHost } : undefined);
  const reading = new Reading({
    id,
    text: sample,
    ...(options.voice && { voice: options.voice }),
    ...(options.botId && hasBotVoice && { botId: unscopeId(options.botId) }),
    ...(targetHost && { hostId: targetHost }),
  });
  current = reading;
  useSpeakingNow.setState({ id });
  void runLivePreview(reading, options.provider, sample);
}

/**
 * Plays a local speech model's sample (or stops when `id` is already playing). Installed on this
 * phone, the phone reads it, with no network; otherwise the computer sends its verified sample
 * before install and live synthesis after. Changes no setting.
 */
export function previewLocalModel(id: string, model: string, voice?: string) {
  if (phoneModel(model)?.kind === "tts" && phoneInstalled(model)) return previewOnPhone(id, model, voice);
  previewFromComputer(id, model, voice);
}

const PHONE_SAMPLE = "Hi, I'm Phonon. I run right here on your phone, with no internet needed.";

function previewOnPhone(id: string, model: string, voice?: string) {
  if (useSpeakingNow.getState().id === id) {
    stopSpeech();
    return;
  }
  stopSpeech();
  const reading = new Reading({ id, text: PHONE_SAMPLE });
  current = reading;
  useSpeakingNow.setState({ id });
  void (async () => {
    try {
      await playbackSession();
      const clip = newClip(0);
      reading.keep(clip);
      await speakOnPhoneModel(model, PHONE_SAMPLE, voice, clip.uri);
      if (reading.stopped) return;
      await playClip(reading, clip);
      reading.drop(clip);
    } catch (error) {
      if (!reading.stopped) showToast(sentence(error), "error");
    } finally {
      reading.stop();
      if (current === reading) {
        current = null;
        const next = waiting.shift();
        if (next) void run(next);
        else useSpeakingNow.setState({ id: null });
      }
    }
  })();
}

function previewFromComputer(id: string, model: string, voice?: string) {
  if (useSpeakingNow.getState().id === id) {
    stopSpeech();
    return;
  }
  stopSpeech();
  const targetHost = resolveVoiceHost();
  const reading = new Reading({ id, text: "", ...(targetHost && { hostId: targetHost }) });
  current = reading;
  useSpeakingNow.setState({ id });
  void (async () => {
    try {
      await playbackSession();
      if (!audioModule() || !fileSystemModule()) throw new Error(NEEDS_APP_UPDATE);
      if (!reading.job.hostId || !isVoiceHostActive(reading.job.hostId)) throw new Error("That computer is not connected.");
      const result = await callHost<ReturnType<Calls["link.voice.models.preview"]>>(reading.job.hostId, "link.voice.models.preview", model, voice ? { voice } : {});
      if (reading.stopped) return;
      const clip = await writeClip(0, result.audio, result.format);
      if (reading.stopped) return clip.remove();
      reading.keep(clip);
      await playClip(reading, clip);
      reading.drop(clip);
    } catch (error) {
      if (!reading.stopped) showToast(sentence(error), "error");
    } finally {
      reading.stop();
      if (current === reading) {
        current = null;
        const next = waiting.shift();
        if (next) void run(next);
        else useSpeakingNow.setState({ id: null });
      }
    }
  })();
}

async function runLivePreview(reading: Reading, provider: LiveProvider, sample: string) {
  try {
    await playbackSession();
    if (reading.stopped) return;
    if (provider === "codex") {
      await previewCodexWebRtc(reading, sample);
    } else {
      if (!audioModule() || !fileSystemModule()) throw new Error(NEEDS_APP_UPDATE);
      if (!reading.job.hostId || !isVoiceHostActive(reading.job.hostId)) throw new Error("That computer is not connected.");
      const result = await callHost<ReturnType<Calls["link.voice.previewLive"]>>(reading.job.hostId, "link.voice.previewLive", {
        provider,
        ...(reading.job.voice && { voice: reading.job.voice }),
        ...(reading.job.botId && { botId: reading.job.botId }),
        text: sample,
      });
      if (reading.stopped) return;
      if (!result || !("kind" in result) || result.kind !== "audio") throw new Error("Your computer sent back an unexpected voice preview.");
      const clip = await writeClip(0, result.audio, result.format);
      if (reading.stopped) {
        clip.remove();
        return;
      }
      reading.keep(clip);
      await playClip(reading, clip);
      reading.drop(clip);
    }
  } catch (error) {
    if (!reading.stopped) showToast(sentence(error), "error");
  } finally {
    reading.stop();
    if (current === reading) {
      current = null;
      const next = waiting.shift();
      if (next) void run(next);
      else useSpeakingNow.setState({ id: null });
    }
  }
}

async function previewCodexWebRtc(reading: Reading, sample: string) {
  const webrtc = webrtcModule();
  if (!webrtc) throw new Error(NEEDS_APP_UPDATE);
  const { RTCPeerConnection } = webrtc;
  const peer = new RTCPeerConnection({});
  peer.addTransceiver("audio", { direction: "recvonly" });
  const channel = peer.createDataChannel("oai-events");
  let sessionId: string | null = null;
  let done = false;
  let said = false;
  let audioStarted = false;
  let finishTimer: ReturnType<typeof setTimeout> | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let resolvePlay: () => void = () => {};
  let rejectPlay: (error: Error) => void = () => {};

  const cleanup = () => {
    if (done) return;
    done = true;
    if (finishTimer) clearTimeout(finishTimer);
    if (connectTimer) clearTimeout(connectTimer);
    finishTimer = null;
    connectTimer = null;
    reading.playing(null);
    try {
      channel.close();
    } catch {
      // Already closed.
    }
    try {
      peer.close();
    } catch {
      // Already closed.
    }
    const id = sessionId;
    sessionId = null;
    if (id && reading.job.hostId && isVoiceHostActive(reading.job.hostId)) {
      void callHost(reading.job.hostId, "link.voice.previewLive", { id, stop: true }).catch(() => {});
    }
  };

  reading.playing(() => {
    cleanup();
    resolvePlay();
  });

  const triggerSpeak = () => {
    if (done || said || !sessionId || reading.stopped) return;
    if (!reading.job.hostId || !isVoiceHostActive(reading.job.hostId)) {
      cleanup();
      rejectPlay(new Error("That computer is not connected."));
      return;
    }
    said = true;
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    finishTimer = setTimeout(() => {
      cleanup();
      resolvePlay();
    }, 12_000);
    void callHost<ReturnType<Calls["link.voice.previewLive"]>>(reading.job.hostId, "link.voice.previewLive", { id: sessionId, say: sample }).then(
      (res) => {
        if (!done && res && "ok" in res && !res.ok) {
          cleanup();
          rejectPlay(new Error("Codex couldn't play the voice preview."));
        }
      },
      (err) => {
        if (!done) {
          cleanup();
          rejectPlay(err instanceof Error ? err : new Error(sentence(err)));
        }
      },
    );
  };

  channel.addEventListener("open", () => triggerSpeak());
  channel.addEventListener("close", () => {
    if (!done && audioStarted) {
      cleanup();
      resolvePlay();
    }
  });
  channel.addEventListener("message", (event: { data: unknown }) => {
    if (done) return;
    let msg: { type?: string };
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (msg.type === "output_audio_buffer.started" || msg.type === "response.output_audio.delta") {
      audioStarted = true;
    } else if ((msg.type === "output_audio_buffer.stopped" || msg.type === "output_audio_buffer.cleared") && audioStarted) {
      cleanup();
      resolvePlay();
    } else if (msg.type === "response.done" && said && !audioStarted) {
      if (finishTimer) clearTimeout(finishTimer);
      finishTimer = setTimeout(() => {
        cleanup();
        resolvePlay();
      }, 2000);
    }
  });
  peer.addEventListener("connectionstatechange", () => {
    if (done) return;
    const state = peer.connectionState;
    if (state === "connected") triggerSpeak();
    else if (state === "failed") {
      cleanup();
      rejectPlay(new Error("The voice preview couldn't connect."));
    } else if (state === "closed" || state === "disconnected") {
      cleanup();
      resolvePlay();
    }
  });

  try {
    const offer = (await peer.createOffer({})) as { sdp: string; type: string };
    await peer.setLocalDescription(offer as never);
    if (reading.stopped || done) return;
    if (!reading.job.hostId || !isVoiceHostActive(reading.job.hostId)) {
      throw new Error("That computer is not connected.");
    }
    const result = await callHost<ReturnType<Calls["link.voice.previewLive"]>>(reading.job.hostId, "link.voice.previewLive", {
      provider: "codex",
      ...(reading.job.voice && { voice: reading.job.voice }),
      ...(reading.job.botId && { botId: reading.job.botId }),
      text: sample,
      sdp: offer.sdp,
    });
    if (reading.stopped || done) {
      if (result && "id" in result) sessionId = result.id;
      return;
    }
    if (!result || !("kind" in result) || result.kind !== "webrtc") {
      throw new Error("Codex answered in an unexpected way.");
    }
    sessionId = result.id;
    await new Promise<void>((resolve, reject) => {
      resolvePlay = resolve;
      rejectPlay = reject;
      connectTimer = setTimeout(() => {
        cleanup();
        reject(new Error("The voice preview timed out while connecting."));
      }, 15_000);
      peer.setRemoteDescription({ type: "answer", sdp: result.sdp } as never).then(
        () => {
          if (!done && (channel.readyState === "open" || peer.connectionState === "connected")) triggerSpeak();
        },
        (err) => {
          cleanup();
          reject(err instanceof Error ? err : new Error(sentence(err)));
        },
      );
    });
  } finally {
    cleanup();
  }
}

export type PhoneVoice = { id: string; name: string; language: string; quality: "premium" | "enhanced" | "default" };

/** The phone's voices for a language ("en-US" or "en"), best quality first. Novelty voices are left out. */
export async function phoneVoices(language?: string): Promise<PhoneVoice[]> {
  const Speech = speechModule();
  if (!Speech) return [];
  let voices: Awaited<ReturnType<typeof Speech.getAvailableVoicesAsync>> = [];
  try {
    voices = await Speech.getAvailableVoicesAsync();
  } catch {
    return [];
  }
  const wanted = (language ?? "").toLowerCase().replace("_", "-");
  const base = wanted.split("-")[0];
  const matches = (voiceLanguage: string) => {
    const lang = voiceLanguage.toLowerCase().replace("_", "-");
    return !base || lang === wanted || lang.split("-")[0] === base;
  };
  const quality = (identifier: string, given: string): PhoneVoice["quality"] => (/premium/i.test(identifier) ? "premium" : given === "Enhanced" || /enhanced/i.test(identifier) ? "enhanced" : "default");
  const rank = { premium: 0, enhanced: 1, default: 2 };
  return voices
    .filter((voice) => matches(voice.language) && !/speech\.synthesis\.voice|eloquence/i.test(voice.identifier))
    .map((voice) => ({ id: voice.identifier, name: voice.name, language: voice.language, quality: quality(voice.identifier, String(voice.quality)) }))
    .sort((a, b) => rank[a.quality] - rank[b.quality] || (a.language === language ? -1 : 0) - (b.language === language ? -1 : 0) || a.name.localeCompare(b.name));
}

/** The phone's language, such as "en-US". */
export function phoneLanguage(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || "en-US";
  } catch {
    return "en-US";
  }
}
