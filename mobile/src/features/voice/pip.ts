// Coordinator for the native floating Picture-in-Picture (PiP) voice avatar window.
// Pure TypeScript (no React Native or image asset imports) so it can be unit-tested directly.
import { type FourColors, parseHex, TEMPLATES } from "@/data/lookTemplates";
import { type ResourceHandle, trackResource } from "@/state/ledger";
import type { BotkinLook } from "@/link/types";
import type { VoicePiPAction, VoicePiPStartOptions, VoicePiPUpdateOptions } from "../../../modules/botkins-audio";
import type { LiveStatus } from "./live/types";
import { liveWireStatus } from "./phase";

/** Warm Botkins default [shell, accent, faceplate, eyes] when no look or palette matches. */
export const DEFAULT_PIP_COLORS: FourColors = ["#c75e35", "#788449", "#ffe5b7", "#502e1e"];

/** Kit palette colors mirrored from botkins.generated.ts (without .webp asset requires). */
const KIT_PALETTE_COLORS: Record<string, FourColors> = {
  terracotta: ["#c75e35", "#788449", "#ffe5b7", "#502e1e"],
  honey: ["#dfa12e", "#a65c39", "#ffebc5", "#553819"],
  fern: ["#748848", "#dfae52", "#f4e8c4", "#373722"],
  tidepool: ["#518477", "#dfad58", "#f6e7c7", "#303b30"],
  bluebell: ["#738da4", "#bf8061", "#f8e5cf", "#32303c"],
  fig: ["#946079", "#b99655", "#f7e1cf", "#482d39"],
};

const TEMPLATE_COLORS = new Map<string, FourColors>(
  TEMPLATES.map((template) => [template.id.toLowerCase(), template.colors]),
);

function normalizeFourColors(values: readonly string[] | null | undefined): FourColors | null {
  if (!Array.isArray(values) || values.length < 4) return null;
  const parsed: string[] = [];
  for (let i = 0; i < 4; i++) {
    const hex = typeof values[i] === "string" ? parseHex(values[i]!) : null;
    if (!hex) return null;
    parsed.push(hex);
  }
  return parsed as FourColors;
}

/**
 * Resolves a bot's look into the 4 hex colors [shell, accent, faceplate, eyes] drawn inside
 * the floating PiP avatar card. Prefers custom look.colors, then named kit/template palettes,
 * then character-specific own colors (for "original"), and finally warm Botkins defaults.
 */
export function resolveBotPiPColors(
  look?: Pick<BotkinLook, "palette" | "colors"> | null,
  headOwnColors?: readonly string[] | null,
): FourColors {
  const custom = normalizeFourColors(look?.colors);
  if (custom) return custom;

  const paletteId = look?.palette?.trim().toLowerCase();
  if (paletteId && paletteId !== "original" && paletteId !== "custom") {
    const kit = KIT_PALETTE_COLORS[paletteId];
    if (kit) return [...kit];
    const template = TEMPLATE_COLORS.get(paletteId);
    if (template) return [...template];
  }

  const own = normalizeFourColors(headOwnColors);
  if (own) return own;

  return [...DEFAULT_PIP_COLORS];
}

export type VoicePiPLike = {
  isSupported(): boolean;
  start(options: VoicePiPStartOptions): Promise<void> | void;
  update(options: VoicePiPUpdateOptions): void;
  stop(): Promise<void> | void;
  addListener(name: "action", listener: (event: VoicePiPAction) => void): { remove(): void };
};

export type VoicePiPBridgeOptions = {
  native: VoicePiPLike | null | undefined;
  name: string;
  dark: boolean;
  colors: FourColors;
  eyeStyle?: string;
  onToggleMute(): void;
  onClose(): void;
  onRestore?(): void;
  /** Minimum interval in ms between audio-level-only updates (status/mute changes send immediately). */
  levelThrottleMs?: number;
  now?: () => number;
};

export type VoicePiPBridge = {
  start(initial: { status: LiveStatus; muted: boolean }): void;
  update(next: { status: LiveStatus; muted: boolean; level: number }): void;
  stop(): void;
  readonly active: boolean;
};

/**
 * Bridges a live voice session to the native Picture-in-Picture controller:
 * - starts/stops PiP cleanly with the call lifecycle
 * - throttles audio-level updates while sending status and mute changes immediately
 * - routes PiP controls back into the call (mute toggle, restore keeps call alive, close ends call)
 * - sends the native window the older words (`connecting`, `talking`) it compares, so it needs no new build
 */
export function createVoicePiPBridge(options: VoicePiPBridgeOptions): VoicePiPBridge {
  const { native, name, dark, colors, eyeStyle, onToggleMute, onClose, onRestore } = options;
  const throttleMs = options.levelThrottleMs ?? 80;
  const now = options.now ?? Date.now;

  let active = false;
  let subscription: { remove(): void } | null = null;
  let lastStatus: LiveStatus | null = null;
  let lastMuted: boolean | null = null;
  let lastLevel = 0;
  let latestLevel = 0;
  let rendering: ResourceHandle | null = null;
  let lastSentAt = 0;

  const supported = () => {
    if (!native) return false;
    try {
      return native.isSupported();
    } catch {
      return false;
    }
  };

  function hide() {
    rendering?.release();
    rendering = null;
  }

  function stop() {
    if (!active) return;
    active = false;
    hide();
    latestLevel = 0;
    lastStatus = null;
    lastMuted = null;
    lastLevel = 0;
    try {
      subscription?.remove();
    } catch {
      // Listener already removed.
    }
    subscription = null;
    try {
      void Promise.resolve(native?.stop()).catch(() => {});
    } catch {
      // Best effort cleanup.
    }
  }

  function send(status: LiveStatus, muted: boolean, level: number) {
    lastStatus = status;
    lastMuted = muted;
    lastLevel = level;
    lastSentAt = now();
    try {
      native?.update({ status: liveWireStatus(status), muted, level });
    } catch {
      // Ignore transient native update error.
    }
  }

  return {
    get active() {
      return active;
    },
    start(initial) {
      if (active || !native || !supported()) return;
      active = true;
      lastStatus = initial.status;
      lastMuted = initial.muted;
      lastLevel = 0;
      lastSentAt = now();
      try {
        subscription = native.addListener("action", (event) => {
          if (!active) return;
          if (event.type === "started") {
            rendering ??= trackResource("animation", "VoicePiP", "visible");
            // A quiet mic may send no more level events after entry.
            if (lastStatus && lastMuted !== null && latestLevel !== lastLevel) {
              send(lastStatus, lastMuted, latestLevel);
            }
          } else if (event.type === "toggleMute") onToggleMute();
          else {
            hide();
            if (event.type === "closed") onClose();
            else if (event.type === "restored") onRestore?.();
          }
        });
      } catch {
        subscription = null;
      }
      try {
        void Promise.resolve(
          native.start({
            name: name.trim() || "Botkin",
            status: liveWireStatus(initial.status),
            muted: initial.muted,
            dark,
            colors,
            ...(eyeStyle ? { eyeStyle } : {}),
          }),
        ).catch(() => {});
      } catch {
        // Native module unavailable.
      }
    },
    update(next) {
      if (!active || !native) return;
      if (next.status === "ended") {
        stop();
        return;
      }
      const clamped = Number.isFinite(next.level) ? Math.max(0, Math.min(1, next.level)) : 0;
      const stateChanged = next.status !== lastStatus || next.muted !== lastMuted;
      latestLevel = clamped;
      if (!stateChanged) {
        if (!rendering || now() - lastSentAt < throttleMs) return;
        const delta = Math.abs(clamped - lastLevel);
        if (delta < 0.02 && !(clamped === 0 && lastLevel > 0)) return;
      }
      send(next.status, next.muted, clamped);
    },
    stop,
  };
}
