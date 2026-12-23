// The pieces every style of the dock is made of: a face, the message field, the reply, a call and the
// row of other bots. Each lies in a piece of glass the stage moves (stage.ts); a style only says where.
import { AudioLines, ArrowUp, ArrowUpRight, ChevronsUpDown, Keyboard, Mic, MicOff, PhoneOff, Square, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { AIOffLine } from "../AIConsent";
import { BotAvatar } from "../Avatar";
import { faceVars } from "../face/FaceChat";
import { liveLines, Meter } from "../LiveVoice";
import { RichText } from "../RichText";
import { FACE_MOTION, hexToRgb } from "../shared/face";
import { interruptLive, muteLive } from "../voice";
import { type Dock, type Entry, poseOf } from "./model";
import { type Look, Stage } from "./stage";

const api = window.botkins;

/* ------------------------------------------------------------------ the stage */

const asks = (query: string) => window.matchMedia(query);
const DARKER = asks("(prefers-color-scheme: dark)"), OPAQUE = asks("(prefers-reduced-transparency: reduce)"), CONTRAST = asks("(prefers-contrast: more)");
const look = (): Look => ({ dark: document.documentElement.dataset.mode === "dark", opaque: OPAQUE.matches, outline: CONTRAST.matches });

/** Makes the stage once its nodes are there, keeps the glass still on the screen when the window changes, and tidies up. */
export function useStage(dock: Dock, build: (stage: Stage) => void) {
  const root = useRef<HTMLDivElement>(null), canvas = useRef<HTMLCanvasElement>(null);
  const [stage, setStage] = useState<Stage | null>(null);
  const at = useRef(dock.at);
  at.current = dock.at;
  const place = useCallback((made: Stage) => {
    const { rest, room } = at.current;
    const off = ({ width, height }: { width: number; height: number }) => Math.abs(width - window.innerWidth) + Math.abs(height - window.innerHeight);
    // The window's own size says which it is now: its message and its new size don't arrive together.
    const { bar } = off(room) < off(rest) ? room : rest;
    made.place(bar.x, bar.y);
  }, []);
  useLayoutEffect(() => {
    const made = new Stage(root.current!, canvas.current!);
    made.look = look();
    build(made);
    place(made);
    dock.settle.current = (then) => made.whenStill(then);
    const resized = () => place(made);
    const relook = () => {
      made.look = look();
      made.wake(true);
    };
    window.addEventListener("resize", resized);
    const mode = new MutationObserver(relook);
    mode.observe(document.documentElement, { attributes: true, attributeFilter: ["data-mode"] });
    for (const query of [DARKER, OPAQUE, CONTRAST]) query.addEventListener("change", relook);
    setStage(made);
    return () => {
      dock.settle.current = null;
      window.removeEventListener("resize", resized);
      mode.disconnect();
      for (const query of [DARKER, OPAQUE, CONTRAST]) query.removeEventListener("change", relook);
      made.end();
    };
  }, []);
  useLayoutEffect(() => {
    if (stage) place(stage);
  }, [stage, dock.at]);
  // The glass takes the bot's color while it speaks.
  const speaks = dock.mode === "call" && dock.call?.speaking === "bot", held = !!dock.call && dock.mode !== "call";
  useEffect(() => {
    if (!stage) return;
    stage.glow = (hexToRgb((dock.caller ?? dock.entry).colors.fill) ?? [255, 157, 189]).map((v) => v / 255);
    // A call that goes on out of sight keeps some of it, held still.
    stage.glowAmount.to(speaks ? 0.9 : held ? 0.6 : 0);
    stage.wake(true);
  }, [stage, speaks, held, (dock.caller ?? dock.entry).colors.fill]);
  return { root, canvas, stage };
}

export function StageRoot({ dock, refs, children }: { dock: Dock; refs: Pick<ReturnType<typeof useStage>, "root" | "canvas">; children: ReactNode }) {
  return (
    <>
      <canvas ref={refs.canvas} className="dock-glass" aria-hidden="true" />
      <div ref={refs.root} className="dock-stage face-roles" style={faceVars(dock.entry.colors)} data-mode={dock.mode} data-dragging={dock.dragging || undefined}>
        {children}
      </div>
    </>
  );
}

/** The free room for what opens, in the stage's own lengths: how far down and up the open window goes. */
export const roomOf = ({ at }: Dock) => ({ top: at.pad - at.room.bar.y, bottom: at.room.height - at.pad - at.room.bar.y, left: at.pad - at.room.bar.x, right: at.room.width - at.pad - at.room.bar.x });

/** How tall an element wants to be, as it changes. */
export function useHeight<E extends HTMLElement>(): [(node: E | null) => void, number] {
  const [height, setHeight] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((node: E | null) => {
    observer.current?.disconnect();
    if (!node) return;
    const read = () => setHeight(Math.ceil(node.offsetHeight));
    read();
    observer.current = new ResizeObserver(read);
    observer.current.observe(node);
  }, []);
  return [ref, height];
}

/* ------------------------------------------------------------------ taking hold of it */

/**
 * One press, three meanings: a click does the thing, a hold calls, and moving takes the dock along.
 * Keyboard and assistive tech get the click; Settings › Dock moves it without a pointer.
 */
export function useGrip(dock: Dock, { tap, hold, press }: { tap?: () => void; hold?: () => void; press?: () => void }) {
  const held = useRef({ on: false, x: 0, y: 0, grip: { x: 0, y: 0 }, dragging: false, timer: 0, ate: false });
  const quiet = () => window.clearTimeout(held.current.timer);
  useEffect(() => quiet, []);
  const end = (phase: "end" | "cancel") => {
    const h = held.current;
    quiet();
    if (h.dragging) {
      h.ate = true;
      dock.drag(phase);
    }
    h.on = h.dragging = false;
  };
  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      const corner = event.currentTarget.closest(".dock-stage")?.getBoundingClientRect();
      held.current = { ...held.current, on: true, x: event.screenX, y: event.screenY, grip: { x: event.clientX - (corner?.left ?? 0), y: event.clientY - (corner?.top ?? 0) }, dragging: false, ate: false };
      press?.();
      if (hold) held.current.timer = window.setTimeout(() => {
        if (!held.current.on || held.current.dragging) return;
        held.current.ate = true;
        hold();
      }, FACE_MOTION.hold);
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const h = held.current;
      if (!h.on || h.ate) return;
      // It was let go where this page couldn't hear it.
      if (!event.buttons) return end("end");
      if (!h.dragging && Math.hypot(event.screenX - h.x, event.screenY - h.y) > FACE_MOTION.slop) {
        quiet();
        h.dragging = true;
        dock.drag("start", h.grip);
      }
      if (!h.dragging) return;
      dock.speed.current = { x: event.screenX - h.x, y: event.screenY - h.y };
      h.x = event.screenX;
      h.y = event.screenY;
    },
    onPointerUp: () => end("end"),
    onPointerCancel: () => end("cancel"),
    onLostPointerCapture: () => end("end"),
    onClick() {
      if (held.current.ate) held.current.ate = false;
      else tap?.();
    },
  };
}

/* ------------------------------------------------------------------ faces */

/** A bot's face, moved by the stage. It holds still at rest, and moves while the person is with it. */
export function FaceArt({ dock, entry, size, name = "bot" }: { dock: Dock; entry: Entry; size: number; name?: string }) {
  const mine = entry.bot.id === dock.entry.bot.id;
  const state = poseOf(dock, entry);
  const works = mine && (dock.mode === "call" || (dock.mode === "chat" && (dock.streaming || dock.sending)));
  return (
    <div className="dock-face" data-face={name} style={{ width: size, height: size }} aria-hidden="true">
      {/* `calm` is Home's quiet way to move: the stage adds the hop, the lean and the voice. */}
      <BotAvatar bot={entry.bot} state={state} size={size} calm={works} />
    </div>
  );
}

const waits = (entry: Entry) => (entry.status.tone === "needs" || entry.status.tone === "answer" ? entry.waiting || 1 : 0);

/** What waits with a bot, as a number on it. Its words are in the button's name. */
export function Badge({ entry }: { entry: Entry }) {
  const count = waits(entry);
  return count ? <span className="dock-badge" data-tone={entry.status.tone} aria-hidden="true">{Math.min(99, count)}</span> : null;
}

export const callIt = (entry: Entry, dock?: Dock) => entry.bot.name + ", " + (dock?.call && dock.caller?.bot.id === entry.bot.id ? "In a call" : entry.status.label);

/** The other bots, to talk with one of them instead. Its faces lie as they will, whatever size the glass has on the way there. */
export function FaceTray({ dock, on, size }: { dock: Dock; on: boolean; size: ReturnType<typeof traySize> }) {
  return (
    <div data-piece="tray" className="dock-piece" data-hit={on || undefined} inert={!on} role="group" aria-label="Choose a bot">
      <div className="dock-tray" data-scrolls={size.scrolls || undefined} style={{ width: size.w, height: size.h }}>
        {dock.entries.map((entry) => (
          <button key={entry.bot.id} type="button" className="dock-mini" aria-label={callIt(entry)} title={entry.bot.name} aria-pressed={entry.bot.id === dock.entry.bot.id} onClick={() => dock.openChat(entry.bot)}>
            <BotAvatar bot={entry.bot} state={entry.pose} size={34} />
            <Badge entry={entry} />
          </button>
        ))}
      </div>
    </div>
  );
}
/** How wide the tray's glass is, and how many rows its faces take. */
export const traySize = (count: number, widest: number) => {
  const row = Math.max(1, Math.min(count, Math.floor((widest - 24) / 44)));
  const rows = Math.ceil(count / row);
  return { w: row * 44 + 24, h: Math.min(4, rows) * 46 + 14, scrolls: rows > 4 };
};

/* ------------------------------------------------------------------ writing */

export function Field({ dock, on, width, switcher, height }: { dock: Dock; on: boolean; /** The width it will have, so its words never wrap while the glass still grows. */ width: number; /** Offers the other bots. */ switcher?: boolean; height: (node: HTMLElement | null) => void }) {
  const input = useRef<HTMLTextAreaElement>(null);
  const { entry, draft, streaming } = dock;
  const ready = !!draft.trim() && !dock.aiOff;
  // The words go in as soon as the window can take them.
  const chatting = dock.mode === "chat";
  useEffect(() => {
    if (chatting) input.current?.focus({ preventScroll: true });
  }, [chatting, entry.bot.id]);
  const key = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void dock.send();
  };
  return (
    <div className="dock-field" ref={height} style={{ width }} inert={!on}>
      {switcher && dock.entries.length > 1 && (
        <button type="button" className="dock-round" aria-label="Choose another bot" title="Choose another bot" aria-expanded={dock.choosing} onClick={() => {
          if (dock.mode === "rest") dock.enter("chat");
          dock.setChoosing(!dock.choosing);
        }}>
          <ChevronsUpDown size={18} aria-hidden="true" />
        </button>
      )}
      {/* At rest only a click opens it, and it takes no words: Chromium gives the focus, and what is typed, back to the last box it knew. */}
      <textarea ref={input} rows={1} value={draft} readOnly={!chatting} tabIndex={chatting ? 0 : -1} placeholder={"Message " + entry.bot.name} aria-label={"Message " + entry.bot.name}
        onClick={() => dock.mode === "rest" && dock.openChat(entry.bot)} onChange={(event) => dock.setDraft(event.target.value)} onKeyDown={key} />
      {streaming && !ready ? (
        <button type="button" className="dock-round solid" aria-label="Stop reply" title="Stop" onClick={dock.stop}>
          <Square size={14} fill="currentColor" strokeWidth={0} aria-hidden="true" />
        </button>
      ) : ready ? (
        <button type="button" className="dock-round solid" aria-label={"Send to " + entry.bot.name} title="Send" disabled={dock.sending} onClick={() => void dock.send()}>
          <ArrowUp size={20} aria-hidden="true" />
        </button>
      ) : (
        <button type="button" className="dock-round solid" aria-label={"Talk with " + entry.bot.name} title="Talk" onClick={() => void dock.talk()}>
          <AudioLines size={20} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ the reply */

/** Whether there is anything to read: a fresh chat shows the field alone. */
export const speaksUp = (dock: Dock) => dock.mode === "chat" && !dock.choosing && (dock.said.length > 0 || dock.streaming || dock.sending || !!dock.note || dock.aiOff || dock.entry.status.tone === "needs");

export function Reply({ dock, width, most, height }: { dock: Dock; width: number; /** The tallest it may grow before it scrolls. */ most: number; height: (node: HTMLElement | null) => void }) {
  const on = speaksUp(dock);
  const list = useRef<HTMLDivElement>(null);
  const { said, live, streaming, entry, note } = dock;
  // Follows the newest words, unless the person scrolled up to read.
  useLayoutEffect(() => {
    const el = list.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 90) el.scrollTop = el.scrollHeight;
  }, [said.length, live, streaming]);
  const needs = entry.status.tone === "needs";
  return (
    <section data-piece="card" className="dock-piece" data-hit={on || undefined} inert={!on} aria-label={"Chat with " + entry.bot.name}>
      <div className="dock-card" ref={height} style={{ width, "--most": most + "px" } as CSSProperties}>
        <header>
          <strong>{entry.bot.name}{dock.title && <small>{dock.title}</small>}</strong>
          <button type="button" className="dock-round small" aria-label="Open in Botkins" title="Open in Botkins" onClick={() => dock.openBotkins()}>
            <ArrowUpRight size={17} aria-hidden="true" />
          </button>
          <button type="button" className="dock-round small" aria-label="Close" title="Close (Esc)" onClick={dock.leave}>
            <X size={17} aria-hidden="true" />
          </button>
        </header>
        <div className="dock-said" ref={list} role="log" aria-live="polite" tabIndex={said.length ? 0 : -1}>
          {said.map((one) => (one.mine ? <p key={one.key} className="dock-mine">{one.text}</p> : <div key={one.key} className="dock-theirs"><RichText text={one.text} /></div>))}
          {(streaming || (dock.sending && said.length > 0)) && (live ? <div className="dock-theirs"><RichText text={live} /></div> : <p className="dock-dots" role="status" aria-label="Working"><i /><i /><i /></p>)}
        </div>
        {needs && (
          <p className="dock-note">
            <span>{entry.status.label === "Needs you" ? entry.bot.name + " needs you" : entry.status.label}</span>
            <button type="button" className="dock-pill" onClick={() => dock.openBotkins()}>Open in Botkins</button>
          </p>
        )}
        {note && (
          <p className="dock-note" role={note.error ? "alert" : "status"} data-error={note.error || undefined}>
            <span>{note.text}</span>
            {note.settings && <button type="button" className="dock-pill" onClick={() => dock.openBotkins({ settings: "Voice" })}>Open Voice settings</button>}
          </p>
        )}
        {dock.aiOff && <AIOffLine review={() => dock.openBotkins()} />}
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ a call */

export function CallPanel({ dock, width, piece = "call" }: { dock: Dock; width: number; /** The glass it lies in, or none when it takes the field's place. */ piece?: string | null }) {
  const { call, asks } = dock;
  const entry = dock.caller ?? dock.entry;
  const on = dock.mode === "call" && !!call;
  const failed = call?.status === "error";
  // A question or an approval comes before the caption: the call may be waiting for it.
  const { first, second } = !call ? { first: "", second: "" } : asks && !failed ? { first: asks.bot.name + " needs you", second: asks.next?.title ?? asks.status.label } : liveLines(call, entry.bot.name);
  const body = (
    <div className="dock-call" style={{ width }} inert={!on} role="region" aria-label="Live voice">
      <Meter level={call?.status === "live" ? call.level : 0} who={call?.speaking} />
      <span className="dock-lines">
        <strong role="status">{first}</strong>
        <small role={failed ? "alert" : undefined} data-error={failed || undefined}>{second}</small>
      </span>
      {!failed && (
        <button type="button" className="dock-round" aria-pressed={!!call?.muted} aria-label={call?.muted ? "Unmute" : "Mute"} title={call?.muted ? "Unmute" : "Mute"} onClick={() => muteLive(!call?.muted)}>
          {call?.muted ? <MicOff size={19} aria-hidden="true" /> : <Mic size={19} aria-hidden="true" />}
        </button>
      )}
      {!failed && asks && <button type="button" className="dock-pill" aria-label={"Open in Botkins: " + asks.bot.name + " needs you"} onClick={() => dock.openBotkins({ chatId: asks.next?.chatId ?? (asks === dock.caller ? call?.chatId : undefined) })}>Open</button>}
      {!failed && !asks && (
        <button type="button" className="dock-round" aria-label="Type a message" title="Type a message" onClick={() => dock.openChat(entry.bot)}>
          <Keyboard size={19} aria-hidden="true" />
        </button>
      )}
      <button type="button" className="dock-round end" aria-label={failed ? "Close" : "End live voice"} title={failed ? "Close" : "End"} onClick={dock.hangUp}>
        {failed ? <X size={19} aria-hidden="true" /> : <PhoneOff size={19} aria-hidden="true" />}
      </button>
    </div>
  );
  return piece ? <section data-piece={piece} className="dock-piece" data-hit={on || undefined}>{body}</section> : body;
}

/** The mark of a call that goes on while the dock rests or shows a chat: it is seen, and one click ends it. `x` and `y` are its middle. */
export function CallMark({ dock, x, y }: { dock: Dock; x: number; y: number }) {
  if (!dock.call || dock.mode === "call" || dock.dragging) return null;
  const failed = dock.call.status === "error", name = dock.caller?.bot.name ?? "";
  return (
    <button type="button" className="dock-mark" data-hit="" style={{ left: x - 15, top: y - 15 }} aria-label={failed ? "Close the call that failed" : "End live voice with " + name} title={failed ? "The call failed. Close it" : "In a call with " + name + ". End it"} onClick={dock.hangUp}>
      {failed ? <X size={15} aria-hidden="true" /> : <PhoneOff size={15} aria-hidden="true" />}
    </button>
  );
}

/** Escape takes one step back: the bot's own words first, then the choices, then the dock closes. */
export function useEscape(dock: Dock) {
  const latest = useRef(dock);
  latest.current = dock;
  useEffect(() => {
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const { mode, call, choosing, setChoosing, leave } = latest.current;
      event.preventDefault();
      if (mode === "call") return void (call?.status === "live" && interruptLive());
      if (choosing && mode === "chat") return setChoosing(false);
      if (mode !== "rest") leave();
    };
    // Another app came to the front: choices nobody took go away. A conversation stays to be read.
    const blur = () => {
      const { mode, draft, said, streaming, sending, note, leave } = latest.current;
      if (mode === "options" || (mode === "chat" && !draft.trim() && !said.length && !streaming && !sending && !note)) leave();
    };
    window.addEventListener("keydown", key);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("blur", blur);
    };
  }, []);
}

/**
 * The focus ring shows once a key was pressed here, and goes when another app comes to the front. A Mac
 * gives a new window's first button the focus by itself, and a dock at rest would wear a ring for no one.
 */
export function useRing() {
  useEffect(() => {
    const keys = document.documentElement.dataset;
    const show = () => void (keys.keys = "");
    const hide = () => void delete keys.keys;
    window.addEventListener("keydown", show, true);
    window.addEventListener("pointerdown", hide, true);
    window.addEventListener("blur", hide);
    return () => {
      window.removeEventListener("keydown", show, true);
      window.removeEventListener("pointerdown", hide, true);
      window.removeEventListener("blur", hide);
      hide();
    };
  }, []);
}

/** Tells the shell when the pointer leaves the glass for the clear room round it, where clicks belong to the app behind. */
export function useHits(at: Dock["at"]) {
  const last = useRef<boolean | undefined>(undefined);
  // The shell takes every click again when the window changes.
  last.current = undefined;
  useEffect(() => {
    const move = (event: globalThis.PointerEvent) => {
      if (event.buttons) return;
      const over = event.target instanceof Element && !!event.target.closest("[data-hit]");
      if (over === last.current) return;
      last.current = over;
      void api.dockHit(over);
    };
    // On Windows a resting window ends where the glass does, and nothing moves in it any more.
    const out = () => {
      if (last.current === false) return;
      last.current = false;
      void api.dockHit(false);
    };
    window.addEventListener("pointermove", move);
    document.documentElement.addEventListener("pointerleave", out);
    return () => {
      window.removeEventListener("pointermove", move);
      document.documentElement.removeEventListener("pointerleave", out);
    };
  }, [at]);
}
