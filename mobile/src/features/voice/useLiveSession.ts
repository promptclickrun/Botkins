// React adapter for the shared live-voice controller. The Watch companion uses the same controller
// with a WatchConnectivity audio endpoint instead of this phone's native duplex endpoint.
import { useEffect, useRef, useState } from "react";
import { Animated } from "react-native";
import { colorsOf, lookOf } from "@/data/botLook";
import { type AvatarState, useCapability } from "@/state/hooks";
import { trackResource } from "@/state/ledger";
import { showToast, useApp } from "@/state/store";
import { useAppActive } from "@/state/useAppActive";
import { haptic, useTheme } from "@/ui";
import { useReducedMotion } from "@/ui/BotAvatar";
import { endLiveCall } from "./liveCall";
import { LiveSessionController, type LiveSessionState, phoneLiveKit } from "./live/session";
import type { LiveStatus } from "./live/types";
import { livePhase, type VoiceCaption } from "./phase";
import { liveWorkingSound, phoneWorkingLevel } from "./workingSound";
import { effectiveLive } from "./botVoice";
import { createVoicePiPBridge, resolveBotPiPColors } from "./pip";
import { callRoutes, voicePiP } from "../../../modules/botkins-audio";
import { audioModule, keepAwakeModule } from "./native";
import { useVoiceSupported, useVoiceSettings } from "./state";

const UPDATE_APP = "Update the app to use this live voice.";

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

/**
 * Runs one iPhone-owned call while this hook is mounted. The provider transport, history writer,
 * tools and audio gate live in LiveSessionController, which the Watch can run without this hook.
 */
export function useLiveSession({ chatId, botId, computer }: { chatId: string; botId: string; computer?: string }) {
  const supported = useVoiceSupported();
  const voice = useVoiceSettings();
  const bot = useApp((state) => state.parts.bots?.find((item) => item.id === botId));
  const own = bot?.voice?.live;
  const provider = voice ? effectiveLive(voice.live, own).provider : null;
  const savesTurns = useCapability("voice-turns-v1");
  const savesHistory = useCapability("voice-history-v1");
  const request = useApp((state) => state.parts.live?.requests.find((item) => item.chatId === chatId));
  const { dark } = useTheme();
  const [state, setState] = useState(() => display({ ...INITIAL, savesTurns, savesHistory }));
  const [levels, setLevels] = useState(false);
  const [level] = useState(() => new Animated.Value(0));
  const controller = useRef<LiveSessionController | null>(null);
  const pipMeta = useRef({ name: bot?.name ?? "Botkin", look: bot?.look, dark });
  pipMeta.current = { name: bot?.name ?? "Botkin", look: bot?.look, dark };
  const still = useReducedMotion();
  const stillNow = useRef(true);
  useEffect(() => {
    stillNow.current = still;
  }, [still]);

  const ready = supported && !!computer;
  useEffect(() => {
    if (!ready || !chatId || !botId) return;
    if (!provider) {
      setState(display({ ...INITIAL, problem: "Pick a live voice in Settings › Voice.", status: "ended" }));
      return;
    }
    const kit = phoneLiveKit(async (speaker) => {
      if (callRoutes?.setSpeaker) return callRoutes.setSpeaker(speaker);
      await audioModule()?.setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true, shouldRouteThroughEarpiece: !speaker }).catch(() => {});
    });
    const next = new LiveSessionController({ chatId, botId, computer, provider, kit, savesTurns, savesHistory });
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
    const workingLevel = phoneWorkingLevel(botId);
    // The working sound is not the person: the provider never hears it as them talking over the bot.
    const offSound = liveWorkingSound.onSound((ms) => {
      if (controller.current === next) next.holdMic(ms);
    });
    const off = next.subscribe((value) => {
      if (value.status === "thinking" && !value.botSound) liveWorkingSound.start(workingLevel);
      else void liveWorkingSound.stop();
      pip.update({ status: value.status, muted: value.muted, level: value.level });
      if (value.metered && !stillNow.current) {
        setLevels(true);
        Animated.timing(level, {
          toValue: Math.min(1, Math.sqrt(value.level) * 1.5),
          duration: 110,
          useNativeDriver: true,
          isInteraction: false,
        }).start();
      }
      const current = display(value);
      if (JSON.stringify(current) !== JSON.stringify(old)) {
        old = current;
        setState(current);
      }
    });
    const micHandle = trackResource("mic", "useLiveSession", `live-voice:${provider}`, computer);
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
  }, [ready, chatId, botId, provider, savesHistory, savesTurns, computer, level]);

  const keepAwake = useAppActive(ready && state.started && state.status !== "ended");
  useEffect(() => {
    if (!keepAwake) return;
    const awakeHandle = trackResource("keep-awake", "useLiveSession", "live-voice", computer ?? undefined);
    const module = keepAwakeModule();
    void module?.activateKeepAwakeAsync("live-voice").catch(() => {});
    return () => {
      awakeHandle.release();
      void module?.deactivateKeepAwake("live-voice").catch(() => {});
    };
  }, [keepAwake, computer]);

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
    level: levels && !still ? level : undefined,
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
