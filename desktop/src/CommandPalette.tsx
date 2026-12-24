// The command palette (⌘K / Ctrl+K, or Search on the menu): one field that finds
// bots, threads, messages, channels, flows, places and Settings, and "@bot prompt" starts a
// thread with that bot at once. The plain logic is shared/commandPalette.ts.
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Bot as BotIcon, Clock, CornerDownLeft, FolderClosed, MessageSquare, MessagesSquare, Search, Settings2, SquarePen, type LucideIcon } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { KIND_TITLES, paletteResults, quickThread, type PaletteItem, type PaletteKind, type PaletteSource } from "./shared/commandPalette";
import type { Bot, Chat } from "./types";
import { useHistorySearch } from "./windowHistory";
import "./palette.css";

const ICONS: Record<PaletteKind, LucideIcon> = {
  bot: BotIcon,
  thread: MessagesSquare,
  message: MessageSquare,
  project: FolderClosed,
  routine: Clock,
  place: ArrowRight,
  setting: Settings2,
};

export default function CommandPalette({
  open,
  close,
  source,
  chats,
  bots,
  pick,
  startThread,
}: {
  open: boolean;
  close: () => void;
  source: PaletteSource;
  chats: Chat[];
  bots: Bot[];
  /** Opens what was picked; the palette closes first. */
  pick: (item: PaletteItem) => void;
  /** "@bot prompt": a new thread with that bot, the prompt sent. Left out for a person who may not chat: "@" then only searches. */
  startThread?: (botId: string, prompt: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (open && !d.open) {
      setQuery("");
      setActive(0);
      d.showModal();
      field.current?.focus();
    } else if (!open && d.open) d.close();
  }, [open]);

  const canStart = !!startThread;
  const quick = useMemo(() => quickThread(query, source.bots, canStart), [query, source.bots, canStart]);
  const hits = useHistorySearch(chats, open && !query.trim().startsWith("@") ? query : "", true);
  const items = useMemo(() => paletteResults(query, source, canStart, hits), [query, source, canStart, hits]);
  // The quick thread is the first row while it is typed; Enter runs it.
  const rows = quick ? 1 + items.length : items.length;
  const at = Math.min(active, Math.max(0, rows - 1));
  useEffect(() => {
    list.current?.querySelector<HTMLElement>("[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
  }, [at, rows]);

  function run(index: number) {
    if (quick && index === 0) {
      close();
      startThread?.(quick.botId, quick.prompt);
      return;
    }
    const item = items[index - (quick ? 1 : 0)];
    if (!item) return;
    // A bot picked while "@name" is typed fills in the name, ready for the message.
    if (canStart && item.kind === "bot" && query.trimStart().startsWith("@")) {
      const bot = source.bots.find((b) => b.id === item.target);
      if (bot) {
        setQuery("@" + bot.name.replace(/\s+/g, "") + " ");
        field.current?.focus();
        return;
      }
    }
    close();
    pick(item);
  }

  const botOf = (id: string) => bots.find((b) => b.id === id);
  let lastHead = quick ? KIND_TITLES.bot : "";
  return (
    <dialog
      ref={dialog}
      className="palette"
      aria-label="Search Botkins"
      onClose={close}
      onClick={(e) => {
        if (e.target === dialog.current) close();
      }}
    >
      <div className="palette-field">
        <Search size={17} aria-hidden="true" />
        <input
          ref={field}
          value={query}
          placeholder={canStart ? "Search, or @bot to start a thread" : "Search"}
          aria-label="Search bots, threads, messages, channels and settings"
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-list"
          aria-activedescendant={rows ? "palette-row-" + at : undefined}
          spellCheck={false}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((n) => (rows ? (Math.min(n, rows - 1) + 1) % rows : 0));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((n) => (rows ? (Math.min(n, rows - 1) - 1 + rows) % rows : 0));
            } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              run(at);
            }
          }}
        />
        <kbd>esc</kbd>
      </div>
      <ul ref={list} id="palette-list" className="palette-list" role="listbox" aria-label="Results">
        {quick && (
          <>
            <li className="palette-group" role="presentation">
              New thread
            </li>
            <li id="palette-row-0" role="option" aria-selected={at === 0} className="palette-row" onMouseMove={() => setActive(0)} onClick={() => run(0)}>
              <span className="palette-icon">{botOf(quick.botId) ? <BotAvatar bot={botOf(quick.botId)!} size={22} /> : <BotIcon size={16} />}</span>
              <span className="palette-text">
                <span className="palette-title">Ask {quick.botName}</span>
                <span className="palette-detail">{quick.prompt}</span>
              </span>
              <CornerDownLeft size={14} className="palette-enter" aria-hidden="true" />
            </li>
          </>
        )}
        {items.map((item, i) => {
          const index = i + (quick ? 1 : 0);
          const group = item.group ?? KIND_TITLES[item.kind];
          const head = group !== lastHead ? group : "";
          lastHead = group;
          const Icon = item.group === "Start" ? SquarePen : ICONS[item.kind];
          const bot = item.kind === "bot" ? botOf(item.target) : undefined;
          return (
            <li key={item.key} role="presentation" className="palette-item">
              {head && <div className="palette-group">{head}</div>}
              <div id={"palette-row-" + index} role="option" aria-selected={at === index} className="palette-row" onMouseMove={() => setActive(index)} onClick={() => run(index)}>
                <span className="palette-icon">{bot ? <BotAvatar bot={bot} size={22} /> : <Icon size={16} />}</span>
                <span className="palette-text">
                  <span className="palette-title">{item.title}</span>
                  {item.detail && <span className="palette-detail">{item.detail}</span>}
                </span>
                {at === index && <CornerDownLeft size={14} className="palette-enter" aria-hidden="true" />}
              </div>
            </li>
          );
        })}
        {!rows && <li className="palette-empty" role="presentation">{canStart && query.trimStart().startsWith("@") ? "No bot by that name" : "Nothing found"}</li>}
      </ul>
    </dialog>
  );
}
