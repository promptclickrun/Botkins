// The working sound in this window (src/shared/workingSound.ts has the rules): Web Audio plays the
// two short files through its own gain, which fades to silence before a reply starts.
import { DEFAULT_WORKING_LEVEL, WorkingSound, workingLevelFor, type WorkingLevel, type WorkingPlayer } from "./shared/workingSound";
import chimeUrl from "./shared/sounds/working-chime.wav";
import tickUrl from "./shared/sounds/working-tick.wav";

const api = window.botkins;

class WebAudioPlayer implements WorkingPlayer {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private buffers = new Map<string, Promise<AudioBuffer | null>>();

  private context() {
    this.ctx ??= new AudioContext();
    return this.ctx;
  }
  private load(sound: "chime" | "tick") {
    let found = this.buffers.get(sound);
    if (!found) {
      const ctx = this.context();
      found = fetch(sound === "chime" ? chimeUrl : tickUrl)
        .then((answer) => answer.arrayBuffer())
        .then((bytes) => ctx.decodeAudioData(bytes))
        .catch(() => null);
      this.buffers.set(sound, found);
    }
    return found;
  }
  async prepare() {
    const ctx = this.context();
    if (ctx.state === "suspended") await ctx.resume().catch(() => {});
    await Promise.all([this.load("chime"), this.load("tick")]);
  }
  play(sound: "chime" | "tick", volume: number) {
    const ctx = this.context();
    void this.load(sound).then((buffer) => {
      if (!buffer) return;
      if (!this.gain) {
        this.gain = ctx.createGain();
        this.gain.connect(ctx.destination);
      }
      this.gain.gain.cancelScheduledValues(ctx.currentTime);
      this.gain.gain.setValueAtTime(volume, ctx.currentTime);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(this.gain);
      source.start();
    });
  }
  fadeOut(ms: number) {
    const gain = this.gain;
    if (!gain || !this.ctx) return;
    const now = this.ctx.currentTime;
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(gain.gain.value, now);
    gain.gain.linearRampToValueAtTime(0, now + ms / 1000);
    // A fresh gain for the next wait: what was faded stays silent.
    this.gain = null;
    setTimeout(() => gain.disconnect(), ms + 20);
  }
}

export const workingSound = new WorkingSound(new WebAudioPlayer());

/** The level for a bot: its own (`bot.voice.working`) over Settings › Voice, which the computer keeps for every phone too. */
export async function workingLevel(own?: WorkingLevel): Promise<WorkingLevel> {
  if (own) return workingLevelFor(undefined, own);
  try {
    return workingLevelFor((await api.voiceSettings()).working?.level, own);
  } catch {
    return DEFAULT_WORKING_LEVEL;
  }
}
