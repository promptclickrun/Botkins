import { usePhoneVoice } from "./prefs";
// The sound of a talk by turns that goes on without the phone's screen (CarPlay): the microphone and
// the reply share one engine (modules/botkins-audio, `turns`) from the first word to the last.
//
// The phone's own button opens the microphone for each turn and closes it for each reply. In a car that
// fails: behind the map iOS stops an app that neither listens nor plays, and may refuse to open the
// microphone again; and every change between listening and playing switches the car's sound over, which
// cuts words. Here the engine stays open and only one side is used at a time, so the bot never hears
// itself. The dictation and the reading voice are the ones chosen in Settings › Voice.
import { DuplexAudio } from "../../../modules/botkins-audio";
import { encodeWav, pcm16ToMono, STT_RATE } from "../../../link-host/wav.mjs";
import { hasSpeech } from "./clip";
import { type Handlers, MAX_RECORDING, phrases, readRecording, type Session, toBase64 } from "./dictation";
import { audioModule, type Duplex, duplexAudio, fileSystemModule, recognitionModule } from "./native";
import { phoneProblem, phoneProblemOf } from "./phase";
import { sttProviderFor, voiceSettings, type VoiceHostTarget } from "./state";
import { readAloud, type TalkSound } from "./talk";
import type { CallPlayer } from "./tts";
import { liveWorkingSound } from "./workingSound";

/** The reply's last sound leaves the car before the microphone listens. */
const TAIL_MS = 500;
/** How long the last words are waited for once the person stopped speaking. */
const LAST_WORDS_MS = 3_000;
/** How often one turn starts again because the car's microphone changed. */
const MOVES = 5;

type TurnsDuplex = Duplex & Required<Pick<NonNullable<typeof DuplexAudio>, "hear" | "hearStop" | "hearCancel" | "playFile">>;
const turnsDuplex = (): TurnsDuplex | null => {
  const duplex = duplexAudio();
  return duplex?.hear && duplex.playFile ? (duplex as TurnsDuplex) : null;
};

const byPhone = (target: VoiceHostTarget) => sttProviderFor(target) === "device";

/** Whether this build can talk by turns in a call, with the dictation this bot's computer is set to. */
export function canTalkInCall(botId: string): boolean {
  if (!turnsDuplex() || !fileSystemModule()) return false;
  return !byPhone({ botId }) || !!recognitionModule();
}

/** What the phone allows now, for the chosen dictation. Never asks: behind a car's screen nobody sees the question. */
export async function micAccess(target: VoiceHostTarget): Promise<"granted" | "ask" | "refused"> {
  const permission = byPhone(target)
    ? await recognitionModule()?.ExpoSpeechRecognitionModule.getPermissionsAsync()
    : await audioModule()?.getRecordingPermissionsAsync();
  return permission?.granted ? "granted" : permission?.canAskAgain ? "ask" : "refused";
}
/** Asks on the phone's screen. */
export async function askMicAccess(target: VoiceHostTarget): Promise<void> {
  if (byPhone(target)) await recognitionModule()?.ExpoSpeechRecognitionModule.requestPermissionsAsync();
  else await audioModule()?.requestRecordingPermissionsAsync();
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class CallSound implements TalkSound, CallPlayer {
  readonly working = liveWorkingSound;
  private readonly duplex = turnsDuplex();
  private offs: (() => void)[] = [];
  private open = false;
  /** A phone call or Siri has the sound. */
  private taken = false;
  private readonly takers = new Set<() => void>();
  private waiting: ((back: boolean) => void)[] = [];
  private turn = 0;
  /** When the reply's last sound was. */
  private spokeAt = 0;
  /** Turns in a row that heard nothing because recognition failed. */
  private misses = 0;

  /** `lost`: the sound is gone for good, and the talk with it. */
  constructor(private readonly lost: () => void) {}

  /** Opens the engine, with the microphone's sound going nowhere yet. */
  async start() {
    const { duplex } = this;
    if (!duplex) throw new Error(phoneProblem("start-failed"));
    this.open = true;
    const off = duplex.addListener("interrupted", ({ began, failed }) => {
      if (!this.open) return;
      if (failed) return this.lost();
      this.taken = began;
      if (began) for (const taker of [...this.takers]) taker();
      else this.answer(true);
    });
    this.offs.push(() => off.remove());
    duplex.setMuted(true);
    await duplex.start({ inputRate: STT_RATE, outputRate: 24_000, speaker: false, turns: true });
    if (!this.open) await duplex.stop();
  }

  /** Closes the engine and gives the sound back. Safe to call twice, and while it still starts. */
  async close() {
    if (!this.open) return;
    this.open = false;
    for (const off of this.offs.splice(0)) off();
    this.answer(false);
    this.duplex?.hearCancel();
    // The next live call finds the microphone as it left it.
    this.duplex?.setMuted(false);
    await this.duplex?.stop().catch(() => {});
  }

  private answer(back: boolean) {
    for (const resolve of this.waiting.splice(0)) resolve(back);
  }

  // ---- The reply

  async say(text: string, alive: () => boolean, hostId: string, botId?: string) {
    await readAloud(text, alive, hostId, botId, this);
    this.spokeAt = Date.now();
  }
  async play(uri: string, rate: number) {
    return this.open && !this.taken && !!this.duplex && this.duplex.playFile(uri, rate);
  }
  hush() {
    this.duplex?.flush();
  }
  back(): Promise<boolean> {
    if (!this.open || !this.taken) return Promise.resolve(this.open);
    return new Promise((resolve) => this.waiting.push(resolve));
  }
  onTaken(listener: () => void) {
    this.takers.add(listener);
    return () => void this.takers.delete(listener);
  }

  // ---- The person

  async listen(handlers: Handlers, botId?: string, hostId?: string): Promise<Session | null> {
    if (usePhoneVoice.getState().tiny) { handlers.failed?.("TinyASR is unavailable in CarPlay."); return null; }
    const tail = this.spokeAt + TAIL_MS - Date.now();
    if (tail > 0) await wait(tail);
    if (!this.open || handlers.cancelled?.()) return null;
    return byPhone({ hostId }) ? this.hear(handlers, hostId) : this.record(handlers, botId, hostId ?? null);
  }

  /** The phone's own recognizer: on the device where it can, once more through Apple when that gives nothing. */
  private hear(handlers: Handlers, hostId?: string): Session {
    const duplex = this.duplex!;
    const turn = ++this.turn;
    const language = voiceSettings({ hostId })?.stt.language || undefined;
    const words = phrases((text, final) => handlers.onText(text, final));
    let onDevice = true;
    let heard = false;
    let last = "";
    let moves = 0;
    let stopping: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const begin = () => duplex.hear({ turn, onDevice, ...(language && { language }) });
    const finish = () => {
      if (closed) return;
      closed = true;
      clearTimeout(stopping);
      for (const off of offs) off.remove();
      words.finish();
      handlers.ended();
    };
    const offs = [
      duplex.addListener("heard", ({ turn: of, text, final }) => {
        // Once listening stopped, the recognizer can say its last phrase a second time.
        if (of !== turn || !text.trim() || (stopping && text === last)) return;
        heard = true;
        this.misses = 0;
        last = final ? text : "";
        words.take(text, final);
      }),
      duplex.addListener("heardAll", ({ turn: of, problem }) => {
        if (of !== turn || closed) return;
        if (problem && !heard && !stopping) {
          if (problem === "moved" && moves++ < MOVES) return begin();
          if (problem === "not-allowed") handlers.failed?.(phoneProblem("mic-blocked"));
          else if (onDevice) {
            onDevice = false;
            return begin();
          }
          // Noise alone can fail like this. Twice in a row it is said.
          else if (++this.misses >= 2) handlers.failed?.(phoneProblem("transcribe-failed"));
        }
        finish();
      }),
    ];
    begin();
    return {
      stop: () => {
        if (closed || stopping) return;
        stopping = setTimeout(finish, LAST_WORDS_MS);
        duplex.hearStop();
      },
      cancel: () => {
        if (closed) return;
        words.drop();
        duplex.hearCancel();
        finish();
      },
    };
  }

  /** Any other dictation: the turn as a recording, read by the computer or by a model on this phone. */
  private record(handlers: Handlers, botId: string | undefined, hostId: string | null): Session {
    const duplex = this.duplex!;
    const parts: Uint8Array[] = [];
    const started = Date.now();
    let bytes = 0;
    let peak = 0;
    let closed = false;
    let sending = false;
    const off = duplex.addListener("frame", ({ data }) => {
      if (closed || sending) return;
      const piece = Uint8Array.from(globalThis.atob(data), (char) => char.charCodeAt(0));
      parts.push(piece);
      bytes += piece.length;
      const level = loudness(piece);
      peak = Math.max(peak, level);
      handlers.setLevel(level);
      if (bytes > MAX_RECORDING * STT_RATE * 2) void send();
    });
    const shut = () => {
      off.remove();
      duplex.setMuted(true);
    };
    const finish = () => {
      if (closed) return;
      closed = true;
      handlers.ended();
    };
    const send = async () => {
      if (closed || sending) return;
      sending = true;
      shut();
      handlers.quiet();
      let file: { uri: string; exists: boolean; delete(): void } | undefined;
      try {
        if (!hasSpeech(Date.now() - started, peak)) return;
        const joined = new Uint8Array(bytes);
        let at = 0;
        for (const part of parts) {
          joined.set(part, at);
          at += part.length;
        }
        const wav = toBase64(encodeWav(pcm16ToMono(joined)));
        const fs = fileSystemModule()!;
        const made = new fs.File(fs.Paths.cache, "botkins-turn-" + Date.now().toString(36) + ".wav");
        file = made;
        made.create({ overwrite: true });
        await made.write(wav, { encoding: "base64" });
        const text = await readRecording(made.uri, async () => wav, "wav", botId, hostId, () => closed);
        if (!closed && text.trim()) handlers.onText(text.trim(), true);
      } catch (error) {
        if (!closed) handlers.failed?.(phoneProblemOf(error, "transcribe-failed"));
      } finally {
        try {
          if (file?.exists) file.delete();
        } catch {
          // Already gone.
        }
        finish();
      }
    };
    duplex.setMuted(false);
    return {
      stop: () => void send(),
      cancel: () => {
        if (closed) return;
        if (!sending) shut();
        finish();
      },
    };
  }
}

/** How loud 16-bit sound is on the recorder's own scale (dictation.ts): 0 at -60 dB, 1 at the loudest. */
export function loudness(pcm: Uint8Array): number {
  const samples = pcm16ToMono(pcm);
  if (!samples.length) return 0;
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  const level = 20 * Math.log10(Math.sqrt(sum / samples.length) || 1e-6);
  return Math.max(0, Math.min(1, (level + 60) / 60));
}
