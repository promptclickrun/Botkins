// The working sound in voice mode: once the person's turn ends and the bot works, a soft chime, then a
// quiet tick every so often, until the reply starts. A quick reply (inside GRACE_MS) skips it all.
// Platform-neutral: each app gives a WorkingPlayer (Web Audio on the desktop, expo-audio on the
// phone). The phone re-exports this file (mobile/src/features/voice/workingSound.ts).

export type WorkingLevel = "off" | "subtle" | "normal";
export const WORKING_LEVELS: readonly WorkingLevel[] = ["off", "subtle", "normal"];
export const DEFAULT_WORKING_LEVEL: WorkingLevel = "normal";
export const WORKING_LEVEL_NAMES: Record<WorkingLevel, string> = { off: "Off", subtle: "Subtle", normal: "Normal" };
/** The computer keeps the global level and a bot's own; a phone shows the choices only with it. */
export const WORKING_SOUND_CAPABILITY = "voice-working-sound-v1";

/** A reply that starts this soon after the turn ends is just said, with no chime. */
export const GRACE_MS = 1500;
/** The stop fades this long, so it never clicks and is gone before the first word. */
export const FADE_MS = 80;
/** How long each sound lasts (the files in sounds/). A live call keeps its microphone closed for it. */
export const SOUND_MS: Record<"chime" | "tick", number> = { chime: 700, tick: 120 };

export type WorkingProfile = { volume: number; tickEveryMs: number };
/** The files are mastered well under a reply; these scale them further. */
export const WORKING_PROFILES: Record<Exclude<WorkingLevel, "off">, WorkingProfile> = {
  normal: { volume: 0.6, tickEveryMs: 4000 },
  subtle: { volume: 0.3, tickEveryMs: 7000 },
};

export const isWorkingLevel = (value: unknown): value is WorkingLevel => typeof value === "string" && (WORKING_LEVELS as readonly string[]).includes(value);

/** The level that plays: the bot's own choice wins, then the global one, then Normal. */
export function workingLevelFor(global?: WorkingLevel | null, own?: WorkingLevel | null): WorkingLevel {
  if (isWorkingLevel(own)) return own;
  if (isWorkingLevel(global)) return global;
  return DEFAULT_WORKING_LEVEL;
}

export type WorkingPlayer = {
  /** Before the first sound of a wait: claims the voice audio session where the platform has one. */
  prepare?(): Promise<void> | void;
  play(sound: "chime" | "tick", volume: number): void;
  /** Fades what plays to silence over `ms`, then stops it. */
  fadeOut(ms: number): void;
};

export type WorkingClock = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

const realClock: WorkingClock = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };

/**
 * One wait at a time. `start` when the bot begins working; `await stop()` before the reply plays.
 * `stop` resolves at once when nothing was heard yet, else after the fade.
 */
export class WorkingSound {
  private run = 0;
  private timer: unknown = null;
  private sounded = false;
  private stopping: Promise<void> | null = null;
  private readonly player: WorkingPlayer;
  private readonly clock: WorkingClock;
  private readonly listeners = new Set<(ms: number) => void>();

  // Plain fields, not parameter properties: Node's type stripping runs this file in the tests.
  constructor(player: WorkingPlayer, clock: WorkingClock = realClock) {
    this.player = player;
    this.clock = clock;
  }

  /**
   * Called with a sound's length each time one plays. A live call closes its microphone for that
   * long, so the provider's voice detection never takes the chime or a tick for the person talking.
   */
  onSound(listener: (ms: number) => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private sound(sound: "chime" | "tick", volume: number) {
    for (const listener of this.listeners) listener(SOUND_MS[sound]);
    this.player.play(sound, volume);
  }

  /** True from the chime until the fade ends: a reply that starts now should wait FADE_MS. */
  get audible() {
    return this.sounded || !!this.stopping;
  }

  get active() {
    return this.timer !== null || this.sounded;
  }

  /** `level` may be a promise (settings read late); the grace window covers it. Restarting a running wait keeps it going. */
  start(level: WorkingLevel | Promise<WorkingLevel>) {
    if (this.active) return;
    const mine = ++this.run;
    const chosen = Promise.resolve(level).catch(() => DEFAULT_WORKING_LEVEL);
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      void chosen.then((value) => this.begin(mine, value));
    }, GRACE_MS);
  }

  private async begin(mine: number, level: WorkingLevel) {
    if (mine !== this.run || level === "off") return;
    const profile = WORKING_PROFILES[level];
    try {
      await this.player.prepare?.();
    } catch {
      // The current session plays it.
    }
    if (mine !== this.run) return;
    this.sounded = true;
    this.sound("chime", profile.volume);
    const tick = () => {
      if (mine !== this.run) return;
      this.sound("tick", profile.volume);
      this.timer = this.clock.setTimeout(tick, profile.tickEveryMs);
    };
    this.timer = this.clock.setTimeout(tick, profile.tickEveryMs);
  }

  stop(): Promise<void> {
    this.run++;
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    if (!this.sounded) return this.stopping ?? Promise.resolve();
    this.sounded = false;
    this.player.fadeOut(FADE_MS);
    const faded: Promise<void> = new Promise<void>((resolve) => this.clock.setTimeout(resolve, FADE_MS)).then(() => {
      if (this.stopping === faded) this.stopping = null;
    });
    this.stopping = faded;
    return faded;
  }
}
