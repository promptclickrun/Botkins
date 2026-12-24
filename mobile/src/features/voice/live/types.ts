// What every live voice transport shares: its interface, its events, and the small base class that
// keeps the transcript and runs tools. Pure (no React Native), so the tests run the transports
// against a fake socket and a fake sound module. A transport never logs audio or a token.
import { type InputMode, MicGate, SPEECH_LEVEL } from "./input";
import type { LiveStatus } from "../phase";
import { Floor, isUpdate } from "../../../../link-host/voice-call.mjs";
import { traceVoice } from "./trace";

export type { InputMode } from "./input";
/** The phases a live call goes through (`starting`, `listening`, `thinking`, `speaking`), then `ended`. */
export type { LiveStatus } from "../phase";
export type Line = { id: string; who: "you" | "bot"; text: string; final: boolean; reads?: string };

/** What the app gives the voice to say: the turn whose written reply it is, and whether it still has to be said. */
export type Telling = { runId?: string; wanted(): boolean };

/** Runs a tool the voice called and answers with what the voice should hear (a string). */
export type ToolRunner = (name: string, args: Record<string, unknown>) => Promise<string>;

/** `level`: how loud whoever has the sound is, 0 to 1 (the bot while its sound plays, else the microphone). */
type Events = { status: LiveStatus; inputItem: string; line: Line; error: string; level: number; botSound: boolean };
/** The least time between two `level` events: the dock's sound strip needs no more. */
export const LEVEL_EVERY_MS = 100;
/** Sound that plays reports its level all the time. After this long without a report, the last one (0) was lost on its way. */
export const LEVEL_LOST_MS = 2000;
/** A transcript that stopped growing for this long, with no end: the person is done. The microphone still says when they aren't. */
export const LINE_IDLE_MS = 3000;
/** The voice was told an answer and has made no sound of it for this long: it is told once more. */
export const UNSPOKEN_MS = 10_000;

/** The part of a WebSocket a transport uses. React Native's and the tests' fake both fit. */
export type SocketLike = {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
};
export type Connect = (url: string, protocols?: string[], headers?: Record<string, string>) => SocketLike;

/** The part of `DuplexAudio` (modules/botkins-audio) a transport uses. */
export type AudioFrame = { data: string; level: number };
export type DuplexLike = {
  /** True when the hardware endpoint lacks acoustic echo cancellation (Apple Watch built-in speaker). */
  readonly noEchoCancel?: boolean;
  start(options: { inputRate: number; outputRate: number; speaker?: boolean }): Promise<void>;
  play(base64: string): void;
  flush(): void;
  setMuted(muted: boolean): void;
  setSpeaker(on: boolean): void;
  stop(): Promise<void>;
  addListener(name: "frame", listener: (frame: AudioFrame) => void): { remove(): void };
  addListener(name: "output", listener: (event: { level: number }) => void): { remove(): void };
  addListener(name: "interrupted", listener: (event: { began: boolean; failed?: boolean; problem?: string }) => void): { remove(): void };
};

/** The iPhone's custom WebRTC audio device for a WebRTC-only Watch session. */
export type WatchRtcLike = {
  readonly sessionId: string;
  start(): Promise<string>;
  answer(sdp: string): Promise<void>;
  send(event: string): void;
  input(enabled: boolean): void;
  flush(): void;
  end(): Promise<void>;
  onMessage(listener: (message: string) => void): { remove(): void };
  onState(listener: (state: "open" | "connected" | "failed" | "closed") => void): { remove(): void };
  onLevel(listener: (level: { mic: number; output: number }) => void): { remove(): void };
  onInterrupted(listener: (failed: boolean, problem?: string) => void): { remove(): void };
};

export interface LiveTransport {
  /** How the microphone is used: hands-free, or only while the talk button is held. Set before `start`. */
  setInput(mode: InputMode): void;
  readonly input: InputMode;
  /** Connects and starts both ways. Rejects with a plain sentence. */
  start(): Promise<void>;
  mute(muted: boolean): void;
  /** Use the phone speaker (true) or follow the system call route. */
  setSpeaker(on: boolean): void | Promise<void>;
  /** Stops the bot's sound and its response at once; the phone listens. */
  interrupt(): void;
  /** Push to talk: the talk button went down (the bot stops first) and came up (the turn is sent). */
  press(): void;
  release(): void;
  /** The working sound plays `ms` now: closes the microphone for its echo, while barge-in remains allowed. */
  holdMic?(ms: number): void;
  /** Gives the voice something to say once nobody is speaking. False when it wasn't taken. */
  tell(text: string, about: Telling): Promise<boolean>;
  /** Ends at once. Safe to call more than once. */
  end(): void;
  on<K extends keyof Events>(event: K, listener: (value: Events[K]) => void): () => void;
  readonly status: LiveStatus;
  /** What the microphone or the speaker here failed with, when that is the problem. Any other `error` is the provider's or the connection's. */
  readonly soundError?: unknown;
}

export const OPEN = 1;

/** Reads a socket message as text: a string, or UTF-8 bytes (some servers send JSON in binary frames). */
export function textOf(data: unknown): string | null {
  if (typeof data === "string") return data;
  let bytes: Uint8Array | null = null;
  if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
  else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (!bytes) return null;
  return utf8(bytes);
}

/** UTF-8 to a string, without relying on TextDecoder. */
export function utf8(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const a = bytes[i++]!;
    let code = a;
    if (a >= 0xf0) code = ((a & 0x07) << 18) | ((bytes[i++]! & 0x3f) << 12) | ((bytes[i++]! & 0x3f) << 6) | (bytes[i++]! & 0x3f);
    else if (a >= 0xe0) code = ((a & 0x0f) << 12) | ((bytes[i++]! & 0x3f) << 6) | (bytes[i++]! & 0x3f);
    else if (a >= 0xc0) code = ((a & 0x1f) << 6) | (bytes[i++]! & 0x3f);
    out += String.fromCodePoint(code);
  }
  return out;
}

export function parseJson(data: unknown): Record<string, unknown> | null {
  const text = textOf(data);
  if (text === null) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export const obj = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
export const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** Arguments a model sent as a JSON string, or as an object already. */
export function argsOf(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      return obj(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return obj(value);
}

/** The transcript, the status and tool calls, the same for every transport. */
export abstract class LiveBase implements LiveTransport {
  status: LiveStatus = "starting";
  private listeners: { [K in keyof Events]: Set<(value: Events[K]) => void> } = { status: new Set(), inputItem: new Set(), line: new Set(), error: new Set(), level: new Set(), botSound: new Set() };
  private lines = new Map<string, Line>();
  private toolsRunning = 0;
  protected ended = false;
  /** When the microphone is sent (input.ts). A transport with its own clock or quiet replaces it. */
  protected gate = new MicGate("conversation");
  /** The time, for pacing `level`. A transport given a clock of its own sets it. */
  protected clock: () => number = Date.now;
  private heard = { mic: 0, out: 0, told: 0 };
  private botSounding = false;
  /** The loudest the microphone was while it was sent in this push-to-talk turn, and whether this call reports microphone levels at all. */
  private turnPeak = 0;
  private metered = false;
  /** Holds what the app wants said, on a provider that would say it at once. */
  private floor = new Floor();
  private held = false;
  /** The turn whose written reply the voice is about to read: its next line is that reading. */
  private readingRun?: string;
  private levelTimer: ReturnType<typeof setTimeout> | null = null;
  private lineTimer: ReturnType<typeof setTimeout> | null = null;
  /** What the voice was told and has not begun to say. */
  private unspoken: { text: string; runId?: string; again: boolean; timer: ReturnType<typeof setTimeout> } | null = null;

  constructor(protected readonly runTool: ToolRunner) {}

  abstract start(): Promise<void>;
  abstract mute(muted: boolean): void;
  abstract setSpeaker(on: boolean): void | Promise<void>;
  abstract interrupt(): void;
  abstract press(): void;
  abstract release(): void;
  protected abstract close(): void;

  setInput(mode: InputMode) {
    if (mode === this.gate.mode) return;
    this.gate = this.gate.withMode(mode);
    // Preferences may finish loading after the local WebRTC track is attached.
    // Apply push-to-talk to that track before the answer can enable media.
    this.micChanged();
  }

  holdMic(ms: number) {
    if (this.ended) return;
    this.gate.hold(ms);
    this.micChanged();
  }
  /** The gate changed without a sound event: a transport that switches its microphone track does it now. */
  protected micChanged() {}
  get input(): InputMode {
    return this.gate.mode;
  }

  on<K extends keyof Events>(event: K, listener: (value: Events[K]) => void) {
    const set = this.listeners[event] as Set<(value: Events[K]) => void>;
    set.add(listener);
    return () => void set.delete(listener);
  }
  protected emit<K extends keyof Events>(event: K, value: Events[K]) {
    for (const listener of [...(this.listeners[event] as Set<(value: Events[K]) => void>)]) listener(value);
  }

  /** A transport says how loud the microphone or the bot's sound is now; listeners hear of it at a slow, even pace. */
  protected hears(sound: { mic?: number; out?: number }) {
    if (this.ended) return;
    if (sound.mic !== undefined) {
      this.metered = true;
      if (this.gate.open()) this.turnPeak = Math.max(this.turnPeak, sound.mic);
    }
    if (this.gate.holding !== this.held) this.floor.person((this.held = this.gate.holding));
    if (sound.out !== undefined) this.floor.voice(sound.out > 0.02 || this.toolsRunning > 0);
    if (sound.mic !== undefined && sound.mic >= SPEECH_LEVEL && this.gate.open()) this.floor.noise();
    if (sound.out !== undefined && sound.out > 0.02 !== this.botSounding) {
      // Told at once, not paced: the working sound must stop before the voice's first word.
      this.botSounding = sound.out > 0.02;
      this.emit("botSound", this.botSounding);
      traceVoice(this.botSounding ? "sound-on" : "sound-off");
    }
    if (sound.out !== undefined) {
      if (sound.out > 0.02) this.voiceBegan();
      this.expectLevel(sound.out > 0.02);
    }
    Object.assign(this.heard, sound);
    const now = this.clock();
    if (now - this.heard.told < LEVEL_EVERY_MS) return;
    this.heard.told = now;
    this.emit("level", this.heard.out > 0.02 ? this.heard.out : this.heard.mic);
  }

  /**
   * The level that says the sound stopped can be lost (a Watch sends it over Bluetooth). Without this the voice
   * would count as speaking, and an answer that came meanwhile would wait for it.
   */
  private expectLevel(on: boolean) {
    if (this.levelTimer) clearTimeout(this.levelTimer);
    this.levelTimer = null;
    if (!on) return;
    const rest = this.gate.restMs();
    this.levelTimer = setTimeout(() => {
      this.levelTimer = null;
      if (this.ended) return;
      if (this.gate.restMs() > 0) return this.expectLevel(true);
      traceVoice("level-lost");
      this.hears({ out: 0 });
      this.soundLost();
    }, Math.max(LEVEL_LOST_MS, Number.isFinite(rest) ? rest : 0));
  }
  /** The sound stopped without saying so: a transport that keeps its own "speaking" lets go of it. */
  protected soundLost() {}

  /** The voice says something: what it was told is not lost. */
  protected voiceBegan() {
    if (!this.unspoken) return;
    this.dropUnspoken();
    traceVoice("answer-spoken");
  }
  /** The person took the turn, or the voice went on to something else: the answer isn't given again. */
  protected dropUnspoken() {
    if (this.unspoken) clearTimeout(this.unspoken.timer);
    this.unspoken = null;
  }
  /** A provider may choose to stay silent, or lose the words to a turn of its own. The answer is then given once more. */
  private expectVoice(text: string, runId?: string, again = false) {
    this.dropUnspoken();
    const timer = setTimeout(() => {
      this.unspoken = null;
      if (this.ended) return;
      traceVoice(again ? "answer-unspoken" : "answer-again");
      if (!again) void this.floor.say(() => this.give(text, runId, true));
    }, UNSPOKEN_MS);
    this.unspoken = { text, runId, again, timer };
  }
  private give(text: string, runId?: string, again = false): boolean {
    if (this.ended || !this.put(text)) return false;
    this.reads(runId);
    this.expectVoice(text, runId, again);
    return true;
  }

  /** A new push-to-talk turn begins (not a press that goes on with the last turn). */
  protected startTurn() {
    this.turnPeak = 0;
  }

  /** The turn just held had no speech in it. A call that reports no microphone level can't tell, so it never says so. */
  protected get quietTurn(): boolean {
    return this.metered && this.turnPeak < SPEECH_LEVEL;
  }

  protected setStatus(status: LiveStatus) {
    if (this.ended && status !== "ended") return;
    // While a tool runs the bot is thinking, whatever the sound does.
    if (this.toolsRunning > 0 && status !== "thinking" && status !== "ended") return;
    if (status === this.status) return;
    this.status = status;
    this.emit("status", status);
  }

  /** Adds to a line (`append`) or replaces its text. */
  protected line(id: string, who: Line["who"], text: string, options: { append?: boolean; final?: boolean } = {}) {
    if (this.ended || !id) return;
    // The app's own words to the voice, written down by a provider as the person's.
    if (who === "you" && (isUpdate(text) || (!text.trim() && !this.lines.has(id)))) return;
    if (who === "you") {
      this.floor.person(!options.final);
      this.readingRun = undefined;
      // The voice answers the person now, with what it was told already in the conversation.
      this.dropUnspoken();
      this.expectLine(!options.final);
    } else this.voiceBegan();
    const held = this.lines.get(id);
    if (held?.final && (who === "you" || !options.final)) return;
    const words = options.append && held ? held.text + text : text;
    const next: Line = { id, who, text: options.final && !words.trim() && held ? held.text : words, final: !!options.final };
    if (!next.text.trim() && !held) return;
    const reads = who === "bot" ? this.readingRun : undefined;
    if (reads) this.readingRun = undefined;
    this.lines.set(id, next);
    // Only the last lines matter; old ones are forgotten.
    if (this.lines.size > 40) this.lines.delete(this.lines.keys().next().value!);
    this.emit("line", reads ? { ...next, reads } : next);
  }

  /** A provider may write down a last piece of the person's words late, and never say that they end. */
  private expectLine(open: boolean) {
    if (this.lineTimer) clearTimeout(this.lineTimer);
    this.lineTimer = null;
    if (!open) return;
    this.lineTimer = setTimeout(() => {
      this.lineTimer = null;
      if (this.ended) return;
      if (this.gate.mode === "push" && this.gate.holding) return this.expectLine(true);
      traceVoice("line-idle");
      this.floor.person(false);
    }, LINE_IDLE_MS);
  }

  /** Puts the app's words into the conversation in the provider's own way, for the voice to say at once. */
  protected put(_text: string): boolean {
    return false;
  }
  /** The voice is about to read the written reply of turn `runId`. */
  protected reads(runId?: string) {
    this.readingRun = runId;
  }
  tell(text: string, about: Telling): Promise<boolean> {
    if (this.ended) return Promise.resolve(false);
    return this.floor.say(() => {
      return about.wanted() && this.give(text, about.runId);
    });
  }

  protected fail(message: string) {
    if (this.ended) return;
    this.emit("error", message);
    this.end();
  }

  soundError: unknown = null;
  /** The microphone or the speaker here couldn't start, or was taken away for good. */
  protected soundFailed(error: unknown) {
    if (this.ended) return;
    const failed = error instanceof Error ? error : new Error("The microphone could not start.");
    this.soundError = failed;
    this.fail(failed.message);
  }

  /** Runs a tool and answers with a string, never throwing. */
  protected async tool(name: string, args: Record<string, unknown>): Promise<{ output: string; error: boolean }> {
    this.toolsRunning += 1;
    this.dropUnspoken();
    this.floor.voice(true);
    this.setStatusNow("thinking");
    try {
      return { output: await this.runTool(name, args), error: false };
    } catch (error) {
      return { output: error instanceof Error && error.message ? error.message : "That didn't work.", error: true };
    } finally {
      this.toolsRunning -= 1;
      if (this.toolsRunning === 0) {
        this.floor.voice(false);
        this.setStatus("listening");
      }
    }
  }
  private setStatusNow(status: LiveStatus) {
    if (this.ended || status === this.status) return;
    this.status = status;
    this.emit("status", status);
  }

  end() {
    if (this.ended) return;
    for (const line of this.lines.values()) {
      if (!line.final) this.line(line.id, line.who, line.text, { final: true });
    }
    this.ended = true;
    this.floor.end();
    this.dropUnspoken();
    for (const timer of [this.levelTimer, this.lineTimer]) if (timer) clearTimeout(timer);
    this.levelTimer = this.lineTimer = null;
    try {
      this.close();
    } catch {
      // Closing is best effort.
    }
    this.status = "ended";
    this.emit("status", "ended");
  }
}

/**
 * The "speaking" state from the level of what plays: speaking while sound comes out, listening once
 * it has been quiet for a moment.
 */
export class OutputLevel {
  private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(private readonly set: (talking: boolean) => void, private readonly quietMs = 700) {}
  level(value: number) {
    if (value > 0.02) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      this.set(true);
    } else if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.set(false);
      }, this.quietMs);
    }
  }
  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
