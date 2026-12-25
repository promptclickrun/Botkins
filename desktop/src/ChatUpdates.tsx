// Updates kept out of the conversation (shared/chatUpdates.ts): the panel the pill under the face
// opens, and the same list in the chat's Activity. Each row opens to the card the chat would draw.
import { Bell, ChevronDown, ChevronUp, ListChecks, type LucideIcon, MessageSquare, Repeat, Workflow, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { BotAvatar } from "./Avatar";
import { ago } from "./shared/askCard";
import type { Listed, UpdateKind } from "./shared/chatUpdates";
import type { Bot, Message } from "./types";
import "./chatUpdates.css";

const ICONS: Record<UpdateKind, LucideIcon> = { bot: MessageSquare, agent: MessageSquare, task: ListChecks, flow: Workflow, routine: Repeat, alert: Bell };

function UpdateRow({ one, bots, open, onClick }: { one: Listed<Message>; bots: readonly Bot[]; open: boolean; onClick: () => void }) {
  const { kind, who, botId, title, line } = one.update;
  const bot = bots.find((b) => b.id === botId);
  const Icon = ICONS[kind];
  const Mark = open ? ChevronUp : ChevronDown;
  return (
    <button type="button" className="update-row" aria-expanded={open} onClick={onClick}>
      {bot ? <BotAvatar bot={bot} size={28} /> : <span className="update-mark" aria-hidden="true"><Icon size={15} /></span>}
      <span className="update-text">
        <strong>{title}</strong>
        <small>{[who, one.message.time ? ago(one.message.time) : ""].filter(Boolean).join(" · ")}</small>
        {!!line && line !== title && <span>{line}</span>}
      </span>
      <Mark size={16} aria-hidden="true" />
    </button>
  );
}

/** The updates, each opening to its card. One is open at a time. */
export function UpdateList({ items, bots, card }: { items: readonly Listed<Message>[]; bots: readonly Bot[]; card: (one: Listed<Message>) => ReactNode }) {
  const [open, setOpen] = useState<number>();
  return (
    <ul className="update-list">
      {items.map((one) => (
        <li key={one.index}>
          <UpdateRow one={one} bots={bots} open={open === one.index} onClick={() => setOpen((now) => (now === one.index ? undefined : one.index))} />
          {open === one.index && <div className="update-card">{card(one)}</div>}
        </li>
      ))}
    </ul>
  );
}

/** What a pill under the face opens: one glass panel over the chat, with its title and Close. */
export function PillPanel({ open, title, close, children }: { open: boolean; title: string; close: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const leave = useRef(close);
  leave.current = close;
  // Escape and a press outside close it; focus goes in, and back to where it was.
  useEffect(() => {
    if (!open) return;
    const from = document.activeElement as HTMLElement | null;
    if (!panel.current?.contains(from)) panel.current?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      leave.current();
    };
    const press = (event: PointerEvent) => {
      const at = event.target as Element;
      // Its pill closes it itself, and another opens its own; a menu or dialog a card opened is part of it.
      if (!panel.current?.contains(at) && !at.closest?.(".face-pills, dialog, [role='dialog'], [role='menu'], [role='listbox']")) leave.current();
    };
    addEventListener("keydown", key);
    addEventListener("pointerdown", press, true);
    return () => {
      removeEventListener("keydown", key);
      removeEventListener("pointerdown", press, true);
      if (from?.isConnected) from.focus();
    };
  }, [open]);
  const closes = "Close " + title[0]!.toLowerCase() + title.slice(1);
  return (
    <div ref={panel} className="updates-panel" hidden={!open} role="dialog" aria-label={title} tabIndex={-1}>
      <header>
        <h3>{title}</h3>
        <button type="button" aria-label={closes} title={closes} onClick={close}><X size={16} aria-hidden="true" /></button>
      </header>
      <div className="updates-scroll">{children}</div>
    </div>
  );
}

/** The updates and what else waits, in the panel their pill opens. */
export function UpdatesPanel({ open, list, items, earlier, bots, card, close }: {
  /** Closed it stays in the page, out of sight, so a half-written answer is still there. */
  open: boolean;
  /** What waits outside this chat (face/FaceAttention.tsx), answered or opened from here. */
  list?: ReactNode;
  items: readonly Listed<Message>[];
  /** What came too, but isn't counted: answered in the chat, or a routine's with their notifications off. */
  earlier: readonly Listed<Message>[];
  bots: readonly Bot[];
  card: (one: Listed<Message>) => ReactNode;
  close: () => void;
}) {
  return (
    <PillPanel open={open} title="Updates" close={close}>
      {list}
      <UpdateList items={items} bots={bots} card={card} />
      {earlier.length > 0 && <h4>Earlier</h4>}
      <UpdateList items={earlier} bots={bots} card={card} />
      {!list && !items.length && !earlier.length && <p className="updates-none">Nothing new. Earlier updates are in Activity.</p>}
    </PillPanel>
  );
}
