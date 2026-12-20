// The phone's screen capture sessions (modules/botkins-screen), as plain logic the tests run with a
// stand-in native module. src/state/screenCapture.ts makes the app's one instance and wires it to
// the app's state, the link and the selected computer.
//
// The rules:
// - Only a tap starts a session or exports a replay (`trigger: "tap"`), and only while Botkins is in front.
// - A session is one generation. A handle reads only its own generation's frames; once the session
//   ends or another starts, every call on the old handle answers null (or "stale" for the ones that act).
// - Frames arrive in order: one with a sequence at or below the last one seen is a late callback and is dropped.
// - Pausing, stopping, locking, a lost or revoked link, another computer or another owner flush
//   every frame and still. A blank or protected view clears the frames before it (native side).
// - Replay is off unless asked for. Its exports are files with an expiry, removed when the session
//   ends unless the caller keeps them, and on demand.
import type {
  FrameEvent,
  NativeFrame,
  NativeScreenModule,
  NativeScreenState,
  ReplayExport,
  ReturnedEvent,
  ScreenCapabilities,
  ScreenEnd,
  ScreenScope,
  ScreenStatus,
} from "../../modules/botkins-screen";
import type { LinkState } from "../link/client";

export type { FrameChange, FrameSource, NativeFrame as ScreenFrame, ReplayExport, ScreenCapabilities, ScreenEnd, ScreenScope, StillKind } from "../../modules/botkins-screen";

/** Who a session belongs to: the computer it was started for, and optionally the chat. */
export type ScreenOwner = { host: string; chat?: string };

export type ScreenView = {
  status: ScreenStatus;
  generation: number;
  scope: ScreenScope | null;
  owner: ScreenOwner | null;
  replay: NativeScreenState["replay"];
  /** Why the last session ended, until another starts. */
  ended: ScreenEnd | null;
  /** The newest valid frame's metadata, never its picture. */
  latest: Omit<NativeFrame, "jpeg"> | null;
  /** A blank or protected view is on screen: there is no current frame. */
  blocked: boolean;
};

export type StartOptions = {
  /** The person tapped a control in Botkins. Nothing else may start a session. */
  trigger: "tap";
  scope: ScreenScope;
  owner: ScreenOwner;
  /** Keep the last 15 seconds for a bug report. Off unless asked for. */
  replay?: boolean;
  /** At most 2, at least 0.2. Default 1. */
  framesPerSecond?: number;
  /** The long edge of a frame in pixels, 320 to 1280. Default 960. */
  maxEdge?: number;
};

export type FrameRequest = { maxAgeMs?: number; image?: boolean };

export type ScreenSession = {
  readonly generation: number;
  readonly scope: ScreenScope;
  readonly owner: ScreenOwner;
  /** This handle's session is the one running (live or paused). */
  current(): boolean;
  /** The newest valid frame no older than `maxAgeMs` (default 2 s), or null. */
  frame(request?: FrameRequest): Promise<NativeFrame | null>;
  /** Freezes the newest frame on purpose so a typed message can refer to it; kept 2 minutes. */
  hold(request?: FrameRequest): Promise<NativeFrame | null>;
  /** A held, marked or candidate still by id, with its picture, while it lasts. */
  still(id: string): Promise<NativeFrame | null>;
  /** Picks one of the views offered at the return to Botkins as the marked one. */
  mark(id: string): Promise<NativeFrame | null>;
  release(id: string): Promise<void>;
  /** Whether the content changed materially after `since` (a frame of this session). */
  changedSince(since: Pick<NativeFrame, "generation" | "seq">): boolean | null;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(options?: { keepExports?: boolean }): Promise<void>;
  setReplay(on: boolean): Promise<void>;
  exportReplay(options: { trigger: "tap"; seconds?: number }): Promise<ReplayExport | null>;
  onFrame(listener: (frame: Omit<NativeFrame, "jpeg">) => void): () => void;
  onReturned(listener: (event: ReturnedEvent) => void): () => void;
};

export class ScreenCaptureError extends Error {
  constructor(readonly code: "not-tap" | "background" | "busy" | "unsupported" | "stale" | "failed" | "replay-off", message: string) {
    super(message);
  }
}

export type ScreenCaptureDeps = {
  native: NativeScreenModule | null;
  /** Botkins is in front and active. */
  appActive: () => boolean;
  ownerLink: (host: string) => LinkState | "missing";
};

/** The unified link stays online as long as any computer is reachable. It cannot authorize a session. */
export function captureLink(state: {
  unified: boolean;
  unifiedHosts: readonly { id: string; included: boolean; state: LinkState }[];
  pairing: { serverId: string } | null;
  link: LinkState;
}, host: string): LinkState | "missing" {
  if (!state.unified) return state.pairing?.serverId === host ? state.link : "missing";
  return state.unifiedHosts.find((entry) => entry.id === host && entry.included)?.state ?? "missing";
}

const IDLE: ScreenView = { status: "idle", generation: 0, scope: null, owner: null, replay: "off", ended: null, latest: null, blocked: false };
const NO_NATIVE: ScreenCapabilities = {
  platform: "unknown", osVersion: "", supported: false, picker: false, inApp: false, fullDisplay: false,
  replay: false, replayMaxSeconds: 15, audio: false, camera: false, reason: "build",
};
const CANCELLED = new Set(["ERR_SCREEN_CANCELLED", "ERR_SCREEN_DECLINED"]);

const sameOwner = (a: ScreenOwner | null, b: ScreenOwner | null) => !!a && !!b && a.host === b.host && (a.chat ?? null) === (b.chat ?? null);
const codeOf = (error: unknown) => (error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "");
const strip = <T extends { jpeg?: string }>(frame: T): Omit<T, "jpeg"> => {
  const { jpeg: _jpeg, ...rest } = frame;
  return rest;
};

export function createScreenCapture({ native, appActive, ownerLink }: ScreenCaptureDeps) {
  let view: ScreenView = IDLE;
  let lastSeq = 0;
  let materialSeq = 0;
  let starting: { owner: ScreenOwner; sent: boolean; cancelled: boolean } | null = null;
  let stopping = false;
  let resuming = false;
  // A pause/resume or replay off/on keeps the generation, but invalidates work already across the bridge.
  let pixels = 0;
  let buffer = 0;
  let blockedThrough = -1;
  const exports = new Set<string>();
  const viewListeners = new Set<(view: ScreenView) => void>();
  const frameListeners = new Set<{ generation: number; listener: (frame: Omit<NativeFrame, "jpeg">) => void }>();
  const returnListeners = new Set<{ generation: number; listener: (event: ReturnedEvent) => void }>();
  const dropped = { stale: 0, late: 0 };

  const set = (next: Partial<ScreenView>) => {
    view = { ...view, ...next };
    for (const listener of viewListeners) listener(view);
  };

  const live = (generation: number) => !stopping && generation === view.generation && (view.status === "live" || view.status === "paused");
  const online = () => !!view.owner && ownerLink(view.owner.host) === "online";
  const readable = (generation: number) => live(generation) && view.status === "live" && !view.blocked && online();

  /** A frame of this generation, newer than any seen. Older ones are late callbacks. */
  const accept = (frame: Omit<NativeFrame, "jpeg">) => {
    // Only a running, unpaused session takes frames: one that arrives after a pause or stop was sent before it.
    if (!live(frame.generation) || view.status !== "live" || !online() || frame.source === "transition" || frame.capturedAt <= blockedThrough) {
      dropped.stale++;
      return false;
    }
    if (frame.seq <= lastSeq) {
      if (frame.seq < lastSeq) dropped.late++;
      return false;
    }
    lastSeq = frame.seq;
    if (frame.change === "first" || frame.change === "material") materialSeq = frame.seq;
    set({ latest: frame, blocked: false });
    return true;
  };

  /** A frame read back from the native side: only this generation's, and never one older than the newest seen. */
  const checked = (generation: number, epoch: number, frame: NativeFrame | null) => {
    if (!frame || epoch !== pixels || !readable(generation) || frame.generation !== generation || frame.source === "transition" || frame.capturedAt <= blockedThrough) return null;
    if (frame.kind === "latest") {
      if (frame.seq < lastSeq) return null;
      if (frame.seq > lastSeq && !accept(strip(frame))) return null;
    }
    return frame;
  };

  const forget = () => {
    pixels++;
    buffer++;
    materialSeq = 0;
  };

  const ended = (reason: ScreenEnd | null) => {
    if (starting) starting.cancelled = true;
    session = null;
    frameListeners.clear();
    returnListeners.clear();
    forget();
    set({ status: "idle", scope: null, owner: null, replay: "off", ended: reason, latest: null, blocked: false });
  };

  const discardExports = async () => {
    const uris = [...exports];
    exports.clear();
    await Promise.all(uris.map((uri) => native?.discardReplay(uri).catch(() => undefined)));
  };

  native?.addListener("state", (state) => {
    // The picker opened by `start` names its new generation first: the view follows it from then on.
    if (stopping || starting?.cancelled) return;
    if (starting?.sent && state.generation > view.generation && (state.status === "picking" || state.status === "starting")) {
      set({ status: state.status, generation: state.generation, scope: state.scope });
      return;
    }
    if (state.generation !== view.generation || view.status === "idle") return;
    if (state.status === "idle") {
      ended(state.ended ?? "system");
      void discardExports();
      return;
    }
    // Only the matching begin/resume promise can grant access. A delayed state event cannot.
    if (state.status === "paused" && view.status === "live") {
      forget();
      set({ status: "paused", replay: state.replay, latest: null, blocked: false });
    } else if (state.status === view.status && state.replay !== view.replay) {
      if (view.replay === "buffering") buffer++;
      set({ replay: state.replay });
    }
  });

  native?.addListener("frame", (event: FrameEvent) => {
    if (!event.valid) {
      if (live(event.generation) && view.status === "live") {
        pixels++;
        blockedThrough = Math.max(blockedThrough, event.at);
        set({ latest: null, blocked: true });
      }
      return;
    }
    const { valid: _valid, ...frame } = event;
    if (!accept(frame)) return;
    for (const each of frameListeners) if (each.generation === frame.generation) each.listener(frame);
  });

  native?.addListener("returned", (event) => {
    if (!readable(event.generation) || event.candidates.some((f) => f.capturedAt <= blockedThrough) ||
        (event.marked && event.marked.capturedAt <= blockedThrough)) return;
    for (const each of returnListeners) if (each.generation === event.generation) each.listener(event);
  });

  async function stopNative(reason: ScreenEnd, keepExports: boolean) {
    if (stopping) return;
    stopping = true;
    const sent = starting?.sent ?? true;
    // Invalidate first. A pending read/export must not escape while an older file is being unlinked.
    ended(reason);
    if (keepExports) exports.clear();
    try {
      await Promise.all([sent ? native?.stop({ reason, keepExports }) : undefined, discardExports()]);
    } finally {
      stopping = false;
    }
  }

  async function pauseNative() {
    if (starting || resuming) return stopNative("disconnected", false);
    if (view.status !== "live" || !native || stopping) return;
    const generation = view.generation;
    forget();
    set({ status: "paused", latest: null, blocked: false, replay: view.replay === "off" ? "off" : "paused" });
    try {
      const state = await native.pause();
      if (live(generation) && state.status !== "paused") await stopNative("interrupted", false);
    } catch {
      if (live(generation)) await stopNative("interrupted", false);
    }
  }

  function handle(generation: number, scope: ScreenScope, owner: ScreenOwner): ScreenSession {
    const acting = () => {
      if (!live(generation)) throw new ScreenCaptureError("stale", "This screen sharing session has ended.");
      return native!;
    };
    return {
      generation,
      scope,
      owner,
      current: () => live(generation),
      async frame({ maxAgeMs = 2000, image = true } = {}) {
        if (!readable(generation)) return null;
        return checked(generation, pixels, await native!.latestFrame({ maxAgeMs, image }));
      },
      async hold({ maxAgeMs = 2000, image = true } = {}) {
        if (!readable(generation)) return null;
        return checked(generation, pixels, await native!.holdLatest({ maxAgeMs, image }));
      },
      async still(id) {
        if (!readable(generation)) return null;
        const epoch = pixels;
        const result = await native!.still(id);
        return result?.kind === "latest" ? null : checked(generation, epoch, result);
      },
      async mark(id) {
        if (!readable(generation)) return null;
        return checked(generation, pixels, await native!.markCandidate(id));
      },
      async release(id) {
        if (live(generation)) await native!.release(id);
      },
      changedSince(since) {
        if (!live(generation) || since.generation !== generation) return null;
        return materialSeq > since.seq;
      },
      async pause() {
        acting();
        await pauseNative();
      },
      async resume() {
        if (!appActive()) throw new ScreenCaptureError("background", "Open Botkins to resume screen sharing.");
        const nat = acting();
        if (!online()) throw new ScreenCaptureError("stale", "Reconnect to this computer before resuming.");
        if (view.status !== "paused" || resuming) return;
        resuming = true;
        try {
          const state = await nat.resume();
          if (!live(generation)) return;
          if (!online() || !appActive() || state.generation !== generation || state.status !== "live") return stopNative("interrupted", false);
          blockedThrough = Math.max(blockedThrough, state.validAfter ?? 0);
          set({ status: "live", replay: state.replay });
        } finally {
          resuming = false;
        }
      },
      async stop({ keepExports = false } = {}) {
        if (live(generation)) await stopNative("user", keepExports);
      },
      async setReplay(on) {
        const nat = acting();
        if (on && (!appActive() || !online())) throw new ScreenCaptureError("background", "Open Botkins and reconnect before recording.");
        const epoch = ++buffer;
        if (!on) set({ replay: "off" });
        const state = await nat.setReplay(on);
        if (live(generation) && epoch === buffer) set({ replay: state.replay });
      },
      async exportReplay({ trigger, seconds = 15 }) {
        if (trigger !== "tap") throw new ScreenCaptureError("not-tap", "Only a tap can save a replay.");
        if (!appActive()) throw new ScreenCaptureError("background", "Open Botkins to save a replay.");
        const nat = acting();
        if (!online() || view.status !== "live" || view.replay !== "buffering") throw new ScreenCaptureError("replay-off", "Replay isn't recording.");
        const epoch = buffer;
        const made = await nat.exportReplay({ seconds });
        if (!live(generation) || epoch !== buffer || !online() || view.status !== "live" || view.replay !== "buffering" || made.generation !== generation) {
          await nat.discardReplay(made.uri).catch(() => undefined);
          return null;
        }
        exports.add(made.uri);
        return made;
      },
      onFrame(listener) {
        const entry = { generation, listener };
        frameListeners.add(entry);
        return () => void frameListeners.delete(entry);
      },
      onReturned(listener) {
        const entry = { generation, listener };
        returnListeners.add(entry);
        return () => void returnListeners.delete(entry);
      },
    };
  }

  let session: ScreenSession | null = null;

  return {
    async capabilities(): Promise<ScreenCapabilities> {
      if (!native) return NO_NATIVE;
      try {
        return await native.capabilities();
      } catch {
        return NO_NATIVE;
      }
    },

    view: () => view,
    subscribe(listener: (view: ScreenView) => void) {
      viewListeners.add(listener);
      return () => void viewListeners.delete(listener);
    },
    /** The running session's handle, for the owner it was started for. Another owner gets null. */
    session(owner?: ScreenOwner): ScreenSession | null {
      if (!session || !session.current()) return null;
      return !owner || sameOwner(owner, session.owner) ? session : null;
    },
    dropped: () => ({ ...dropped }),

    /**
     * Opens the system picker. Resolves with the session once frames flow, or null when the person
     * cancels or declines (no frame is made). Throws for a call that isn't a tap in Botkins.
     */
    async start(options: StartOptions): Promise<ScreenSession | null> {
      if (options.trigger !== "tap") throw new ScreenCaptureError("not-tap", "Only a tap can start screen sharing.");
      if (!appActive()) throw new ScreenCaptureError("background", "Open Botkins to share your screen.");
      if (!native) throw new ScreenCaptureError("unsupported", "This build can't share the screen.");
      if (starting || stopping || resuming || view.status !== "idle") throw new ScreenCaptureError("busy", "Screen sharing is already on.");
      const owner = Object.freeze({ ...options.owner });
      if (ownerLink(owner.host) !== "online") throw new ScreenCaptureError("stale", "Connect to this computer before sharing.");
      const attempt = { owner, sent: false, cancelled: false };
      starting = attempt;
      const request = { scope: options.scope, replay: !!options.replay, framesPerSecond: options.framesPerSecond ?? 1, maxEdge: options.maxEdge ?? 960 };
      try {
        const can = await this.capabilities();
        if (attempt.cancelled || !appActive() || ownerLink(owner.host) !== "online") return null;
        if (!(request.scope === "app" ? can.inApp : can.fullDisplay)) throw new ScreenCaptureError("unsupported", "This iPhone can't share the screen this way.");
        forget();
        lastSeq = 0;
        blockedThrough = -1;
        attempt.sent = true;
        const state = await native.begin(request);
        if (attempt.cancelled) return null;
        if (ownerLink(owner.host) !== "online" || state.status !== "live" || !state.scope || (request.scope === "app" && state.scope !== "app")) {
          await stopNative("mismatch", false);
          return null;
        }
        blockedThrough = state.validAfter ?? -1;
        session = handle(state.generation, state.scope, owner);
        set({ status: "live", generation: state.generation, scope: state.scope, owner, replay: state.replay, ended: null, latest: null, blocked: false });
        return session;
      } catch (error) {
        if (error instanceof ScreenCaptureError) throw error;
        if (attempt.cancelled && view.ended !== "cancelled" && view.ended !== "failed") return null;
        if (CANCELLED.has(codeOf(error))) {
          ended(codeOf(error) === "ERR_SCREEN_DECLINED" ? "declined" : "cancelled");
          return null;
        }
        ended("failed");
        throw new ScreenCaptureError("failed", "Screen sharing couldn't start.");
      } finally {
        starting = null;
      }
    },

    /**
     * Ends the running session for a reason outside it: the link went away or was revoked, another
     * computer was chosen, the owner no longer matches, or something interrupted it.
     */
    async invalidate(reason: ScreenEnd) {
      if (view.status === "idle" && !starting) return;
      await stopNative(reason, false);
    },

    /** Pauses for a passing reason (the link dropped); frames are flushed, and only a tap resumes. */
    suspend: pauseNative,

    /** App switches don't end display sharing. They do invalidate reads of the preceding view. */
    async phaseChanged() {
      if (starting && !starting.sent && !appActive()) return this.invalidate("interrupted");
      if (view.status === "live") {
        pixels++;
        if (view.latest) set({ latest: null });
      }
      await this.checkOwnerLink();
    },

    async checkOwnerLink() {
      const owner = starting?.owner ?? view.owner;
      if (!owner || stopping || starting?.cancelled) return;
      const link = ownerLink(owner.host);
      if (link === "revoked" || link === "missing") await this.invalidate(link === "revoked" ? link : "mismatch");
      else if (link !== "online") await pauseNative();
    },

    /** Stops the session if it belongs to another owner. */
    async ensureOwner(owner: ScreenOwner) {
      if ((starting || view.status !== "idle") && !sameOwner(owner, starting?.owner ?? view.owner)) await this.invalidate("mismatch");
    },

    discardReplay(uri: string) {
      exports.delete(uri);
      return native?.discardReplay(uri) ?? Promise.resolve();
    },
  };
}

export type ScreenCapture = ReturnType<typeof createScreenCapture>;
