import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  FileText,
  Mail,
  MessageCircle,
  Moon,
  Plus,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { BotAvatar } from "./Avatar";
import { HostChip } from "./RemoteHosts";
import A2uiSurface from "./A2uiSurface";
import { panelText } from "./shared/legacyCard";
import { formatDeadlineLabel } from "./shared/feedRanking";
import { teamCan } from "./teamAccess";
import type { BoardItem, Bot, GoalBriefLetter, GoalWorkspaceDetail, State } from "./types";

const formatBytes = (bytes: number) => {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
};

const formatShortDate = (ms?: number | null) => {
  if (!ms || !Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
};

export const hasGoalWorkspaces = (state: State) =>
  typeof window.botkins?.goalRead === "function" &&
  typeof window.botkins?.goalCreate === "function" &&
  (!state.remote?.using || !!state.remote.using.capabilities?.includes("goal-workspaces-v1"));

export default function GoalWorkspace({
  state,
  goal,
  bot,
  boardSubgoals,
  showHost,
  onBack,
  onDeleted,
  onBoardAct,
  startChat,
  fail,
}: {
  state: State;
  goal: BoardItem;
  bot?: Bot;
  boardSubgoals: BoardItem[];
  showHost?: boolean;
  onBack: () => void;
  onDeleted: () => void;
  onBoardAct: (id: string, action: Parameters<typeof window.botkins.boardAct>[1], value?: string) => Promise<string | undefined | void>;
  startChat: (botId: string, text: string, send: boolean, item?: BoardItem) => Promise<void>;
  fail: (e: unknown) => void;
}) {
  const supportsWorkspaces = hasGoalWorkspaces(state);
  const canEdit = teamCan(state, "today", "use");
  const [detail, setDetail] = useState<GoalWorkspaceDetail | null>(null);
  const [loading, setLoading] = useState(supportsWorkspaces);
  const [selectedBriefDate, setSelectedBriefDate] = useState("");
  const [togglingRead, setTogglingRead] = useState(false);

  const [confirmDeleteGoal, setConfirmDeleteGoal] = useState(false);
  const [deletingGoal, setDeletingGoal] = useState(false);
  const [confirmDeleteSubId, setConfirmDeleteSubId] = useState("");

  const [newSubTitle, setNewSubTitle] = useState("");
  const [addingSub, setAddingSub] = useState(false);

  const [newProgress, setNewProgress] = useState("");
  const [addingProgress, setAddingProgress] = useState(false);

  const [filesOpen, setFilesOpen] = useState(false);
  const [editingDoc, setEditingDoc] = useState(false);
  const [docDraft, setDocDraft] = useState("");
  const [savingDoc, setSavingDoc] = useState(false);

  const [noteName, setNoteName] = useState("");
  const [noteText, setNoteText] = useState("");
  const [addingNote, setAddingNote] = useState(false);
  const [showAddNote, setShowAddNote] = useState(false);

  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    setConfirmDeleteGoal(false);
    setConfirmDeleteSubId("");
    setSelectedBriefDate("");
    setEditingDoc(false);
    setShowAddNote(false);
  }, [goal.id]);

  useEffect(() => {
    if (!supportsWorkspaces || !window.botkins?.goalRead) {
      setLoading(false);
      setDetail(null);
      return;
    }
    let alive = true;
    setLoading(true);
    window.botkins
      .goalRead(goal.id, { includeBriefContent: true, progressLimit: 50, notesLimit: 30, filesLimit: 30 })
      .then((res) => {
        if (!alive) return;
        setDetail(res);
        setDocDraft(res.goalMd ?? "");
        if (res.briefs?.length) {
          setSelectedBriefDate((prev) => (prev && res.briefs.some((b) => b.date === prev) ? prev : res.briefs[0].date));
        } else {
          setSelectedBriefDate("");
        }
      })
      .catch((e) => {
        if (alive) fail(e);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [goal.id, goal.updatedAt, goal.progressCount, goal.latestBrief?.latestBriefDate, goal.latestBrief?.latestBriefRead, supportsWorkspaces, reloadTick]);

  const briefs: GoalBriefLetter[] = detail?.briefs ?? [];
  const activeBrief = useMemo(() => {
    if (!briefs.length) return null;
    return briefs.find((b) => b.date === selectedBriefDate) ?? briefs[0];
  }, [briefs, selectedBriefDate]);

  const subgoals = useMemo(() => {
    if (boardSubgoals.length) {
      return [...boardSubgoals].sort((a, b) => (a.status === "done" ? 1 : 0) - (b.status === "done" ? 1 : 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0));
    }
    return (detail?.subgoals ?? []).map((s) => ({
      id: s.id,
      botId: s.botId,
      kind: "goal" as const,
      title: s.title,
      body: s.body ?? "",
      category: s.category,
      status: s.status,
      read: true,
      progressCount: s.progressCount,
      lastProgressAt: s.lastProgressAt ?? undefined,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    }));
  }, [boardSubgoals, detail?.subgoals]);

  const progressEntries = useMemo(() => {
    const entries = detail?.progress?.entries ?? [];
    return [...entries].sort((a, b) => (b.observedAt ?? b.createdAt ?? 0) - (a.observedAt ?? a.createdAt ?? 0));
  }, [detail?.progress?.entries]);

  const deadline = formatDeadlineLabel(goal.deadlineAt, Date.now());
  const study = detail?.study ?? null;

  async function toggleBriefRead(brief: GoalBriefLetter) {
    if (!window.botkins?.goalLetterRead || togglingRead) return;
    setTogglingRead(true);
    try {
      const nextRead = !brief.read;
      const res = await window.botkins.goalLetterRead(goal.id, brief.date, nextRead);
      setDetail((prev) => {
        if (!prev) return prev;
        const nextBriefs = prev.briefs.map((b) =>
          b.date === brief.date ? { ...b, read: res.read, readAt: res.readAt } : b,
        );
        return {
          ...prev,
          briefs: nextBriefs,
          unreadBriefCount: nextBriefs.filter((b) => !b.archived && !b.read).length,
        };
      });
    } catch (e) {
      fail(e);
    } finally {
      setTogglingRead(false);
    }
  }

  async function handleDeleteGoal() {
    if (deletingGoal) return;
    setDeletingGoal(true);
    try {
      await onBoardAct(goal.id, "delete");
      onDeleted();
    } catch (e) {
      fail(e);
      setDeletingGoal(false);
    }
  }

  async function handleAddSubgoal(e: React.FormEvent) {
    e.preventDefault();
    const title = newSubTitle.trim();
    if (!title || !window.botkins?.goalCreate || addingSub) return;
    setAddingSub(true);
    try {
      await window.botkins.goalCreate({
        botId: goal.botId,
        title,
        parentGoalId: goal.id,
        category: goal.category,
      });
      setNewSubTitle("");
      setReloadTick((t) => t + 1);
    } catch (err) {
      fail(err);
    } finally {
      setAddingSub(false);
    }
  }

  async function handleAddProgress(e: React.FormEvent) {
    e.preventDefault();
    const text = newProgress.trim();
    if (!text || !window.botkins?.goalProgressAdd || addingProgress) return;
    setAddingProgress(true);
    try {
      await window.botkins.goalProgressAdd(goal.id, { text, by: "owner" });
      setNewProgress("");
      setReloadTick((t) => t + 1);
    } catch (err) {
      fail(err);
    } finally {
      setAddingProgress(false);
    }
  }

  async function handleSaveDoc() {
    if (!window.botkins?.goalDocSave || savingDoc) return;
    setSavingDoc(true);
    try {
      await window.botkins.goalDocSave(goal.id, docDraft);
      setEditingDoc(false);
      setReloadTick((t) => t + 1);
    } catch (err) {
      fail(err);
    } finally {
      setSavingDoc(false);
    }
  }

  async function handleSaveNote(e: React.FormEvent) {
    e.preventDefault();
    const rel = noteName.trim();
    const text = noteText.trim();
    if (!rel || !text || !window.botkins?.goalNoteSave || addingNote) return;
    setAddingNote(true);
    try {
      const normalized = rel.endsWith(".md") ? rel : `${rel}.md`;
      await window.botkins.goalNoteSave(goal.id, normalized, text);
      setNoteName("");
      setNoteText("");
      setShowAddNote(false);
      setReloadTick((t) => t + 1);
    } catch (err) {
      fail(err);
    } finally {
      setAddingNote(false);
    }
  }

  // Not said again when the letter above it says the same.
  const studyStep = study?.nextStep && study.nextStep !== activeBrief?.nextStep ? study.nextStep : undefined;
  // Where a first entry can be added, the field says so by itself.
  const progressTotal = detail?.progress?.total ?? goal.progressCount ?? 0;
  const canAddHere = canEdit && supportsWorkspaces;

  return (
    <div className="goal-ws" aria-label={`Goal workspace: ${goal.title}`}>
      <div className="goal-ws-nav">
        <button type="button" className="textbutton goal-ws-back" onClick={onBack}>
          <ArrowLeft size={15} /> Goals
        </button>
        <span className="goal-ws-nav-meta">
          {goal.category && <span className="goal-pill">{goal.category}</span>}
          {goal.status === "done" && <span className="goal-pill goal-pill-muted">Done</span>}
          {deadline && (
            <span className={"board-deadline board-deadline-" + deadline.tone}>
              <Clock size={11} /> {deadline.label}
            </span>
          )}
        </span>
      </div>

      <div className="goal-ws-header">
        {bot && <BotAvatar bot={bot} size={36} />}
        <div className="goal-ws-title-wrap">
          <h3>{goal.title}</h3>
          <small>
            {bot?.name ?? "Bot"}
            {showHost && goal.hostName && (
              <>
                {" "}
                <HostChip name={goal.hostName} local={goal.hostId === "local"} />
              </>
            )}
            {goal.lastProgressAt ? ` · Last progress ${formatShortDate(goal.lastProgressAt)}` : ""}
          </small>
        </div>
      </div>

      {goal.body && (
        <div className="panel-prose goal-ws-body">
          <A2uiSurface chatId="" readOnly panel="markdown" surface={panelText(goal.body, "body")} />
        </div>
      )}

      {!!goal.links?.length && (
        <div className="board-links">
          {goal.links.map((l) => (
            <button key={l.url} className="textbutton" onClick={() => window.botkins.openLink(l.url).catch(fail)}>
              <ExternalLink size={14} /> {l.title}
            </button>
          ))}
        </div>
      )}

      <div className="actionrow goal-ws-actions">
        {bot && goal.status === "open" && (
          <button className="primary" onClick={() => startChat(bot.id, `Let's work on my goal "${goal.title}".`, false, goal).catch(fail)}>
            <MessageCircle size={15} /> Discuss
          </button>
        )}
        {goal.status === "open" ? (
          <>
            <button onClick={() => void onBoardAct(goal.id, "done")}>
              <Check size={15} /> Mark done
            </button>
            <button onClick={() => void onBoardAct(goal.id, "notToday")}>
              <Moon size={15} /> Not today
            </button>
          </>
        ) : (
          <button onClick={() => void onBoardAct(goal.id, "reopen")}>
            <RotateCcw size={14} /> Reopen
          </button>
        )}
      </div>

      {activeBrief && (
        <article className={"goal-letter-card" + (activeBrief.read ? "" : " unread")} aria-label="Goal Briefing Letter">
          <div className="goal-letter-head">
            <span className="goal-letter-eyebrow">
              <Mail size={14} />
              <span>Briefing · {activeBrief.date}</span>
              {!activeBrief.read && <i className="goal-chip-dot" role="img" aria-label="Unread" />}
            </span>
          </div>
          {activeBrief.title && activeBrief.title !== goal.title && (
            <h4 className="goal-letter-title">{activeBrief.title}</h4>
          )}
          <div className="panel-prose goal-letter-body">
            <A2uiSurface chatId="" readOnly panel="markdown" surface={panelText(activeBrief.content || activeBrief.preview, "body")} />
          </div>
          {activeBrief.nextStep && (
            <div className="goal-letter-step">
              <small>Next concrete step</small>
              <p>{activeBrief.nextStep}</p>
            </div>
          )}
          <div className="goal-letter-foot">
            {supportsWorkspaces && (
              <button
                type="button"
                className="textbutton"
                disabled={togglingRead}
                onClick={() => void toggleBriefRead(activeBrief)}
              >
                <Check size={14} /> {activeBrief.read ? "Mark unread" : "Mark as read"}
              </button>
            )}
            {briefs.length > 1 && (
              <div className="goal-letter-dates" aria-label="Previous briefing letters">
                {briefs.slice(0, 6).map((b) => (
                  <button
                    key={b.date}
                    type="button"
                    className={"goal-date-chip" + (b.date === activeBrief.date ? " active" : "")}
                    onClick={() => setSelectedBriefDate(b.date)}
                  >
                    {b.date}
                    {!b.read && <i className="goal-chip-dot" aria-label="Unread" />}
                  </button>
                ))}
              </div>
            )}
          </div>
        </article>
      )}

      {study && (study.standing || studyStep) && (
        <section className="goal-section goal-study-card" aria-label="Overnight study state">
          <div className="goal-section-head">
            <h4>
              <BookOpen size={14} /> Study summary
            </h4>
            {study.nextReviewAt && <small>Next review {formatShortDate(study.nextReviewAt)}</small>}
          </div>
          {study.standing && <p className="goal-study-text">{study.standing}</p>}
          {studyStep && (
            <p className="goal-study-step">
              <strong>Next step:</strong> {studyStep}
            </p>
          )}
          {(study.mode || study.focus) && (
            <small className="goal-study-meta">
              {[study.mode, study.focus].filter(Boolean).join(" · ")}
            </small>
          )}
        </section>
      )}

      {!goal.parentGoalId && (
        <section className="goal-section" aria-label="Subgoals">
          <div className="goal-section-head">
            <h4>Subgoals{subgoals.length > 0 && ` (${subgoals.length})`}</h4>
          </div>
          {subgoals.length > 0 ? (
            <ul className="goal-sublist">
              {subgoals.map((sub) => {
                const isDone = sub.status === "done";
                const confirming = confirmDeleteSubId === sub.id;
                return (
                  <li key={sub.id} className={"goal-subrow" + (isDone ? " done" : "")}>
                    <button
                      type="button"
                      className="goal-subcheck"
                      aria-label={isDone ? `Reopen ${sub.title}` : `Mark ${sub.title} done`}
                      aria-pressed={isDone}
                      onClick={() => void onBoardAct(sub.id, isDone ? "reopen" : "done")}
                    >
                      {isDone && <Check size={12} />}
                    </button>
                    <span className="goal-subtitle">
                      <span>{sub.title}</span>
                      {(sub.progressCount ?? 0) > 0 && (
                        <small>{sub.progressCount} {sub.progressCount === 1 ? "log" : "logs"}</small>
                      )}
                    </span>
                    {canEdit && !confirming && (
                      <button
                        type="button"
                        className="goal-sub-del"
                        aria-label={`Delete subgoal ${sub.title}`}
                        onClick={() => setConfirmDeleteSubId(sub.id)}
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                    {confirming && (
                      <span className="goal-sub-confirm">
                        <button type="button" onClick={() => setConfirmDeleteSubId("")}>Cancel</button>
                        <button
                          type="button"
                          className="goal-danger-btn"
                          onClick={() => {
                            setConfirmDeleteSubId("");
                            void onBoardAct(sub.id, "delete").then(() => setReloadTick((t) => t + 1));
                          }}
                        >
                          Delete
                        </button>
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : !(canAddHere && goal.status === "open") && (
            <p className="goal-empty-note">No subgoals yet.</p>
          )}
          {canEdit && supportsWorkspaces && goal.status === "open" && (
            <form className="goal-inline-form" onSubmit={(e) => void handleAddSubgoal(e)}>
              <input
                type="text"
                placeholder="Add a subgoal…"
                value={newSubTitle}
                maxLength={200}
                disabled={addingSub}
                onChange={(e) => setNewSubTitle(e.target.value)}
              />
              <button type="submit" disabled={!newSubTitle.trim() || addingSub}>
                <Plus size={14} /> {addingSub ? "Adding…" : "Add"}
              </button>
            </form>
          )}
        </section>
      )}

      <section className="goal-section" aria-label="Progress log">
        <div className="goal-section-head">
          <h4>Progress log{progressTotal > 0 && ` (${progressTotal})`}</h4>
          {loading && <small>Loading…</small>}
        </div>
        {canEdit && supportsWorkspaces && (
          <form className="goal-inline-form" onSubmit={(e) => void handleAddProgress(e)}>
            <input
              type="text"
              placeholder="Log a concrete step or update…"
              value={newProgress}
              maxLength={1000}
              disabled={addingProgress}
              onChange={(e) => setNewProgress(e.target.value)}
            />
            <button type="submit" className={newProgress.trim() ? "primary" : ""} disabled={!newProgress.trim() || addingProgress}>
              {addingProgress ? "Saving…" : "Log"}
            </button>
          </form>
        )}
        {progressEntries.length > 0 ? (
          <ul className="goal-progress-list">
            {progressEntries.slice(0, 20).map((entry) => (
              <li key={entry.id} className="goal-progress-item">
                <time>{formatShortDate(entry.observedAt ?? entry.createdAt)}</time>
                <span className="goal-progress-text">{entry.text}</span>
              </li>
            ))}
          </ul>
        ) : (
          !loading && !canAddHere && <p className="goal-empty-note">No progress logged yet.</p>
        )}
      </section>

      {supportsWorkspaces && (
        <section className="goal-section" aria-label="Workspace files">
          <button
            type="button"
            className="textbutton goal-files-toggle"
            aria-expanded={filesOpen}
            onClick={() => setFilesOpen((v) => !v)}
          >
            {filesOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <FileText size={14} />
            <span>
              Notes and files
              {detail && detail.notes.files.length + detail.files.files.length > 0 ? ` (${detail.notes.files.length + detail.files.files.length})` : ""}
            </span>
          </button>

          {filesOpen && (
            <div className="goal-files-body">
              <div className="goal-doc-box">
                <div className="goal-section-head">
                  <small>GOAL.md</small>
                  {canEdit && !editingDoc && (
                    <button type="button" className="textbutton" onClick={() => { setDocDraft(detail?.goalMd ?? ""); setEditingDoc(true); }}>
                      Edit
                    </button>
                  )}
                </div>
                {editingDoc ? (
                  <div className="goal-doc-editor">
                    <textarea
                      rows={5}
                      value={docDraft}
                      maxLength={16384}
                      disabled={savingDoc}
                      onChange={(e) => setDocDraft(e.target.value)}
                      placeholder="Write notes, context, or milestones for this goal…"
                    />
                    <div className="goal-confirm-actions">
                      <button type="button" onClick={() => setEditingDoc(false)} disabled={savingDoc}>Cancel</button>
                      <button type="button" className="primary" onClick={() => void handleSaveDoc()} disabled={savingDoc}>
                        {savingDoc ? "Saving…" : "Save GOAL.md"}
                      </button>
                    </div>
                  </div>
                ) : detail?.goalMd?.trim() ? (
                  <div className="panel-prose goal-doc-preview">
                    <A2uiSurface chatId="" readOnly panel="markdown" surface={panelText(detail.goalMd, "body")} />
                  </div>
                ) : (
                  <p className="goal-empty-note">No GOAL.md notes yet.</p>
                )}
              </div>

              <div className="goal-notes-box">
                <div className="goal-section-head">
                  <small>Notes ({detail?.notes.files.length ?? 0})</small>
                  {canEdit && (
                    <button type="button" className="textbutton" onClick={() => setShowAddNote((v) => !v)}>
                      {showAddNote ? "Cancel" : "+ Add note"}
                    </button>
                  )}
                </div>
                {showAddNote && (
                  <form className="goal-note-form" onSubmit={(e) => void handleSaveNote(e)}>
                    <input
                      type="text"
                      placeholder="Note filename (e.g. research.md)"
                      value={noteName}
                      maxLength={80}
                      disabled={addingNote}
                      onChange={(e) => setNoteName(e.target.value)}
                    />
                    <textarea
                      rows={3}
                      placeholder="Note text…"
                      value={noteText}
                      disabled={addingNote}
                      onChange={(e) => setNoteText(e.target.value)}
                    />
                    <button type="submit" className="primary" disabled={!noteName.trim() || !noteText.trim() || addingNote}>
                      {addingNote ? "Saving…" : "Save note"}
                    </button>
                  </form>
                )}
                {detail && detail.notes.files.length > 0 ? (
                  <ul className="goal-file-list">
                    {detail.notes.files.map((f) => (
                      <li key={f.path}>
                        <span>{f.path}</span>
                        <small>{formatBytes(f.bytes)}</small>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="goal-empty-note">No workspace notes yet.</p>
                )}
              </div>

              {detail && detail.files.files.length > 0 && (
                <div className="goal-notes-box">
                  <div className="goal-section-head">
                    <small>Files ({detail.files.files.length} · {formatBytes(detail.files.totalBytes)})</small>
                  </div>
                  <ul className="goal-file-list">
                    {detail.files.files.map((f) => (
                      <li key={f.path}>
                        <span>{f.path}</span>
                        <small>{formatBytes(f.bytes)}</small>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {confirmDeleteGoal ? (
        <div className="goal-confirm" role="alertdialog" aria-label="Confirm goal deletion">
          <p>
            Delete <strong>{goal.title}</strong>?{" "}
            {subgoals.length > 0
              ? `This also removes ${subgoals.length} ${subgoals.length === 1 ? "subgoal" : "subgoals"}, its workspace folder, progress log, and briefing letters.`
              : "This removes its workspace folder, progress log, and briefing letters."}
          </p>
          <div className="goal-confirm-actions">
            <button type="button" onClick={() => setConfirmDeleteGoal(false)} disabled={deletingGoal}>
              Cancel
            </button>
            <button type="button" className="goal-danger-btn" onClick={() => void handleDeleteGoal()} disabled={deletingGoal}>
              {deletingGoal ? "Deleting…" : "Delete goal"}
            </button>
          </div>
        </div>
      ) : canEdit && (
        <button type="button" className="goal-delete-btn" onClick={() => setConfirmDeleteGoal(true)} disabled={deletingGoal}>
          <Trash2 size={14} /> Delete goal…
        </button>
      )}
    </div>
  );
}
