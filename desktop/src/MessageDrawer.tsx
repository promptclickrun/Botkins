// The drawer a right-click on a message opens: it rises from the bottom of the chat, over a scrim,
// with two rows of reactions, then the message's groups (messageMenu.ts), then when it was sent.
// A reaction is one click: it is sent and the drawer closes. The twelfth place opens more, and a
// field that takes any emoji (the system's emoji picker or the keyboard) and sends it at once.
// Escape, a click on the scrim, or a choice closes it, and focus goes back where it was.
import { Fragment, useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  Activity,
  AlertCircle,
  AlignLeft,
  Bell,
  Target,
  CalendarClock,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Copy,
  FileCode2,
  FileText,
  GitFork,
  ImageDown,
  MailPlus,
  MessageSquare,
  Pin,
  Pencil,
  PinOff,
  Reply,
  SmilePlus,
  Square,
  TextCursor,
  Volume2,
  type LucideIcon,
} from "lucide-react";
import { COPY_FORMATS, type CopyFormat } from "./shared/messageExport";
import { firstEmoji, MORE_REACTIONS, messageMenuGroups, QUICK_REACTIONS, sentLine, type MessageMenuTarget } from "./messageMenu";
import { defaultCustomReminder, localDay, reminderPresets, validateReminderDateTime, type ReminderWhen } from "./messageReminder";
import "./messagedrawer.css";

const ICONS: Record<string, LucideIcon> = {
  "save-card-image": ImageDown,
  activity: Activity,
  edit: Pencil,
  reply: Reply,
  remind: Bell,
  track: Target,
  fork: GitFork,
  "new-fork": GitFork,
  unread: MailPlus,
  copy: Copy,
  read: Volume2,
  stop: Square,
  select: TextCursor,
};

const FORMAT_ICONS: Record<CopyFormat, LucideIcon> = {
  markdown: FileCode2,
  imessage: MessageSquare,
  pdf: FileText,
  txt: AlignLeft,
};

const HOLD_MS = 350;

export default function MessageDrawer({ target, close }: { target: MessageMenuTarget; close: () => void }) {
  const [view, setView] = useState<"menu" | "remind">("menu");
  const [more, setMore] = useState(false);
  const [typed, setTyped] = useState("");
  const [showFormats, setShowFormats] = useState(false);
  const [customDate, setCustomDate] = useState(() => defaultCustomReminder().date);
  const [customTime, setCustomTime] = useState(() => defaultCustomReminder().time);
  const [remindError, setRemindError] = useState("");
  const [savingRemind, setSavingRemind] = useState(false);
  const sheet = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const before = useRef<Element | null>(null);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const heldRef = useRef(false);
  useEffect(() => {
    before.current = document.activeElement;
    // The drawer itself takes focus, so no reaction looks chosen; Tab goes on to the first one.
    sheet.current?.focus();
    return () => {
      if (holdTimer.current) clearTimeout(holdTimer.current);
      if (before.current instanceof HTMLElement && before.current.isConnected) before.current.focus();
    };
  }, []);
  const clearHold = () => {
    if (holdTimer.current) {
      clearTimeout(holdTimer.current);
      holdTimer.current = null;
    }
  };
  const startHold = () => {
    heldRef.current = false;
    clearHold();
    holdTimer.current = setTimeout(() => {
      holdTimer.current = null;
      heldRef.current = true;
      setShowFormats(true);
    }, HOLD_MS);
  };
  const react = target.actions.react;
  const remind = target.actions.remind;
  const run = (action: () => void) => {
    close();
    action();
  };
  const openRemind = () => {
    const def = defaultCustomReminder();
    setCustomDate(def.date);
    setCustomTime(def.time);
    setRemindError("");
    setView("remind");
    requestAnimationFrame(() => sheet.current?.focus());
  };
  const submitReminder = async (when: ReminderWhen) => {
    if (!remind || savingRemind) return;
    const check = validateReminderDateTime(when.date, when.time);
    if (!check.ok) {
      setRemindError(check.error);
      return;
    }
    setSavingRemind(true);
    setRemindError("");
    try {
      await remind.schedule(when);
      close();
    } catch (err) {
      setRemindError(String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));
    } finally {
      setSavingRemind(false);
    }
  };
  const send = (emoji: string) => {
    if (!react) return;
    if (target.mine === emoji && !window.confirm("Remove your reaction?")) return;
    run(() => react(target.mine === emoji ? "" : emoji));
  };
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
      if (view === "remind") {
        setView("menu");
        setRemindError("");
      } else {
        close();
      }
      return;
    }
    if (e.key !== "Tab") return;
    const all = [...(sheet.current?.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)") ?? [])];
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
  if (view === "remind" && remind) {
    const presets = reminderPresets();
    const minDate = localDay(new Date());
    return (
      <div className="md-layer" onKeyDown={keys}>
        <div className="md-scrim" aria-hidden="true" onMouseDown={close} />
        <div className="md-sheet" role="dialog" aria-modal="true" aria-label="Remind me" ref={sheet} tabIndex={-1}>
          <i className="md-grabber" aria-hidden="true" />
          <div className="md-remind-head">
            <button type="button" className="md-back" onClick={() => setView("menu")} disabled={savingRemind}>
              <ChevronLeft size={16} aria-hidden="true" />
              Back
            </button>
            <span className="md-remind-title">Remind me</span>
            <span className="md-remind-spacer" aria-hidden="true" />
          </div>
          {remind.preview && <p className="md-remind-quote">“{remind.preview}”</p>}
          <div className="md-group" role="group" aria-label="Quick reminder times">
            {presets.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="md-row"
                disabled={savingRemind}
                onClick={() => void submitReminder({ date: preset.date, time: preset.time })}
              >
                <Clock size={18} aria-hidden="true" />
                <span className="md-row-label">{preset.label}</span>
                <span className="md-row-hint">{preset.detail}</span>
              </button>
            ))}
          </div>
          <form
            className="md-group md-custom"
            onSubmit={(e) => {
              e.preventDefault();
              void submitReminder({ date: customDate, time: customTime });
            }}
          >
            <div className="md-custom-head">
              <CalendarClock size={16} aria-hidden="true" />
              <span>Pick date &amp; time</span>
            </div>
            <div className="md-custom-fields">
              <label className="md-custom-field">
                <span>Date</span>
                <input
                  type="date"
                  value={customDate}
                  min={minDate}
                  disabled={savingRemind}
                  onChange={(e) => {
                    setCustomDate(e.target.value);
                    if (remindError) setRemindError("");
                  }}
                />
              </label>
              <label className="md-custom-field">
                <span>Time</span>
                <input
                  type="time"
                  value={customTime}
                  disabled={savingRemind}
                  onChange={(e) => {
                    setCustomTime(e.target.value);
                    if (remindError) setRemindError("");
                  }}
                />
              </label>
            </div>
            {remindError && <p className="md-remind-error" role="alert">{remindError}</p>}
            <button type="submit" className="btn primary md-custom-submit" disabled={savingRemind || !customDate || !customTime}>
              {savingRemind ? "Setting reminder…" : "Set reminder"}
            </button>
          </form>
          <p className="md-time">
            {remind.autoDelete === false
              ? "Creates a one-time routine to remind you about this message."
              : "Creates a one-time routine that deletes itself after reminding you."}
          </p>
        </div>
      </div>
    );
  }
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
              const Icon = item.id === "pin"
                ? (target.pinned ? PinOff : Pin)
                : item.id === "activity" && item.tone === "danger"
                  ? AlertCircle
                  : (ICONS[item.id] ?? Copy);
              const copyFormat = item.id === "copy" ? target.actions.copyFormat : undefined;
              if (copyFormat) {
                return (
                  <Fragment key={item.id}>
                    <div className="md-copy-row">
                      <button
                        type="button"
                        className="md-row md-copy-main"
                        disabled={item.disabled}
                        onPointerDown={(e) => {
                          if (e.button !== 0 || item.disabled) return;
                          startHold();
                        }}
                        onPointerUp={clearHold}
                        onPointerLeave={clearHold}
                        onPointerCancel={clearHold}
                        onClick={() => {
                          if (heldRef.current) {
                            heldRef.current = false;
                            return;
                          }
                          run(item.run);
                        }}
                      >
                        <Icon size={18} aria-hidden="true" />
                        <span className="md-row-label">{item.label}</span>
                        {!showFormats && <span className="md-row-hint">Hold for formats</span>}
                      </button>
                      <button
                        type="button"
                        className={"md-copy-toggle" + (showFormats ? " open" : "")}
                        aria-label={showFormats ? "Hide copy formats" : "Show copy formats"}
                        aria-expanded={showFormats}
                        title="Copy format options"
                        disabled={item.disabled}
                        onClick={() => setShowFormats((open) => !open)}
                      >
                        {showFormats ? <ChevronUp size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
                      </button>
                    </div>
                    {showFormats && (
                      <div className="md-formats" role="group" aria-label="Copy formats">
                        {COPY_FORMATS.map((fmt) => {
                          const FmtIcon = FORMAT_ICONS[fmt.id];
                          return (
                            <button
                              key={fmt.id}
                              type="button"
                              className="md-row md-format-row"
                              onClick={() => run(() => copyFormat(fmt.id))}
                            >
                              <FmtIcon size={16} aria-hidden="true" />
                              <span className="md-format-text">
                                <span className="md-format-label">{fmt.label}</span>
                                <span className="md-format-desc">{fmt.description}</span>
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </Fragment>
                );
              }
              const isRemind = item.id === "remind";
              return (
                <button
                  key={item.id}
                  type="button"
                  className={"md-row" + (item.tone === "danger" ? " danger" : "")}
                  disabled={item.disabled}
                  onClick={() => (isRemind ? openRemind() : run(item.run))}
                >
                  <Icon size={18} aria-hidden="true" />
                  <span className="md-row-label">{item.label}</span>
                  {item.subtitle && <span className={"md-row-hint" + (item.tone === "danger" ? " danger" : "")}>{item.subtitle}</span>}
                  {(item.id === "activity" || isRemind) && <ChevronRight size={15} className="md-row-chevron" aria-hidden="true" />}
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
