import { TinyMic, localChoice } from "./tinyAsr";
import { packError } from "./shared/tinyAsr";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { MessageInput } from "./MarkdownField";
import { Info, Mic, Phone, PhoneOff, Square } from "lucide-react";
import { dictationPhase, phaseLine, secondLine } from "./shared/voicePhase";
import { endLive, Recorder, startLive, toSttWav, useLive, voiceError } from "./voice";
import { planCall, type CallNote } from "./startCall";
import type { BotAvatarProps } from "./Avatar";
import type { BotVoice } from "./types";
import LiveVoice, { Meter } from "./LiveVoice";
import "./voice.css";

const api = window.botkins;
const openVoiceSettings = () => window.dispatchEvent(new CustomEvent("botkins-open-settings", { detail: "Voice" }));

type Note = CallNote;

// The chats whose message box is on screen, and how each starts live voice. The chat header's call
// button and the Talk button of the bot's card (ChatSide.tsx) start the call here, with the same
// checks, and the notes show over the message box.
const talkers = new Map<string, () => void>();
/** Starts live voice in a chat on screen. */
export const talk = (chatId: string) => talkers.get(chatId)?.();

/**
 * The chat header's call button: starts live voice at any time, also while a turn runs, and hangs up
 * the call that is on here. Hanging up never stops the bot's turn.
 */
export function CallButton({ chatId, botName }: { chatId: string; botName: string }) {
  const call = useLive();
  const going = !!call && call.status !== "error";
  const on = going && call.chatId === chatId;
  const label = on ? "End voice call" : "Start voice call";
  return (
    <button type="button" className="face-round face-call" data-live={on || undefined} aria-label={label} title={on ? label : "Talk with " + botName + " out loud"}
      disabled={going && !on} onClick={() => (on ? endLive() : talk(chatId))}>
      {on ? <PhoneOff size={20} aria-hidden="true" /> : <Phone size={20} aria-hidden="true" />}
    </button>
  );
}

/**
 * The composer's voice: the microphone (dictation into the message box, never sent by itself) and
 * live voice. `strip` goes above the message box; `mic` is its button.
 * While live voice is on in this chat, `strip` holds the voice dock and `docked` tells the composer
 * to leave its message box out, until the person asks to type.
 */
export function useComposerVoice({
  selection: shownSelection,
  chatId,
  bot,
  botName,
  botVoice,
  hostId,
  draft,
  change,
  input,
  startChat,
  asking,
}: {
  /** The window's view generation in the state it drew (state.remote.selection): a click is bound to the view it was made in. */
  selection?: number;
  chatId?: string;
  /** The bot the voice dock shows. */
  bot?: BotAvatarProps["bot"];
  botName?: string;
  /** The bot's voice of its own, if it has one. */
  botVoice?: BotVoice;
  /** The computer that has the chat, where the window shows several at once. */
  hostId?: string;
  draft: string;
  change: (value: string) => void;
  input: RefObject<MessageInput | null>;
  startChat?: () => Promise<string>;
  /** The bot asks the person something in this chat: line 2 says so. */
  asking?: boolean;
}) {
  const [recorder, setRecorder] = useState<Recorder | TinyMic | null>(null);
  const [writing, setWriting] = useState(false);
  const [level, setLevel] = useState(0);
  const [note, setNote] = useState<Note | null>(null);
  const language = useRef<string | undefined>(undefined);
  const provider = useRef<string | undefined>(undefined);
  // The recording's binding (beginDictation): the computer it is sent to, or none once that computer is no longer shown.
  const dictation = useRef<string | null>(null);
  const startingLive = useRef(false);
  const liveState = useLive();
  // The dock's keyboard button puts the message box back while the call goes on. Each call starts docked.
  const [typing, setTyping] = useState(false);
  const calling = !!liveState;
  useEffect(() => {
    if (!calling) setTyping(false);
  }, [calling]);
  const docked = !!liveState && !!chatId && liveState.chatId === chatId && !typing;
  useEffect(() => {
    if (typing) input.current?.focus();
  }, [typing, input]);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  // The meter while recording.
  useEffect(() => {
    if (!recorder) return;
    const timer = setInterval(() => setLevel(Math.round(recorder.level() * 20) / 20), 80);
    return () => clearInterval(timer);
  }, [recorder]);
  // A recording that is left behind (another chat opened) is dropped, never sent anywhere.
  const [partial, setPartial] = useState("");
  const tiny = useRef<TinyMic | null>(null);
  useEffect(() => {
    function leave() {
      if (!tiny.current) return;
      tiny.current.cancel();
      tiny.current = null;
      setRecorder(null);
      setPartial("");
      setWriting(false);
    }
    const hide = () => { if (document.hidden) leave(); };
    document.addEventListener("visibilitychange", hide);
    return () => { document.removeEventListener("visibilitychange", hide); leave(); };
  }, [chatId, hostId, shownSelection, calling]);
  const recording = useRef<Recorder | TinyMic | null>(null);
  recording.current = recorder;
  useEffect(() => () => recording.current?.cancel(), []);
  // A short note goes away by itself.
  useEffect(() => {
    if (!note || note.settings || note.error) return;
    const timer = setTimeout(() => setNote(null), 9000);
    return () => clearTimeout(timer);
  }, [note]);

  /** Puts text into the message box at the cursor, with a space on either side where it needs one. */
  function insert(text: string) {
    const el = input.current;
    const value = draftRef.current;
    const start = Math.min(el?.selectionStart ?? value.length, value.length);
    const end = Math.min(el?.selectionEnd ?? start, value.length);
    const before = value.slice(0, start);
    const after = value.slice(end);
    const lead = before && !/\s$/.test(before) ? " " : "";
    const tail = after && !/^\s/.test(after) ? " " : "";
    const next = (before + lead + text + tail + after).slice(0, 32000);
    const at = Math.min(next.length, (before + lead + text).length);
    change(next);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(at, at);
    });
  }

  async function dictate() {
    if (recorder) return finish();
    const lang = localChoice("tiny");
    if (lang) {
      if (tiny.current || calling) return;
      setNote(null);
      setWriting(true);
      const fail = () => {
        if (tiny.current !== mic) return;
        mic.cancel();
        tiny.current = null;
        setWriting(false);
        setRecorder(null);
        setPartial("");
        setNote({ text: packError, error: true, settings: true });
      };
      const mic = tiny.current = new TinyMic(lang, setPartial, fail);
      try {
        await mic.start();
        if (tiny.current === mic) { setRecorder(mic); setWriting(false); }
      } catch { fail(); }
      return;
    }
    setNote(null);
    // The view this click was made in, taken before anything is awaited: the recording is bound to it, or to nothing.
    const selection = shownSelection;
    try {
      const settings = await api.voiceSettings();
      // No dictation of the computer's own (Windows, Linux), and a speech model is installed here: it writes it out instead.
      const localReady = settings.providers.local.available && settings.providers.local.models.some((m) => m.kind === "stt" && m.installed);
      const viaLocal = settings.stt.provider === "device" && !settings.device.stt && localReady;
      if (settings.stt.provider === "device" && !viaLocal) {
        if (settings.device.stt) {
          input.current?.focus();
          const started = await api.startDictation();
          if (started.started) setNote({ text: "Dictation is on. Speak, then press Done or Escape. Nothing happening? Turn on Dictation in System Settings › Keyboard." });
          return;
        }
        const info = await api.appInfo().catch(() => null);
        setNote({
          text:
            info?.platform === "win32"
              ? "Botkins can't start Windows dictation. Install a speech model in Settings › Voice to dictate here, or press Windows key + H."
              : "This computer has no built-in dictation. Install a speech model in Settings › Voice to dictate here.",
          settings: true,
        });
        return;
      }
      language.current = settings.stt.language;
      provider.current = viaLocal ? "local" : settings.stt.provider;
      // Bound before the microphone opens: what is recorded is sent to the computer shown now, and to this destination, or nowhere.
      dictation.current = (await api.beginDictation({ provider: provider.current, selection })).handle;
      const next = new Recorder();
      await next.start();
      setRecorder(next);
    } catch (e) {
      // Only a start failure the computer explained in words keeps them; anything technical is one of the five.
      setNote({ text: voiceError(e), error: true });
    }
  }
  async function finish() {
    const current = recorder;
    if (!current) return;
    setRecorder(null);
    setWriting(true);
    try {
      if (current instanceof TinyMic) {
        const text = await current.finish();
        if (tiny.current !== current) return;
        tiny.current = null;
        setPartial("");
        if (text) insert(text);
        else setNote({ text: "Nothing was heard. Try again, closer to the mic." });
        return;
      }
      const recorded = await current.stop();
      // A model on this computer reads WAV only: the WebM recording is converted here first.
      const local = provider.current === "local";
      const bytes = local ? await toSttWav(recorded.bytes) : recorded.bytes;
      const { text } = await api.transcribe(bytes, local ? "wav" : recorded.format, language.current, { handle: dictation.current ?? undefined });
      if (text) insert(text);
      else setNote({ text: "Nothing was heard. Try again, closer to the mic." });
    } catch (e) {
      if (current instanceof TinyMic) {
        if (tiny.current !== current) return;
        current.cancel();
        tiny.current = null;
        setPartial("");
      }
      setNote({ text: voiceError(e, "transcribe-failed"), error: true });
    } finally {
      setWriting(false);
    }
  }
  function cancel() {
    if (dictation.current) void api.endDictation(dictation.current).catch(() => {});
    dictation.current = null;
    tiny.current = null;
    setPartial("");
    recorder?.cancel();
    setRecorder(null);
  }

  async function live() {
    if (startingLive.current) return;
    startingLive.current = true;
    setNote(null);
    // The view this click was made in, taken before the settings are read or a chat is made.
    const selection = shownSelection;
    try {
      const plan = await planCall(botVoice, hostId);
      if ("note" in plan) return setNote(plan.note);
      const id = chatId ?? (await startChat?.());
      if (!id) return;
      startLive(id, plan.provider, botVoice?.working, plan.azureOrigin, selection, botName);
    } catch (e) {
      setNote({ text: voiceError(e), error: true });
    } finally {
      startingLive.current = false;
    }
  }

  useEffect(() => {
    if (!chatId) return;
    const start = () => void live();
    talkers.set(chatId, start);
    return () => {
      if (talkers.get(chatId) === start) talkers.delete(chatId);
    };
  });

  // Escape stops a recording without writing anything.
  useEffect(() => {
    if (!recorder) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        cancel();
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [recorder]);

  // Dictation's two lines, in the words every voice surface uses: the bot listens, then the words go to it.
  const name = botName || "Your bot";
  const phase = dictationPhase({ recording: !!recorder, busy: writing });
  let strip: ReactNode = null;
  if (recorder)
    strip = (
      <div className="voice-strip" role="status" aria-label="Recording">
        <span className="voice-dot" aria-hidden="true" />
        <span className="voice-lines">
          <strong>{phaseLine(phase, name)}</strong>
          <small>{partial || secondLine({ phase, bot: name, asking }) || "Press Done when finished."}</small>
        </span>
        <Meter level={level} who="you" />
        <span className="voice-actions">
          <button type="button" className="set-button primary" onClick={() => void finish()}>
            Done
          </button>
          <button type="button" className="set-button" onClick={cancel}>
            Cancel
          </button>
        </span>
      </div>
    );
  else if (writing)
    strip = (
      <div className="voice-strip" role="status">
        <span className="voice-lines">
          <strong>{phaseLine(phase, name)}</strong>
          <small>Writing out what you said…</small>
        </span>
      </div>
    );
  else if (note)
    strip = (
      <div className={"voice-strip note" + (note.error ? " error" : "")} role={note.error ? "alert" : "status"}>
        <Info size={14} aria-hidden="true" />
        <span>{note.text}</span>
        <span className="voice-actions">
          {note.settings && (
            <button
              type="button"
              className="set-button primary"
              onClick={() => {
                setNote(null);
                openVoiceSettings();
              }}
            >
              Choose in Settings › Voice
            </button>
          )}
          <button type="button" className="set-button" aria-label="Close note" onClick={() => setNote(null)}>
            Close
          </button>
        </span>
      </div>
    );
  return {
    docked,
    strip: (
      <>
        {liveState && <LiveVoice chatId={chatId} bot={bot} botName={botName ?? ""} typing={typing} setTyping={setTyping} asking={asking} />}
        {strip}
      </>
    ),
    mic: (
      <button
        type="button"
        className={"composer-icon-button composer-mic" + (recorder ? " recording" : "")}
        aria-label={recorder ? "Stop dictating" : "Dictate"}
        aria-pressed={!!recorder}
        title={recorder ? "Done" : "Dictate"}
        disabled={writing}
        onClick={() => void dictate()}
      >
        {recorder ? <Square size={12} fill="currentColor" strokeWidth={0} aria-hidden="true" /> : <Mic size={16} strokeWidth={2.2} aria-hidden="true" />}
      </button>
    ),
  };
}
