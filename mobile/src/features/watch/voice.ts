// Watch-owned live voice: the iPhone owns the provider/session, while WatchAudioEndpoint owns the
// microphone and speaker route.
import { WatchAudioEndpoint } from "./audio";
import { lastOrNewChat } from "@/features/open/opening";
import { LiveSessionController, type LiveSessionState, companionLiveKit, selectedLiveProvider } from "@/features/voice/live/session";
import { useCarCall, useLiveCall } from "@/features/voice/liveCall";
import { watchPrimaryBot, watchTalkable, type WatchVoice } from "./model";
import { usePrefs } from "@/state/prefs";
import { attempt as tryLink, holdBackgroundLink, isSavedStorageLocked, startBotThread, syncForPush } from "@/state/link";
import { useApp } from "@/state/store";
import { liveWireStatus, type VoicePhase, wireStatus } from "@/features/voice/phase";

type Listener = (voice: WatchVoice) => void;
const listeners = new Set<Listener>();
let controller: LiveSessionController | null = null;
let generation = 0;
let current: WatchVoice = { status: "idle", muted: false, push: false, level: 0 };

// The Watch app reads the older words (`connecting`, `talking`, `ended`): `current` holds them, and every
// phase is translated here, at the boundary, so the Watch needs no new build.
const STARTING = wireStatus("starting");
const ACTIVE = (["starting", "listening", "thinking", "speaking"] as VoicePhase[]).map((phase) => wireStatus(phase));

function update(next: Partial<WatchVoice>) {
  current = { ...current, ...next };
  for (const listener of listeners) listener(current);
}

export function watchVoiceState() {
  return current;
}

export function subscribeWatchVoice(listener: Listener) {
  listeners.add(listener);
  listener(current);
  return () => void listeners.delete(listener);
}

useLiveCall.subscribe((state) => {
  if (state.call) endWatchVoice("Live voice moved to iPhone.");
});

function sessionCapability(name: string) {
  return !!useApp.getState().parts.meta?.capabilities.includes(name);
}

/**
 * Where a Watch call talks: `chatId` is a session picked on the Watch, `fresh` a new chat with the
 * primary Watch Botkin. Neither (an older Watch): the primary Botkin's latest chat.
 */
export type WatchVoiceTarget = { chatId?: string; fresh?: boolean };

/** The primary Watch Botkin of the computer in use (Settings › Apple Watch). */
export function watchPrimaryOf(state = useApp.getState()) {
  const host = state.pairing?.serverId;
  return watchPrimaryBot(state.parts.bots, host ? usePrefs.getState().watchPrimary[host] : undefined);
}

/** Starts the selected full live provider in the target chat. */
export async function startWatchVoice(target: WatchVoiceTarget = {}) {
  if (current.status === STARTING || controller) return;
  const attempt = ++generation;
  update({ status: STARTING, sessionId: undefined, chatId: undefined, problem: undefined });
  const releaseHold = holdBackgroundLink("watch");
  try {
    await connect(attempt, target);
  } catch (error) {
    if (attempt === generation) endWatchVoice(error instanceof Error ? error.message : "The Watch call could not start.");
  } finally {
    // LiveSessionController acquires its own "watch" hold in start() before connect() returns,
    // so releasing this startup hold keeps the link held for active calls and releases on failure.
    releaseHold();
  }
}

async function connect(attempt: number, target: WatchVoiceTarget) {
  if (useLiveCall.getState().call) throw new Error("A live voice call is already open on iPhone. End it there before starting from Watch.");
  if (useCarCall.getState().on) throw new Error("A call is already open in your car.");
  // A suspended phone can still show "online" for a dead path. Let a fresh sync reconnect before
  // starting a chat or a voice session, since either write can take effect even if its reply is lost.
  // The call goes to the computer in use, so another one that answers first doesn't count.
  const synced = await syncForPush(12_000, { host: () => useApp.getState().pairing?.serverId, wanted: () => generation === attempt });
  if (generation !== attempt) return;
  const state = useApp.getState();
  const computer = state.pairing?.serverId;
  if (!computer) {
    if (typeof isSavedStorageLocked === "function" && isSavedStorageLocked()) {
      throw new Error("Unlock your iPhone once to reconnect.");
    }
    throw new Error("Pair Botkins with a computer first.");
  }
  if (!synced) throw new Error("Your computer can't be reached right now.");
  const picked = target.chatId ? state.parts.chats?.find((item) => item.id === target.chatId) : undefined;
  if (target.chatId && (!picked || !watchTalkable(picked, state))) throw new Error("That chat can't take a Watch call. Pick another.");
  const bot = picked ? state.parts.bots?.find((item) => item.id === picked.botId && !item.hidden) : watchPrimaryOf(state);
  if (!bot) throw new Error(picked ? "That chat's Botkin is no longer available." : "Add a Botkin before starting a Watch call.");
  const provider = selectedLiveProvider(bot.id);
  if (!provider) throw new Error("Pick a live voice in Settings › Voice.");
  const chatId = picked ? picked.id : target.fresh ? await tryLink(startBotThread(bot.id)) : await lastOrNewChat(bot.id);
  if (generation !== attempt || useApp.getState().pairing?.serverId !== computer) return;
  if (!chatId) throw new Error("A chat could not be opened.");
  const id = `watch-${computer}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const watchEndpoint = new WatchAudioEndpoint(id);
  const next = new LiveSessionController({
    chatId,
    botId: bot.id,
    computer,
    provider,
    kit: companionLiveKit(watchEndpoint, watchEndpoint.rtc),
    savesTurns: sessionCapability("voice-turns-v1"),
    savesHistory: sessionCapability("voice-history-v1"),
  });
  controller = next;
  let started = false;
  let working = false;
  function publish(state: LiveSessionState) {
    if (attempt !== generation) return;
    if (!!state.working !== working) watchEndpoint.setWorking?.((working = !!state.working));
    if (state.status === "ended") controller = null;
    update({
      status: started || state.status === "ended" ? liveWireStatus(state.status) : STARTING,
      sessionId: state.status === "ended" ? undefined : id,
      chatId: state.status === "ended" ? undefined : chatId,
      muted: state.muted,
      push: state.input === "push",
      level: state.level,
      working: state.status !== "ended" && !!state.working,
      ...(state.problem ? { problem: state.problem } : { problem: undefined }),
    });
  }
  next.subscribe(publish);
  await next.start();
  started = true;
  publish(next.current);
}

export function muteWatchVoice(muted: boolean) {
  if (!controller) return;
  if (controller.current.muted !== muted) controller.toggleMute();
}

export function interruptWatchVoice() {
  controller?.interrupt();
}

export function pressWatchVoice() {
  controller?.press();
}

export function releaseWatchVoice() {
  controller?.release();
}

export function endWatchVoice(reason?: string) {
  if (!controller && !ACTIVE.includes(current.status)) return;
  generation += 1;
  controller?.end(reason);
  controller = null;
  update({ status: wireStatus("offline"), muted: false, push: false, working: false, level: 0, sessionId: undefined, chatId: undefined, ...(reason ? { problem: reason } : { problem: undefined }) });
}
