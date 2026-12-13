import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Pin, PinOff, Plus } from "lucide-react";
import { BotAvatar, botActivity } from "./Avatar";
import { desktopCarouselRef } from "./botRowOrder";
import { inboxBots, inboxViewer } from "./inboxView";
import { storageKey } from "./storage";
import type { Bot, State } from "./types";

// Only local presentation state. Don't reorder a computer's primary bot, change other start
// screens or send the identities of bots on one computer to another through Settings.
export function useInboxList(state: State, name: "order" | "cleared") {
  const key = storageKey(`inbox.${name}.${inboxViewer(state)}`);
  const read = (): string[] => {
    try {
      const data = JSON.parse(localStorage.getItem(key) ?? "[]");
      if (Array.isArray(data)) return data.filter(value => typeof value === "string");
    } catch { /* Storage is optional. */ }
    return [];
  };
  const [values, setValues] = useState(read);
  useEffect(() => {
    const refresh = (e: StorageEvent) => { if (e.key === key) setValues(read()); };
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, [key]);
  return [values, (next: string[]) => {
    setValues(next);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* Keep the in-memory view. */ }
  }] as const;
}

export default function InboxBots({ state, openMain, fail, allBots, newBot }: {
  state: State;
  allBots?: () => void;
  newBot?: () => void;
  openMain: (bot: Bot) => Promise<void> | void;
  fail: (error: unknown) => void;
}) {
  const [order, save] = useInboxList(state, "order");
  const { all, shown } = inboxBots(state, order);
  const [busy, setBusy] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const dragged = useRef<Bot | null>(null);
  const [over, setOver] = useState<Bot>();
  const solo = shown.length === 1;
  // The roster also includes bots without Main chat access and the Hidden filter.
  if (!shown.length && !allBots && !newBot) return null;

  async function act(bot: Bot, pin = false) {
    if (busy && (pin || busy === bot.id)) return;
    setBusy(bot.id);
    try {
      if (pin) await window.botkins.setBotFlags(bot.id, { pinned: !bot.pinned });
      else await openMain(bot);
    } catch (e) { fail(e); }
    finally { setBusy(current => current === bot.id ? "" : current); }
  }
  function move(bot: Bot, to: number) {
    const from = shown.findIndex(b => b.id === bot.id);
    if (from < 0 || to < 0 || to >= shown.length || from === to) return;
    const refs = shown.map(b => desktopCarouselRef(b, state));
    refs.splice(to, 0, ...refs.splice(from, 1));
    // Retain slots for computers temporarily out of view.
    const visible = new Set(refs);
    let i = 0;
    save([...order.map(ref => visible.has(ref) ? refs[i++] : ref), ...refs.slice(i)]);
  }
  const label = (b: Bot) => b.hostName ? `${b.name}, ${b.hostName}` : b.name;
  return <section aria-label="Your bots">
    <div className="inbox-title inbox-bots-title"><h2>Your bots</h2>
      {!!all.length && <button type="button" className="inbox-link" aria-label="Edit pinned bots" onClick={() => dialog.current?.showModal()}>Edit <Pin size={15} /></button>}
      {allBots && <button type="button" className="inbox-link inbox-all-bots" onClick={allBots}>All bots <ChevronRight size={15} /></button>}
    </div>
    {!shown.length && newBot && <button type="button" className="btn" onClick={newBot}><Plus size={16} />New bot</button>}
    <div className="inbox-roster" data-solo={solo}>
      {shown.map((bot, i) => <button type="button" className="inbox-bot" key={bot.id} aria-busy={busy === bot.id}
        aria-label={`${bot.name}, Main chat${bot.hostName ? `, ${bot.hostName}` : ""}`} title={`${label(bot)} · Main chat`}
        aria-keyshortcuts={solo ? undefined : "Alt+ArrowLeft Alt+ArrowRight"}
        onKeyDown={e => {
          if (!e.altKey || !["ArrowLeft", "ArrowRight"].includes(e.key)) return;
          e.preventDefault();
          move(bot, i + (e.key === "ArrowLeft" ? -1 : 1));
        }}
        draggable={!solo} data-over={over?.id === bot.id || undefined}
        onDragStart={e => { dragged.current = bot; e.dataTransfer.effectAllowed = "move"; }}
        onDragOver={e => { if (dragged.current) { e.preventDefault(); setOver(bot); } }}
        onDragEnd={() => { dragged.current = null; setOver(undefined); }}
        onDrop={e => { if (dragged.current) { e.preventDefault(); move(dragged.current, i); } }}
        onClick={() => void act(bot)}>
        <BotAvatar bot={bot} size={solo ? 88 : 60} state={botActivity(state, bot.id)} />
        <span className="inbox-item-text"><strong>{bot.name}</strong><small>{[solo && bot.role, bot.hostName].filter(Boolean).join(" · ")}</small></span>
        {solo && <span className="inbox-main-link">Main <ChevronRight size={16} /></span>}
      </button>)}
    </div>
    <dialog ref={dialog} className="inbox-pins" aria-label="Edit pinned bots">
      <div className="inbox-title"><h2>Your bots</h2><button type="button" className="inbox-link" onClick={() => dialog.current?.close()}>Done</button></div>
      <p>Pin the bots you want here. Without pins, you’ll see one bot per computer.</p>
      {[...shown, ...all.filter(b => !shown.includes(b))].map((bot, i) => <div className="inbox-pin" key={bot.id}>
        <BotAvatar bot={bot} size={40} />
        <span className="inbox-item-text"><strong>{bot.name}</strong><small>{bot.hostName || bot.role}</small></span>
        {i < shown.length && !solo && <>
          <button type="button" className="inbox-tool" aria-label={`Move ${label(bot)} earlier`} disabled={!i} onClick={() => move(bot, i - 1)}><ChevronLeft size={18} /></button>
          <button type="button" className="inbox-tool" aria-label={`Move ${label(bot)} later`} disabled={i === shown.length - 1} onClick={() => move(bot, i + 1)}><ChevronRight size={18} /></button>
        </>}
        <button type="button" className="inbox-tool" aria-label={`${bot.pinned ? "Unpin" : "Pin"} ${label(bot)}`} aria-pressed={!!bot.pinned}
          disabled={!!busy} onClick={() => void act(bot, true)}>{bot.pinned ? <PinOff size={17} /> : <Pin size={17} />}</button>
      </div>)}
    </dialog>
  </section>;
}
