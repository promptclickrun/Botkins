import AlertActions from "./AlertActions";
import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, Clock, ExternalLink, HelpCircle, Mail, MessageCircle, Moon, Plus, RotateCcw, Sparkles, Target, ThumbsDown, ThumbsUp, X } from "lucide-react";
import { BotAvatar } from "./Avatar";
import GoalWorkspace, { hasGoalWorkspaces } from "./GoalWorkspace";
import FollowingUp from "./FollowingUp";
import { HostChip } from "./RemoteHosts";
import A2uiSurface from "./A2uiSurface";
import { panelSurface, panelText } from "./shared/legacyCard";
import { formatDeadlineLabel, rankBoardItems } from "./shared/feedRanking";
import { useAsk } from "./Pages";
import { teamCan } from "./teamAccess";
import type { BoardItem, Bot, CardProvenance, ProvenanceSource, State } from "./types";
import type { SpaceSummary } from "./spaces";
import "./board.css";

type Kind = BoardItem["kind"];
const tabs: { kind: Kind; label: string; empty: string; ask: string }[] = [
  {
    kind: "feed",
    label: "Feed",
    empty: "Nothing yet. Ask a bot for posts.",
    ask: "Post a few things to my Today feed that you think I'd find useful right now. Use board_post.",
  },
  {
    kind: "idea",
    label: "Ideas",
    empty: "No ideas yet. Ask a bot for some.",
    ask: "Suggest a few ideas on my Today board for things I could do this week. Use board_post with kind idea.",
  },
  {
    kind: "goal",
    label: "Goals",
    empty: "No goals yet. Set one with a bot.",
    ask: "Help me set two or three goals and add them to my Today board with board_post and kind goal. Ask me what matters first.",
  },
];
/** Cards drawn at first; Show more adds as many again. */
const BOARD_PAGE = 30;
const reasons = ["Not relevant", "Too frequent", "Already knew", "Wrong timing"];
export const categories = ["health", "relationships", "finance", "career", "interests", "productivity", "other"];
const RETIRED_REASONS: Record<string, string> = {
  expired: "Expired",
  task_done: "Task done",
  task_cancelled: "Task cancelled",
  event_passed: "Event passed",
};
const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "now";
  if (m < 60) return m + "m";
  const h = Math.round(m / 60);
  return h < 24 ? h + "h" : new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

const hasFeedBrief = (state: State) =>
  typeof window.botkins?.feedBrief === "function" &&
  typeof window.botkins?.setFeedBrief === "function" &&
  (!state.remote?.using || !!state.remote.using.capabilities?.includes("feed-brief-v1"));

function sourceTime(src: ProvenanceSource): string {
  const ms = src.type === "tool" ? src.at : src.type === "chat" ? src.messageTime : undefined;
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function sourceLabel(src: ProvenanceSource): string {
  if (src.type === "tool") return src.tool || "Tool";
  if (src.type === "chat") return "Chat";
  if (src.type === "import") return src.file ? `Imported (${src.provider}): ${src.file}` : `Imported (${src.provider})`;
  if (src.type === "legacy") return src.file ? `${src.file}:${src.line}` : "Saved note";
  const count = Array.isArray(src.from) ? src.from.length : 0;
  return count === 1 ? "Derived from 1 note" : count > 1 ? `Derived from ${count} notes` : "Derived";
}

function verifiedSourceUrl(src: ProvenanceSource): string | undefined {
  if (src.type !== "tool" || typeof src.url !== "string") return undefined;
  const trimmed = src.url.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : undefined;
}

function hasProvenance(provenance?: CardProvenance): provenance is CardProvenance {
  return Boolean(provenance && (provenance.rationale?.trim() || provenance.evidence?.length));
}

function retiredLabel(reason?: string) {
  if (!reason) return "Retired";
  return "Retired (" + (RETIRED_REASONS[reason] ?? reason) + ")";
}

function FeedBriefBar({ state, fail }: { state: State; fail: (e: unknown) => void }) {
  const canEdit = teamCan(state, "today", "use");
  const initialText = state.remote?.using ? "" : (state.feedBrief?.text ?? "");
  const [savedText, setSavedText] = useState(initialText);
  const [draft, setDraft] = useState(initialText);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  const dirtyRef = useRef(false);
  const dirty = draft.trim() !== savedText.trim();
  dirtyRef.current = dirty;

  const remoteId = state.remote?.using?.id ?? "local";
  const rev = state.feedBriefRevision ?? 0;

  useEffect(() => {
    let alive = true;
    window.botkins
      .feedBrief()
      .then((res) => {
        if (!alive) return;
        const next = res?.text ?? "";
        setSavedText(next);
        if (!dirtyRef.current) setDraft(next);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [remoteId, rev]);

  useEffect(() => {
    if (!state.remote?.using && state.feedBrief) {
      const next = state.feedBrief.text ?? "";
      setSavedText(next);
      if (!dirtyRef.current) setDraft(next);
    }
  }, [state.remote?.using, state.feedBrief?.text, state.feedBrief?.updatedAt]);

  async function save() {
    if (!canEdit || saving) return;
    setSaving(true);
    setStatus("");
    try {
      const res = await window.botkins.setFeedBrief(draft);
      const next = res?.text ?? draft.trim();
      setSavedText(next);
      setDraft(next);
      setStatus("Saved.");
    } catch (e) {
      fail(e);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="feed-brief" role="group" aria-label="Topics important to you">
      <div className="feed-brief-head">
        <label htmlFor="desktop-feed-brief" className="feed-brief-label">
          Topics important to you
        </label>
        {status && (
          <span className="feed-brief-status" role="status">
            {status}
          </span>
        )}
      </div>
      <div className="feed-brief-row">
        <textarea
          id="desktop-feed-brief"
          className="feed-brief-input"
          rows={2}
          maxLength={2000}
          disabled={!canEdit || saving}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            if (status) setStatus("");
          }}
          placeholder="Add to what your bots know. For example, more space news, less celebrity coverage."
        />
        {canEdit && (dirty || saving) && (
          <button type="button" className="primary feed-brief-save" disabled={saving} onClick={() => void save()}>
            {saving ? "Saving…" : "Save"}
          </button>
        )}
      </div>
    </div>
  );
}

/** Today's Feed, Ideas and Goals: what bots post, ranked by usefulness in the last 3 days, with the person's answers. */
export default function BoardPanel({
  state,
  startChat,
  openChat,
  fail,
  cards,
  only,
  showHost,
  targetSpace,
  bot: ownBot,
  everyone,
  focus,
  startGoal,
  openCard,
}: {
  state: State;
  /** Opens a chat: a Following up row's source. */
  openChat?: (id: string) => void;
  /** A space's cards (spaces.read). Left out, the cards of Today's board. */
  cards?: BoardItem[];
  /** A Feed, Ideas or Goals space shows its one kind, without the tabs. */
  only?: Kind;
  /** Unified merged built-in space: tag each card with its source computer. */
  showHost?: boolean;
  /** When viewing a merged built-in space, routes empty-state card creation to the host in use (or lets the user pick). */
  targetSpace?: SpaceSummary;
  /** On a bot's own page: `cards` are this bot's, and what is added here is for it. */
  bot?: Bot;
  /** With `bot`: this page also has what belongs to no one bot, the person's topics and Following up. */
  everyone?: boolean;
  /** A card to open as the list appears. */
  focus?: string;
  /** Starts with the New goal form open. */
  startGoal?: boolean;
  /** Opens a card that isn't in this list. */
  openCard?: (id: string) => void;
  /** Starts a chat with a bot. With `item`, the message carries that Today item, and the chat shows a card for it. */
  startChat: (botId: string, text: string, send: boolean, item?: BoardItem) => Promise<void>;
  fail: (e: unknown) => void;
}) {
  const [picked, setKind] = useState<Kind>("feed");
  const kind = only ?? picked;
  const board = cards ?? state.board ?? [];
  const focused = focus ? board.find((i) => i.id === focus) : undefined;
  const [openId, setOpenId] = useState(focused && focused.kind !== "goal" ? focused.id : "");
  const [selectedGoalId, setSelectedGoalId] = useState(focused?.kind === "goal" ? focused.id : "");
  const [creatingGoal, setCreatingGoal] = useState(!!startGoal);
  const [newGoalTitle, setNewGoalTitle] = useState("");
  const [newGoalCategory, setNewGoalCategory] = useState("productivity");
  const [savingNewGoal, setSavingNewGoal] = useState(false);
  const [provenanceId, setProvenanceId] = useState("");
  const [finished, setFinished] = useState(!!focused && focused.status !== "open");
  const [limit, setLimit] = useState(BOARD_PAGE);
  const [why, setWhy] = useState("");
  const mergedSources = targetSpace?.merged?.sources ?? [];
  const defaultMergedHost =
    (state.remote?.settingsHost && mergedSources.some((s) => s.hostId === state.remote?.settingsHost)
      ? state.remote.settingsHost
      : undefined) ??
    (mergedSources.some((s) => s.hostId === "local") ? "local" : undefined) ??
    (mergedSources.length === 1 ? mergedSources[0].hostId : "");
  const [pickedHost, setPickedHost] = useState(defaultMergedHost);
  const activeMergedHost = mergedSources.length
    ? (pickedHost && mergedSources.some((s) => s.hostId === pickedHost) ? pickedHost : defaultMergedHost)
    : "";

  // Pin each card's initial read state for the current visit so opening/reading a card never jumps list order mid-visit.
  const visitKey = `${kind}:${finished ? "done" : "open"}:${targetSpace?.id ?? "today"}`;
  const readSnapshotRef = useRef<{ key: string; map: Map<string, boolean> }>({ key: "", map: new Map() });
  if (readSnapshotRef.current.key !== visitKey) {
    readSnapshotRef.current = { key: visitKey, map: new Map() };
  }

  const now = Date.now();
  const subgoalsByParent = useMemo(() => {
    const map = new Map<string, BoardItem[]>();
    // A subgoal another bot added still shows under its goal.
    for (const item of ownBot ? (state.board ?? []) : board) {
      if (item.kind === "goal" && item.parentGoalId) {
        const list = map.get(item.parentGoalId) ?? [];
        list.push(item);
        map.set(item.parentGoalId, list);
      }
    }
    return map;
  }, [board, ownBot, state.board]);

  const items = useMemo(() => {
    const filtered = board.filter(
      (i) =>
        i.kind === kind &&
        (kind !== "goal" || !i.parentGoalId) &&
        (finished ? i.status !== "open" : i.status === "open" && !((i.snoozedUntil ?? 0) > now)),
    );
    if (finished) {
      return [...filtered].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    }
    const snapshot = readSnapshotRef.current.map;
    for (const item of filtered) {
      if (!snapshot.has(item.id)) snapshot.set(item.id, Boolean(item.read));
    }
    if (kind === "feed" || kind === "idea") {
      return rankBoardItems(filtered, { now, readSnapshot: snapshot });
    }
    return [...filtered].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }, [board, kind, finished, visitKey]);

  const groupedGoals = useMemo(() => {
    if (kind !== "goal") return [];
    const byCat = new Map<string, BoardItem[]>();
    for (const item of items) {
      const cat = item.category && categories.includes(item.category) ? item.category : "other";
      const list = byCat.get(cat) ?? [];
      list.push(item);
      byCat.set(cat, list);
    }
    return categories
      .filter((c) => byCat.has(c))
      .map((c) => ({ category: c, label: c[0].toUpperCase() + c.slice(1), items: byCat.get(c)! }));
  }, [items, kind]);

  const selectedGoal = useMemo(
    () => (kind === "goal" && selectedGoalId ? board.find((i) => i.id === selectedGoalId && i.kind === "goal") ?? null : null),
    [board, kind, selectedGoalId],
  );

  const counts = Object.fromEntries(
    tabs.map((t) => [
      t.kind,
      board.filter((i) => {
        if (i.kind !== t.kind || i.status !== "open" || (i.snoozedUntil ?? 0) > now) return false;
        if (t.kind === "goal") {
          if (i.parentGoalId) return false;
          return !i.read || Boolean(i.latestBrief && !i.latestBrief.latestBriefRead);
        }
        return !i.read;
      }).length,
    ]),
  );
  const tab = tabs.find((t) => t.kind === kind)!;
  const primary = ownBot ??
    (activeMergedHost ? state.bots.find((b) => (b.hostId ?? "local") === activeMergedHost) : undefined) ??
    state.bots[0];
  const canCreateGoal = kind === "goal" && !finished && hasGoalWorkspaces(state) && teamCan(state, "today", "use") && Boolean(primary);
  // A card opened by a link is read, and in view.
  useEffect(() => {
    if (!focused) return;
    if (!focused.read) void act(focused.id, "read");
    document.querySelector(".board-item.open")?.scrollIntoView({ block: "nearest" });
  }, []);
  const dialogs = useAsk();
  const act = (id: string, action: Parameters<typeof window.botkins.boardAct>[1], value?: string) => window.botkins.boardAct(id, action, value).catch(fail);
  async function remove(item: BoardItem) {
    if ((await dialogs.ask({ title: `Delete “${item.title}”?`, confirm: "Delete", danger: true })) !== null) await act(item.id, "delete");
  }
  function toggle(item: BoardItem) {
    setWhy("");
    setOpenId(openId === item.id ? "" : item.id);
    if (!item.read) void act(item.id, "read");
  }
  function openGoal(item: BoardItem) {
    setSelectedGoalId(item.id);
    if (!item.read) void act(item.id, "read");
  }
  async function handleCreateGoal(e: React.FormEvent) {
    e.preventDefault();
    const title = newGoalTitle.trim();
    if (!title || !primary || !window.botkins?.goalCreate || savingNewGoal) return;
    setSavingNewGoal(true);
    try {
      const spaceId = mergedSources.find((source) => source.hostId === activeMergedHost)?.spaceId ?? targetSpace?.id;
      const created = await window.botkins.goalCreate({
        ...(ownBot ? { botId: ownBot.id } : spaceId ? { spaceId } : primary.hostId ? { botId: primary.id } : {}),
        title,
        category: newGoalCategory,
      });
      setNewGoalTitle("");
      setCreatingGoal(false);
      if (created?.id) setSelectedGoalId(created.id);
    } catch (err) {
      fail(err);
    } finally {
      setSavingNewGoal(false);
    }
  }
  return (
    <section className="live-panel today-panel wide board-panel" aria-label={only ? tab.label : "Feed, Ideas and Goals"}>
      <div className="board-head">
        {only ? <span /> : <div className="chip-row board-tabs" role="tablist" aria-label="Board">
          {tabs.map((t) => (
            <button
              key={t.kind}
              role="tab"
              className="chip"
              aria-selected={kind === t.kind}
              aria-pressed={kind === t.kind}
              onClick={() => {
                setKind(t.kind);
                setOpenId("");
                setSelectedGoalId("");
                setProvenanceId("");
              }}
            >
              {t.label}
              {!!counts[t.kind] && <span className="board-count">{counts[t.kind]}</span>}
            </button>
          ))}
        </div>}
        <div className="board-head-actions">
          {canCreateGoal && !selectedGoal && (
            <button
              type="button"
              className="link-button"
              onClick={() => setCreatingGoal((v) => !v)}
            >
              <Plus size={14} /> New goal
            </button>
          )}
          {!selectedGoal && (
            <button className="link-button board-finished" aria-pressed={finished} onClick={() => setFinished(!finished)}>
              {finished ? "Show open" : "Show finished"}
            </button>
          )}
        </div>
      </div>
      {kind === "feed" && (!ownBot || everyone) && hasFeedBrief(state) && <FeedBriefBar state={state} fail={fail} />}
      {creatingGoal && canCreateGoal && !selectedGoal && (
        <form className="goal-create-bar" onSubmit={(e) => void handleCreateGoal(e)}>
          <input
            type="text"
            placeholder="Goal title…"
            value={newGoalTitle}
            maxLength={200}
            disabled={savingNewGoal}
            onChange={(e) => setNewGoalTitle(e.target.value)}
          />
          <select
            aria-label="Goal category"
            value={newGoalCategory}
            disabled={savingNewGoal}
            onChange={(e) => setNewGoalCategory(e.target.value)}
          >
            {categories.map((c) => (
              <option key={c} value={c}>
                {c[0].toUpperCase() + c.slice(1)}
              </option>
            ))}
          </select>
          <button type="submit" className="primary" disabled={!newGoalTitle.trim() || savingNewGoal}>
            {savingNewGoal ? "Adding…" : "Add"}
          </button>
          <button type="button" onClick={() => setCreatingGoal(false)} disabled={savingNewGoal}>
            Cancel
          </button>
        </form>
      )}
      {kind === "goal" && !finished && !selectedGoal && !showHost && (!ownBot || everyone) && state.improvement && (
        <FollowingUp state={state} goals={ownBot ? (state.board ?? []) : board} openGoal={(id) => (openCard && !board.some((i) => i.id === id) ? openCard(id) : setSelectedGoalId(id))} openChat={openChat} fail={fail} />
      )}
      {selectedGoal ? (
        <GoalWorkspace
          state={state}
          goal={selectedGoal}
          bot={state.bots.find((b) => b.id === selectedGoal.botId)}
          boardSubgoals={subgoalsByParent.get(selectedGoal.id) ?? []}
          showHost={showHost}
          onBack={() => setSelectedGoalId("")}
          onDeleted={() => setSelectedGoalId("")}
          onBoardAct={act}
          startChat={startChat}
          fail={fail}
        />
      ) : !items.length ? (
        <div className="board-empty">
          <p>{finished ? "Nothing finished yet." : tab.empty}</p>
          {!finished && mergedSources.length > 1 && (
            <label className="board-host-pick">
              <span>Computer</span>
              <select value={activeMergedHost} onChange={(e) => setPickedHost(e.target.value)}>
                {!activeMergedHost && <option value="">Choose computer…</option>}
                {mergedSources.map((src) => (
                  <option key={src.hostId} value={src.hostId}>
                    {src.hostId === "local" ? src.hostName + " (this computer)" : src.hostName}
                  </option>
                ))}
              </select>
            </label>
          )}
          {!finished && primary && (!mergedSources.length || !!activeMergedHost) && (
            <button className="link-button" onClick={() => startChat(primary.id, tab.ask, false).catch(fail)}>
              <Sparkles size={15} /> Ask {primary.name}
            </button>
          )}
        </div>
      ) : kind === "goal" ? (
        <div className="goal-groups" aria-label="Goals grouped by category">
          {groupedGoals.map((group) => (
            <div key={group.category} className="goal-group">
              <div className="goal-group-head">
                <span>{group.label}</span>
                <small>{group.items.length}</small>
              </div>
              <ul className="board-list goal-group-list">
                {group.items.map((item) => {
                  const bot = state.bots.find((b) => b.id === item.botId);
                  if (!bot) return null;
                  const subs = subgoalsByParent.get(item.id) ?? [];
                  const subCount = subs.length || item.subgoalCount || 0;
                  const subDone = subs.filter((s) => s.status === "done").length;
                  const progressCount = item.progressCount ?? 0;
                  const brief = item.latestBrief;
                  const unreadLetter = Boolean(brief && !brief.latestBriefRead);
                  const deadline = formatDeadlineLabel(item.deadlineAt, now);
                  return (
                    <li key={item.id} className="board-item">
                      <button className="board-row goal-list-row" onClick={() => openGoal(item)}>
                        <BotAvatar bot={bot} size={32} />
                        <span className="board-text">
                          <A2uiSurface readOnly panel="label" chatId="" surface={panelText(item.title, "h3")} />
                          <small className="goal-row-meta">
                            <span>{bot.name}</span>
                            {showHost && item.hostName && (
                              <HostChip name={item.hostName} local={item.hostId === "local"} />
                            )}
                            {subCount > 0 && (
                              <span>{subs.length ? `${subDone}/${subCount} subgoals` : `${subCount} subgoals`}</span>
                            )}
                            {progressCount > 0 && (
                              <span>{progressCount} {progressCount === 1 ? "log" : "logs"}</span>
                            )}
                            {brief && (
                              <span className={"goal-letter-pill" + (unreadLetter ? " unread" : "")}>
                                <Mail size={11} /> {unreadLetter ? "New letter" : `Letter · ${brief.latestBriefDate}`}
                              </span>
                            )}
                            {deadline && (
                              <span className={"board-deadline board-deadline-" + deadline.tone}>
                                <Clock size={11} /> {deadline.label}
                              </span>
                            )}
                          </small>
                        </span>
                        {(unreadLetter || !item.read) && <i className="board-unread" aria-label="Unread" />}
                        <ChevronRight size={16} className="goal-row-chevron" aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      ) : (
        <><ul className="board-list">
          {items.slice(0, Math.max(limit, items.findIndex((i) => i.id === focus) + 1)).map((item) => {
            const bot = state.bots.find((b) => b.id === item.botId);
            if (!bot) return null;
            const open = openId === item.id;
            const deadline = formatDeadlineLabel(item.deadlineAt, now);
            const provenance = hasProvenance(item.provenance) ? item.provenance : null;
            const provOpen = provenanceId === item.id;
            const alert = item.alert?.runId ? item.alert : undefined;
            const links = open && !!item.links?.length && (
              <div className="board-links">
                {item.links.map((l) => (
                  <button key={l.url} className="textbutton" onClick={() => window.botkins.openLink(l.url).catch(fail)}>
                    <ExternalLink size={14} /> {l.title}
                  </button>
                ))}
              </div>
            );
            const sources = open && provenance && (alert || provOpen) && (
              <div className="board-provenance-drawer" role="region" aria-label="Why this appeared">
                {provenance.rationale && <p className="board-provenance-rationale">{provenance.rationale}</p>}
                {!!provenance.evidence?.length && (
                  <ul className="board-provenance-sources">
                    {provenance.evidence.map((src, idx) => {
                      const url = verifiedSourceUrl(src);
                      const time = sourceTime(src);
                      const label = sourceLabel(src) + (time ? ` (${time})` : "");
                      return (
                        <li key={`${src.type}-${idx}`}>
                          {url ? (
                            <button type="button" className="textbutton" onClick={() => window.botkins.openLink(url).catch(fail)}>
                              <ExternalLink size={12} /> {label}
                            </button>
                          ) : <span>{label}</span>}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            );
            return (
              <li key={item.id} className={"board-item" + (open ? " open" : "")}>
                <button className="board-row" aria-expanded={open} onClick={() => toggle(item)}>
                  <BotAvatar bot={bot} size={34} />
                  <span className="board-text">
                    <small>
                      {bot.name}
                      {showHost && item.hostName && (
                        <>
                          {" "}
                          <HostChip name={item.hostName} local={item.hostId === "local"} />
                        </>
                      )}
                      {item.kind === "goal" && item.category ? " · " + item.category : ""}
                      {item.source ? " · " + item.source : ""}
                      {item.answer === "yes" ? " · Said yes" : item.answer === "goal" ? " · Became a goal" : ""}
                      {item.status === "done" && item.kind === "goal" ? " · Done" : ""}
                      {item.status === "retired" ? " · " + retiredLabel(item.retiredReason) : ""}
                      {deadline && !(open && alert) && (
                        <>
                          {" "}
                          <span className={"board-deadline board-deadline-" + deadline.tone}>
                            <Clock size={11} /> {deadline.label}
                          </span>
                        </>
                      )}
                    </small>
                    {!(open && alert) && <A2uiSurface readOnly panel="label" chatId="" surface={panelText(item.title, "h3")} />}
                    {!open && item.body && <span className="board-preview"><A2uiSurface readOnly panel="label" chatId="" surface={panelText(item.body, "caption")} /></span>}
                  </span>
                  <time>{ago(item.createdAt)}</time>
                  {!item.read && <i className="board-unread" aria-label="Unread" />}
                </button>
                {open && (
                  <div className="board-detail">
                    {alert ? (
                      <AlertActions key={alert.runId} state={state} botId={bot.id} alert={alert} title={item.title} body={item.body}
                        deadlineAt={item.deadlineAt} showActions={item.status === "open"} provenance={sources}
                        discuss={() => startChat(bot.id, "Let's talk about this.", false, item)}>{links}</AlertActions>
                    ) : <>
                      {item.body && <A2uiSurface readOnly panel="markdown" chatId="" surface={panelSurface({ type: "markdown", text: item.body })} />}
                      {links}
                    </>}
                    {!alert && provenance && (
                      <div className="board-provenance">
                        <button
                          type="button"
                          className="textbutton board-provenance-toggle"
                          aria-expanded={provOpen}
                          onClick={() => setProvenanceId(provOpen ? "" : item.id)}
                        >
                          <HelpCircle size={14} />
                          <span>Why this appeared</span>
                          {provOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        </button>
                        {sources}
                      </div>
                    )}
                    {item.status !== "open" ? (
                      <div className="actionrow">
                        <button onClick={() => act(item.id, "reopen")}>
                          {item.status === "retired" && <RotateCcw size={14} />}
                          {item.status === "retired" ? "Undo retire" : "Reopen"}
                        </button>
                        <button onClick={() => void remove(item)}>Delete</button>
                      </div>
                    ) : (
                      <div className="actionrow">
                        {item.kind === "idea" ? (
                          <>
                            <button
                              className="primary"
                              onClick={() =>
                                startChat(bot.id, "Let's do it!", true, item)
                                  .then(() => act(item.id, "yes"))
                                  .catch(fail)
                              }
                            >
                              <Check size={15} /> Let's do it
                            </button>
                            <label className="board-select">
                              <Target size={15} />
                              <select
                                aria-label="Turn into a goal"
                                value=""
                                onChange={(e) => e.target.value && act(item.id, "goal", e.target.value)}
                              >
                                <option value="">Turn into a goal…</option>
                                {categories.map((c) => (
                                  <option key={c} value={c}>
                                    {c}
                                  </option>
                                ))}
                              </select>
                            </label>
                            <button onClick={() => act(item.id, "clear")}>
                              <X size={15} /> Not now
                            </button>
                          </>
                        ) : (
                          <>
                            {!alert && <button
                              className="primary"
                              onClick={() => startChat(bot.id, "Let's talk about this.", false, item).catch(fail)}
                            >
                              <MessageCircle size={15} /> Discuss
                            </button>}
                            {item.kind === "goal" ? (
                              <>
                                <button onClick={() => act(item.id, "done")}>
                                  <Check size={15} /> Mark done
                                </button>
                                <button onClick={() => act(item.id, "notToday")}>
                                  <Moon size={15} /> Not today
                                </button>
                              </>
                            ) : (
                              <button onClick={() => act(item.id, "clear")}>
                                <X size={15} /> Clear
                              </button>
                            )}
                          </>
                        )}
                        <span className="board-rate">
                          <button
                            aria-label="More like this"
                            aria-pressed={item.rating === "up"}
                            onClick={() => act(item.id, "up")}
                          >
                            <ThumbsUp size={15} />
                          </button>
                          <button
                            aria-label="Less like this"
                            aria-pressed={item.rating === "down"}
                            onClick={() => setWhy(why === item.id ? "" : item.id)}
                          >
                            <ThumbsDown size={15} />
                          </button>
                        </span>
                      </div>
                    )}
                    {why === item.id && (
                      <div className="board-why" role="group" aria-label="Less like this because">
                        <small>Less like this because…</small>
                        {reasons.map((r) => (
                          <button
                            key={r}
                            onClick={() => {
                              setWhy("");
                              void act(item.id, "down", r);
                            }}
                          >
                            {r}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        {items.length > limit && <button type="button" className="link-button" onClick={() => setLimit(limit + BOARD_PAGE)}>Show more</button>}</>
      )}
      {dialogs.node}
    </section>
  );
}
