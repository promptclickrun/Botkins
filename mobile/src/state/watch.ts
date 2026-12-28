// Keeps the native companion Watch in step with the selected computer, its primary Watch Botkin
// (Settings › Apple Watch) and the recent sessions of every visible Botkin. It reads
// only one bounded chat page and never registers that page as a visible iPhone chat.
import { WatchCompanion } from "../../modules/botkins-watch";
import { count } from "./ledger";
import { chatForTap } from "@/features/chat/habits";
import { chatActivity } from "./sessionActivity";
import type { ChatSummary } from "@/link/types";
import { showChat, showRequest } from "@/features/open/opening";
import {
  encodeWatchSnapshot, parseWatchCommand, WATCH_MESSAGE_LIMIT, watchHomeChat, watchRequestId, watchSnapshotOf, watchTalkable,
  type WatchSend, type WatchTarget, type WatchVoice,
} from "@/features/watch/model";
import { usePrefs } from "./prefs";
import {
  endWatchVoice,
  interruptWatchVoice,
  muteWatchVoice,
  pressWatchVoice,
  releaseWatchVoice,
  startWatchVoice,
  subscribeWatchVoice,
  watchPrimaryOf,
  watchVoiceState,
} from "@/features/watch/voice";
import { requireAI } from "./aiPermit";
import { api, holdBackgroundLink, isSavedStorageLocked, syncForPush } from "./link";
import { mergeChat, type AppState, type ChatView, type PhoneParts, useApp } from "./store";

const NO_TEXTS: ReturnType<typeof useApp.getState>["texts"] = {};
let begun = false;
let publishing: ReturnType<typeof setTimeout> | null = null;
/** While a voice session is open, the Watch follows the reply as it streams. */
const WATCH_PROGRESS_MS = 1_000;
/**
 * Without a voice session the Watch gets milestones (attention, a turn ending, a new message) at
 * once and other changes at most this often, reachable or not: a glance does not need every tick.
 */
const WATCH_IDLE_PROGRESS_MS = 15_000;
let revision = Date.now();
let sentSignature = "";
let reachable = false;
let installed = false;
let selectedHost = "";
let pageChat = "";
let pageCount = -1;
let fetching = false;
let cleared = false;
let pages: Record<string, ChatView | undefined> = {};
let reading: WatchTarget | undefined;
const subs: { remove(): void }[] = [];
const stops: (() => void)[] = [];

let selection: {
  bots?: PhoneParts["bots"];
  chats?: PhoneParts["chats"];
  meta?: PhoneParts["meta"];
  unified: boolean;
  hosts: AppState["unifiedHosts"];
  voiceChat?: string;
  primary?: string;
  chat: ChatSummary | null;
} | undefined;

function primaryId() {
  const host = useApp.getState().pairing?.serverId;
  return host ? usePrefs.getState().watchPrimary[host] : undefined;
}

function selectedThread(target: WatchTarget) {
  const state = useApp.getState();
  const { pairing, parts } = state;
  if (target.computerId !== pairing?.serverId || !parts.bots?.some(bot => bot.id === target.botId && !bot.hidden)) return;
  return parts.chats?.find(chat => chat.id === target.chatId && chat.botId === target.botId && !chat.archived && watchTalkable(chat, state));
}

/** A call takes precedence over the open thread, then the primary Botkin's Main. */
function selectedChat(): ChatSummary | null {
  const state = useApp.getState();
  const { bots, chats, meta } = state.parts;
  const { unified, unifiedHosts: hosts } = state;
  const voiceChat = watchVoiceState().chatId;
  const primary = primaryId();
  if (selection && selection.bots === bots && selection.chats === chats && selection.voiceChat === voiceChat && selection.primary === primary &&
      selection.meta === meta && selection.unified === unified && selection.hosts === hosts) return selection.chat;
  const bot = watchPrimaryOf(state);
  let chat = reading && selectedThread(reading);
  if (chats) {
    if (voiceChat) chat = chats.find((item) => item.id === voiceChat && watchTalkable(item, state));
    if (!chat && bot) chat = watchHomeChat(state, bot.id);
  }
  selection = { bots, chats, meta, unified, hosts, voiceChat, primary, chat: chat ?? null };
  return selection.chat;
}

function hasWatchPage(local: ChatView | undefined, count: number) {
  return !!local && local.total === count && local.from <= Math.max(0, count - WATCH_MESSAGE_LIMIT) && local.from + local.messages.length === count;
}

function storageLocked(): boolean {
  return typeof isSavedStorageLocked === "function" ? isSavedStorageLocked() : false;
}

function publish(durable = true) {
  if (publishing) clearTimeout(publishing);
  publishing = null;
  if (!WatchCompanion || !installed) return;
  const state = useApp.getState();
  if (state.hostedDemo) return;
  const voice = watchVoiceState();
  if (!state.pairing) {
    // Never wipe the Watch's cached snapshot before boot finishes or while iOS Keychain is locked
    // during a background wake, which would wrongly flip the Watch to "Open Botkins".
    if (!state.booted || storageLocked()) return;
    if (!cleared) {
      cleared = true;
      sentSignature = "";
      void WatchCompanion.clear().catch(() => {});
    }
    return;
  }
  const pending = watchSnapshotOf({
    state: {
      pairing: state.pairing,
      link: state.link,
      parts: state.parts,
      unified: state.unified,
      unifiedHosts: state.unifiedHosts,
      chats: hasWatchPage(state.chats[pageChat], pageCount) ? state.chats : { ...state.chats, ...pages },
      // The reply as it streams shows only during a voice session; a glance gets the finished message.
      texts: voiceOpen() ? state.texts : NO_TEXTS,
    },
    revision: revision + 1,
    voice,
    chatId: voice.chatId ?? selectedChat()?.id,
    primaryId: primaryId(),
  });
  // During a cold background wake the pairing is restored before the computer's bot list arrives.
  // Don't overwrite the Watch's cached Botkin with an empty snapshot unless voice state needs updating.
  if (pending.bot === null && state.parts.bots === undefined && voice.status === "idle" && !voice.problem) {
    return;
  }
  cleared = false;
  const signature = JSON.stringify({
    ...pending,
    revision: 0,
    at: 0,
    voice: { ...pending.voice, level: 0 },
  });
  if (signature === sentSignature) return;
  revision += 1;
  const snapshot = { ...pending, revision };
  const json = encodeWatchSnapshot(snapshot);
  sentSignature = signature;
  count("watchSnapshots");
  const delivery = !durable && WatchCompanion.updateProgress ? WatchCompanion.updateProgress(json) : WatchCompanion.update(json);
  void delivery.catch(() => {});
}

/** A voice session is open on the Watch: it shows the reply as it streams. */
function voiceOpen() {
  const status = watchVoiceState().status;
  return status !== "idle" && status !== "ended" && status !== "error";
}

function publishSoon(immediate = false) {
  if (!installed) return;
  if (immediate) {
    publish();
  } else if (!publishing) {
    publishing = setTimeout(() => publish(false), reachable && voiceOpen() ? WATCH_PROGRESS_MS : WATCH_IDLE_PROGRESS_MS);
  }
}

async function refreshPage(force = false, immediate = false) {
  if (!installed) return;
  const state = useApp.getState();
  const chat = selectedChat();
  if (state.hostedDemo || !chat || state.link !== "online") return;
  if (fetching) return;
  if (hasWatchPage(state.chats[chat.id], chat.count)) {
    pageChat = chat.id;
    pageCount = chat.count;
    pages = {};
    return;
  }
  if (!force && pageChat === chat.id && pageCount === chat.count && pages[chat.id]) return;
  fetching = true;
  pageChat = chat.id;
  pageCount = chat.count;
  try {
    const detail = await api["link.messages"](chat.id, chat.count, WATCH_MESSAGE_LIMIT);
    if (!detail || useApp.getState().pairing?.serverId !== state.pairing?.serverId) return;
    pages = { [chat.id]: mergeChat(undefined, detail) };
    pageCount = chat.count;
    publishSoon(immediate);
  } catch {
    // The bounded summary snapshot remains useful while the full page is offline.
  } finally {
    fetching = false;
    const current = selectedChat();
    if (current && (current.id !== pageChat || current.count !== pageCount)) void refreshPage(true, true);
  }
}

function hostChanged() {
  const state = useApp.getState();
  const next = state.pairing?.serverId ?? "";
  if (next === selectedHost) return;
  const hadHost = !!selectedHost;
  selectedHost = next;
  // A targeted refresh can arrive during a cold launch, before the saved pairing is loaded.
  if (reading?.computerId !== next) reading = undefined;
  selection = undefined;
  pageChat = "";
  pageCount = -1;
  pages = {};
  sentSignature = "";
  if (hadHost) endWatchVoice("The paired computer changed.");
  if (!next) {
    if (state.booted && !storageLocked()) void WatchCompanion?.clear().catch(() => {});
  } else {
    void refreshPage(true, true);
  }
  publishSoon(true);
}

function onCommand(value: unknown, commandRevision?: number, sessionId?: string) {
  const command = parseWatchCommand(value);
  if (!command) return;
  const demo = useApp.getState().hostedDemo;
  if (command.command === "sendMessage") {
    // Like refresh, a send can wake a newly launched iPhone. Revalidate after sync.
    if (demo) void WatchCompanion?.messageResult(command.requestId, null, "Reconnect your computer on iPhone.").catch(() => {});
    else void sendFromWatch(command);
    return;
  }
  if (demo) return;
  // A dimmed Watch can miss many snapshots. A control naming the exact live session
  // is still current. Unscoped controls and phone handoffs need a recent snapshot.
  const control = ["mute", "interrupt", "press", "release", "endVoice"].includes(command.command);
  if (control && sessionId) {
    if (sessionId !== watchVoiceState().sessionId) return;
  } else if ((control || command.command === "openOnPhone") && typeof commandRevision === "number" && commandRevision < revision - 8) return;
  switch (command.command) {
    case "startVoice":
      void startWatchVoice({ chatId: command.chatId, fresh: command.fresh });
      return;
    case "mute":
      muteWatchVoice(command.value);
      return;
    case "interrupt":
      interruptWatchVoice();
      return;
    case "press":
      pressWatchVoice();
      return;
    case "release":
      releaseWatchVoice();
      return;
    case "endVoice":
      endWatchVoice();
      return;
    case "refresh":
      reading = command.target;
      selection = undefined;
      sentSignature = "";
      void refreshFromWatch();
      return;
    case "openOnPhone": {
      const chatId = command.chatId ?? selectedChat()?.id;
      if (!chatId || chatId !== selectedChat()?.id) return;
      if (command.requestId) {
        const state = useApp.getState();
        if (state.synced && state.link === "online" && watchRequestId(state.parts.live, chatId) === command.requestId)
          showRequest(chatId, command.requestId);
      } else showChat(chatId);
      return;
    }
  }
}

async function sendFromWatch(command: WatchSend) {
  const releaseHold = holdBackgroundLink("watch");
  const opened = reading;
  let { chatId } = command;
  let problem: string | null = null;
  try {
    const synced = await syncForPush(10_000, { prefetchChats: false });
    const state = useApp.getState();
    if (!synced || !state.synced || state.hostedDemo || storageLocked() || state.pairing?.serverId !== command.computerId) {
      throw new Error("Reconnect to this computer on your iPhone.");
    }
    if (voiceOpen()) throw new Error("End the Watch call before sending.");
    if (chatId) {
      if (!selectedThread(command)) throw new Error("This chat is no longer available.");
    } else {
      // An empty composer may create a thread only for the displayed primary Botkin. Never
      // silently redirect a draft to a different chat created during dictation.
      if (watchPrimaryOf(state)?.id !== command.botId || !state.parts.chats || chatForTap(state.parts.chats, command.botId, "latest")) {
        throw new Error("The chat changed. Open it again on your Watch.");
      }
      await requireAI();
      chatId = await api.createChat(command.botId);
      if (!chatId || useApp.getState().pairing?.serverId !== command.computerId) throw new Error("Couldn’t start a chat.");
    }
    if (reading === opened) {
      reading = { computerId: command.computerId, botId: command.botId, chatId };
      selection = undefined;
    }
    const withIds = state.parts.meta?.capabilities.includes("client-message-id-v1");
    await api.send(chatId, command.text, {
      delivery: "steer",
      ...(withIds && { clientMessageId: command.requestId }),
    });
  } catch (error) {
    problem = error instanceof Error ? error.message.slice(0, 200) : "Check the chat before trying again.";
  } finally {
    // Confirm the actual send independently of any subsequent snapshot or page fetch.
    void WatchCompanion?.messageResult(command.requestId, chatId ?? null, problem).catch(() => {});
    releaseHold();
  }
  if (!problem) {
    void refreshPage(true, true);
    publishSoon(true);
  }
}

async function refreshFromWatch() {
  const releaseHold = holdBackgroundLink("watch");
  try {
    const state = useApp.getState();
    if (!state.booted || state.link !== "online" || !state.parts.bots || storageLocked()) {
      await syncForPush(8_000);
    }
    await refreshPage(true, true);
    sentSignature = "";
    publishSoon(true);
  } finally {
    releaseHold();
  }
}

/** Starts once at app boot. Older and Android builds quietly do nothing. */
export async function startWatchCompanion() {
  if (begun || !WatchCompanion) return;
  begun = true;
  subs.push(
    WatchCompanion.addListener("command", (event) => onCommand(event.command, event.revision, event.sessionId)),
    WatchCompanion.addListener("reachability", (event) => {
      const nextInstalled = event.paired && event.installed;
      if (installed === nextInstalled && reachable === event.reachable) return;
      installed = nextInstalled;
      reachable = event.reachable;
      if (publishing) clearTimeout(publishing);
      publishing = null;
      if (reachable) {
        sentSignature = "";
        void refreshPage();
      } else if (!installed && voiceOpen()) {
        endWatchVoice("The Watch is no longer paired.");
      }
      // Only the native bridge knows whether audio is still flowing while the wrist is down.
      publishSoon(true);
    }),
  );
  stops.push(usePrefs.subscribe((prefs, before) => {
    if (prefs.watchPrimary === before.watchPrimary || !installed) return;
    void refreshPage(false, true);
    publishSoon(true);
  }));
  let previousVoice: WatchVoice | undefined;
  let previousChat = selectedChat();
  stops.push(
    subscribeWatchVoice((voice) => {
      if (!installed) return;
      const previous = previousVoice;
      previousVoice = voice;
      if (previous && previous.status === voice.status && previous.sessionId === voice.sessionId &&
          previous.chatId === voice.chatId && previous.muted === voice.muted &&
          previous.push === voice.push && !!previous.working === !!voice.working && previous.problem === voice.problem) return;
      void refreshPage(false, true);
      publishSoon(true);
    }),
    useApp.subscribe((state, before) => {
      if (state.pairing?.serverId !== before.pairing?.serverId) {
        hostChanged();
        return;
      }
      if (!installed) return;
      const selected = selectedChat();
      const id = selected?.id;
      const beforeSelected = previousChat;
      previousChat = selected;
      const selectionChanged = id !== beforeSelected?.id;
      const oldActivity = id && state.parts.live !== before.parts.live ? chatActivity(before.parts.live, id) : undefined;
      const activity = oldActivity !== undefined && id ? chatActivity(state.parts.live, id) : undefined;
      const activityChanged = oldActivity !== activity;
      const requestChanged = !!id && state.parts.live?.requests !== before.parts.live?.requests && watchRequestId(state.parts.live, id) !== watchRequestId(before.parts.live, id);
      const milestone = selectionChanged || requestChanged || state.link !== before.link || state.booted !== before.booted || (activityChanged &&
        (activity === "waiting" || oldActivity === "waiting" || activity === "needs-input" || oldActivity === "needs-input" || activity === "idle" || oldActivity === "idle"));
      const countChanged = selected?.count !== beforeSelected?.count;
      const now = milestone || (countChanged && !voiceOpen());
      if (selectionChanged || countChanged || state.link !== before.link) void refreshPage(false, now);
      // Streamed text reaches the Watch only while a voice session is open; otherwise the finished
      // message arrives with the count change. A new message goes at once, reachable or not.
      const streamed = !!id && voiceOpen() && state.texts[id]?.stream !== before.texts[id]?.stream;
      if (milestone || activityChanged || countChanged || selected !== beforeSelected || state.parts.bots !== before.parts.bots || state.parts.chats !== before.parts.chats ||
          (id && state.chats[id] !== before.chats[id]) || streamed) publishSoon(now);
    }),
  );
  await WatchCompanion.start();
  hostChanged();
  publish();
}

/** Used by controlled shutdowns and tests; production keeps one coordinator for the app lifetime. */
export function stopWatchCompanion() {
  if (publishing) clearTimeout(publishing);
  publishing = null;
  for (const subscription of subs.splice(0)) subscription.remove();
  for (const stop of stops.splice(0)) stop();
  endWatchVoice();
  installed = false;
  reachable = false;
  selectedHost = "";
  reading = undefined;
  pageChat = "";
  pageCount = -1;
  pages = {};
  sentSignature = "";
  cleared = false;
  selection = undefined;
  begun = false;
}
