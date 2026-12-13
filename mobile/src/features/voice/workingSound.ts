// The working sound in voice mode. The rules are shared with the desktop app; edit
// desktop/src/shared/workingSound.ts. This file adds the phone's player: expo-audio, in the voice
// audio session (the one a reply plays in), so the reply never ducks it or is cut by a change of session.
import type { BotVoice, VoiceSettings } from "@/link/types";
import { DEFAULT_WORKING_LEVEL, WORKING_SOUND_CAPABILITY, WorkingSound, workingLevelFor, type WorkingLevel, type WorkingPlayer } from "../../../../desktop/src/shared/workingSound";
import { audioModule } from "./native";
import { voiceBotsFor, voiceCapability, voiceSettings, type VoiceHostTarget } from "./state";

export * from "../../../../desktop/src/shared/workingSound";

type Player = ReturnType<NonNullable<ReturnType<typeof audioModule>>["createAudioPlayer"]>;

/** The voice session a reply plays in (tts.ts `playbackSession`): set before the first sound of a talk turn. */
async function replySession() {
  await audioModule()?.setAudioModeAsync({ playsInSilentMode: true, allowsRecording: false, interruptionMode: "duckOthers", shouldPlayInBackground: true });
}

class PhonePlayer implements WorkingPlayer {
  private players = new Map<"chime" | "tick", Player>();
  private fading: ReturnType<typeof setInterval> | null = null;
  /** `session` is null in live voice: the call already holds the session, and it is not changed under it. */
  constructor(private readonly session: (() => Promise<void>) | null) {}

  private player(sound: "chime" | "tick"): Player | null {
    const audio = audioModule();
    if (!audio) return null;
    let found = this.players.get(sound);
    if (!found) {
      // The same files the desktop plays (desktop/src/shared/sounds, watched by metro.config.js).
      const source = sound === "chime" ? require("../../../../desktop/src/shared/sounds/working-chime.wav") : require("../../../../desktop/src/shared/sounds/working-tick.wav");
      // In live voice, never let expo-audio deactivate the shared AVAudioSession when a short
      // chime or tick finishes: deactivating kills the call's voice-processing AEC on iOS.
      found = audio.createAudioPlayer(source, this.session === null ? { keepAudioSessionActive: true } : undefined);
      this.players.set(sound, found);
    }
    return found;
  }
  async prepare() {
    await this.session?.().catch(() => {});
  }
  play(sound: "chime" | "tick", volume: number) {
    if (this.fading) clearInterval(this.fading);
    this.fading = null;
    const player = this.player(sound);
    if (!player) return;
    try {
      player.volume = volume;
      void player.seekTo(0);
      player.play();
    } catch {
      // A sound that can't play is left out.
    }
  }
  fadeOut(ms: number) {
    const playing = [...this.players.values()];
    const steps = 4;
    let step = 0;
    const from = playing.map((player) => player.volume);
    if (this.fading) clearInterval(this.fading);
    this.fading = setInterval(() => {
      step++;
      playing.forEach((player, i) => {
        try {
          player.volume = Math.max(0, from[i] * (1 - step / steps));
          if (step >= steps) player.pause();
        } catch {
          // Already released.
        }
      });
      if (step >= steps && this.fading) {
        clearInterval(this.fading);
        this.fading = null;
      }
    }, ms / steps);
  }
}

/** For talking by turns: it claims the reply's session before its first sound. */
export const talkWorkingSound = new WorkingSound(new PhonePlayer(replySession));
/** For live voice: it plays in the call's own session. */
export const liveWorkingSound = new WorkingSound(new PhonePlayer(null));

export const workingSoundSupported = (target?: VoiceHostTarget) => voiceCapability(WORKING_SOUND_CAPABILITY, target);

/** The level for a bot: its own over Settings › Voice, both kept on its computer. Normal when the computer has neither. */
export function phoneWorkingLevel(
  botId: string | undefined,
  voice?: VoiceSettings,
  bots?: { id: string; voice?: BotVoice }[],
  hostId?: string | null,
): WorkingLevel {
  const target: VoiceHostTarget | undefined = hostId !== undefined || botId ? { ...(hostId !== undefined && { hostId }), ...(botId && { botId }) } : undefined;
  if (!workingSoundSupported(target)) return DEFAULT_WORKING_LEVEL;
  const resolvedVoice = voice !== undefined ? voice : voiceSettings(target);
  const resolvedBots = bots !== undefined ? bots : voiceBotsFor(target);
  const own = botId ? resolvedBots?.find((bot) => bot.id === botId)?.voice?.working : undefined;
  return workingLevelFor(resolvedVoice?.working?.level, own);
}
