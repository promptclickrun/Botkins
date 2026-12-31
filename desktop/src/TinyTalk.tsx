import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { TinyMic, capturing, localChoice } from "./tinyAsr";
import { liveOn, readAloud, stopReading, useLive, useReading } from "./voice";
import { TurnSpeech, prose } from "./shared/turnSpeech";
import type { Message } from "./types";

type Feed = {
  target: string; allowed: boolean; chat: string; bot: string; lines: Message[];
  busy: boolean; run?: string; status?: string; stream: string; updates: boolean; waiting: boolean;
};
type Session = {
  target: string; mic?: TinyMic; client?: string; run?: string; speech: TurnSpeech;
  ending: boolean; tail: Promise<void>; timer?: ReturnType<typeof setTimeout>; index: number;
};

// Half-duplex. Bind each finalized utterance to a new user message ID and wait
// for its own run to finish playing before starting a new microphone.
export function useTinyTalk(feed: Feed) {
  const [lang, setLang] = useState(() => localChoice("tiny"));
  const [phase, show] = useState("");
  const [note, say] = useState("");
  const live = useLive();
  const reading = useReading();
  const current = useRef<Session | null>(null);
  const view = useRef(feed);
  const enabled = !!window.tinyAsr && !!lang && feed.allowed && !live;
  const valid = (s: Session) => s === current.current && s.target === view.current.target &&
    view.current.allowed && !document.hidden && !liveOn();

  function end(reason = "") {
    const s = current.current;
    if (!s) return;
    current.current = null;
    clearTimeout(s.timer);
    s.mic?.cancel();
    stopReading();
    show("");
    say(reason);
  }

  function listen() {
    if (current.current || capturing() || document.hidden || liveOn() || !view.current.allowed ||
        view.current.busy || view.current.waiting || !localChoice("tiny")) return;
    const s: Session = { target: view.current.target, speech: new TurnSpeech(), tail: Promise.resolve(), ending: false, index: 0 };
    current.current = s;
    say("");
    show("Starting microphone…");
    const fail = () => { if (s === current.current) end("Check microphone access and your TinyASR pack."); };
    const mic = s.mic = new TinyMic(localChoice("tiny"), (text, endpoint) => {
      if (!valid(s) || s.client || s.ending) return;
      say(text);
      if (!endpoint || !text.trim()) return;
      s.ending = true;
      show("Finishing transcription…");
      void mic.finish().then(async result => {
        if (!valid(s)) return;
        const { chat, busy, waiting } = view.current;
        const words = result.trim();
        if (busy || waiting || !words || words.startsWith("/")) return end("No message sent.");
        s.mic = undefined;
        s.client = crypto.randomUUID();
        s.ending = false;
        show("Waiting for reply…");
        say(words);
        s.timer = setTimeout(() => { if (current.current === s) end("Talk timed out."); }, 300000);
        await window.botkins.send(chat, words, { clientMessageId: s.client });
      }).catch(() => { if (current.current === s) end("Talk stopped. Check the chat before trying again."); });
    }, fail);
    void mic.start().then(() => { if (valid(s) && !s.ending && !s.client) show("Listening…"); }).catch(fail);
  }

  useLayoutEffect(() => {
    view.current = feed;
    const s = current.current;
    if (!s) return;
    if (!enabled || !valid(s) || (feed.busy && !s.client) || feed.waiting) return end();
    if (reading.key && !reading.key.startsWith("tiny-talk:" + s.client + ":")) return end();
    if (!s.client || s.ending) return;
    const mine = feed.lines.find(m => m.role === "user" && m.clientMessageId === s.client);
    if (!mine?.runId) return;
    if (s.run && s.run !== mine.runId) return end();
    const run = s.run = mine.runId;
    if (feed.run && run !== feed.run) return end();
    if (["failed", "cancelled", "stopped", "error", "undone", "interrupted", "timed-out"].includes(feed.status?.toLowerCase() ?? "")) return end();
    const final = !feed.busy && feed.lines.find(m => m.runId === run && !m.interim && prose(m) && (!m.botId || m.botId === feed.bot));
    const parts = feed.updates && localChoice("updates") === "yes"
      ? s.speech.updates(feed.lines, run, feed.run === run && feed.busy ? feed.stream : "", feed.bot) : [];
    if (final) parts.push(...s.speech.take(final.text, true));
    for (const text of parts) {
      s.tail = s.tail.then(async () => {
        if (!valid(s)) return;
        show("Speaking…");
        await readAloud("tiny-talk:" + s.client + ":" + ++s.index, text, feed.bot);
        if (valid(s)) show("Waiting for reply…");
      });
    }
    if (!final) return;
    s.ending = true;
    void s.tail.then(() => {
      if (!valid(s)) return;
      clearTimeout(s.timer);
      s.timer = setTimeout(() => {
        if (!valid(s)) return;
        current.current = null;
        show(""); say("");
        listen();
      }, 400);
    });
  });
  useLayoutEffect(() => () => end(), [feed.target]);
  useEffect(() => {
    const hide = () => { if (document.hidden) end(); };
    const change = () => { if (lang !== localChoice("tiny")) end(); setLang(localChoice("tiny")); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") end(); };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("voice-preference", change);
    window.addEventListener("storage", change);
    window.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("voice-preference", change);
      window.removeEventListener("storage", change);
      window.removeEventListener("keydown", escape);
    };
  }, [lang]);

  const active = !!phase;
  return { active, strip: enabled && (active || (!feed.busy && !feed.waiting)) && (
    <div className="voice-strip">
      <span className="voice-lines" role="status">
        <strong>{phase || "TinyASR Talk"}</strong>
        <small>{note || "Sends each finished phrase to this chat and reads the reply. Provider charges may apply."}</small>
      </span>
      <button type="button" className="set-button" onClick={() => active ? end() : listen()}>{active ? "End Talk" : "Start Talk"}</button>
    </div>
  ) };
}
