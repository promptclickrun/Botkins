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
import { endLiveCall } from "./liveCall";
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

/**
 * Runs one iPhone-owned call while this hook is mounted. The provider transport, history writer,
 * tools and audio gate live in LiveSessionController, which the Watch can run without this hook.
 */
export function useLiveSession({ chatId, botId, computer, typing }: { chatId: string; botId: string; computer?: string; typing: boolean }) {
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
  const motion = useMotion();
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
    const kit = phoneLiveKit(async (speaker) => {
      if (callRoutes?.setSpeaker) return callRoutes.setSpeaker(speaker);
      await audioModule()?.setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true, shouldRouteThroughEarpiece: !speaker }).catch(() => {});
    });
    const next = new LiveSessionController({ chatId, botId, computer: host, provider, kit, savesTurns, savesHistory });
    controller.current = next;
    const { name, look, dark: isDark } = pipMeta.current;
    const resolvedLook = lookOf(look ? { id: botId, look } : { id: botId });
    const pip = createVoicePiPBridge({
      native: voicePiP,
      name,
      dark: isDark,
      colors: resolveBotPiPColors(look, colorsOf(resolvedLook)),
      ...(resolvedLook.eyes ? { eyeStyle: resolvedLook.eyes } : {}),
      onToggleMute: () => {
        if (controller.current === next) next.toggleMute();
      },
      onClose: () => {
        if (controller.current === next) endLiveCall();
      },
    });
    pip.start({ status: INITIAL.status, muted: INITIAL.muted });
    let old = display(INITIAL);
    // The working sound replaces the silence while the bot thinks or runs a tool, and stops as soon as its voice is heard.
    const workingLevel = phoneWorkingLevel(botId, undefined, undefined, host);
    // The working sound is not the person: the provider never hears it as them talking over the bot.
    const offSound = liveWorkingSound.onSound((ms) => {
      if (controller.current === next) next.holdMic(ms);
    });
    const off = next.subscribe((value) => {
      if (value.status === "thinking" && !value.botSound) liveWorkingSound.start(workingLevel);
      else void liveWorkingSound.stop();
      // Android's ongoing call notification only uses status and mute.
      pip.update({ status: value.status, muted: value.muted, level: Platform.OS === "android" ? 0 : value.level });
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
      if (!sameDisplay(current, old)) {
        old = current;
        setState(current);
      }
    });
    const micHandle = trackResource("mic", "useLiveSession", `live-voice:${provider}`, host);
    void next.start();
    return () => {
      pip.stop();
      micHandle.release();
      off();
      offSound();
      void liveWorkingSound.stop();
      controller.current = null;
      next.end();
      if (!callRoutes?.endCall) void audioModule()?.setAudioModeAsync({ allowsRecording: false, shouldRouteThroughEarpiece: false }).catch(() => {});
    };
  }, [ready, chatId, botId, provider, savesHistory, savesTurns, host, level]);

  const keepAwake = useAppActive(ready && state.started && state.status !== "ended");
  useEffect(() => {
    if (!keepAwake) return;
    const awakeHandle = trackResource("keep-awake", "useLiveSession", "live-voice", host ?? undefined);
    const module = keepAwakeModule();
    void module?.activateKeepAwakeAsync("live-voice").catch(() => {});
    return () => {
      awakeHandle.release();
      void module?.deactivateKeepAwake("live-voice").catch(() => {});
    };
  }, [keepAwake, host]);

  const blocked = !supported ? UPDATE_APP + "." : state.problem;
  const failed = !!blocked && (state.status === "ended" || state.status === "starting" || !controller.current);
  const live = !failed && !!controller.current && state.status !== "starting" && state.status !== "ended";
  const over = state.status === "ended" && !blocked;
  useEffect(() => {
    if (over) endLiveCall();
  }, [over]);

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
