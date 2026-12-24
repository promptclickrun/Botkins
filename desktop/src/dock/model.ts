// What the dock knows, apart from how a style draws it: the bots and their state, which one it is
// with, the conversation since it was opened, a live call, and whether the window is at rest or open.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { botActivity, colorOf, lookOf, type AvatarState } from "../botkins";
import { attentionOf, mainOf } from "../face/attention";
import { chatToWriteIn, lengthOf, sendTo, useLiveText, useSince } from "../miniChat";
import type { WindowState } from "../hotState";
import { rowBots } from "../Pages";
import { errorText } from "../SettingsRows";
import { faceColors, type FaceActivity, type FaceColors, type FaceStatus } from "../shared/face";
import { attentionStatus, countAttention } from "../shared/faceAttention";
import { planCall, type CallNote } from "../startCall";
import type { Bot, DockState, State } from "../types";
import { closeLive, endLive, startLive, useLive, useLiveConsent, voiceError, type LiveState } from "../voice";

const api = window.botkins;
const BOT_KEY = "botkins.dock.bot";

/** What waits first with a bot, and the thread it is in: that is where its number leads. */
export type Next = { chatId?: string; title: string };
export type Entry = { bot: Bot; colors: FaceColors; status: FaceStatus; pose: AvatarState; waiting: number; next?: Next };
export type At = Extract<DockState, { supported: true }>;
export type Mode = "rest" | "options" | "chat" | "call";

/** The roster as Home shows it: the same bots, order, words and poses. */
export function rosterOf(state: State, now = Date.now()): Entry[] {
  const bots = rowBots(state);
  const attention = attentionOf(state, bots, now);
  const last = new Map<string, number>();
  for (const chat of state.chats) if (chat.time > (last.get(chat.botId) ?? 0)) last.set(chat.botId, chat.time);
  return bots.map((bot) => {
    const items = attention.attentionFor(bot.id);
    const count = countAttention(items);
    const next = (["decision", "failure", "answer"] as const).flatMap((group) => items.filter((item) => item.group === group))[0];
    const { status, pose } = attentionStatus(botActivity(state, bot.id) as FaceActivity, count, last.get(bot.id), now);
    return { bot, colors: faceColors(lookOf(bot), colorOf(bot)), status, pose: pose as AvatarState, waiting: count.decision + count.failure + count.answer, ...(next && { next: { chatId: next.chatId, title: next.title } }) };
  });
}

const kept = () => {
  try {
    return localStorage.getItem(BOT_KEY) ?? "";
  } catch {
    return "";
  }
};

export type Said = { key: string; mine: boolean; text: string };
export type Dock = ReturnType<typeof useDock>;

export function useDock(store: WindowState, state: State, at: At) {
  const entries = useMemo(() => rosterOf(state), [state]);
  const [picked, setPicked] = useState(kept);
  const entry = entries.find((one) => one.bot.id === picked) ?? entries[0];
  const bot = entry?.bot;
  const [mode, setMode] = useState<Mode>("rest");
  const [choosing, setChoosing] = useState(false);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState<CallNote | null>(null);
  const [thread, setThread] = useState<{ chatId: string; from: number }>({ chatId: "", from: 0 });
  const call = useLive();
  useLiveConsent(state.settings.aiSharing);
  /** The bot the call is with, whichever one the dock shows meanwhile. */
  const callBot = call && state.chats.find((one) => one.id === call.chatId)?.botId;
  const caller = call ? (entries.find((one) => one.bot.id === callBot) ?? entry) : null;
  /** During a call: the bot that waits for an answer, the one in the call first. */
  const asks = call ? [caller, ...entries].find((one) => one?.status.tone === "needs") : undefined;
  const latest = useRef({ state, entries, entry, mode, call, caller, draft });
  latest.current = { state, entries, entry, mode, call, caller, draft };

  // ── the window: open before anything grows, and back to rest once all of it has settled ──────
  const settle = useRef<((then: (() => void) | null) => void) | null>(null);
  const enter = useCallback((next: Exclude<Mode, "rest">, focus = false) => {
    settle.current?.(null);
    void api.dockOpen(true, { focus });
    setMode(next);
  }, []);
  const leave = useCallback(() => {
    // What is typed from here on is for the app the person goes back to, never for a bot.
    (document.activeElement as HTMLElement | null)?.blur();
    void api.dockLeave();
    // No ring is left behind: a Mac gives its first button the focus again as the keyboard goes.
    delete document.documentElement.dataset.keys;
    // With a call going on, the bot it is with is the one that rests here.
    if (latest.current.caller) setPicked(latest.current.caller.bot.id);
    setMode("rest");
    setChoosing(false);
    setNote(null);
    const done = () => void api.dockOpen(false);
    if (settle.current) settle.current(done);
    else done();
  }, []);

  // ── the conversation ────────────────────────────────────────────────────────────────────────
  const chat = thread.chatId ? state.chats.find((one) => one.id === thread.chatId) : undefined;
  const { text, streaming } = useLiveText(store, state, thread.chatId);
  const since = useSince(chat, thread.from);
  const said = useMemo<Said[]>(() => since.filter((one) => one.text?.trim()).map((one, i) => ({ key: one.clientMessageId ?? one.role + "-" + (one.time ?? 0) + "-" + i, mine: one.role === "user", text: one.text })), [since]);

  /** Back to the call that goes on. */
  const resume = useCallback(() => {
    if (latest.current.caller) setPicked(latest.current.caller.bot.id);
    enter("call");
  }, [enter]);

  /** Opens the chat with a bot: the thread where something waits, or else its Main. An answer nobody has read yet is what it opens on. */
  const openChat = useCallback((next: Bot, focus = true) => {
    const { state, entries } = latest.current;
    setPicked(next.id);
    try {
      localStorage.setItem(BOT_KEY, next.id);
    } catch {
      // It starts with the primary bot next time.
    }
    setChoosing(false);
    setNote(null);
    const waits = entries.find((one) => one.bot.id === next.id)?.next?.chatId;
    const there = (waits && state.chats.find((one) => one.id === waits && one.botId === next.id && !one.archived)) || mainOf(state, next);
    const fresh = !!there?.unread && there.messages.at(-1)?.role === "assistant";
    setThread({ chatId: there?.id ?? "", from: lengthOf(there) - (fresh ? 1 : 0) });
    enter("chat", focus);
  }, [enter]);
  // What is read here is read everywhere: while the chat is open and the person is at the dock.
  const here = useHere();
  const unread = mode === "chat" && here && !streaming && chat?.unread ? chat.id : "";
  useEffect(() => {
    if (unread) void api.setChatFlags(unread, { unread: false }).catch(() => {});
  }, [unread]);

  const aiOff = state.settings.aiSharing !== "allow";
  const send = useCallback(async () => {
    const { state, entry, draft, mode } = latest.current;
    const words = draft.trim();
    if (mode !== "chat" || !words || !entry || sending || state.settings.aiSharing !== "allow") return;
    setSending(true);
    setNote(null);
    try {
      let id = thread.chatId;
      if (!id || !state.chats.some((one) => one.id === id && one.botId === entry.bot.id)) {
        id = await chatToWriteIn(state, entry.bot);
        setThread({ chatId: id, from: lengthOf(state.chats.find((one) => one.id === id)) });
      }
      setDraft("");
      await sendTo(state, id, words);
    } catch (error) {
      setDraft(words);
      setNote({ text: errorText(error), error: true });
    } finally {
      setSending(false);
    }
  }, [sending, thread.chatId]);

  // ── a live call ─────────────────────────────────────────────────────────────────────────────
  const starting = useRef(false);
  const talk = useCallback(async (to?: Bot) => {
    const { state, entry, call, caller } = latest.current;
    const who = to ?? entry?.bot;
    if (!who || starting.current) return;
    // Talking with it already: back to that call.
    if (call && call.status !== "error" && caller?.bot.id === who.id) return resume();
    starting.current = true;
    setChoosing(false);
    setNote(null);
    // The view this click was made in, taken before anything is awaited (src/voice.ts).
    const selection = state.remote?.selection;
    const refuse = (what: CallNote) => {
      openChat(who, false);
      setNote(what);
    };
    try {
      if (state.settings.aiSharing !== "allow") return openChat(who, false);
      const plan = await planCall(who.voice, state.remote?.unified ? (who.hostId ?? "local") : undefined);
      if ("note" in plan) return refuse(plan.note);
      const id = mainOf(state, who)?.id ?? (await chatToWriteIn(state, who));
      setPicked(who.id);
      startLive(id, plan.provider, who.voice?.working, plan.azureOrigin, selection, who.name);
      enter("call");
    } catch (error) {
      refuse({ text: voiceError(error), error: true });
    } finally {
      starting.current = false;
    }
  }, [enter, openChat, resume]);
  const hangUp = useCallback(() => {
    if (latest.current.call?.status === "error") closeLive();
    else endLive();
    if (latest.current.mode === "call") leave();
  }, [leave]);
  // The provider or the other side can end it too.
  const calling = !!call;
  useEffect(() => {
    if (!calling && latest.current.mode === "call") leave();
  }, [calling, leave]);

  // ── dragging: the shell moves the window, and what was open closes ───────────────────────────
  const speed = useRef({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const calls = useRef(false);
  const drag = useCallback((phase: "start" | "end" | "cancel", grip?: { x: number; y: number }) => {
    if (phase === "start") {
      (document.activeElement as HTMLElement | null)?.blur();
      settle.current?.(null);
      calls.current = latest.current.mode === "call";
      setMode("rest");
      setChoosing(false);
      setDragging(true);
    }
    void api.dockDrag(phase, grip);
    if (phase === "end" || phase === "cancel") {
      setDragging(false);
      if (calls.current && latest.current.call) resume();
    }
  }, [resume]);

  return {
    at, state, entries, entry: entry as Entry, mode, enter, leave, settle,
    choosing, setChoosing, draft, setDraft, sending, send, note, setNote, aiOff,
    said, streaming, live: text, chatId: thread.chatId, openChat, stop: () => thread.chatId && void api.stop(thread.chatId).catch(() => {}),
    /** The thread's name, where it isn't the bot's Main. */
    title: chat && !chat.main ? chat.title : "",
    call: call as LiveState | null, caller, asks, talk, resume, hangUp, drag, dragging, speed,
    /** Botkins itself, on this chat or the one named, or on a page of Settings. */
    openBotkins: ({ settings, chatId }: { settings?: string; chatId?: string } = {}) => {
      void api.dockOpenInBotkins(settings ? undefined : chatId || thread.chatId || (bot && mainOf(state, bot)?.id) || undefined, settings);
      leave();
    },
  };
}

/** Whether the person is at the dock: it has the keyboard, or the pointer is on it. */
function useHere() {
  const [here, setHere] = useState(() => document.hasFocus());
  useEffect(() => {
    const page = document.documentElement;
    const on = () => setHere(true), off = () => setHere(false), out = () => setHere(document.hasFocus());
    window.addEventListener("focus", on);
    window.addEventListener("blur", off);
    page.addEventListener("pointerenter", on);
    page.addEventListener("pointerleave", out);
    return () => {
      window.removeEventListener("focus", on);
      window.removeEventListener("blur", off);
      page.removeEventListener("pointerenter", on);
      page.removeEventListener("pointerleave", out);
    };
  }, []);
  return here;
}

/** The face a bot makes: what it does in the dock's own chat or call first, then what it does anywhere. */
export function poseOf(dock: Dock, entry: Entry): AvatarState {
  // In a call it listens and talks, also while the dock rests or shows another chat.
  if (dock.call && dock.mode !== "chat" && entry.bot.id === dock.caller?.bot.id) {
    if (dock.call.status === "error") return "error";
    if (dock.call.status === "starting") return "pending";
    return dock.call.speaking === "bot" ? "talking" : dock.call.working ? "working" : "listening";
  }
  if (entry.bot.id !== dock.entry.bot.id) return entry.pose;
  if (dock.mode === "chat") return dock.live ? "talking" : dock.streaming || dock.sending ? "thinking" : entry.pose === "sleeping" ? "idle" : entry.pose;
  return dock.mode === "options" && entry.pose === "sleeping" ? "idle" : entry.pose;
}
