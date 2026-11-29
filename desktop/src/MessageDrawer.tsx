// The drawer a right-click on a message opens: it rises from the bottom of the chat, over a scrim,
// with two rows of reactions, then the message's groups (messageMenu.ts), then when it was sent.
// A reaction is one click: it is sent and the drawer closes. The twelfth place opens more, and a
// field that takes any emoji (the system's emoji picker or the keyboard) and sends it at once.
// Escape, a click on the scrim, or a choice closes it, and focus goes back where it was.
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Copy, GitFork, MailPlus, Pin, PinOff, Reply, SmilePlus, Square, TextCursor, Volume2, type LucideIcon } from "lucide-react";
import { firstEmoji, MORE_REACTIONS, messageMenuGroups, QUICK_REACTIONS, sentLine, type MessageMenuTarget } from "./messageMenu";
import "./messagedrawer.css";

const ICONS: Record<string, LucideIcon> = { reply: Reply, fork: GitFork, "new-fork": GitFork, unread: MailPlus, copy: Copy, read: Volume2, stop: Square, select: TextCursor };

export default function MessageDrawer({ target, close }: { target: MessageMenuTarget; close: () => void }) {
  const [more, setMore] = useState(false);
  const [typed, setTyped] = useState("");
  const sheet = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const before = useRef<Element | null>(null);
  useEffect(() => {
    before.current = document.activeElement;
    // The drawer itself takes focus, so no reaction looks chosen; Tab goes on to the first one.
    sheet.current?.focus();
    return () => {
      if (before.current instanceof HTMLElement && before.current.isConnected) before.current.focus();
    };
  }, []);
  const react = target.actions.react;
  const run = (action: () => void) => {
    close();
    action();
  };
  const send = (emoji: string) => react && run(() => react(emoji));
  const take = (text: string) => {
    setTyped(text);
    const emoji = firstEmoji(text);
    if (emoji) send(emoji);
  };
  // Tab stays in the drawer while it is open.
  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== "Tab") return;
    const all = [...(sheet.current?.querySelectorAll<HTMLElement>("button:not(:disabled), input") ?? [])];
    const at = all.indexOf(document.activeElement as HTMLElement);
    const next = e.shiftKey ? (at <= 0 ? all.length - 1 : at - 1) : at === all.length - 1 ? 0 : at + 1;
    e.preventDefault();
    all[next]?.focus();
  };
  const face = (emoji: string) => (
    <button key={emoji} type="button" className={"md-face" + (target.mine === emoji ? " chosen" : "")} aria-label={"React " + emoji} aria-pressed={target.mine === emoji} title={emoji} onClick={() => send(emoji)}>
      {emoji}
    </button>
  );
  return (
    <div className="md-layer" onKeyDown={keys}>
      <div className="md-scrim" aria-hidden="true" onMouseDown={close} />
      <div className="md-sheet" role="dialog" aria-modal="true" aria-label="Message" ref={sheet} tabIndex={-1}>
        <i className="md-grabber" aria-hidden="true" />
        {react && (
          <div className="md-faces" role="group" aria-label="React">
            {QUICK_REACTIONS.map(face)}
            <button type="button" className={"md-face md-more" + (more ? " on" : "")} aria-label={more ? "Fewer reactions" : "More reactions"} aria-expanded={more} title="More reactions" onClick={() => setMore(!more)}>
              <SmilePlus size={20} aria-hidden="true" />
            </button>
            {more && MORE_REACTIONS.map(face)}
            {more && (
              <div className="md-any">
                <span>Or any emoji</span>
                <div className="md-any-row">
                  <input ref={field} value={typed} maxLength={64} aria-label="Any emoji" placeholder="Type or pick one" onChange={(e) => take(e.target.value)} />
                  <button
                    type="button"
                    className="md-pick"
                    aria-label="Open the emoji picker"
                    title="Emoji picker"
                    onClick={() => {
                      // The system's picker types into the focused field, which sends what it types.
                      field.current?.focus();
                      void window.botkins.showEmojiPanel?.().catch(() => {});
                    }}
                  >
                    <SmilePlus size={18} aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
        {messageMenuGroups(target).map((group) => (
          <div className="md-group" key={group[0].id}>
            {group.map((item) => {
              const Icon = item.id === "pin" ? (target.pinned ? PinOff : Pin) : (ICONS[item.id] ?? Copy);
              return (
                <button key={item.id} type="button" className="md-row" disabled={item.disabled} onClick={() => run(item.run)}>
                  <Icon size={18} aria-hidden="true" />
                  {item.label}
                </button>
              );
            })}
          </div>
        ))}
        {!!target.time && <p className="md-time">{sentLine(target.time)}</p>}
      </div>
    </div>
  );
}
