// Goals > Following up: the owner's private follow-ups above their goals (desktop/improvement/following.mjs).
// The phone shows the same rows, words and actions (mobile/src/features/today/FollowingUp.tsx).
import { useEffect, useMemo, useRef, useState } from "react";
import { BellOff, Check, ChevronDown, ChevronRight, Clock, ExternalLink, Link2, Target } from "lucide-react";
import { BotAvatar } from "./Avatar";
import type { ImprovementReadResult } from "./shared/improvement";
import {
  changeLabel, eventLabel, FOLLOWING_EMPTY, followingCommand, followingError, followingView, pendingLabel, promoteToGoal, snoozeChoices, sourceLabel,
  DISCARD_NOTICE, DISCARD_WARNING, storageLabel, UNCONFIRMED_NOTICE,
  type FollowingChange, type FollowingView,
} from "./shared/following";
import { call, outbox, queueNotice } from "./followingOutbox";
import type { BoardItem, State } from "./types";

type Detail = Extract<ImprovementReadResult, { type: "matter" }>;

export default function FollowingUp({ state, goals, openGoal, openChat, fail }: {
  state: State;
  goals: BoardItem[];
  openGoal: (id: string) => void;
  openChat?: (id: string) => void;
  fail: (e: unknown) => void;
}) {
  const part = state.improvement;
  const [openId, setOpenId] = useState("");
  const [detail, setDetail] = useState<Detail | null>(null);
  const [busy, setBusy] = useState("");
  const [confirmStop, setConfirmStop] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState("");
  const [snoozing, setSnoozing] = useState(false);
  const [notice, setNotice] = useState("");
  const [, rerender] = useState(0);
  const hostRef = useRef(part?.hostId);
  hostRef.current = part?.hostId;
  const hostId = part?.hostId;
  // The durable queue changes on this device and on each sync; draw again when it does.
  useEffect(() => outbox.subscribe(() => rerender((n) => n + 1)), []);
  const now = Date.now();
  const goalOptions = useMemo(() => goals.filter((g) => g.kind === "goal" && g.status === "open" && !g.parentGoalId).map((g) => ({ id: g.id, title: g.title })), [goals]);
  const rows = useMemo(
    () => followingView(part, { bots: state.bots, goals: goalOptions, now, hidden: outbox.hidden(hostId) }),
    // `now` moves each render; the rows follow the part and the queue.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [part, state.bots, goalOptions, outbox.entries],
  );
  const waiting = outbox.pending(hostId);

  useEffect(() => {
    setDetail(null);
    setConfirmStop(false);
    setSnoozing(false);
    if (!part || !openId) return;
    let alive = true;
    const hostId = part.hostId;
    window.botkins
      .improvementRead({ version: 1, hostId, type: "matter", matterId: openId })
      .then((res) => {
        // A reply for a computer or row that is no longer shown is dropped.
        if (alive && hostRef.current === hostId && "type" in res && res.type === "matter" && res.matterId === openId) setDetail(res);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [openId, part?.hostId, rows.find((r) => r.matterId === openId)?.revision]);

  if (!part || typeof window.botkins?.improvementMutate !== "function") return null;

  async function change(row: FollowingView, next: FollowingChange, done: string) {
    if (!part || busy) return;
    setBusy(row.matterId);
    setNotice("");
    try {
      const result = await outbox.send(part.hostId, call, followingCommand(part, row, next));
      if (!result) setNotice(outbox.kept() ? "Saved here. It reaches the computer when it is back." : storageLabel(outbox.storage) ?? "Not saved on this device.");
      else if (result.status === "discarded") setNotice(DISCARD_NOTICE);
      else if (result.status === "unconfirmed") setNotice(UNCONFIRMED_NOTICE);
      else {
        const problem = followingError(result);
        setNotice(problem ?? done);
        if (!problem && (next.type === "handle" || next.type === "stop")) setOpenId("");
      }
    } catch (e) {
      fail(e);
    } finally {
      setBusy("");
      setConfirmStop(false);
      setSnoozing(false);
      rerender((n) => n + 1);
    }
  }

  async function promote(row: FollowingView) {
    if (!part || busy || !window.botkins.goalCreate) return;
    setBusy(row.matterId);
    try {
      // The goal is made first, then linked through the queue: one watch, and never a second goal.
      const guard = { hostId: state.remote?.using?.id ?? "local", selection: state.remote?.selection ?? 0 };
      const done = await promoteToGoal(part, row, outbox, { call, createGoal: () => window.botkins.goalCreate!({ title: row.what, category: "other" }, guard) });
      setNotice(done.message);
    } catch (e) {
      fail(e);
    } finally {
      setBusy("");
      rerender((n) => n + 1);
    }
  }

  const open = rows.find((r) => r.matterId === openId);
  const source = detail ? sourceLabel(detail.sourceId, state.chats) : null;
  return (
    <div className="goal-group following-up" aria-label="Following up">
      <div className="goal-group-head">
        <span>Following up</span>
        <small>{rows.length}</small>
      </div>
      {(notice || queueNotice.text) && <p className="following-notice" role="status">{notice || queueNotice.text}</p>}
      {storageLabel(outbox.storage) && (
        <p className="following-notice tone-warning" role="alert">
          {storageLabel(outbox.storage)}{" "}
          {(outbox.storage === "unsaved" || outbox.storage === "unavailable") && (
            <button type="button" className="link-button" onClick={() => void outbox.restore().then(() => rerender((n) => n + 1))}>Retry saving</button>
          )}
        </p>
      )}
      {waiting.length > 0 && (
        <div className="following-queue" role="status">
          <span>{pendingLabel(waiting)}</span>
          <button type="button" className="link-button" disabled={!!busy} onClick={() => void outbox.flush(part.hostId, call).then(() => rerender((n) => n + 1))}>Retry</button>
          <ul className="following-queue-list">
            {waiting.map((e) => (
              <li key={e.cmd.idempotencyKey}>
                <span>{changeLabel(e.cmd, rows)}{e.tries > 0 ? " · tried " + e.tries + (e.tries === 1 ? " time" : " times") : ""}</span>
                {confirmDiscard === e.cmd.idempotencyKey ? (
                  <span className="goal-confirm-actions" role="alertdialog" aria-label="Confirm discard">
                    <span>Discard this change? {DISCARD_WARNING}</span>
                    <button type="button" onClick={() => setConfirmDiscard("")}>Keep</button>
                    <button type="button" className="goal-danger-btn" onClick={() => void outbox.discard(e.cmd.idempotencyKey, e.hostId).then(() => setConfirmDiscard(""))}>Discard</button>
                  </span>
                ) : (
                  <button type="button" className="link-button" disabled={!!busy} onClick={() => setConfirmDiscard(e.cmd.idempotencyKey)}>Discard</button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {!rows.length ? (
        <p className="following-empty">{FOLLOWING_EMPTY}</p>
      ) : (
        <ul className="board-list goal-group-list">
          {rows.map((row) => {
            const bot = state.bots.find((b) => b.id === row.botId);
            const expanded = row.matterId === openId;
            return (
              <li key={row.matterId} className={"board-item" + (expanded ? " open" : "")}>
                <button type="button" className="board-row following-row" aria-expanded={expanded} onClick={() => setOpenId(expanded ? "" : row.matterId)}>
                  {bot ? <BotAvatar bot={bot} size={28} /> : <Clock size={18} />}
                  <span className="board-text">
                    <strong>{row.what}</strong>
                    <span className="board-preview">{row.who} · {row.next}</span>
                  </span>
                  <span className={"following-when tone-" + row.tone}>
                    <small>{row.state}</small>
                    <time dateTime={new Date(row.nextCheckAt).toISOString()}>{row.when}</time>
                  </span>
                  {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                </button>
                {expanded && open && (
                  <div className="following-detail">
                    <dl>
                      <dt>What</dt><dd>{open.what}</dd>
                      <dt>Who</dt><dd>{open.who}</dd>
                      <dt>Next</dt><dd>{open.next}</dd>
                      <dt>When</dt><dd>{open.when} · {open.state}</dd>
                      <dt>Source</dt>
                      <dd>
                        {source?.chatId && openChat && state.chats.some((c) => c.id === source.chatId) ? (
                          <button type="button" className="link-button" onClick={() => openChat(source.chatId!)}>
                            <ExternalLink size={13} /> {source.label}
                          </button>
                        ) : (source?.label ?? "…")}
                      </dd>
                      {open.goalId && (
                        <>
                          <dt>Goal</dt>
                          <dd>
                            <button type="button" className="link-button" onClick={() => openGoal(open.goalId!)}>
                              <Target size={13} /> {open.goalTitle ?? "Linked goal"}
                            </button>
                          </dd>
                        </>
                      )}
                    </dl>
                    {detail && (detail.events?.length || detail.history.length) ? (
                      <ol className="following-history" aria-label="History">
                        {[...(detail.events ?? []).map((e) => ({ at: e.at, text: eventLabel(e, { bots: state.bots, goals: goalOptions, now }) })),
                          ...detail.history.map((h) => ({ at: h.at, text: h.summary }))]
                          .sort((a, b) => a.at - b.at)
                          .map((h, i) => (
                            <li key={i}>
                              <time dateTime={new Date(h.at).toISOString()}>{new Date(h.at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</time> {h.text}
                            </li>
                          ))}
                      </ol>
                    ) : null}
                    {confirmStop ? (
                      <div className="goal-confirm" role="alertdialog" aria-label="Confirm stop tracking">
                        <p>Stop tracking <strong>{open.what}</strong>? {open.who} won't check on it again. Its history stays.</p>
                        <div className="goal-confirm-actions">
                          <button type="button" onClick={() => setConfirmStop(false)} disabled={!!busy}>Cancel</button>
                          <button type="button" className="goal-danger-btn" disabled={!!busy} onClick={() => void change(open, { type: "stop" }, "Stopped tracking.")}>Stop tracking</button>
                        </div>
                      </div>
                    ) : snoozing ? (
                      <div className="following-actions" role="group" aria-label="Snooze until">
                        {snoozeChoices(now).map((c) => (
                          <button key={c.id} type="button" disabled={!!busy} onClick={() => void change(open, { type: "snooze", nextCheckAt: c.at }, "Snoozed.")}>{c.label}</button>
                        ))}
                        <button type="button" className="link-button" onClick={() => setSnoozing(false)}>Cancel</button>
                      </div>
                    ) : (
                      <div className="following-actions">
                        <button type="button" disabled={!!busy} onClick={() => setSnoozing(true)}><Clock size={14} /> Snooze</button>
                        <button type="button" className="primary" disabled={!!busy} onClick={() => void change(open, { type: "handle" }, "Marked handled.")}><Check size={14} /> Mark handled</button>
                        <label className="following-goal">
                          <Link2 size={14} />
                          <select
                            aria-label="Link to a goal"
                            value={open.goalId ?? ""}
                            disabled={!!busy}
                            onChange={(e) => void change(open, { type: "linkGoal", goalId: e.target.value || null }, e.target.value ? "Linked to the goal." : "Unlinked.")}
                          >
                            <option value="">No goal</option>
                            {goalOptions.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
                          </select>
                        </label>
                        {!open.goalId && outbox.promotionUnknown(hostId, open.matterId) && (
                          <button type="button" className="link-button" onClick={() => void outbox.forgetPromotion(part.hostId, open.matterId)}>A goal may already exist. Checked, try again</button>
                        )}
                        {!open.goalId && !outbox.linking(hostId, open.matterId) && !outbox.promotionUnknown(hostId, open.matterId) && window.botkins.goalCreate && (
                          <button type="button" disabled={!!busy} onClick={() => void promote(open)}><Target size={14} /> Make it a goal</button>
                        )}
                        <button type="button" className="goal-delete-btn" disabled={!!busy} onClick={() => setConfirmStop(true)}><BellOff size={14} /> Stop tracking</button>
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
