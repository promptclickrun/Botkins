// CarPlay on the phone's side. What the car's scene (plugins/carplay/CarScene.swift) reports goes to
// CarSession, and what CarSession shows goes back. The car can start the app with no window and the
// iPhone locked, so nothing here needs a mounted screen. index.js loads this only in a build with the
// car's scene.
import { Car } from "../../../modules/botkins-car";
import { keptPrimary } from "@/features/bots/primary";
import { homeChat } from "@/features/home/homeBot";
import { carouselBots, carouselScope } from "@/features/home/useCarousel";
import { workViewers } from "@/features/home/useWorkAccess";
import { CallSound, canTalkInCall, micAccess } from "@/features/voice/callSound";
import { chatAccess } from "@/features/voice/chatAccess";
import { holdSound, LiveSessionController, phoneLiveKit, selectedLiveProvider, voiceQuiet } from "@/features/voice/live/session";
import { endLiveCall, useCarCall, useLiveCall } from "@/features/voice/liveCall";
import { audioModule } from "@/features/voice/native";
import { isVoiceHostActive, sharingOff, voiceCapability, voicePartsFor, voiceSupported } from "@/features/voice/state";
import { endTalk, Talk, useTalk } from "@/features/voice/talk";
import { liveWorkingSound, phoneWorkingLevel } from "@/features/voice/workingSound";
import { endWatchVoice } from "@/features/watch/voice";
import type { Bot } from "@/link/types";
import { authorizeAI, onWithdrawal } from "@/state/aiChoice";
import { loadFaces } from "@/state/faceFiles";
import { trackResource } from "@/state/ledger";
import { api, boot, holdBackgroundLink, isSavedStorageLocked, startBotThread, syncForPush } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { type AppState, useApp } from "@/state/store";
import { can } from "@/state/team";
import { hostOfId } from "@/state/unified";
import { callRoutes } from "../../../modules/botkins-audio";
import { carLook } from "./look";
import { needMicrophone, phoneCameToFront } from "./microphone";
import { CAR_REASONS, CAR_STATES, type CarBot, type CarEmpty, CarProblem, carProblemLine, carStateTitles, carTeam, carWords, EMPTY_WORDS, turnStatus } from "./model";
import { type CarCall, type CarCallState, type CarScreen, CarSession, type CarTeam } from "./session";

/** How long "Connecting" shows before the car says that the computer can't be reached. */
const REACH_MS = 20_000;

const hostOf = (bot: Pick<Bot, "id" | "hostId">, state: AppState) => bot.hostId ?? hostOfId(bot.id, state.pairing?.serverId ?? null) ?? "";

/** Voice is allowed for a bot, live or by turns. A computer that hasn't sent its voice settings yet gets the benefit of the doubt. */
function talkable(botId: string) {
  const parts = voicePartsFor({ botId });
  if (!can(parts, "chats", "voice")) return false;
  return !parts.voice || !!selectedLiveProvider(botId) || canTalkInCall(botId);
}

export function team(): CarTeam {
  const state = useApp.getState();
  const { pairing, unified, parts } = state;
  const host = pairing?.serverId;
  const none = (empty: CarEmpty): CarTeam => ({ bots: [], empty });
  if (!host) return none(isSavedStorageLocked() ? "locked" : "pair");
  if (state.link === "revoked") return none("revoked");
  const { access } = workViewers(state);
  const person = parts.meta?.you?.kind === "member" ? parts.meta.you.memberId : "owner";
  const saved = parts.settings?.carouselOrder;
  const order = saved?.length ? saved : usePrefs.getState().carouselOrders?.[carouselScope(unified, host, person)];
  const offered = carouselBots({ bots: parts.bots ?? [], access, order, unified, host });
  const shown = offered.filter((bot) => talkable(bot.id));
  if (!shown.length) return none(offered.length ? "voice" : state.synced ? "none" : "offline");
  const names = new Map(state.unifiedHosts.map((one) => [one.id, one.name]));
  const listed = shown.map((bot) => ({ id: bot.id, name: bot.name, host: hostOf(bot, state), computer: names.get(hostOf(bot, state)) ?? pairing.name }));
  const kept = keptPrimary();
  const main = kept ? listed.find((bot) => bot.id === kept.id) : listed[0];
  const bots = carTeam(listed);
  return { bots, main: main && (bots.find((bot) => bot.id === main.id) ?? carTeam([main])[0]), empty: "none" };
}

/**
 * This bot's own computer answers, now. A phone that slept can still show "online" for a dead path, so it asks for
 * fresh state first. An answer from another computer says nothing about this one, and `isVoiceHostActive` alone is
 * also true while it still connects.
 */
async function reach(host: string, until: number, wanted: () => boolean) {
  const answered = await syncForPush(until - Date.now(), { prefetchChats: false, host: () => host, wanted });
  if (!wanted()) return;
  if (useApp.getState().link === "revoked") throw new CarProblem("revoked");
  if (!answered || !isVoiceHostActive(host)) throw new CarProblem("offline");
}

/** The bot's own thread: its Main chat, or its latest one on a computer without Main chats. */
async function threadOf(botId: string): Promise<string> {
  const parts = voicePartsFor({ botId });
  const person = parts.meta?.you?.kind === "member" ? parts.meta.you.memberId : "owner";
  const held = homeChat(useApp.getState().parts.chats ?? [], botId, !!parts.meta?.capabilities?.includes("main-chat-v1"), person);
  if ("id" in held) return held.id;
  return held.make === "main" ? api.mainChat(botId) : startBotThread(botId);
}

/**
 * One call, in the bot's thread: its live voice, or without one a talk by turns, as the phone's voice button
 * does. The car has the phone's only voice session: a call on the phone or the Watch ends first.
 */
export function call(bot: CarBot, tell: (state: CarCallState) => void): CarCall {
  let live: LiveSessionController | null = null;
  let turns: { mute(on: boolean): void; end(): void } | null = null;
  let over = false;
  let muted = false;
  const release = holdBackgroundLink("voice");
  const handle = trackResource("mic", "car", "live-voice", bot.host);
  const offs: (() => void)[] = [release, () => handle.release(), () => useCarCall.setState({ on: false })];
  const until = Date.now() + REACH_MS;
  /** The voice was heard from, or the one quiet try more is used up: what goes wrong now is said. */
  let settled = false;
  /** What this try listens to. */
  const tried: (() => void)[] = [];
  const drop = () => { for (const off of tried.splice(0)) off(); };
  const finish = () => {
    if (over) return;
    over = true;
    drop();
    for (const off of offs) off();
    void liveWorkingSound.stop();
    live?.end();
    turns?.end();
  };
  const fail = (problem: unknown) => {
    if (over) return;
    // The line dropped between the computer's answer and the call's first request. "Connecting" still shows.
    if (!settled && !(problem instanceof CarProblem) && carProblemLine(problem) === CAR_REASONS.offline && Date.now() < until) {
      settled = true;
      drop();
      live?.end();
      live = null;
      return void connect().catch(fail);
    }
    finish();
    tell({ status: "ended", muted, working: false, problem });
  };
  const begin = () => {
    endTalk();
    endLiveCall();
    endWatchVoice("Live voice moved to your car.");
    useCarCall.setState({ on: true });
    return connect();
  };
  const connect = async () => {
    await reach(bot.host, until, () => !over);
    if (over) return;
    if (!team().bots.concat(team().main ?? []).some((one) => one.id === bot.id)) throw new CarProblem("gone");
    const provider = voiceSupported({ botId: bot.id }) ? selectedLiveProvider(bot.id) : null;
    if (!provider) {
      if (!canTalkInCall(bot.id)) throw new CarProblem("voice");
      await mayListen(bot);
      if (over) return;
    }
    const chatId = await threadOf(bot.id);
    if (over) return;
    if (!chatId) throw new CarProblem("failed");
    // A call that is ending gives the sound back first, or it would close the one that starts here.
    await voiceQuiet();
    if (over) return;
    if (!provider) {
      settled = true;
      offs.push(onWithdrawal(() => fail(new CarProblem("ai"))));
      turns = byTurns(bot, chatId, { muted, tell, ended: fail });
      return;
    }
    const target = { hostId: bot.host };
    const next = live = new LiveSessionController({
      chatId, botId: bot.id, computer: bot.host, provider,
      kit: phoneLiveKit(async (speaker) => {
        if (callRoutes?.setSpeaker) return callRoutes.setSpeaker(speaker);
        await audioModule()?.setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true, shouldRouteThroughEarpiece: !speaker }).catch(() => {});
      }),
      savesTurns: voiceCapability("voice-turns-v1", target),
      savesHistory: voiceCapability("voice-history-v1", target),
      place: "car",
      words: carWords,
    });
    const level = phoneWorkingLevel(bot.id, undefined, undefined, bot.host);
    tried.push(liveWorkingSound.onSound((ms) => next.holdMic(ms)));
    if (muted) next.toggleMute();
    tried.push(next.subscribe((state) => {
      if (over || live !== next) return;
      if (state.status === "ended") return fail(state.problem ?? undefined);
      if (state.status !== "starting") settled = true;
      if (state.status === "thinking" && !state.botSound) liveWorkingSound.start(level);
      else void liveWorkingSound.stop();
      tell(state);
    }));
    await next.start();
  };
  void begin().catch(fail);
  return {
    mute(on) {
      muted = on;
      if (live && live.current.muted !== on) live.toggleMute();
      turns?.mute(on);
    },
    end: finish,
  };
}

/** Everything a talk by turns needs, before anything opens. */
async function mayListen(bot: CarBot) {
  // The demo has its own agreement (src/features/pair/Demo.tsx).
  if ((!useApp.getState().hostedDemo && !(await authorizeAI())) || sharingOff({ hostId: bot.host })) throw new CarProblem("ai");
  if ((await micAccess({ hostId: bot.host })) === "granted") return;
  needMicrophone({ hostId: bot.host });
  throw new CarProblem("permission");
}

/** The phone's own talk (voice/talk.ts), in a sound that stays open while the car's screen or the iPhone's is off. */
function byTurns(bot: CarBot, chatId: string, { muted, tell, ended }: { muted: boolean; tell(state: CarCallState): void; ended(problem?: unknown): void }) {
  const giveBack = holdSound();
  const chat = chatAccess(chatId, bot.host);
  let phase: ReturnType<typeof turnStatus> = "starting";
  let working = false;
  const say = () => tell({ status: phase, muted, working });
  const sound = new CallSound(() => ended(new CarProblem("microphone")));
  const talk = new Talk({
    chatId, hostId: bot.host, botId: bot.id, sound, words: carWords, drives: true, ended,
    // Only the state goes to the car, never what was heard.
    tell: (state) => {
      if (!state.phase || turnStatus(state.phase) === phase) return;
      phase = turnStatus(state.phase);
      say();
    },
  });
  const off = useApp.subscribe((now, before) => {
    if (sharingOff({ hostId: bot.host })) return ended(new CarProblem("ai"));
    if (now.parts.live === before.parts.live) return;
    const busy = !!chat.read()?.busy;
    if (busy === working) return;
    working = busy;
    say();
  });
  if (muted) talk.mute(true);
  let over = false;
  void sound.start().then(() => { if (!over) talk.start(); }, () => { if (!over) ended(new CarProblem("microphone")); });
  return {
    mute(on: boolean) {
      if (on === muted) return;
      muted = on;
      talk.mute(on);
      say();
    },
    end() {
      if (over) return;
      over = true;
      off();
      talk.end();
      void sound.close().finally(giveBack);
    },
  };
}

/** What the native half draws. It gets names, faces and fixed words, never anything from a chat. */
export function drawn(screen: CarScreen): string {
  if (screen.kind === "empty") return JSON.stringify({ kind: "empty", busy: screen.reason === "loading", ...EMPTY_WORDS[screen.reason] });
  const looks = new Map((useApp.getState().parts.bots ?? []).map((bot) => [bot.id, bot]));
  const face = (id: string) => carLook(looks.get(id) ?? { id });
  if (screen.kind === "team") return JSON.stringify({ kind: "team", alert: screen.alert, bots: screen.bots.map((bot) => ({ id: bot.id, titles: bot.titles, look: face(bot.id) })) });
  const { bot, state } = screen;
  return JSON.stringify({
    kind: "voice", state, bot: bot?.id ?? "",
    states: CAR_STATES.map((id) => ({ id, titles: carStateTitles(id, bot?.name ?? "Botkins") })),
    ...(bot && { look: face(bot.id) }),
  });
}

let listening = false;
/** Hooks the car up. Safe to call twice. */
export function listenForCar() {
  if (!Car || listening) return;
  listening = true;
  const car = Car;
  let hold: (() => void) | null = null;
  let seen = false;
  const session = new CarSession({
    show: (screen) => car.show(drawn(screen)),
    async boot() {
      // The root layout does this when the app has a window.
      if (!seen) try { loadFaces(); } catch (error) { console.warn("Could not read downloaded faces", error); }
      seen = true;
      await boot();
    },
    sync: () => syncForPush(REACH_MS, { prefetchChats: false }),
    team,
    listens: () => usePrefs.getState().carListens,
    call,
    release: () => car.releaseAudio(),
  });
  const rest = () => { hold?.(); hold = null; };
  // A call or a talk that starts on the phone has the sound from then on.
  useLiveCall.subscribe((state) => { if (state.call) session.moved(); });
  useTalk.subscribe((state) => { if (state.phase !== "off") session.moved(); });
  usePrefs.subscribe((now, before) => { if (now.carouselOrders !== before.carouselOrders) session.refresh(); });
  useApp.subscribe((now, before) => {
    if (now.parts.bots !== before.parts.bots || now.parts.settings !== before.parts.settings || now.parts.voice !== before.parts.voice || now.parts.team !== before.parts.team ||
      now.link !== before.link || now.synced !== before.synced || now.pairing !== before.pairing || now.unifiedHosts !== before.unifiedHosts) session.refresh();
  });
  car.addListener("event", ({ type, id, on }) => {
    switch (type) {
      case "opened":
        // While the team is in front, a tap finds the computer awake.
        hold ??= holdBackgroundLink("voice");
        return void session.opened(on === true);
      case "away": rest(); return session.away();
      case "closed": rest(); return session.closed();
      case "tap": return session.tap(id ?? "");
      case "mute": return session.mute();
      case "end": return session.end();
      case "retry": return session.retry();
      case "dismiss": return session.dismiss();
      case "interrupted": return session.interrupted(on === true);
      case "phone": return void phoneCameToFront();
    }
  });
}
