// Screen capture on the iPhone (iOS 27, ScreenCaptureKit): the native half is
// ios/BotkinsScreenModule.swift. A build without it, Android, or an iPhone before iOS 27 has
// `NativeScreen === null` or reports `supported: false`. Use it through src/state/screenCapture.ts.
import { type EventSubscription, requireOptionalNativeModule } from "expo-modules-core";

export type ScreenScope = "app" | "display";
export type ScreenStatus = "idle" | "picking" | "starting" | "live" | "paused";
export type ReplayState = "off" | "starting" | "buffering" | "paused" | "failed";
/** Why a session ended. */
export type ScreenEnd =
  | "user" | "cancelled" | "declined" | "failed" | "locked" | "system" | "background-mode" | "closed"
  | "interrupted" | "revoked" | "disconnected" | "mismatch" | (string & {});

export type ScreenCapabilities = {
  platform: string;
  osVersion: string;
  /** The OS has ScreenCaptureKit for iOS (27 and later). */
  supported: boolean;
  /** The system picker can be shown now (screen recording isn't blocked by Screen Time or a profile). */
  picker: boolean;
  inApp: boolean;
  /** Sharing the whole screen while in other apps: also needs the `screen-capture` background mode in this build. */
  fullDisplay: boolean;
  replay: boolean;
  replayMaxSeconds: number;
  /** Always false: the module never captures audio, the microphone or the camera. */
  audio: false;
  camera: false;
  /** Why something is off: "os" (before iOS 27), "build" (a build without it), "unavailable" (blocked on this phone). */
  reason: "os" | "build" | "unavailable" | null;
};

export type NativeScreenState = {
  status: ScreenStatus;
  generation: number;
  scope: ScreenScope | null;
  replay: ReplayState;
  stills: number;
  bytes: number;
  ended?: ScreenEnd | null;
  dropped?: { stale: number; blank: number; transition: number };
  /** Excludes samples captured before the current live interval. Monotonic milliseconds. */
  validAfter?: number;
};

export type FrameSource = "app" | "external" | "transition";
export type FrameChange = "first" | "same" | "minor" | "lower" | "material";
export type StillKind = "latest" | "candidate" | "marked" | "held";

export type NativeFrame = {
  id: string;
  /** The session the frame belongs to. A frame of another generation is never used. */
  generation: number;
  /** Monotonic within a session: a higher number is a later frame. */
  seq: number;
  /** When the frame was on screen, in monotonic milliseconds (not wall time). */
  capturedAt: number;
  /** The last time the screen was seen unchanged since this frame. */
  seenAt: number;
  ageMs: number;
  source: FrameSource;
  change: FrameChange;
  kind: StillKind;
  width: number;
  height: number;
  bytes: number;
  expiresInMs: number | null;
  /** How long the person stayed on this view of another app (candidates and the marked one). */
  dwellMs: number | null;
  /** The picture, base64 JPEG, only when asked for. */
  jpeg?: string;
};

export type FrameEvent = (Omit<NativeFrame, "jpeg"> & { valid: true }) | { generation: number; valid: false; reason: "blank"; at: number };
export type ReturnedEvent = { generation: number; marked: NativeFrame | null; candidates: NativeFrame[] };
export type ReplayEvent = { generation: number; state: "failed"; error: string };
export type ReplayExport = { uri: string; generation: number; seconds: number; bytes: number; expiresAt: number };

export type NativeScreenModule = {
  capabilities(): Promise<ScreenCapabilities>;
  begin(options: { scope: ScreenScope; replay: boolean; framesPerSecond: number; maxEdge: number }): Promise<NativeScreenState>;
  pause(): Promise<NativeScreenState>;
  resume(): Promise<NativeScreenState>;
  stop(options: { reason: string; keepExports: boolean }): Promise<void>;
  state(): Promise<NativeScreenState>;
  latestFrame(options: { maxAgeMs: number; image: boolean }): Promise<NativeFrame | null>;
  holdLatest(options: { maxAgeMs: number; image: boolean }): Promise<NativeFrame | null>;
  still(id: string): Promise<NativeFrame | null>;
  markCandidate(id: string): Promise<NativeFrame | null>;
  release(id: string): Promise<void>;
  setReplay(on: boolean): Promise<NativeScreenState>;
  exportReplay(options: { seconds: number }): Promise<ReplayExport>;
  discardReplay(uri: string): Promise<void>;
  addListener(name: "state", listener: (state: NativeScreenState) => void): EventSubscription;
  addListener(name: "frame", listener: (frame: FrameEvent) => void): EventSubscription;
  addListener(name: "returned", listener: (event: ReturnedEvent) => void): EventSubscription;
  addListener(name: "replay", listener: (event: ReplayEvent) => void): EventSubscription;
};

export const NativeScreen = requireOptionalNativeModule<NativeScreenModule>("BotkinsScreen");
