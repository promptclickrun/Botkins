// A face is a control, not a badge (spec pages 7 and 28). Holding a band on Home or pressing the
// avatar in a chat opens one profile for one bot: its context, the plans it draws on, its todos and
// doors to its space, its defaults and its activity. It is a door to one bot's work, not a second
// dashboard: empty groups are left out, and a reading a provider didn't give is unknown, never zero.

import { Activity, Bookmark, Check, ChevronRight, ListChecks, MessageCircle, Pencil, SlidersHorizontal, X } from "lucide-react";
import { useEffect, useMemo, useRef, type KeyboardEvent, type ReactNode } from "react";
import { BotAvatar } from "../Avatar";
import type { AvatarState } from "../botkins";
import { resetText, useNow } from "../ProviderLimits";
import { useProviderUsage } from "../providers";
import { isWorking } from "../shared/childWork";
import { FACE_MOTION, profileTodos, type FaceColors, type FaceStatus } from "../shared/face";
import { WorkDetail } from "../desk/WorkDetail";
import type { Bot, State } from "../types";
import { faceVars } from "./FaceChat";

export default function FaceProfile({ state, bot, colors, status, pose, close, openChat, edit, space, defaults, activity, attention, todos: myTodos, returnFocus }: {
  state: State;
  bot: Bot;
  colors: FaceColors;
  status: FaceStatus;
  pose: AvatarState;
  close: () => void;
  /** Opens the bot's Main chat; left out when the profile was opened from that chat. */
  openChat?: () => void;
  /** Edit bot: character, name, instructions and the rest. */
  edit?: () => void;
  /** The bot's own page: its updates, threads, work and files. */
  space?: () => void;
  /** The bot's own model and reasoning defaults. */
  defaults?: () => void;
  activity?: () => void;
  /** What waits on the person (FaceAttention.tsx): the first thing the profile shows. */
  attention?: ReactNode;
  /** The person's own to-dos, kept with the primary bot. */
  todos?: () => void;
  returnFocus?: HTMLElement | null;
}) {
  const sheet = useRef<HTMLDivElement>(null);
  const closing = useRef(false);
  const main = state.chats.find((c) => c.main && c.botId === bot.id && !c.archived);
  const runs = useMemo(() => (main ? state.runs.filter((r) => r.chatId === main.id) : []), [state.runs, main?.id]);
  // The same list the chat's todo pill shows: the latest turn's, else an unfinished one carried forward.
  const latest = main?.main ? runs.find((r) => r.forkId === main.activeFork) : runs[0];
  const todos = profileTodos(latest?.todos, main?.todos ?? runs.find((r) => r.todos)?.todos);
  const context = main?.context && main.context.limit > 0 ? main.context : undefined;
  const percent = context ? Math.min(100, Math.round((context.current / context.limit) * 100)) : 0;
  const helpers = (state.childWork ?? []).filter((row) => row.chatId === main?.id && isWorking(row));
  const { usage } = useProviderUsage(main?.hostId ?? bot.hostId);
  const now = useNow();
  const plans = (usage ?? []).filter((u) => u.account !== "api-key" && u.limits.some((l) => l.primary || l.percentUsed !== undefined || l.percentRemaining !== undefined)).slice(0, 3);

  useEffect(() => {
    sheet.current?.querySelector<HTMLElement>(".face-profile-close")?.focus({ preventScroll: true });
    return () => {
      if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    };
  }, []);

  const dismiss = () => {
    if (closing.current) return;
    closing.current = true;
    const layer = sheet.current?.parentElement;
    if (!layer || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return close();
    layer.setAttribute("data-closing", "");
    window.setTimeout(close, FACE_MOTION.panel * 0.6);
  };
  const leave = (run: () => void) => {
    close();
    run();
  };
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    } else if (event.key === "Tab") {
      const items = [...(sheet.current?.querySelectorAll<HTMLElement>("button, a[href], input, textarea, select") ?? [])].filter((el) => el.checkVisibility() && !el.closest("[inert]") && !el.matches(":disabled"));
      const first = items[0], last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    }
  };

  const ring = 2 * Math.PI * 22;
  // From a chat it lies over that chat's work and gives it back; from Home it is a sheet of its own.
  return (
    <WorkDetail title="Bot profile" close={close} style={faceVars(colors)} alone={(content) => (
      <div className="face-profile-layer" onKeyDown={key} style={faceVars(colors)}>
        <div className="face-profile-scrim" onClick={dismiss} aria-hidden="true" />
        <div ref={sheet} className="face-profile" role="dialog" aria-modal="true" aria-labelledby="face-profile-name">
          <header className="face-profile-top">
            <span>Bot profile</span>
            <button type="button" className="face-profile-close" aria-label="Close profile" onClick={dismiss}><X size={19} aria-hidden="true" /></button>
          </header>
          {content}
        </div>
      </div>
    )}>
      <div className="face-profile-hero">
        <span className="face-profile-art" data-face-profile-art aria-hidden="true">
          <BotAvatar bot={bot} state={pose} size={84} />
        </span>
        <div className="face-profile-who">
          <h2 id="face-profile-name">{bot.name}</h2>
          <p><span className={"face-profile-dot tone-" + status.tone} aria-hidden="true" />{status.label}{bot.role ? " · " + bot.role : ""}</p>
        </div>
        {edit && <button type="button" className="face-round" aria-label={"Edit " + bot.name} title="Edit bot" onClick={() => leave(edit)}><Pencil size={17} aria-hidden="true" /></button>}
      </div>
      <div className="face-profile-body">
        {attention}
        {(context || helpers.length > 0) && (
          <section className="face-profile-pair" aria-label="This chat">
            {context && (
              <div className="face-profile-context">
                <h3>Context</h3>
                <div className="face-ring-row">
                  <svg viewBox="0 0 52 52" width="52" height="52" role="img" aria-label={percent + "% of the context window used"}>
                    <circle cx="26" cy="26" r="22" className="face-ring-track" />
                    <circle cx="26" cy="26" r="22" className="face-ring-fill" strokeDasharray={ring} strokeDashoffset={ring * (1 - percent / 100)} />
                    <text x="26" y="26">{percent}%</text>
                  </svg>
                  <small className="face-num">{compact(context.current)}<br />of {compact(context.limit)}</small>
                </div>
              </div>
            )}
            {helpers.length > 0 && (
              <div className="face-profile-helpers">
                <h3>Helpers</h3>
                <p className="face-num">{helpers.length} working</p>
              </div>
            )}
          </section>
        )}
        {plans.length > 0 && (
          <section aria-label="Plans">
            {plans.map((plan) => {
              const limit = plan.limits.find((l) => l.primary) ?? plan.limits[0];
              const used = limit.percentUsed ?? (limit.percentRemaining !== undefined ? 100 - limit.percentRemaining : undefined);
              return (
                <div key={plan.provider} className="face-plan">
                  <div className="face-plan-line">
                    <strong>{plan.plan ?? plan.name}</strong>
                    <small className="face-num">
                      {used === undefined ? "Unknown" : Math.round(100 - used) + "% left"}
                      {limit.resetAt ? " · resets " + resetText(limit.resetAt, now, true) : ""}
                    </small>
                  </div>
                  <div className="face-plan-bar" role="meter" aria-label={(plan.plan ?? plan.name) + " " + limit.label}
                    aria-valuemin={0} aria-valuemax={100} aria-valuenow={used === undefined ? undefined : Math.round(used)}
                    aria-valuetext={used === undefined ? "Unknown" : Math.round(used) + "% used"}>
                    {used !== undefined && <i style={{ width: Math.max(2, used) + "%" }} />}
                  </div>
                </div>
              );
            })}
          </section>
        )}
        {todos.length > 0 && (
          <section aria-label="Todos">
            <ul className="face-todos">
              {todos.slice(0, 6).map((todo) => (
                <li key={todo.id} data-status={todo.status}>
                  <span className="face-check" aria-hidden="true">{todo.status === "done" && <Check size={13} strokeWidth={3} />}</span>
                  <span>{todo.title}</span>
                  <span className="visually-hidden">{todo.status === "done" ? ", done" : todo.status === "in_progress" ? ", in progress" : ""}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
        <section className="face-profile-doors" aria-label="More">
          {openChat && <Door icon={<MessageCircle size={18} />} title="Main chat" line={"Continue with " + bot.name} run={() => leave(openChat)} />}
          {space && <Door icon={<Bookmark size={18} />} title={bot.name + "’s space"} line="Updates, threads, work and goals" run={() => leave(space)} />}
          {myTodos && <Door icon={<ListChecks size={18} />} title="My to-dos" line="Your own list, with reminders" run={() => leave(myTodos)} />}
          {defaults && <Door icon={<SlidersHorizontal size={18} />} title="Bot defaults" line="Model and reasoning" run={() => leave(defaults)} />}
          {activity && <Door icon={<Activity size={18} />} title="Activity log" line="Recent runs and their steps" run={() => leave(activity)} />}
        </section>
      </div>
    </WorkDetail>
  );
}

function Door({ icon, title, line, run }: { icon: ReactNode; title: string; line: string; run: () => void }) {
  return (
    <button type="button" className="face-door" onClick={run}>
      <span aria-hidden="true">{icon}</span>
      <span><strong>{title}</strong><small>{line}</small></span>
      <ChevronRight size={17} aria-hidden="true" />
    </button>
  );
}

const compact = (n: number) => (n >= 1e6 ? +(n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n));
