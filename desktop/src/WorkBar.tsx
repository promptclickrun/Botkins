// What Projects, Tasks and Flows share: the row under a page's title with the one primary button and
// the bot filter chips, then one quiet line about the page; the things that need the person; and a
// list that folds. The page's name, menu and way back are the frame's (src/face/FacePage.tsx).
import { useState, type ReactNode } from "react";
import { ChevronDown, Plus } from "lucide-react";
import { BotAvatar } from "./Avatar";
import RequestPanel from "./RequestPanel";
import { canReview, TaskReviewCard } from "./TaskReview";
import { useWorkDecisions } from "./useInboxDay";
import type { BotTask, State } from "./types";
import "./work.css";

/** What these pages know about the person, and the way from one to another. */
export type WorkNav = {
  member?: boolean;
  workflows?: boolean;
  routines?: boolean;
  /** Opens Tasks. */
  tasks: () => void;
};

export function WorkBar({ add, filters, lede }: {
  add?: { label: string; run: () => void };
  /** The bot filter chips. */
  filters?: ReactNode;
  /** One quiet line about what the page lists. */
  lede?: ReactNode;
}) {
  return (
    <header className="work-bar">
      {(add || filters) && <div className="work-controls">
        {filters && <div className="work-filters">{filters}</div>}
        {add && (
          <button type="button" className="face-pill" data-primary="" onClick={add.run}>
            <Plus size={16} aria-hidden="true" />
            {add.label}
          </button>
        )}
      </div>}
      {lede && <p className="work-lede">{lede}</p>}
    </header>
  );
}

/**
 * A group's rows, folded after `limit` behind "Show n more" so a long list stays one screen.
 * The rows are `.group-row`s, so the fold button sits in the card as one more row.
 */
export function Folded({ rows, limit = 6 }: { rows: ReactNode[]; limit?: number }) {
  const [open, setOpen] = useState(false);
  // One hidden row is not worth a button: fold only when it hides two or more.
  const folds = rows.length > limit + 1;
  return (
    <>
      {folds && !open ? rows.slice(0, limit) : rows}
      {folds && (
        <button type="button" className="group-row work-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show fewer" : "Show " + (rows.length - limit) + " more"}
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      )}
    </>
  );
}

/**
 * "Needs you": the requests bots are waiting on and the tasks that wait for review or are stuck,
 * above these pages. Stage gates need the pipeline controls on Tasks.
 */
export function WorkNeeds({
  state,
  openChat,
  openTask,
  fail,
}: {
  state: State;
  openChat: (chatId: string) => void;
  /** Opens a task: its dialog on Tasks, or Tasks from elsewhere. */
  openTask: (task: BotTask) => void;
  fail: (e: unknown) => void;
}) {
  const { tasks, requests } = useWorkDecisions(state);
  if (!requests.length && !tasks.length) return null;
  const bot = (id?: string | null) => state.bots.find((b) => b.id === id);
  const rows = [
    ...requests.map((r) => {
      const b = bot(r.botId);
      const chat = !r.nodeJob && state.chats.find((c) => c.id === r.chatId);
      return (
        <div className="group-row work-needs-row" key={JSON.stringify(["request", r.hostId, r.id, r.time])}>
          {b && <BotAvatar bot={b} size={36} />}
          <RequestPanel req={r} count={1} bot={r.sourceBotName || b?.name || r.botName || r.hostName || "Your bot"} botInfo={b} />
          {chat && <button type="button" className="btn soft small" onClick={() => openChat(chat.id)}>Open chat</button>}
        </div>
      );
    }),
    ...tasks.map((t) => {
      const b = bot(t.botId);
      return (
        <div className="group-row work-needs-row" key={"t" + t.id}>
          {b ? <BotAvatar bot={b} size={36} /> : <span className="work-avatar-blank" aria-hidden="true" />}
          {canReview(state, t) ? (
            <TaskReviewCard key={JSON.stringify([t.hostId, t.id, t.runId ?? t.updatedAt])} task={t} fail={fail} />
          ) : <button type="button" className="row-main work-needs-open" onClick={() => openTask(t)}>
            <span className="row-title">{t.title}</span>
            <span className={"row-sub" + (t.status === "blocked" ? " work-problem" : "")}>
              {(b?.name ?? (t.assignee?.kind === "person" ? "You" : "Anyone")) + " · "}
              {t.status === "blocked"
                ? "Stuck" + (t.problem ? " · " + t.problem : "")
                : t.status === "review"
                  ? "Task ready for review"
                  : "Assigned to you"}
            </span>
          </button>}
          <button type="button" className="btn soft small" aria-label={"Open " + t.title} onClick={() => openTask(t)}>
            Open
          </button>
        </div>
      );
    }),
  ];
  return (
    <section className="page-section" aria-label="Needs you">
      <h2 className="group-label">Needs you · {rows.length}</h2>
      <div className="group work-avatars">
        <Folded rows={rows} limit={4} />
      </div>
    </section>
  );
}

/** The bot filter as chips: All bots, then each bot with its face. */
export function BotChips({ bots, value, change }: { bots: State["bots"]; value: string; change: (botId: string) => void }) {
  return (
    <div className="chip-row" role="group" aria-label="Filter by bot">
      <button type="button" className="chip" aria-pressed={!value} onClick={() => change("")}>
        All bots
      </button>
      {bots.map((b) => (
        <button type="button" key={b.id} className="chip with-face" aria-pressed={value === b.id} onClick={() => change(b.id)}>
          <BotAvatar bot={b} size={20} />
          {b.name}
        </button>
      ))}
    </div>
  );
}
