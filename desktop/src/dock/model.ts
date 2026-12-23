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

export type Entry = { bot: Bot; colors: FaceColors; status: FaceStatus; pose: AvatarState; waiting: number };
export type At = Extract<DockState, { supported: true }>;
export type Mode = "rest" | "options" | "chat" | "call";

/** The roster as Home shows it: the same bots, order, words and poses. */
export function rosterOf(state: State, now = Date.now()): Entry[] {
  const bots = rowBots(state);
  const attention = attentionOf(state, bots, now);
  const last = new Map<string, number>();
  for (const chat of state.chats) if (chat.time > (last.get(chat.botId) ?? 0)) last.set(chat.botId, chat.time);
  return bots.map((bot) => {
    const count = countAttention(attention.attentionFor(bot.id));
    const { status, pose } = attentionStatus(botActivity(state, bot.id) as FaceActivity, count, last.get(bot.id), now);
    return { bot, colors: faceColors(lookOf(bot), colorOf(bot)), status, pose: pose as AvatarState, waiting: count.decision + count.failure + count.answer };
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
  const latest = useRef({ state, entry, mode, call, draft });
  latest.current = { state, entry, mode, call, draft };

  // ── the window: open before anything grows, and back to rest once all of it has settled ──────
  const settle = useRef<((then: (() => void) | null) => void) | null>(null);
  const enter = useCallback((next: Exclude<Mode, "rest">, focus = false) => {
    settle.current?.(null);
    void api.dockOpen(true, { focus });
    setMode(next);
  }, []);
  const leave = useCallback(() => {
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

  /** Opens the chat with a bot. An answer nobody has read yet is what it opens on. */
  const openChat = useCallback((next: Bot, focus = true) => {
    const { state } = latest.current;
    setPicked(next.id);
    try {
      localStorage.setItem(BOT_KEY, next.id);
    } catch {
      // It starts with the primary bot next time.
    }
    setChoosing(false);
    setNote(null);
    const main = mainOf(state, next);
    const last = main?.messages.at(-1);
    const fresh = !!main?.unread && last?.role === "assistant";
    setThread({ chatId: main?.id ?? "", from: lengthOf(main) - (fresh ? 1 : 0) });
    if (main?.unread) void api.setChatFlags(main.id, { unread: false }).catch(() => {});
    enter("chat", focus);
  }, [enter]);

  const aiOff = state.settings.aiSharing !== "allow";
  const send = useCallback(async () => {
    const { state, entry, draft } = latest.current;
    const words = draft.trim();
    if (!words || !entry || sending || state.settings.aiSharing !== "allow") return;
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
    const { state, entry } = latest.current;
    const who = to ?? entry?.bot;
    if (!who || starting.current) return;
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
      const plan = await planCall(who.voice);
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
  }, [enter, openChat]);
  const hangUp = useCallback(() => {
    if (latest.current.call?.status === "error") closeLive();
    else endLive();
    leave();
  }, [leave]);
  // The provider or the other side can end it too.
  const calling = !!call;
  useEffect(() => {
    if (!calling && latest.current.mode === "call") leave();
  }, [calling, leave]);

  // ── dragging: the shell moves the window, and what was open closes ───────────────────────────
  const speed = useRef({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const drag = useCallback((phase: "start" | "end" | "cancel", grip?: { x: number; y: number }) => {
    if (phase === "start") {
      settle.current?.(null);
      setMode("rest");
      setChoosing(false);
      setDragging(true);
    }
    void api.dockDrag(phase, grip);
    if (phase === "end" || phase === "cancel") {
      setDragging(false);
      if (latest.current.call) enter("call");
    }
  }, [enter]);

  return {
    at, state, entries, entry: entry as Entry, mode, enter, leave, settle,
    choosing, setChoosing, draft, setDraft, sending, send, note, setNote, aiOff,
    said, streaming, live: text, chatId: thread.chatId, openChat, stop: () => thread.chatId && void api.stop(thread.chatId).catch(() => {}),
    call: call as LiveState | null, talk, hangUp, drag, dragging, speed,
    /** Botkins itself, on this chat, or on a page of Settings. */
    openBotkins: (settings?: string) => {
      void api.dockOpenInBotkins(settings ? undefined : thread.chatId || (bot && mainOf(state, bot)?.id) || undefined, settings);
      leave();
    },
  };
}

/** The face a bot makes: what it does in the dock's own chat or call first, then what it does anywhere. */
export function poseOf(dock: Dock, entry: Entry): AvatarState {
  if (entry.bot.id !== dock.entry.bot.id) return entry.pose;
  if (dock.mode === "call" && dock.call) {
    if (dock.call.status === "error") return "error";
    if (dock.call.status === "starting") return "pending";
    return dock.call.speaking === "bot" ? "talking" : dock.call.working ? "working" : "listening";
  }
  if (dock.mode === "chat") return dock.live ? "talking" : dock.streaming || dock.sending ? "thinking" : entry.pose === "sleeping" ? "idle" : entry.pose;
  return dock.mode === "options" && entry.pose === "sleeping" ? "idle" : entry.pose;
}
