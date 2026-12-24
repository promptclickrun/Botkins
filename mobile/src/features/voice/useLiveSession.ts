// React adapter for the shared live-voice controller. The Watch companion uses the same controller
// with a WatchConnectivity audio endpoint instead of this phone's native duplex endpoint.
import { useEffect, useRef, useState } from "react";
import { Animated, Platform } from "react-native";
import { colorsOf, lookOf } from "@/data/botLook";
import { type AvatarState, useCapability } from "@/state/hooks";
import { trackResource } from "@/state/ledger";
import { showToast, useApp } from "@/state/store";
import { useAppActive } from "@/state/useAppActive";
import { haptic, useTheme } from "@/ui";
import { useMotion } from "@/ui/useMotion";
import { endCallIfCurrent } from "./liveCall";
import { LiveSessionController, type LiveSessionState, phoneLiveKit } from "./live/session";
import type { LiveStatus } from "./live/types";
import { livePhase, type VoiceCaption } from "./phase";
import { liveWorkingSound, phoneWorkingLevel } from "./workingSound";
import { effectiveLive } from "./botVoice";
import { resolveVoiceTarget, type VoiceHostTarget } from "./host";
import { createVoicePiPBridge, resolveBotPiPColors } from "./pip";
import { callRoutes, voicePiP } from "../../../modules/botkins-audio";
import { audioModule, keepAwakeModule } from "./native";
import { useVoiceCapability, useVoiceSettings, useVoiceSupported } from "./state";

const UPDATE_APP = "Update the app to use this live voice.";
const useHostCap: (capability: string, target?: VoiceHostTarget) => boolean =
  typeof useVoiceCapability === "function" ? useVoiceCapability : (capability: string) => useCapability(capability);

// Avatar clip names, not voice phases: the "talking" clip plays while the bot speaks.
const AVATAR: Record<LiveStatus, AvatarState> = {
  starting: "pending",
  listening: "listening",
  thinking: "thinking",
  speaking: "talking",
  ended: "idle",
};

const INITIAL: LiveSessionState = {
  status: "starting",
  problem: null,
  started: false,
  muted: false,
  speaker: false,
  input: "conversation",
  holding: false,
  level: 0,
  metered: false,
  botSound: false,
  savesTurns: false,
  savesHistory: false,
  working: false,
  captions: [] as VoiceCaption[],
};

const display = (state: LiveSessionState) => ({
  status: state.status,
  problem: state.problem,
  started: state.started,
  muted: state.muted,
  speaker: state.speaker,
  input: state.input,
  holding: state.holding,
  savesTurns: state.savesTurns,
  savesHistory: state.savesHistory,
  captions: state.captions,
});

// Mirror the three strips in VoiceDock (compact, hold-to-talk and hands-free).
function stripActive(state: LiveSessionState, typing: boolean) {
  if (state.status === "starting" || state.status === "ended") return false;
  if (typing) return state.status === "speaking" || !state.muted;
  if (state.input === "push") return state.holding;
  return state.status === "speaking" || (state.status === "listening" && !state.muted);
}

function sameDisplay(a: ReturnType<typeof display>, b: ReturnType<typeof display>) {
  // The controller replaces the captions array only on a transcript change.
  return a.status === b.status && a.problem === b.problem && a.started === b.started &&
    a.muted === b.muted && a.speaker === b.speaker && a.input === b.input &&
    a.holding === b.holding && a.savesTurns === b.savesTurns && a.savesHistory === b.savesHistory &&
    a.captions === b.captions;
}

type DisplayListener = (state: LiveSessionState) => void;
type PhoneSession = {
  key: string;
  controller: LiveSessionController;
  views: Set<DisplayListener>;
  latest: LiveSessionState;
  dispose(): void;
};

// A phone has one native duplex endpoint. Even while two routes are mounted, only one
// controller may consume its mic and write to its speaker. Share the in-flight start too.
let phone: PhoneSession | undefined;
function sharePhoneSession(key: string, listen: DisplayListener, create: () => PhoneSession) {
  if (phone && phone.key !== key) {
    phone.dispose();
    phone = undefined;
  }
  const starting = !phone;
  const session = (phone ??= create());
  session.views.add(listen);
  listen(session.latest);
  return {
    controller: session.controller,
    starting,
    release() {
      session.views.delete(listen);
      // React tears down the old dock before mounting its replacement in the same commit.
      if (!session.views.size) queueMicrotask(() => {
        if (phone === session && !session.views.size) {
          phone = undefined;
          session.dispose();
        }
      });
    },
  };
}

// Expo holds a tag, not a reference count. Leaving one view must not let the screen sleep
// underneath the other. Backgrounding still releases the tag even with two views mounted.
let awake: { users: number; stop(): void } | undefined;
function holdScreen(host: string | null) {
  if (!awake) {
    const handle = trackResource("keep-awake", "useLiveSession", "live-voice", host ?? undefined);
    const module = keepAwakeModule();
    void module?.activateKeepAwakeAsync("live-voice").catch(() => {});
    awake = {
      users: 0,
      stop() {
        handle.release();
        void module?.deactivateKeepAwake("live-voice").catch(() => {});
      },
    };
  }
  const held = awake;
  held.users++;
  return () => {
    if (--held.users === 0) {
      awake = undefined;
      held.stop();
    }
  };
}

/** A dock owns only its display. Watch calls use a separate WatchConnectivity endpoint. */
export function useLiveSession({ callId, chatId, botId, computer, typing, visible = true }: { callId: number; chatId: string; botId: string; computer?: string; typing: boolean; visible?: boolean }) {
  const unified = useApp((state) => state.unified);
  const primaryId = useApp((state) => state.pairing?.serverId ?? null);
  const host = resolveVoiceTarget(
    { chatId, botId, ...(computer !== undefined ? { hostId: computer } : {}) },
    primaryId,
    { unified },
  );
  const target: VoiceHostTarget = { hostId: host };
  const supported = useVoiceSupported(target);
  const voice = useVoiceSettings(target);
  const bot = useApp((state) => state.parts.bots?.find((item) => item.id === botId));
  const ownOn = useHostCap("bot-voice-v1", target);
  const own = ownOn ? bot?.voice?.live : undefined;
  const provider = voice ? effectiveLive(voice.live, own).provider : null;
  const savesTurns = useHostCap("voice-turns-v1", target);
  const savesHistory = useHostCap("voice-history-v1", target);
  const request = useApp((state) => state.parts.live?.requests.find((item) => item.chatId === chatId));
  const { dark } = useTheme();
  const [state, setState] = useState(() => display({ ...INITIAL, savesTurns, savesHistory }));
  const [levels, setLevels] = useState(false);
  const [level] = useState(() => new Animated.Value(0));
  const controller = useRef<LiveSessionController | null>(null);
  const pipMeta = useRef({ name: bot?.name ?? "Botkin", look: bot?.look, dark });
  pipMeta.current = { name: bot?.name ?? "Botkin", look: bot?.look, dark };
  // Only the on-screen strip follows motion and visibility. Neither can restart the call.
  const motion = useMotion(visible);
  const strip = useRef({ motion, typing, target: -1 });
  useEffect(() => {
    strip.current = { motion, typing, target: -1 };
    return () => level.stopAnimation();
  }, [motion, typing, level]);

  const ready = supported && !!host;
  useEffect(() => {
    if (!ready || !host || !chatId || !botId) return;
    if (!provider) {
      setState(display({ ...INITIAL, problem: "Pick a live voice in Settings › Voice.", status: "ended" }));
      return;
    }
    let old: ReturnType<typeof display> | undefined;
    const show = (value: LiveSessionState) => {
      const meter = strip.current;
      if (meter.motion && value.metered && stripActive(value, meter.typing)) {
        const target = Math.min(1, Math.sqrt(value.level) * 1.5);
        if (meter.target !== target) {
          if (meter.target < 0) setLevels(true);
          meter.target = target;
          Animated.timing(level, { toValue: target, duration: 110, useNativeDriver: true, isInteraction: false }).start();
        }
      } else if (meter.target >= 0) {
        level.stopAnimation();
        meter.target = -1;
      }
      const current = display(value);
      if (!old || !sameDisplay(current, old)) {
        old = current;
        setState(current);
      }
    };
    const key = JSON.stringify([callId, host, chatId, botId, provider, savesTurns, savesHistory]);
    const view = sharePhoneSession(key, show, () => {
      const kit = phoneLiveKit(async (speaker) => {
        if (callRoutes?.setSpeaker) return callRoutes.setSpeaker(speaker);
        await audioModule()?.setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true, shouldRouteThroughEarpiece: !speaker }).catch(() => {});
      });
      const next = new LiveSessionController({ chatId, botId, computer: host, provider, kit, savesTurns, savesHistory });
      const { name, look, dark: isDark } = pipMeta.current;
      const resolvedLook = lookOf(look ? { id: botId, look } : { id: botId });
      const pip = createVoicePiPBridge({
        native: voicePiP, name, dark: isDark,
        colors: resolveBotPiPColors(look, colorsOf(resolvedLook)),
        ...(resolvedLook.eyes ? { eyeStyle: resolvedLook.eyes } : {}),
        onToggleMute: () => { if (phone?.controller === next) next.toggleMute(); },
        onClose: () => { if (phone?.controller === next) endCallIfCurrent(callId); },
      });
      pip.start({ status: INITIAL.status, muted: INITIAL.muted });
      const micHandle = trackResource("mic", "useLiveSession", `live-voice:${provider}`, host);
      const workingLevel = phoneWorkingLevel(botId, undefined, undefined, host);
      const offSound = liveWorkingSound.onSound((ms) => next.holdMic(ms));
      const session: PhoneSession = {
        key, controller: next, views: new Set(), latest: INITIAL,
        dispose() {
          off();
          offSound();
          pip.stop();
          micHandle.release();
          void liveWorkingSound.stop();
          next.end();
          if (!callRoutes?.endCall) void audioModule()?.setAudioModeAsync({ allowsRecording: false, shouldRouteThroughEarpiece: false }).catch(() => {});
        },
      };
      const off = next.subscribe(value => {
        if (value.status === "thinking" && !value.botSound) liveWorkingSound.start(workingLevel);
        else void liveWorkingSound.stop();
        pip.update({ status: value.status, muted: value.muted, level: Platform.OS === "android" ? 0 : value.level });
        session.latest = value;
        for (const update of session.views) update(value);
      });
      return session;
    });
    controller.current = view.controller;
    if (view.starting) void view.controller.start();
    return () => {
      controller.current = null;
      view.release();
    };
  }, [callId, ready, chatId, botId, provider, savesHistory, savesTurns, host, level]);

  const keepAwake = useAppActive(visible && ready && state.started && state.status !== "ended");
  useEffect(() => keepAwake ? holdScreen(host) : undefined, [keepAwake, host]);

  const blocked = !supported ? UPDATE_APP + "." : state.problem;
  const failed = !!blocked && (state.status === "ended" || state.status === "starting" || !controller.current);
  const live = !failed && !!controller.current && state.status !== "starting" && state.status !== "ended";
  const over = state.status === "ended" && !blocked;
  useEffect(() => {
    if (over) endCallIfCurrent(callId);
  }, [over, callId]);

  return {
    status: state.status,
    /** One of the shared voice phases; a failed call is offline, and `blocked` says why. */
    phase: failed ? "offline" as const : livePhase(state.status),
    captions: state.captions,
    blocked,
    failed,
    live,
    push: state.input === "push",
    holding: state.holding,
    muted: state.muted,
    speaker: state.speaker,
    asking: !!request,
    avatar: (failed ? "error" : request ? "waiting" : state.holding && live ? "listening" : AVATAR[state.status]) as AvatarState,
    savesTurns: state.savesTurns,
    level: levels && motion ? level : undefined,
    toggleMute() {
      if (!controller.current) return showToast(state.problem ?? "The call has not started.", "error");
      haptic.select();
      controller.current.toggleMute();
    },
    toggleSpeaker() {
      controller.current?.toggleSpeaker();
    },
    setSpeaker(on: boolean) {
      controller.current?.setSpeaker(on);
    },
    talkDown() {
      haptic.tap();
      controller.current?.press();
    },
    talkUp() {
      haptic.select();
      controller.current?.release();
    },
    interrupt() {
      haptic.tap();
      void liveWorkingSound.stop();
      controller.current?.interrupt();
    },
  };
}
